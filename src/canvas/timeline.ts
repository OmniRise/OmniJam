/**
 * Timeline renderer: a single <canvas> drawing the grid, loop region, clips
 * with waveform envelopes and the playhead. Owns pointer interactions
 * (click = seek, drag clip = move with optional snap) and hit-testing.
 * Pure rendering + interaction — no React state inside.
 */

import {
  BEATS_PER_BAR,
  SAMPLE_RATE,
  computePeaks,
  samplesPerBeat,
  snapToGrid,
  type Clip,
  type Track,
} from '../state/project.js';

export const TRACK_HEIGHT = 96;
/**
 * Offscreen clip bitmaps, keyed on the clip's PCM array identity. A clip
 * MOVE keeps the same PCM (cache hit — zero redraw cost); any clip edit
 * (split/import/restore/undo) replaces the PCM object, so the next frame
 * repaints that clip once at the new size. This removes the per-frame
 * computePeaks scan AND the per-bucket fillRect storm from the render loop.
 */
const clipBitmaps = new WeakMap<Float32Array, Map<string, HTMLCanvasElement>>();
/** Bitmap width ceiling — beyond this the source is scaled (rare extreme zoom). */
const BITMAP_MAX_W = 16384;
const HEADER_WIDTH = 0; // headers are a separate DOM column
const CLIP_TITLE_H = 18;

export interface TimelineCallbacks {
  onSeek(sample: number): void;
  onMoveClip(trackIndex: number, clipId: string, newStart: number, newTrackIndex: number): void;
  onSelect(clipId: string | null): void;
  onLoopRegion(start: number, end: number): void;
}

interface DragState {
  kind: 'clip';
  clipId: string;
  fromTrack: number;
  grabOffset: number;
  startY: number;
}

/** Live shift-drag loop-region state (preview only; committed on pointerup). */
interface LoopDrag {
  anchor: number;
}

export class TimelineView {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private cb: TimelineCallbacks;
  private tracks: Track[] = [];
  private tempo = 120;
  private snap = true;
  private loop: { enabled: boolean; start: number; end: number } = { enabled: false, start: 0, end: 0 };
  private position = 0;
  private playing = false;
  private selectedClipId: string | null = null;
  private drag: DragState | null = null;
  private loopDrag: LoopDrag | null = null;
  /** Shift-drag region preview; drawn instead of the committed loop while set. */
  private loopPreview: { start: number; end: number } | null = null;
  private pxPerSec = 100;
  private raf = 0;
  /** Extra tail so the last clip never abuts the right edge. */
  private tailSecs = 2;
  /** Cached lanes+grid background layer (repainted on size/tempo/track change). */
  private bg: HTMLCanvasElement | null = null;
  private bgKey = '';
  /** Draw-cost counters (read via __oj.perf()); rolling last-60 window. */
  private frameTimes: number[] = [];
  private frameTotal = 0;
  private frameMax = 0;
  private frameOver = 0;
  /** Per-frame clip-draw cost, summed across clips in one draw pass. */
  private clipDrawMs = 0;
  private clipDrawLast = 0;

  constructor(canvas: HTMLCanvasElement, cb: TimelineCallbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    this.cb = cb;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUp);
    this.scheduleFrame();
  }

  dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    cancelAnimationFrame(this.raf);
  }

  /** Pixel x for a sample position (drop-hint overlay alignment). */
  xForSample(sample: number): number {
    return this.sampleToX(sample);
  }

  /** Sample position for a pixel x (drop placement). */
  sampleForX(x: number): number {
    return this.xToSample(x);
  }

  update(
    tracks: Track[],
    tempo: number,
    snap: boolean,
    loop: { enabled: boolean; start: number; end: number },
  ): void {
    this.tracks = tracks;
    this.tempo = tempo;
    this.snap = snap;
    this.loop = loop;
    this.resize();
  }

  setPosition(sample: number, playing: boolean): void {
    this.position = sample;
    this.playing = playing;
  }

  selectClip(clipId: string | null): void {
    this.selectedClipId = clipId;
  }

  get pixelsPerSecond(): number {
    return this.pxPerSec;
  }

  setPixelsPerSecond(px: number): void {
    this.pxPerSec = Math.min(400, Math.max(25, px));
    this.resize();
  }

  /** Canvas width needed for the current content. */
  contentWidth(): number {
    let end = samplesPerBeat(this.tempo) * BEATS_PER_BAR;
    for (const t of this.tracks) {
      for (const c of t.clips) end = Math.max(end, c.start + c.pcm.length);
    }
    return Math.ceil((end / SAMPLE_RATE + this.tailSecs) * this.pxPerSec);
  }

  private resize(): void {
    const w = Math.max(600, this.contentWidth());
    const h = Math.max(TRACK_HEIGHT, this.tracks.length * TRACK_HEIGHT);
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.ceil(w * dpr);
    this.canvas.height = Math.ceil(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private sampleToX(sample: number): number {
    return (sample / SAMPLE_RATE) * this.pxPerSec;
  }

  private xToSample(x: number): number {
    return (x / this.pxPerSec) * SAMPLE_RATE;
  }

  private scheduleFrame(): void {
    this.raf = requestAnimationFrame(() => {
      this.draw();
      this.scheduleFrame();
    });
  }

  private draw(): void {
    const { ctx } = this;
    const t0 = performance.now();
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;

    // Canvas background (dark canvas per spec UI tokens). Opaque and covers
    // the full canvas, so no clearRect pass is needed.
    ctx.fillStyle = '#121212';
    ctx.fillRect(0, 0, w, h);

    // Loop region: a shift drag previews live and commits on release.
    const region =
      this.loopPreview ??
      (this.loop.enabled && this.loop.end > this.loop.start ? this.loop : null);
    if (region) {
      const x0 = this.sampleToX(region.start);
      const x1 = this.sampleToX(region.end);
      ctx.fillStyle = 'rgba(20, 184, 166, 0.10)';
      ctx.fillRect(x0, 0, x1 - x0, h);
      ctx.strokeStyle = 'rgba(20, 184, 166, 0.45)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, h - 1);
    }

    // Per-track lanes + beat grid: cached to an offscreen layer and blitted,
    // repainted only when canvas size / tempo / track count changes. The old
    // path re-stroked every grid line of every lane on every frame (thousands
    // of stroke calls). Paint order is preserved — the opaque lane fills still
    // cover the loop region exactly as before, so output is identical.
    const dpr = window.devicePixelRatio || 1;
    const bgKey = `${w}x${h}|${this.tempo}|${this.tracks.length}|${dpr}`;
    // Memory guard: only cache when the layer stays under ~128 MB of pixels.
    const cacheable = w * h * dpr * dpr <= 32_000_000;
    if (cacheable) {
      if (!this.bg || this.bgKey !== bgKey) {
        const bg = document.createElement('canvas');
        bg.width = Math.max(1, Math.ceil(w * dpr));
        bg.height = Math.max(1, Math.ceil(h * dpr));
        const bctx = bg.getContext('2d');
        if (bctx) {
          bctx.scale(dpr, dpr);
          this.paintLanesAndGrid(bctx, w);
        }
        this.bg = bg;
        this.bgKey = bgKey;
      }
      if (this.bg) ctx.drawImage(this.bg, 0, 0, w, h);
      else this.paintLanesAndGrid(ctx, w);
    } else {
      this.bg = null;
      this.bgKey = '';
      this.paintLanesAndGrid(ctx, w);
    }

    // Clips on top of the cached background.
    this.tracks.forEach((track, i) => {
      const y = i * TRACK_HEIGHT;
      for (const clip of track.clips) {
        this.drawClip(clip, y, this.selectedClipId === clip.id);
      }
    });

    // Playhead.
    const px = this.sampleToX(this.position);
    ctx.strokeStyle = this.playing ? '#14b8a6' : '#e5e5e5';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
    this.clipDrawLast = performance.now() - t0;
    this.clipDrawMs = this.clipDrawMs * 0.9 + this.clipDrawLast * 0.1;
    this.frameTotal += 1;
    this.frameMax = Math.max(this.frameMax, this.clipDrawLast);
    if (this.clipDrawLast > 16.7) this.frameOver += 1;
    this.frameTimes.push(this.clipDrawLast);
    if (this.frameTimes.length > 60) this.frameTimes.shift();
  }

  /** Draw-cost snapshot for the perf probe. */
  perf(): { frames: number; avgMs: number; maxMs: number; over16ms: number; clipDrawAvgMs: number } {
    const n = this.frameTimes.length;
    const sum = this.frameTimes.reduce((a, b) => a + b, 0);
    return {
      frames: this.frameTotal,
      avgMs: n ? sum / n : 0,
      maxMs: this.frameMax,
      over16ms: this.frameOver,
      clipDrawAvgMs: this.clipDrawMs,
    };
  }

  /** Lanes + beat grid, painted verbatim from the pre-cache per-frame path.
   * Runs into the cached background layer (or directly when not cacheable). */
  private paintLanesAndGrid(ctx: CanvasRenderingContext2D, w: number): void {
    this.tracks.forEach((_track, i) => {
      const y = i * TRACK_HEIGHT;
      // Lane surface + divider.
      ctx.fillStyle = '#1e1e1e';
      ctx.fillRect(0, y + 1, w, TRACK_HEIGHT - 2);
      ctx.strokeStyle = '#2a2a2a';
      ctx.beginPath();
      ctx.moveTo(0, y + TRACK_HEIGHT + 0.5);
      ctx.lineTo(w, y + TRACK_HEIGHT + 0.5);
      ctx.stroke();

      // Beat grid lines (lighter for bar lines).
      const beat = samplesPerBeat(this.tempo);
      const startBeat = Math.floor(this.xToSample(0) / beat);
      const endSample = this.xToSample(w);
      for (let b = startBeat; b * beat <= endSample; b++) {
        const x = this.sampleToX(b * beat) + HEADER_WIDTH;
        ctx.strokeStyle = b % BEATS_PER_BAR === 0 ? '#333333' : '#262626';
        ctx.beginPath();
        ctx.moveTo(x, y + 2);
        ctx.lineTo(x, y + TRACK_HEIGHT - 2);
        ctx.stroke();
      }
    });
  }

  private drawClip(clip: Clip, laneY: number, selected: boolean): void {
    const { ctx } = this;
    const x = this.sampleToX(clip.start);
    const width = Math.max(2, (clip.pcm.length / SAMPLE_RATE) * this.pxPerSec);
    const h = TRACK_HEIGHT - 2 * 6;
    const y = laneY + 6;

    // Bitmap cache: one offscreen canvas per (PCM identity, width, selection).
    const key = `${Math.round(width)}|${selected ? 1 : 0}`;
    let byKey = clipBitmaps.get(clip.pcm);
    if (!byKey) {
      byKey = new Map();
      clipBitmaps.set(clip.pcm, byKey);
    }
    let bmp = byKey.get(key);
    if (!bmp) {
      bmp = document.createElement('canvas');
      const dpr = window.devicePixelRatio || 1;
      bmp.width = Math.max(1, Math.min(BITMAP_MAX_W, Math.ceil(width * dpr)));
      bmp.height = Math.max(1, Math.ceil(h * dpr));
      const bctx = bmp.getContext('2d');
      if (bctx) {
        bctx.scale(bmp.width / width, bmp.height / h);
        this.paintClip(bctx, width, h, clip.name, clip.pcm, selected);
      }
      byKey.set(key, bmp);
    }
    ctx.drawImage(bmp, x, y, width, h);
  }

  /** Paint one clip in LOCAL coordinates (0,0 = clip top-left) — the exact
   * ops the pre-cache per-frame path ran, so rendered output is identical. */
  private paintClip(
    ctx: CanvasRenderingContext2D,
    width: number,
    h: number,
    name: string,
    pcm: Float32Array,
    selected: boolean,
  ): void {
    ctx.fillStyle = selected ? '#1a5f57' : '#173f3a';
    ctx.fillRect(0, 0, width, h);
    ctx.strokeStyle = selected ? '#14b8a6' : '#2c6b63';
    ctx.strokeRect(0.5, 0.5, width - 1, h - 1);

    // Title bar.
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(0, 0, width, CLIP_TITLE_H);
    ctx.fillStyle = '#9ae6dd';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(name, 6, 13, Math.max(10, width - 10));

    // Waveform envelope (min/max pairs).
    const innerX = 2;
    const innerW = Math.max(2, width - innerX * 2);
    const buckets = Math.max(4, Math.floor(innerW / 2));
    const peaks = computePeaks(pcm, buckets);
    const midY = CLIP_TITLE_H + (h - CLIP_TITLE_H) / 2;
    const amp = (h - CLIP_TITLE_H - 8) / 2;
    ctx.fillStyle = '#4fd1c5';
    for (let b = 0; b < buckets; b++) {
      const min = peaks[b * 2];
      const max = peaks[b * 2 + 1];
      const bx = innerX + (b / buckets) * innerW;
      const y0 = midY - max * amp;
      const y1 = midY - min * amp;
      ctx.fillRect(bx, y0, 1.2, Math.max(1, y1 - y0));
    }
  }

  // ----- interactions -----

  private hitTest(x: number, y: number): { track: number; clip: Clip } | null {
    const trackIndex = Math.floor(y / TRACK_HEIGHT);
    if (trackIndex < 0 || trackIndex >= this.tracks.length) return null;
    const sample = this.xToSample(x);
    for (const clip of this.tracks[trackIndex].clips) {
      if (sample >= clip.start && sample < clip.start + clip.pcm.length) {
        return { track: trackIndex, clip };
      }
    }
    return null;
  }

  private localXY(event: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (event.shiftKey) {
      // Shift-drag sets the loop region: anchor here, preview until release.
      const sample = snapToGrid(this.xToSample(this.localXY(event).x), this.tempo, this.snap);
      this.loopDrag = { anchor: sample };
      this.loopPreview = { start: sample, end: sample };
      this.canvas.setPointerCapture(event.pointerId);
      return;
    }
    const { x, y } = this.localXY(event);
    const hit = this.hitTest(x, y);
    if (hit) {
      this.selectedClipId = hit.clip.id;
      this.cb.onSelect(hit.clip.id);
      this.drag = {
        kind: 'clip',
        clipId: hit.clip.id,
        fromTrack: hit.track,
        grabOffset: this.xToSample(x) - hit.clip.start,
        startY: y,
      };
      this.canvas.setPointerCapture(event.pointerId);
    } else {
      this.selectedClipId = null;
      this.cb.onSelect(null);
      this.cb.onSeek(snapToGrid(this.xToSample(x), this.tempo, this.snap));
    }
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (this.loopDrag) {
      // Live loop-region preview; committed in onPointerUp.
      const sample = snapToGrid(this.xToSample(this.localXY(event).x), this.tempo, this.snap);
      this.loopPreview = {
        start: Math.min(this.loopDrag.anchor, sample),
        end: Math.max(this.loopDrag.anchor, sample),
      };
      return;
    }
    if (!this.drag) return;
    // Dragging happens via pointerup commit using the final position; we
    // preview by moving the clip live for feedback.
    const { x, y } = this.localXY(event);
    const trackIndex = Math.min(this.tracks.length - 1, Math.max(0, Math.floor(y / TRACK_HEIGHT)));
    const raw = this.xToSample(x) - this.drag.grabOffset;
    const newStart = snapToGrid(raw, this.tempo, this.snap);
    this.cb.onMoveClip(this.drag.fromTrack, this.drag.clipId, newStart, trackIndex);
  };

  private onPointerUp = (): void => {
    if (this.loopDrag) {
      const preview = this.loopPreview;
      this.loopDrag = null;
      this.loopPreview = null;
      if (preview && preview.end > preview.start) {
        this.cb.onLoopRegion(preview.start, preview.end);
      }
      return;
    }
    this.drag = null;
  };
}
