/**
 * Timeline renderer: a single <canvas> drawing the grid, loop region, clips
 * with waveform envelopes and the playhead. Owns pointer interactions
 * (click = seek — always free, drag clip = move with grid snap, drag edges = trim,
 * drag top-corner handles = fades) and hit-testing.
 * Pure rendering + interaction — no React state inside.
 *
 * TRIM + FADE GEOMETRY (v0.2): a clip draws only its playable WINDOW
 * (pcm minus trimStart/trimEnd — trim is a view, the audio never moves).
 * Trim edges: 7 px strips just inside the body borders (selected clip).
 * Fades: translucent teal triangles over the waveform plus small square
 * handles on the top edge at each fade boundary (selected clip); dragging a
 * handle horizontally sets the fade length in ms (0–5000, clamped to the
 * window). Trim edges snap to the selected grid (off/beat/bar) like clip
 * moves and drops; fades stay in ms (no snap — fades are a length, not a
 * position). The playhead is NOT part of snap: click-to-seek is always a
 * direct X placement (the founder relies on precise seeks).
 */

import {
  BEATS_PER_BAR,
  SAMPLE_RATE,
  clampFadeMs,
  clampTrim,
  clipEnd,
  clipGain,
  clipLength,
  computePeaks,
  msToSamples,
  samplesPerBeat,
  samplesToMs,
  snapToGrid,
  type Clip,
  type SnapMode,
  type Track,
} from '../state/project.js';

export const TRACK_HEIGHT = 96;
/**
 * Offscreen clip bitmaps, keyed on the clip's PCM array identity. A clip
 * MOVE keeps the same PCM (cache hit — zero redraw cost); any clip edit
 * (split/import/restore/undo) replaces the clip object, so the next frame
 * repaints that clip once at the new state. The key carries window width,
 * selection, gain and trim offset (same-width windows can start at
 * different PCM offsets, so the key must disambiguate content).
 */
const clipBitmaps = new WeakMap<Float32Array, Map<string, HTMLCanvasElement>>();
/** Bitmap width ceiling — beyond this the source is scaled (rare extreme zoom). */
const BITMAP_MAX_W = 16384;
/** Bounded bitmap cache: trim drags generate one width per frame; clear
 * the per-PCM map instead of letting it grow without end. */
const BITMAP_KEYS_MAX = 8;
const HEADER_WIDTH = 0; // headers are a separate DOM column
const CLIP_TITLE_H = 18;
/** Trim edge strip width (px) and fade-handle hit radius (px). */
const EDGE_W = 7;
const HANDLE_HIT = 8;

export interface TimelineCallbacks {
  onSeek(sample: number): void;
  onMoveClip(trackIndex: number, clipId: string, newStart: number, newTrackIndex: number): void;
  /** Trim drag: absolute window offsets (already snapped + clamped). */
  onTrimClip(trackIndex: number, clipId: string, trimStart: number, trimEnd: number): void;
  /** Fade drag: ms values (already clamped to 0–5000). */
  onFadeClip(trackIndex: number, clipId: string, fadeInMs: number, fadeOutMs: number): void;
  onSelect(clipId: string | null): void;
  onLoopRegion(start: number, end: number): void;
}

interface DragState {
  kind: 'clip' | 'trim-l' | 'trim-r' | 'fade-in' | 'fade-out';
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
  private snap: SnapMode = 'beat';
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
    snap: SnapMode,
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
      for (const c of t.clips) end = Math.max(end, clipEnd(c));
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
      for (const clip of track.clips) {
        this.drawClip(clip, i, this.selectedClipId === clip.id);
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

  /** Body rectangle of a clip in canvas coordinates (the playable window). */
  private clipRect(clip: Clip, trackIndex: number): { x: number; y: number; w: number; h: number } {
    return {
      x: this.sampleToX(clip.start),
      y: trackIndex * TRACK_HEIGHT + 6,
      w: Math.max(2, (clipLength(clip) / SAMPLE_RATE) * this.pxPerSec),
      h: TRACK_HEIGHT - 2 * 6,
    };
  }

  /** Fade length in px, clamped to the body width. */
  private fadePx(ms: number, bodyW: number): number {
    return Math.min(bodyW, (msToSamples(ms) / SAMPLE_RATE) * this.pxPerSec);
  }

  private drawClip(clip: Clip, trackIndex: number, selected: boolean): void {
    const { ctx } = this;
    const r = this.clipRect(clip, trackIndex);
    const x = r.x;
    const width = r.w;
    const h = r.h;
    const y = r.y;

    // Bitmap cache: one offscreen canvas per (PCM identity, window state).
    const key = `${Math.round(width)}|${selected ? 1 : 0}|${clipGain(clip)}|${Math.round(clip.trimStart)}|${Math.round(clip.trimEnd)}`;
    let byKey = clipBitmaps.get(clip.pcm);
    if (!byKey) {
      byKey = new Map();
      clipBitmaps.set(clip.pcm, byKey);
    }
    if (byKey.size >= BITMAP_KEYS_MAX && !byKey.has(key)) byKey.clear();
    let bmp = byKey.get(key);
    if (!bmp) {
      bmp = document.createElement('canvas');
      const dpr = window.devicePixelRatio || 1;
      bmp.width = Math.max(1, Math.min(BITMAP_MAX_W, Math.ceil(width * dpr)));
      bmp.height = Math.max(1, Math.ceil(h * dpr));
      const bctx = bmp.getContext('2d');
      if (bctx) {
        bctx.scale(bmp.width / width, bmp.height / h);
        this.paintClip(bctx, width, h, clip, selected);
      }
      byKey.set(key, bmp);
    }
    ctx.drawImage(bmp, x, y, width, h);

    // Trim rails: a teal strip marks each TRIMMED edge (trim is a view — the
    // rail tells the founder the edge can be dragged back out).
    if (clip.trimStart > 0 || clip.trimEnd > 0) {
      ctx.fillStyle = 'rgba(20, 184, 166, 0.45)';
      if (clip.trimStart > 0) ctx.fillRect(x, y, 2, h);
      if (clip.trimEnd > 0) ctx.fillRect(x + width - 2, y, 2, h);
    }

    // Fade triangles: linear-curve indicator over the waveform (always drawn
    // when a fade is set — the shape mirrors the composition math exactly).
    const midY = y + CLIP_TITLE_H;
    const botY = y + h;
    if (clip.fadeInMs > 0) {
      const fpx = this.fadePx(clip.fadeInMs, width);
      ctx.fillStyle = 'rgba(20, 184, 166, 0.18)';
      ctx.beginPath();
      ctx.moveTo(x, midY);
      ctx.lineTo(x, botY);
      ctx.lineTo(x + fpx, botY);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(79, 209, 197, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, midY);
      ctx.lineTo(x + fpx, botY);
      ctx.stroke();
    }
    if (clip.fadeOutMs > 0) {
      const fpx = this.fadePx(clip.fadeOutMs, width);
      ctx.fillStyle = 'rgba(20, 184, 166, 0.18)';
      ctx.beginPath();
      ctx.moveTo(x + width, midY);
      ctx.lineTo(x + width, botY);
      ctx.lineTo(x + width - fpx, botY);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(79, 209, 197, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + width, midY);
      ctx.lineTo(x + width - fpx, botY);
      ctx.stroke();
    }

    // Handles: visible on the SELECTED clip only — fade handles on the top
    // edge at each fade boundary, trim edges highlighted as bright strips.
    if (selected) {
      const hy = y + CLIP_TITLE_H;
      ctx.fillStyle = '#14b8a6';
      ctx.strokeStyle = '#0f2f2b';
      ctx.lineWidth = 1;
      const fInPx = this.fadePx(clip.fadeInMs, width);
      const fOutPx = this.fadePx(clip.fadeOutMs, width);
      for (const hx of [x + fInPx, x + width - fOutPx]) {
        ctx.beginPath();
        ctx.rect(hx - 4, hy - 4, 8, 8);
        ctx.fill();
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(20, 184, 166, 0.30)';
      ctx.fillRect(x, y, EDGE_W, h);
      ctx.fillRect(x + width - EDGE_W, y, EDGE_W, h);
    }
  }

  /** Paint one clip in LOCAL coordinates (0,0 = clip top-left) — the exact
   * ops the pre-cache per-frame path ran, so rendered output is identical.
   * Paints only the playable WINDOW (trim is a view over the same pcm). */
  private paintClip(
    ctx: CanvasRenderingContext2D,
    width: number,
    h: number,
    clip: Clip,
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
    ctx.fillText(clip.name, 6, 13, Math.max(10, width - 10));

    // Waveform envelope (min/max pairs) over the playable window only.
    const pcmLen = clip.pcm.length;
    const from = Math.min(Math.max(0, Math.floor(clip.trimStart)), pcmLen);
    const to = Math.min(Math.max(from, pcmLen - Math.max(0, Math.floor(clip.trimEnd))), pcmLen);
    const view = clip.pcm.subarray(from, to);
    const innerX = 2;
    const innerW = Math.max(2, width - innerX * 2);
    const buckets = Math.max(4, Math.floor(innerW / 2));
    const peaks = computePeaks(view, buckets);
    const midY = CLIP_TITLE_H + (h - CLIP_TITLE_H) / 2;
    // Clip gain scales the drawn envelope by the same factor the engine
    // applies to the audio; the bitmap cache key includes clipGain, so a
    // gain edit repaints this clip at the new amplitude.
    const g = clipGain(clip);
    const amp = (h - CLIP_TITLE_H - 8) / 2;
    ctx.fillStyle = '#4fd1c5';
    for (let b = 0; b < buckets; b++) {
      const min = peaks[b * 2] * g;
      const max = peaks[b * 2 + 1] * g;
      const bx = innerX + (b / buckets) * innerW;
      const y0 = midY - max * amp;
      const y1 = midY - min * amp;
      ctx.fillRect(bx, y0, 1.2, Math.max(1, y1 - y0));
    }
  }

  // ----- interactions -----

  private findClip(clipId: string): { clip: Clip; trackIndex: number } | null {
    for (let i = 0; i < this.tracks.length; i++) {
      const clip = this.tracks[i].clips.find((c) => c.id === clipId);
      if (clip) return { clip, trackIndex: i };
    }
    return null;
  }

  private hitTest(x: number, y: number): { track: number; clip: Clip } | null {
    const trackIndex = Math.floor(y / TRACK_HEIGHT);
    if (trackIndex < 0 || trackIndex >= this.tracks.length) return null;
    const sample = this.xToSample(x);
    for (const clip of this.tracks[trackIndex].clips) {
      // Hit only the playable window — trimmed-away audio is not on the timeline.
      if (sample >= clip.start && sample < clipEnd(clip)) {
        return { track: trackIndex, clip };
      }
    }
    return null;
  }

  /**
   * Handle zones of the SELECTED clip, in priority order: fade handles
   * (top edge at the fade boundaries), then trim edge strips. Handles are
   * selected-clip only, so a first click on an edge selects + moves — the
   * second grab trims. Returns the drag kind, or null.
   */
  private handleHit(x: number, y: number): DragState['kind'] | null {
    if (!this.selectedClipId) return null;
    const loc = this.findClip(this.selectedClipId);
    if (!loc) return null;
    const r = this.clipRect(loc.clip, loc.trackIndex);
    const hy = r.y + CLIP_TITLE_H;
    const fInPx = this.fadePx(loc.clip.fadeInMs, r.w);
    const fOutPx = this.fadePx(loc.clip.fadeOutMs, r.w);
    if (Math.abs(x - (r.x + fInPx)) <= HANDLE_HIT && Math.abs(y - hy) <= HANDLE_HIT + 2) {
      return 'fade-in';
    }
    if (Math.abs(x - (r.x + r.w - fOutPx)) <= HANDLE_HIT && Math.abs(y - hy) <= HANDLE_HIT + 2) {
      return 'fade-out';
    }
    if (y >= r.y && y <= r.y + r.h) {
      if (x >= r.x && x <= r.x + EDGE_W) return 'trim-l';
      if (x <= r.x + r.w && x >= r.x + r.w - EDGE_W) return 'trim-r';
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
    // Trim/fade handles of the selected clip take priority over move/seek.
    const zone = this.handleHit(x, y);
    if (zone) {
      const loc = this.findClip(this.selectedClipId as string);
      if (loc) {
        this.drag = {
          kind: zone,
          clipId: loc.clip.id,
          fromTrack: loc.trackIndex,
          grabOffset: 0,
          startY: y,
        };
        this.canvas.setPointerCapture(event.pointerId);
        return;
      }
    }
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
      // Seek is ALWAYS free — direct X placement, never snapped to the
      // grid (snap modes apply to edits: drops, drags, trims, splits).
      this.cb.onSeek(Math.max(0, Math.round(this.xToSample(x))));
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
    if (!this.drag) {
      // Hover feedback: resize cursor over the selected clip's handles.
      const { x, y } = this.localXY(event);
      this.canvas.style.cursor = this.handleHit(x, y) ? 'ew-resize' : '';
      return;
    }
    // Dragging happens via pointerup commit using the final position; we
    // preview by mutating live for feedback (each move = one coalesced
    // actionKey event in the history).
    const { x, y } = this.localXY(event);
    const loc = this.findClip(this.drag.clipId);
    if (!loc) {
      this.drag = null;
      return;
    }
    const { clip, trackIndex } = loc;
    const kind = this.drag.kind;
    if (kind === 'clip') {
      const trackIndex2 = Math.min(this.tracks.length - 1, Math.max(0, Math.floor(y / TRACK_HEIGHT)));
      const raw = this.xToSample(x) - this.drag.grabOffset;
      const newStart = snapToGrid(raw, this.tempo, this.snap);
      this.cb.onMoveClip(this.drag.fromTrack, this.drag.clipId, newStart, trackIndex2);
      return;
    }
    if (kind === 'trim-l') {
      // Snap the absolute edge, then convert to a head offset and clamp
      // (clamp wins over snap so the window never collapses).
      const snapped = snapToGrid(this.xToSample(x), this.tempo, this.snap);
      const ts = Math.round(snapped - clip.start);
      const clamped = clampTrim(clip.pcm.length, ts, clip.trimEnd);
      this.cb.onTrimClip(trackIndex, clip.id, clamped.trimStart, clamped.trimEnd);
      return;
    }
    if (kind === 'trim-r') {
      const snapped = snapToGrid(this.xToSample(x), this.tempo, this.snap);
      const winLen = Math.round(snapped - clip.start);
      const clamped = clampTrim(clip.pcm.length, clip.trimStart, clip.pcm.length - winLen);
      this.cb.onTrimClip(trackIndex, clip.id, clamped.trimStart, clamped.trimEnd);
      return;
    }
    // Fades: ms from the drag x, clamped to 0–5000 and to the window length.
    const winLen = clipLength(clip);
    if (kind === 'fade-in') {
      const local = Math.max(0, this.xToSample(x) - clip.start);
      this.cb.onFadeClip(trackIndex, clip.id, clampFadeMs(samplesToMs(Math.min(local, winLen))), clip.fadeOutMs);
    } else {
      const local = Math.max(0, clipEnd(clip) - this.xToSample(x));
      this.cb.onFadeClip(trackIndex, clip.id, clip.fadeInMs, clampFadeMs(samplesToMs(Math.min(local, winLen))));
    }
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
