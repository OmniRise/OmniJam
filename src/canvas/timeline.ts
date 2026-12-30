/**
 * Timeline renderer: a single <canvas> drawing the grid, loop region, clips
 * with waveform envelopes, the live recording take (growing record-red
 * region + in-flight waveform outline, recording-aware UI) and the playhead.
 * Owns pointer interactions
 * (lane click = seek — always free, drag clip = move with grid snap, drag edges = trim,
 * drag top-corner handles = fades) and hit-testing.
 * Pure rendering + interaction — no React state inside.
 *
 * ----- time ruler (W2b) -----
 * A dedicated TOP TIME RULER strip (RULER_H px, above the lanes — every lane
 * consumer offsets by it) on the SAME canvas, so it reuses sampleToX/xToSample
 * (never a second transform). PRIMARY labels are bars·beats (e.g. '5.3',
 * quarter-beat zoom reaches '5.3.2'), zoom-ADAPTIVE via pickRulerDivision:
 * zoomed out = bar labels only (+ beat ticks), mid = beat labels, zoomed in =
 * quarter-beat subdivisions (BandLab adapts bars → beats → 1/4 → 1/8 → 1/16;
 * OmniJam stops at quarter-beat per the W2b card). SECONDARY min:sec labels
 * render smaller + dimmer along the top of the strip via
 * pickSecondaryStepSec (BandLab pattern: secondary time always visible; the
 * toggle is deferred). The strip paints into the CACHED background layer
 * (bgKey carries pxPerSec), so ruler cost is one blit per frame.
 *
 * Ruler gestures (threshold-distinguished, RULER_DRAG_PX):
 *  - CLICK (down, no real movement) = set the playhead — SNAP-AWARE (ruler
 *    clicks respect the snap selector, consistent with clip edits; lane-body
 *    seeks stay free — the founder's precise seeks).
 *  - DRAG on bare ruler = SCRUB: the playhead follows the cursor continuously
 *    while held (live transport seeks, no audio preview), and once the drag
 *    exceeds RULER_DRAG_PX it ALSO opens a loop-brace drag anchored at the
 *    down point (BandLab: drag on ruler = loop region).
 *  - DRAG on the committed brace: edges resize, the middle moves the whole
 *    region (grab-length preserved) — brace-zone drags never scrub. A brace
 *    click that never crosses the threshold still seeks (predictable click
 *    semantics everywhere on the strip).
 *  - Release commits the brace through cb.onLoopRegion — the SAME Studio
 *    callback as the lane shift-drag, so project.loop, the engine loop and
 *    the loop checkbox stay in one state. The brace renders per-frame in the
 *    research-doc yellow accent; opacity follows loop.enabled.
 *
 * TRIM + FADE GEOMETRY (v0.2): a clip draws only its playable WINDOW
 * (pcm minus trimStart/trimEnd — trim is a view, the audio never moves).
 * Trim edges: teal grip strips just inside the body borders (selected clip)
 * that INFLATE on hover/drag — the hit strip is wider than the visual, so
 * the edge grabs easily. While dragging, a floating readout shows the
 * window length and the hidden amount, plus a shaded ghost of the
 * trimmed-away audio (non-destructive — show what is hidden). Fades:
 * translucent teal triangles over the waveform with solid ▶ (fade-in) and
 * hollow ◀ (fade-out) handles on the top edge at each fade boundary
 * (selected clip, hover halo); dragging a handle horizontally sets the
 * fade length in ms (0–5000, clamped to the window). Trim edges snap to
 * the selected grid (off/beat/bar) like clip moves and drops; fades stay
 * in ms (no snap — fades are a length, not a position). The playhead is
 * NOT part of snap: click-to-seek is always a direct X placement (the
 * founder relies on precise seeks).
 */

import {
  BEATS_PER_BAR,
  MAX_TRACKS,
  SAMPLE_RATE,
  clampFadeMs,
  clampTrim,
  clipEnd,
  clipGain,
  clipLength,
  computePeaks,
  midiClipLength,
  midiNoteRange,
  msToSamples,
  samplesPerBeat,
  samplesToMs,
  snapToGrid,
  type Clip,
  type MidiClip,
  type SnapMode,
  type Track,
} from '../state/project.js';

export const TRACK_HEIGHT = 96;

// ----- time ruler -----
/** Height of the top time-ruler strip (CSS px). Lanes start at y=RULER_H;
 * every lane consumer offsets by this — ONE constant, no second number. */
export const RULER_H = 36;
/** Label spacing floor: the finest division whose px spacing reaches this
 * becomes the labeled grid (zoomed out = bars, mid = beats, deep = 1/4 beat). */
const RULER_MIN_LABEL_PX = 44;
/** Sub-tick floor: finer unlabeled ticks render only when they keep ≥ this. */
const RULER_MIN_TICK_PX = 12;
/** Brace edge grab zone (px) + drag threshold separating click-scrub from
 * loop-brace mode (the W2b "drag > threshold" rule). */
const RULER_EDGE_HIT_PX = 8;
const RULER_DRAG_PX = 4;

/** Labeled ruler division: 'bar' = bar labels only (zoomed out), 'beat' =
 * bars·beats ('5.3'), 'quarter' = quarter-beat ticks with bars·beats·1/16
 * labels ('5.3.2'). tickBeats = one level FINER unlabeled ticks (0 = none). */
export type RulerUnit = 'bar' | 'beat' | 'quarter';
export interface RulerDivision {
  label: RulerUnit;
  labelBeats: number;
  tickBeats: number;
}

const RULER_UNITS: Array<{ unit: RulerUnit; beats: number }> = [
  { unit: 'quarter', beats: 0.25 },
  { unit: 'beat', beats: 1 },
  { unit: 'bar', beats: BEATS_PER_BAR },
];

/**
 * Zoom-adaptive density picker (pure): the FINEST division whose spacing
 * reaches minLabelPx labels the ruler; ticks run one level finer when they
 * keep minTickPx. Falls back to bar labels when nothing fits (max zoom-out).
 */
export const pickRulerDivision = (
  pxPerSec: number,
  tempo: number,
  minLabelPx = RULER_MIN_LABEL_PX,
  minTickPx = RULER_MIN_TICK_PX,
): RulerDivision => {
  const beatsToPx = (beats: number): number =>
    (beats * samplesPerBeat(tempo) / SAMPLE_RATE) * Math.max(0, pxPerSec);
  let label: RulerUnit = 'bar';
  let labelBeats = BEATS_PER_BAR;
  for (const u of RULER_UNITS) {
    if (beatsToPx(u.beats) >= minLabelPx) {
      label = u.unit;
      labelBeats = u.beats;
      break;
    }
  }
  const finer: Record<RulerUnit, number> = { bar: 1, beat: 0.25, quarter: 0 };
  const tickBeats = finer[label];
  return { label, labelBeats, tickBeats: tickBeats > 0 && beatsToPx(tickBeats) >= minTickPx ? tickBeats : 0 };
};

/**
 * Secondary min:sec label step (pure): the finest step in seconds whose
 * spacing reaches minLabelPx — 1 → 2 → 5 → 10 → 30 → 60 → 120 s, then 120.
 */
export const pickSecondaryStepSec = (pxPerSec: number, minLabelPx = RULER_MIN_LABEL_PX): number => {
  const pps = Math.max(0, pxPerSec);
  for (const step of [1, 2, 5, 10, 30, 60, 120]) {
    if (step * pps >= minLabelPx) return step;
  }
  return 120;
};

/** Ruler hit zones over the committed brace: edges resize, middle moves,
 * everywhere else starts a scrub/new-brace gesture. Edges win ties (a brace
 * narrower than 2×edgePx is two edge zones). No brace (x1 <= x0) = all new. */
export type RulerHit = 'brace-l' | 'brace-r' | 'brace-mid' | 'new';
export const rulerHitKind = (x: number, braceX0: number, braceX1: number, edgePx = RULER_EDGE_HIT_PX): RulerHit => {
  if (!(braceX1 > braceX0)) return 'new';
  if (Math.abs(x - braceX0) <= edgePx) return 'brace-l';
  if (Math.abs(x - braceX1) <= edgePx) return 'brace-r';
  if (x > braceX0 && x < braceX1) return 'brace-mid';
  return 'new';
};

/**
 * Label text for a ruler division line (pure): 'bar' → bar number ('5'),
 * 'beat' → bars·beats ('5.3'), 'quarter' → bars·beats·sixteenth ('5.3.2').
 * Negative samples clamp to 0 (the ruler never labels left of 1.1.1).
 */
export const rulerTickLabel = (sample: number, tempo: number, unit: RulerUnit): string => {
  const totalBeats = Math.max(0, sample) / samplesPerBeat(tempo);
  const bar = Math.floor(totalBeats / BEATS_PER_BAR) + 1;
  if (unit === 'bar') return `${bar}`;
  const beatInBar = Math.floor(totalBeats % BEATS_PER_BAR) + 1;
  if (unit === 'beat') return `${bar}.${beatInBar}`;
  const sub = Math.floor((totalBeats * 4) % 4) + 1;
  return `${bar}.${beatInBar}.${sub}`;
};

/** Secondary time label m:ss (floor — a label names the step it sits on). */
export const formatSecLabel = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
// ----- end time ruler (constants) -----


// ----- timeline grid -----
/**
 * Lane index for a timeline Y coordinate — THE one clamp helper for drop
 * targeting (Studio's dropTargetAt is its only consumer). RULER-AWARE
 * (W2b): y is canvas-relative, so the ruler strip is subtracted first —
 * y inside the ruler clamps to lane 0 (synthetic drops fire at 0,0).
 * Real lanes resolve 0..count-1; empty space BELOW the last lane resolves
 * to the VIRTUAL new-track lane (count), so a drop there creates a track
 * and lands the clip in one gesture (Ableton/FL/Reaper pattern). A full
 * project (count == MAX_TRACKS) has no virtual lane; negative or
 * oversized y clamps into range.
 */
export const dropLaneAt = (y: number, trackCount: number): number =>
  Math.max(0, Math.min(Math.floor((y - RULER_H) / TRACK_HEIGHT), trackCount < MAX_TRACKS ? trackCount : trackCount - 1));

/**
 * Drop-target resolution for a REQUESTED lane against the live track
 * count: in-range lanes land as-is; the virtual lane (requested ===
 * count) signals CREATE — the caller appends the track and the clip
 * lands at `idx` on the NEW array; an out-of-range request degrades to
 * the last existing track. Pure: Studio runs it INSIDE the project
 * updater against the fresh track count, so create + land is one atomic
 * 'import' history step (no stale-ref race between track and clip).
 */
export const resolveDropLane = (
  requested: number,
  trackCount: number,
): { create: boolean; idx: number } => {
  const req = Math.max(0, Math.min(Math.round(requested), MAX_TRACKS - 1));
  if (req < trackCount) return { create: false, idx: req };
  if (req === trackCount) return { create: true, idx: req };
  return { create: false, idx: Math.max(0, trackCount - 1) };
};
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

// ----- midi clip ----- (v0.3-M1)
/** Read-only MIDI clip preview colors: violet family — clearly distinct from
 * the teal audio clips (BandLab renders MIDI violet too). Notes as small
 * rectangles at their pitch lane inside the clip body; NO editing affordances
 * in M1 (no drag/trim/fade/select — the pointer path never hits these). */
const MIDI_BODY_FILL = '#241c3c';
const MIDI_BODY_BORDER = '#7c6bd4';
const MIDI_TITLE_TEXT = '#b9a8f2';
const MIDI_NOTE_FILL = '#a78bfa';
// ----- trim/hidpi (founder) -----
/** Trim edge affordances: the rest strip inflates on hover/drag; the HIT
 * strip is always generous so the edge grabs first (7 px was too fine a
 * target — founder: "hard to work with, not intuitive"). */
const EDGE_REST_W = 9;
const EDGE_HOVER_W = 16;
const EDGE_HIT_W = 14;
/** Fade handle: drawn half-size, hit radius, hover halo radius (px). */
const HANDLE_R = 5;
const HANDLE_HIT = 10;
const HANDLE_HALO_R = 9;
// ----- end trim/hidpi (founder) -----

export interface TimelineCallbacks {
  onSeek(sample: number): void;
  onMoveClip(trackIndex: number, clipId: string, newStart: number, newTrackIndex: number): void;
  /** Trim drag: absolute window offsets (already snapped + clamped). */
  onTrimClip(trackIndex: number, clipId: string, trimStart: number, trimEnd: number): void;
  /** Fade drag: ms values (already clamped to 0–5000). */
  onFadeClip(trackIndex: number, clipId: string, fadeInMs: number, fadeOutMs: number): void;
  onSelect(clipId: string | null): void;
  onLoopRegion(start: number, end: number): void;
  // ----- record ux 2 -----: comping sub-lane rows — click promotes the
  // whole take (v1 switch), the row's × zone deletes it from the pool.
  onPromoteTake(trackIndex: number, takeId: string): void;
  onDeleteTake(trackIndex: number, takeId: string): void;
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

// ----- time ruler -----
/**
 * Ruler gesture state (W2b). `intent` is the hit zone at pointerdown;
 * `brace` flips non-null once the drag crosses RULER_DRAG_PX and names the
 * live brace operation ('brace-new' anchors at the down point — bare-ruler
 * drags keep SCRUBBING the playhead the whole time; move/resize run on the
 * committed brace and never scrub). A gesture released with brace === null
 * was a click (the down seek already placed the playhead).
 */
interface RulerGesture {
  intent: RulerHit;
  brace: 'brace-new' | 'brace-move' | 'brace-l' | 'brace-r' | null;
  downX: number;
  /** Raw (unsnapped) sample at pointerdown. */
  downSample: number;
  /** brace-move: committed region length (samples). */
  grabLen: number;
  /** brace-move: downSample - loop.start, so the region follows the cursor. */
  grabOff: number;
  /** brace-new anchor (snapped at down). */
  anchor: number;
}

// ----- recording-aware UI -----
/**
 * The in-flight recording take (recording-aware UI). Studio pushes one
 * each animation frame via the EXISTING position-sampler loop (no second
 * rAF); draw() paints it after the clips so it sits above any takes it
 * will stack over, and the playhead stays on top.
 *
 * `start` comes from takeStartSample() — the exact position where
 * landRecording will place the clip — and `length` is takeLandedLength()
 * of the live capture totals, so the drawn region hands off pixel-exact
 * to the landed take. `peaks` is the incremental min/max envelope over
 * ALL captured audio; `peakOffset` buckets skip the count-in audio that
 * the landing will cut (`floor(trim / bucketSamples)`).
 */
export interface LiveTake {
  /** Lane index of the armed (recording) track. */
  track: number;
  /** Anchor sample — identical to the landed clip's start. */
  start: number;
  /** Landed (post-count-in) samples captured so far; 0 during count-in. */
  length: number;
  /** True while the take is still inside its count-in bar. */
  countIn: boolean;
  /** Min/max envelope over all captured samples, or null when none yet. */
  peaks: Float32Array | null;
  /** Samples per peak bucket. */
  bucketSamples: number;
  /** Buckets to skip at the head (the count-in audio the landing cuts). */
  peakOffset: number;
}

/** Record-red family for the live take (the ONLY record signal). */
const REC_RED = '#e5484d';
const REC_RED_FILL = 'rgba(229, 72, 77, 0.30)';
const REC_RED_TINT = 'rgba(229, 72, 77, 0.06)';
const REC_RED_LINE = 'rgba(229, 72, 77, 0.55)';
const REC_RED_WAVE = 'rgba(255, 158, 155, 0.85)';
/** Lane dim over non-armed tracks while recording (≈0.75 opacity look). */
const REC_DIM = 'rgba(0, 0, 0, 0.25)';
// ----- record ux 1 ----- armed (record-enabled) lane accent, subtly WEAKER
// than the live-take tint so "armed" and "capturing" stay distinguishable.
const ARMED_TINT = 'rgba(229, 72, 77, 0.045)';
const ARMED_LINE = 'rgba(229, 72, 77, 0.40)';
// ----- end recording-aware UI (constants) -----

// ----- record ux 2 -----
/**
 * Comping sub-lane zone geometry (W3b take-lane clarity). The zone sits at
 * the BOTTOM of the owning track's lane — clearly separated from clip
 * drawing by construction: clips compress upward, the zone never overlaps
 * them, and the LANE ITSELF NEVER GROWS (height-lock — TRACK_HEIGHT stays
 * the one lane unit for every consumer). Rows compress as the pool grows:
 * TAKE_LANE_ROW_H each up to TAKE_LANE_MAX_H total, then the row height
 * divides the locked zone (Windows font metrics overflow where headless
 * Linux fits — the CONTENT compresses: smaller type, truncated names,
 * hairline rows; the geometry stays put).
 */
export const TAKE_LANE_ROW_H = 18;
export const TAKE_LANE_MAX_H = 48;
/** Zone height for a pool of `takeCount` takes (0 = no zone). */
export const takeLaneZoneH = (takeCount: number): number =>
  takeCount <= 0 ? 0 : Math.min(TAKE_LANE_MAX_H, takeCount * TAKE_LANE_ROW_H);
/** Row height inside the zone (compresses with pool size). */
export const takeLaneRowH = (takeCount: number): number =>
  takeCount <= 0 ? 0 : Math.min(TAKE_LANE_ROW_H, takeLaneZoneH(takeCount) / takeCount);
/** Zone rect in canvas coords for lane `laneIndex`, or null when closed/empty. */
export const takeLaneZoneRect = (
  laneIndex: number,
  takeCount: number,
): { y: number; h: number } | null => {
  const h = takeLaneZoneH(takeCount);
  if (h <= 0) return null;
  return { y: RULER_H + laneIndex * TRACK_HEIGHT + TRACK_HEIGHT - 6 - h, h };
};
/** Width of the per-row × delete zone, anchored at the take's region start. */
export const takeLaneDeleteW = 18;
/**
 * Hit test for the comping zone (pure). `startsX[i]` is the canvas x of
 * take i's region start (its × anchor). Anywhere on a row = promote
 * (whole-take switch, v1 comping); the delete zone is the first
 * takeLaneDeleteW px from the take's region start. Outside the zone → null.
 */
export const takeLaneHitAt = (
  x: number,
  y: number,
  laneIndex: number,
  takeCount: number,
  startsX: number[],
): { index: number; kind: 'promote' | 'delete' } | null => {
  const zone = takeLaneZoneRect(laneIndex, takeCount);
  if (!zone) return null;
  if (x < 0 || y < zone.y || y >= zone.y + zone.h) return null;
  const rowH = takeLaneRowH(takeCount);
  const index = Math.min(takeCount - 1, Math.max(0, Math.floor((y - zone.y) / rowH)));
  const sx = startsX[index] ?? Number.NEGATIVE_INFINITY;
  return { index, kind: x >= sx && x < sx + takeLaneDeleteW ? 'delete' : 'promote' };
};
// ----- end record ux 2 -----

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
  // ----- time ruler -----
  /** Active ruler gesture (null when the pointer is not on a ruler drag). */
  private ruler: RulerGesture | null = null;
  // ----- recording-aware UI (state fields; sibling cards: do not merge here) -----
  /** The in-flight recording take (null when no take is capturing). */
  private live: LiveTake | null = null;
  // ----- record ux 2 -----
  /** Track whose comping sub-lane zone is open (null = none). Mirrored
   * from Studio's takesOpenIdx so the badge stays the show/hide affordance. */
  private takesOpen: number | null = null;
  /** Lane under the pointer (hover keeps a non-armed lane at full opacity). */
  private hoverLane: number | null = null;
  // ----- trim/hidpi (founder) -----
  /** Hovered trim/fade zone of the selected clip (affordance inflation +
   * per-zone cursor). Null over plain body/canvas. */
  private hoverKind: DragState['kind'] | null = null;
  // ----- end trim/hidpi (founder) -----
  /** Scratch min/max aggregates for the live waveform outline (per column). */
  private liveColMin = new Float32Array(0);
  private liveColMax = new Float32Array(0);
  private pxPerSec = 100;
  private raf = 0;
  /** Extra tail so the last clip never abuts the right edge. */
  private tailSecs = 2;
  // ----- timeline grid -----
  /** Visible arrange-area box (the wrap's viewport). The canvas never
   * renders smaller than this, so the grid fills the whole canvas area —
   * an empty project boots full-width full-height, and adding the first
   * track keeps the transform (no re-layout jump). */
  private viewportW = 0;
  private viewportH = 0;
  /** Watches the wrap's viewport box: grid fills the visible area, so a
   * wrap resize (window, splitter) must re-fit the canvas. */
  private ro: ResizeObserver | null = null;
  /** Cached lanes+grid background layer (repainted on size/tempo/track change). */
  private bg: HTMLCanvasElement | null = null;
  private bgKey = '';
  // ----- hidpi (founder) -----
  /** CSS size the buffer maps to EXACTLY (device-exact element box — the
   * compositor never rescales the whole canvas, the pre-fix source of
   * uniform softness at 1.25/1.5 display scaling). */
  private cssW = 0;
  private cssH = 0;
  /** dpr the buffer + every cache layer were built for; the per-frame draw
   * check re-rasterizes everything when it changes (monitor move / zoom). */
  private lastDpr = 0;
  // ----- end hidpi (founder) -----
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
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    const wrap = this.canvas.parentElement;
    if (wrap && typeof ResizeObserver === 'function') {
      this.ro = new ResizeObserver(() => this.resize());
      this.ro.observe(wrap);
    }
    this.scheduleFrame();
  }

  dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.ro?.disconnect();
    this.ro = null;
    cancelAnimationFrame(this.raf);
  }

  // ----- recording-aware UI (methods; sibling cards: do not merge here) -----

  /**
   * Feed the in-flight take (called once per frame from Studio's EXISTING
   * position sampler — no new loop). Pass null when no take is capturing.
   */
  setLiveTake(live: LiveTake | null): void {
    this.live = live;
  }

  /** Plain-number snapshot for the headless probe handle (__oj.liveTake). */
  liveTakeInfo(): { track: number; start: number; length: number; countIn: boolean } | null {
    if (!this.live) return null;
    return {
      track: this.live.track,
      start: this.live.start,
      length: this.live.length,
      countIn: this.live.countIn,
    };
  }

  // ----- record ux 2 -----
  /**
   * Open/close the comping sub-lane zone for one track (null = none).
   * Studio mirrors its takesOpenIdx here on every render — the badge stays
   * the single show/hide affordance (research doc: Show/Hide take lanes).
   */
  setTakesOpen(trackIndex: number | null): void {
    this.takesOpen = trackIndex;
  }

  /** Zone height of an open comping lane (0 when closed or empty pool). */
  private takeZoneHFor(trackIndex: number): number {
    return this.takesOpen === trackIndex ? takeLaneZoneH(this.tracks[trackIndex]?.takes.length ?? 0) : 0;
  }

  /** Read-only geometry snapshot for the headless probe (__oj.takeLane). */
  takeLaneInfo(): {
    lane: number;
    zoneY: number;
    zoneH: number;
    rowH: number;
    rows: { name: string; active: boolean; y: number; deleteX: number }[];
  } | null {
    if (this.takesOpen === null) return null;
    const track = this.tracks[this.takesOpen];
    if (!track || track.takes.length === 0) return null;
    const zone = takeLaneZoneRect(this.takesOpen, track.takes.length);
    if (!zone) return null;
    const rowH = takeLaneRowH(track.takes.length);
    const activeId = track.clips.find((c) => track.takes.some((k) => k.id === c.id))?.id ?? null;
    return {
      lane: this.takesOpen,
      zoneY: zone.y,
      zoneH: zone.h,
      rowH,
      rows: track.takes.map((k, i) => ({
        name: k.name,
        active: k.id === activeId,
        y: zone.y + i * rowH,
        deleteX: this.sampleToX(k.start),
      })),
    };
  }

  /** Read-only hit snapshot for headless probes: what the pointer pipeline
   * sees at canvas-local (x, y) — sample, lane, and the hit clip id. */
  hitInfo(x: number, y: number): { x: number; y: number; sample: number; track: number; clipId: string | null; tracks: number; clipsInTrack: number } {
    const trackIndex = y < RULER_H ? -1 : Math.floor((y - RULER_H) / TRACK_HEIGHT);
    const sample = this.xToSample(x);
    const inRange = trackIndex >= 0 && trackIndex < this.tracks.length;
    const clip = inRange
      ? this.tracks[trackIndex].clips.find((c) => sample >= c.start && sample < clipEnd(c)) ?? null
      : null;
    return {
      x,
      y,
      sample,
      track: trackIndex,
      clipId: clip?.id ?? null,
      tracks: this.tracks.length,
      clipsInTrack: inRange ? this.tracks[trackIndex].clips.length : -1,
    };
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
    // ----- recording-aware UI: the growing live region is content. When a
    // take is live the width quantizes to 2-second steps so the canvas
    // buffer and the cached lane/grid layer do not repaint every frame —
    // only every ~2 s of captured audio. With no live take this method is
    // byte-for-byte the pre-recUI formula. -----
    if (this.live && this.live.length > 0) end = Math.max(end, this.live.start + this.live.length);
    const px = Math.ceil((end / SAMPLE_RATE + this.tailSecs) * this.pxPerSec);
    // ----- timeline grid -----: never narrower than the visible arrange
    // area — the grid spans the whole canvas width at every zoom.
    if (!this.live || this.live.length <= 0) return Math.max(px, this.viewportW);
    const step = Math.max(1, Math.ceil(this.pxPerSec * 2));
    return Math.max(Math.ceil(px / step) * step, this.viewportW);
  }

  // ----- hidpi (founder) -----
  private resize(): void {
    // ----- timeline grid -----: the grid fills the WHOLE visible arrange
    // area — never narrower or shorter than the wrap's viewport. An empty
    // project boots full-width full-height; adding the first track keeps
    // the same transform (same pxPerSec, same bar spacing), so there is
    // no re-layout jump — only a lane surface appearing in the top slot.
    const wrap = this.canvas.parentElement;
    this.viewportW = wrap ? wrap.clientWidth : 0;
    this.viewportH = wrap ? wrap.clientHeight : 0;
    const w = Math.max(600, this.contentWidth());
    // ----- time ruler -----: the ruler strip rides on top of the lane
    // area, so every height below gains RULER_H. The W2a invariants hold:
    // the canvas never renders smaller than the wrap's viewport (empty
    // project boots full-width full-height) and adding the first track
    // keeps the transform (no re-layout jump — the ruler + lanes surface
    // into space the grid already occupied).
    const h = Math.max(RULER_H + TRACK_HEIGHT, RULER_H + this.tracks.length * TRACK_HEIGHT, this.viewportH);
    const dpr = window.devicePixelRatio || 1;
    // Device-exact buffer: the backing store maps 1:1 onto the element's
    // device box (fractional CSS size). ceil(w*dpr) left the buffer up to 1
    // device px larger than the displayed box, so the compositor rescaled
    // the WHOLE canvas on every frame at 1.25/1.5 — uniform softness.
    const bw = Math.max(1, Math.round(w * dpr));
    const bh = Math.max(1, Math.round(h * dpr));
    this.canvas.width = bw;
    this.canvas.height = bh;
    this.cssW = bw / dpr;
    this.cssH = bh / dpr;
    this.canvas.style.width = `${this.cssW}px`;
    this.canvas.style.height = `${this.cssH}px`;
    // Align the element's device-box origin. At fractional dpr the canvas
    // can sit at a fractional device position (e.g. CSS x=230 at 1.25 ->
    // device 287.5): the buffer is then composited with a bilinear smear
    // even though it is device-exact. A <0.5 CSS px margin nudge puts the
    // element on the device grid, so on-screen pixels map 1:1 to it.
    this.canvas.style.marginLeft = '0px';
    this.canvas.style.marginTop = '0px';
    const rect = this.canvas.getBoundingClientRect();
    const ox = rect.left * dpr - Math.round(rect.left * dpr);
    const oy = rect.top * dpr - Math.round(rect.top * dpr);
    this.canvas.style.marginLeft = `${-ox / dpr}px`;
    this.canvas.style.marginTop = `${-oy / dpr}px`;
    this.lastDpr = dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** Snap a CSS coordinate onto the device-pixel grid (crisp verticals). */
  private snapPx(v: number): number {
    return Math.round(v * this.lastDpr) / this.lastDpr;
  }
  // ----- end hidpi (founder) -----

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
    // ----- hidpi (founder): dpr can change with NO app event (monitor
    // move, browser zoom). The per-frame check re-rasterizes the buffer,
    // the cached bg layer (key carries dpr) and — via the cache key —
    // every clip bitmap at the new dpr. -----
    const dprNow = window.devicePixelRatio || 1;
    if (dprNow !== this.lastDpr) this.resize();
    // ----- recording-aware UI: grow the (quantized) canvas when the live
    // capture outgrew the current width. resize() itself is untouched. -----
    if (this.live && this.live.length > 0) {
      const needW = Math.ceil(
        ((this.live.start + this.live.length) / SAMPLE_RATE) * this.pxPerSec,
      );
      if (needW > this.cssW) this.resize();
    }
    const w = this.cssW;
    const h = this.cssH;

    // Canvas background (dark canvas per spec UI tokens). Opaque and covers
    // the full canvas, so no clearRect pass is needed.
    ctx.fillStyle = '#121212';
    ctx.fillRect(0, 0, w, h);

    // ----- time ruler -----: Loop region — a lane shift drag or a ruler
    // brace drag previews live and commits on release. The tint band runs
    // BELOW the ruler strip (the strip itself shows the yellow brace).
    const preview = this.loopPreview;
    const committed = this.loop.end > this.loop.start ? this.loop : null;
    const region = preview ?? (this.loop.enabled && committed ? committed : null);
    const braceRegion = preview ?? committed;
    if (region) {
      const x0 = this.snapPx(this.sampleToX(region.start));
      const x1 = this.snapPx(this.sampleToX(region.end));
      ctx.fillStyle = 'rgba(20, 184, 166, 0.10)';
      ctx.fillRect(x0, RULER_H, x1 - x0, h - RULER_H);
      ctx.strokeStyle = 'rgba(20, 184, 166, 0.45)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x0 - 0.5, RULER_H + 0.5, x1 - x0 + 1, h - RULER_H - 1);
    }

    // Per-track lanes + beat grid: cached to an offscreen layer and blitted,
    // repainted only when canvas size / tempo / track count changes. The old
    // path re-stroked every grid line of every lane on every frame (thousands
    // of stroke calls). Paint order is preserved — the opaque lane fills still
    // cover the loop region exactly as before, so output is identical.
    const dpr = window.devicePixelRatio || 1;
    // ----- time ruler -----: bgKey carries pxPerSec — zoom changes the
    // ruler density and the grid spacing even when the canvas width stays
    // at the viewport floor (empty project), so the cached layer must
    // repaint on zoom, not only on size/tempo/track change.
    const bgKey = `${w}x${h}|${this.tempo}|${this.tracks.length}|${this.pxPerSec}|${dpr}`;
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

    // ----- time ruler -----: the yellow loop brace on the strip, per-frame
    // (it follows drags live; the cached strip under it never changes).
    if (braceRegion && braceRegion.end > braceRegion.start) this.drawLoopBrace(braceRegion);

    // Clips on top of the cached background.
    this.tracks.forEach((track, i) => {
      for (const clip of track.clips) {
        this.drawClip(clip, i, this.selectedClipId === clip.id);
      }
      // ----- midi clip ----- (v0.3-M1) read-only MIDI preview — drawn after
      // the audio pass; no pointer interactions touch it (hit-testing reads
      // `clips` only), so a MIDI clip can never break editing.
      for (const mClip of track.midiClips ?? []) {
        this.drawMidiClip(mClip, i);
      }
    });

    // ----- recording-aware UI: dim every lane that is neither the armed
    // (live) lane, hovered, nor the selected clip's lane; tint the armed
    // lane; draw the growing live take region above any takes it will
    // stack over. Runs AFTER the clip pass (so a sibling's trim visuals
    // painted with the clip stay under the dim, correctly), BEFORE the
    // playhead. -----
    if (this.live) this.drawRecordingState(w, h);
    // ----- record ux 1 ----- armed-lane accent: EVERY armed lane carries a
    // subtle record-red tint (not only the live one), so the record-enable
    // state reads on the timeline before the transport rolls. While
    // capturing, the live lane is skipped (drawRecordingState already paints
    // it brighter); other armed lanes get this accent OVER the dim, keeping
    // correct "these will capture too" hierarchy.
    this.drawArmedLanes(w);

    // ----- record ux 2 -----: comping sub-lane zone of the open lane —
    // drawn after the recording state so the rows stay crisp above the
    // armed-lane tint, before the playhead (which stays on top of all).
    this.drawTakeLanes(w);

    // Playhead. Snapped to the device grid: the only full-height line on
    // the timeline, crisp at any dpr.
    const px = this.snapPx(this.sampleToX(this.position));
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
    // ----- hidpi (founder): align fills/strokes to the layer's device grid
    // so lane surfaces, dividers and beat lines stay crisp at 1.25/1.5. -----
    const sc = ctx.getTransform().a || 1;
    const fillY = (v: number) => Math.round(v * sc) / sc;
    const lineY = (v: number) => (Math.round(v * sc) + 0.5) / sc;
    const lineX = (v: number) => (Math.round(v * sc) + 0.5) / sc;
    // ----- time ruler -----: the strip paints into the SAME cached layer
    // (it depends only on tempo/zoom/width/dpr — all in bgKey).
    this.paintRuler(ctx, w, sc);
    this.tracks.forEach((_track, i) => {
      const y = RULER_H + i * TRACK_HEIGHT;
      // Lane surface + divider.
      ctx.fillStyle = '#1e1e1e';
      ctx.fillRect(0, fillY(y + 1), w, TRACK_HEIGHT - 2);
      ctx.strokeStyle = '#2a2a2a';
      ctx.beginPath();
      ctx.moveTo(0, lineY(y + TRACK_HEIGHT));
      ctx.lineTo(w, lineY(y + TRACK_HEIGHT));
      ctx.stroke();

      // Beat grid lines (lighter for bar lines).
      const beat = samplesPerBeat(this.tempo);
      const startBeat = Math.floor(this.xToSample(0) / beat);
      const endSample = this.xToSample(w);
      for (let b = startBeat; b * beat <= endSample; b++) {
        const x = lineX(this.sampleToX(b * beat) + HEADER_WIDTH);
        ctx.strokeStyle = b % BEATS_PER_BAR === 0 ? '#333333' : '#262626';
        ctx.beginPath();
        ctx.moveTo(x, y + 2);
        ctx.lineTo(x, y + TRACK_HEIGHT - 2);
        ctx.stroke();
      }
    });

    // ----- timeline grid -----: the region BELOW the last lane — most of
    // the canvas on an empty project — carries the same zoom-adaptive
    // bar/beat grid. The canvas area below the ruler is never blank: empty
    // space stays a visible, live drop target (the virtual new-track lane).
    // The canvas background (#121212) is already painted underneath — only
    // the lines go here.
    const lanesTop = RULER_H + this.tracks.length * TRACK_HEIGHT;
    if (this.cssH > lanesTop) {
      const beat = samplesPerBeat(this.tempo);
      const startBeat = Math.floor(this.xToSample(0) / beat);
      const endSample = this.xToSample(w);
      for (let b = startBeat; b * beat <= endSample; b++) {
        const x = lineX(this.sampleToX(b * beat) + HEADER_WIDTH);
        ctx.strokeStyle = b % BEATS_PER_BAR === 0 ? '#333333' : '#262626';
        ctx.beginPath();
        ctx.moveTo(x, fillY(lanesTop + 2));
        ctx.lineTo(x, lineY(this.cssH - 2));
        ctx.stroke();
      }
    }
  }

  // ----- time ruler -----
  /**
   * The top time-ruler strip, painted into the cached background layer.
   * PRIMARY bars·beats labels via pickRulerDivision (bar → beat → quarter
   * as zoom deepens) with one-level-finer unlabeled ticks; SECONDARY m:ss
   * labels smaller + dimmer along the top (BandLab pattern — secondary time
   * always visible). All x positions go through sampleToX — the one
   * transform, never duplicated.
   */
  private paintRuler(ctx: CanvasRenderingContext2D, w: number, sc: number): void {
    const fillY = (v: number) => Math.round(v * sc) / sc;
    const lineY = (v: number) => (Math.round(v * sc) + 0.5) / sc;
    const lineX = (v: number) => (Math.round(v * sc) + 0.5) / sc;
    // Strip surface + bottom border (distinct tone from the lanes below).
    ctx.fillStyle = '#181818';
    ctx.fillRect(0, 0, w, fillY(RULER_H));
    ctx.strokeStyle = '#2a2a2a';
    ctx.beginPath();
    ctx.moveTo(0, lineY(RULER_H));
    ctx.lineTo(w, lineY(RULER_H));
    ctx.stroke();

    const div = pickRulerDivision(this.pxPerSec, this.tempo);
    const labelPx = (beats: number): number =>
      (beats * samplesPerBeat(this.tempo) / SAMPLE_RATE) * this.pxPerSec;

    // SECONDARY min:sec labels — smaller, dimmer, along the top of the
    // strip, at their own wall-clock density. x reuses the one transform:
    // second s sits at sampleToX(s * SAMPLE_RATE) = s * pxPerSec.
    const secStep = pickSecondaryStepSec(this.pxPerSec);
    ctx.font = '9px system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    for (let s = 0; ; s += secStep) {
      const x = this.sampleToX(s * SAMPLE_RATE);
      if (x > w - 1) break;
      const lx = fillXPad(x);
      if (lx + 30 < w) {
        ctx.fillStyle = '#6f6f6f';
        ctx.fillText(formatSecLabel(s), lx, 11);
        ctx.fillStyle = '#333333';
        ctx.fillRect(lineX(x), fillY(1), 1, fillY(3));
      }
      if (s > 3600 * 6) break; // paranoia bound (6 h of labels)
    }

    // PRIMARY labeled divisions: full-height lines + bars·beats labels.
    const unitPx = labelPx(div.labelBeats);
    const first = Math.max(0, Math.floor(this.xToSample(0) / (div.labelBeats * samplesPerBeat(this.tempo))));
    for (let k = first; ; k++) {
      const sample = k * div.labelBeats * samplesPerBeat(this.tempo);
      const x = lineX(this.sampleToX(sample));
      if (this.sampleToX(sample) > w - 1) break;
      ctx.strokeStyle = '#3d3d3d';
      ctx.beginPath();
      ctx.moveTo(x, fillY(0));
      ctx.lineTo(x, lineY(RULER_H));
      ctx.stroke();
      const text = rulerTickLabel(sample, this.tempo, div.label);
      ctx.font = div.label === 'bar' ? '600 10px system-ui, sans-serif' : '10px system-ui, sans-serif';
      ctx.fillStyle = div.label === 'bar' ? '#d4d4d4' : '#a8a8a8';
      const tx = fillXPad(this.sampleToX(sample));
      if (tx + ctx.measureText(text).width < w - 2) ctx.fillText(text, tx, RULER_H - 9);
      if (unitPx <= 0 || k > first + 4096) break; // paranoia bound
    }

    // Sub ticks: one level finer than the labels (unlabeled, bottom-anchored).
    if (div.tickBeats > 0) {
      const tickLen = 5;
      const firstTick = Math.max(0, Math.floor(this.xToSample(0) / (div.tickBeats * samplesPerBeat(this.tempo))));
      for (let k = firstTick; ; k++) {
        const sample = k * div.tickBeats * samplesPerBeat(this.tempo);
        const px = this.sampleToX(sample);
        if (px > w - 1) break;
        // Skip positions that coincide with a labeled division line.
        if ((k * div.tickBeats) % div.labelBeats !== 0) {
          ctx.strokeStyle = '#4a4a4a';
          ctx.beginPath();
          ctx.moveTo(lineX(px), lineY(RULER_H - 1));
          ctx.lineTo(lineX(px), lineY(RULER_H - 1 - tickLen));
          ctx.stroke();
        }
        if (k > firstTick + 8192) break; // paranoia bound
      }
    }

    /** Left pad so a label at x=0 is not clipped against the strip edge. */
    function fillXPad(x: number): number {
      return Math.round(x * sc) / sc + 4;
    }
  }

  /**
   * The loop brace on the ruler strip (research-doc yellow accent, W2b).
   * Drawn per-frame over the cached strip: translucent band, solid end
   * caps (the resize grabs) and grip notches. Brighter when the loop is
   * enabled; dim-but-visible when a region exists while loop is off, so
   * the ruler stays in sync with the loop checkbox state.
   */
  private drawLoopBrace(region: { start: number; end: number }): void {
    const { ctx } = this;
    const x0 = this.snapPx(this.sampleToX(region.start));
    const x1 = this.snapPx(this.sampleToX(region.end));
    if (x1 - x0 < 2) return;
    const hot = this.loop.enabled;
    const bandAlpha = hot ? 0.30 : 0.14;
    const capColor = hot ? '#eab308' : '#8a7420';
    ctx.fillStyle = `rgba(250, 204, 21, ${bandAlpha})`;
    ctx.fillRect(x0, 0, x1 - x0, this.snapPx(RULER_H));
    ctx.fillStyle = capColor;
    ctx.fillRect(x0, 0, 2, this.snapPx(RULER_H));
    ctx.fillRect(x1 - 2, 0, 2, this.snapPx(RULER_H));
    // Grip notches: two hairlines inside each cap — the drag affordance.
    ctx.strokeStyle = hot ? 'rgba(253, 230, 138, 0.9)' : 'rgba(202, 178, 90, 0.6)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const gx of [x0 + 5, x0 + 8, x1 - 8, x1 - 5]) {
      ctx.moveTo(gx + 0.5, 8);
      ctx.lineTo(gx + 0.5, RULER_H - 8);
    }
    ctx.stroke();
  }

  /** Read-only ruler snapshot for the headless probe hook (__oj.ruler). */
  rulerInfo(): {
    rulerH: number;
    pxPerSec: number;
    label: RulerUnit;
    labelBeats: number;
    tickBeats: number;
    secStep: number;
  } {
    const div = pickRulerDivision(this.pxPerSec, this.tempo);
    return {
      rulerH: RULER_H,
      pxPerSec: this.pxPerSec,
      label: div.label,
      labelBeats: div.labelBeats,
      tickBeats: div.tickBeats,
      secStep: pickSecondaryStepSec(this.pxPerSec),
    };
  }
  // ----- end time ruler (paint + probe) -----

  // ----- recording-aware UI (paint; sibling cards: do not merge here) -----

  // ----- record ux 1 -----
  /**
   * Armed-lane accent (record-enable affordance, research doc §3): a subtle
   * record-red tint + top hairline per ARMED lane. Runs per-frame (armed
   * flags arrive with every update() — no bg-cache key change, matching the
   * per-frame loop-region band pattern). Cheap: one fillRect per armed lane.
   */
  private drawArmedLanes(w: number): void {
    const { ctx } = this;
    for (let i = 0; i < this.tracks.length; i++) {
      if (!this.tracks[i].armed) continue;
      if (this.live && this.live.track === i) continue; // live lane is brighter already
      const laneY = RULER_H + i * TRACK_HEIGHT;
      const laneH = Math.min(TRACK_HEIGHT, Math.max(0, this.cssH - laneY));
      ctx.fillStyle = ARMED_TINT;
      ctx.fillRect(0, laneY, w, laneH);
      ctx.fillStyle = ARMED_LINE;
      ctx.fillRect(0, laneY, w, 1);
    }
  }

  /**
   * Recording-aware UI (v0.2): the dim, the armed lane tint and the
   * growing live take region. Drawn AFTER the clips (the region will
   * stack over existing takes) and BEFORE the playhead. Record-red is
   * the only record signal on the timeline.
   */
  private drawRecordingState(w: number, h: number): void {
    const { ctx } = this;
    const live = this.live as LiveTake;
    const selLane = this.selectedClipId ? (this.findClip(this.selectedClipId)?.trackIndex ?? null) : null;
    for (let i = 0; i < this.tracks.length; i++) {
      // Hover and selection restore full visibility on non-armed lanes.
      if (i === live.track || i === this.hoverLane || i === selLane) continue;
      ctx.fillStyle = REC_DIM;
      ctx.fillRect(0, RULER_H + i * TRACK_HEIGHT, w, TRACK_HEIGHT);
    }
    // ----- time ruler -----: lane surfaces sit below the ruler strip.
    const laneY = RULER_H + live.track * TRACK_HEIGHT;
    ctx.fillStyle = REC_RED_TINT;
    ctx.fillRect(0, laneY, w, Math.min(TRACK_HEIGHT, h - laneY));
    ctx.fillStyle = REC_RED_LINE;
    ctx.fillRect(0, laneY, w, 1);

    const top = laneY + 6;
    // ----- record ux 2 -----: the live region respects an open comping
    // zone (draws in the compressed body, never over the sub-lane rows).
    const bodyH = TRACK_HEIGHT - 12 - this.takeZoneHFor(live.track);
    const x0 = this.sampleToX(live.start);
    if (live.length <= 0) {
      // Count-in: nothing has landed yet — the anchor tick marks where the
      // take WILL land (takeStartSample, the same computation the landing
      // uses), so "where" is visible from the first count-in click.
      ctx.fillStyle = REC_RED;
      ctx.fillRect(x0, top, 2, bodyH);
      return;
    }
    const x1 = this.sampleToX(live.start + live.length);
    ctx.fillStyle = REC_RED_FILL;
    ctx.fillRect(x0, top, x1 - x0, bodyH);
    // ----- take landing ----- Live waveform outline from the in-flight
    // recorder chunks (per-chunk min/max peaks are cheap — one pass per
    // 4096-frame chunk on arrival). x0 rides along: the wave MUST anchor at
    // the region start (takeStartSample — the SAME anchor the landed clip
    // carries), never at the canvas origin.
    if (live.peaks && live.bucketSamples > 0) {
      this.drawLiveWave(live, live.peaks, top, bodyH, x1 - x0, x0);
    }
    // Moving edge at the capture head.
    ctx.fillStyle = REC_RED;
    ctx.fillRect(Math.max(x0, x1 - 2), top, 2, bodyH);
  }

  /** The live region's in-flight waveform: peak buckets aggregated into
   * output-pixel columns (scratch arrays reused — no per-frame allocation).
   * Buckets cover ALL captured audio; `peakOffset` skips the count-in head
   * the landing cuts (up to one bucket of seam remains — decorative).
   * ----- take landing ----- `x0` = sampleToX(live.start) — every column
   * anchors at the region start so the growing wave sits exactly where the
   * landed clip will (count-in bar counts and later record points move the
   * anchor away from the canvas edge; drawing at the origin was the W6d
   * founder bug: the take rendered as if there were no count-in). */
  private drawLiveWave(
    live: LiveTake,
    peaks: Float32Array,
    top: number,
    bodyH: number,
    width: number,
    x0: number,
  ): void {
    const { ctx } = this;
    const midY = top + bodyH / 2;
    const amp = (bodyH - 8) / 2;
    const innerX = 2;
    const innerW = Math.max(2, width - innerX * 2);
    const cols = Math.max(4, Math.floor(innerW / 2));
    if (this.liveColMin.length !== cols) {
      this.liveColMin = new Float32Array(cols);
      this.liveColMax = new Float32Array(cols);
    }
    this.liveColMin.fill(0);
    this.liveColMax.fill(0);
    const bucketCount = Math.min(
      live.peakOffset + Math.ceil(live.length / live.bucketSamples) + 1,
      peaks.length / 2,
    );
    for (let b = live.peakOffset; b < bucketCount; b++) {
      const landed = (b - live.peakOffset) * live.bucketSamples + live.bucketSamples / 2;
      if (landed < 0 || landed > live.length) continue;
      const x = (landed / SAMPLE_RATE) * this.pxPerSec;
      const col = Math.floor(((x - innerX) / innerW) * cols);
      if (col < 0 || col >= cols) continue;
      const min = peaks[b * 2];
      const max = peaks[b * 2 + 1];
      if (min < this.liveColMin[col]) this.liveColMin[col] = min;
      if (max > this.liveColMax[col]) this.liveColMax[col] = max;
    }
    ctx.fillStyle = REC_RED_WAVE;
    for (let col = 0; col < cols; col++) {
      const y0 = midY - this.liveColMax[col] * amp;
      const y1 = midY - this.liveColMin[col] * amp;
      if (y1 - y0 < 0.5) continue; // silent column — keep the fill clean
      // ----- take landing ----- anchor at the region start (x0), not the
      // canvas origin — live draw == finalize placement (takeStartSample).
      const bx = x0 + innerX + ((col + 0.5) / cols) * innerW;
      ctx.fillRect(bx - 0.6, y0, 1.2, Math.max(1, y1 - y0));
    }
  }

  // ----- record ux 2 -----
  /**
   * The open lane's comping sub-lane zone: separated strip at the lane
   * bottom, one row per pooled take — T-label (pool position), take name,
   * length, `· live` tag + teal accent on the ACTIVE take (research doc:
   * active take visually promoted), × at each take's region start for
   * delete. Rows compress with pool size (see the pure helpers); the clip
   * body above compresses by the same zone height, so the two never
   * overlap and the lane never grows.
   */
  private drawTakeLanes(w: number): void {
    if (this.takesOpen === null) return;
    const track = this.tracks[this.takesOpen];
    if (!track || track.takes.length === 0) return;
    const zone = takeLaneZoneRect(this.takesOpen, track.takes.length);
    if (!zone) return;
    const { ctx } = this;
    const rowH = takeLaneRowH(track.takes.length);
    const activeId = track.clips.find((c) => track.takes.some((k) => k.id === c.id))?.id ?? null;
    // Zone surface + top separator — clearly separated from the clip body.
    ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.fillRect(0, zone.y, w, zone.h);
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(0, zone.y, w, 1);
    const compact = rowH < 12;
    const hairline = rowH < 7;
    ctx.textBaseline = 'middle';
    for (let i = 0; i < track.takes.length; i++) {
      const take = track.takes[i];
      const ry = zone.y + i * rowH;
      const isActive = take.id === activeId;
      if (isActive) {
        // Active take promoted: teal wash + solid left accent bar.
        ctx.fillStyle = 'rgba(20, 184, 166, 0.16)';
        ctx.fillRect(0, ry, w, rowH);
        ctx.fillStyle = '#14b8a6';
        ctx.fillRect(0, ry, 3, rowH);
      }
      if (hairline) continue; // content compresses to a hairline row
      const fontSize = compact ? 9 : 11;
      ctx.font = `${fontSize}px system-ui, sans-serif`;
      const midY = ry + rowH / 2 + 0.5;
      ctx.fillStyle = isActive ? '#2dd4bf' : '#8a8a8a';
      ctx.fillText(`T${i + 1}`, 8, midY);
      const textX = 8 + (compact ? 18 : 22);
      // × delete affordance at the take's region start (same anchor the
      // hit test uses, so what you see is exactly what clicks).
      const deleteX = this.sampleToX(take.start);
      const showDelete = deleteX >= textX + 30 && deleteX <= w - takeLaneDeleteW;
      const nameW = (showDelete ? deleteX - 6 : w - 8) - textX - (compact ? 0 : 36);
      let label = take.name;
      if (ctx.measureText(label).width > nameW) {
        while (label.length > 1 && ctx.measureText(`${label}…`).width > nameW) label = label.slice(0, -1);
        label = `${label}…`;
      }
      ctx.fillStyle = isActive ? '#e5e5e5' : '#9a9a9a';
      ctx.fillText(label, textX, midY);
      if (compact) continue;
      ctx.fillStyle = '#777';
      const len = `${(clipLength(take) / SAMPLE_RATE).toFixed(1)}s`;
      const tag = isActive ? ' · live' : '';
      ctx.fillText(`${len}${tag}`, textX + ctx.measureText(label).width + 10, midY);
      if (showDelete) {
        ctx.fillStyle = isActive ? '#d4d4d4' : '#999';
        ctx.fillText('×', deleteX + 4, midY);
      }
    }
  }

  /** Comping-zone hit for pointer handlers (null outside the open zone). */
  private takeHitAt(x: number, y: number): { lane: number; kind: 'promote' | 'delete'; takeId: string } | null {
    if (this.takesOpen === null) return null;
    const track = this.tracks[this.takesOpen];
    if (!track || track.takes.length === 0) return null;
    const startsX = track.takes.map((k) => this.sampleToX(k.start));
    const hit = takeLaneHitAt(x, y, this.takesOpen, track.takes.length, startsX);
    if (!hit) return null;
    return { lane: this.takesOpen, kind: hit.kind, takeId: track.takes[hit.index].id };
  }

  // ----- midi clip ----- (v0.3-M1)
  /**
   * Read-only MIDI clip preview (research doc: BandLab's violet MIDI clip):
   * dark violet body + the clip name in the title strip + each note as a
   * small rectangle at its pitch lane. Pitch lanes stack from the clip's
   * own min..max note range (not the full 0..127 piano) — small clips stay
   * readable. Note ON/OFF pair by channel+pitch (FIFO); an unpaired note-on
   * runs to the clip end (honest for a truncated import). Zero-length clips
   * (no events) skip entirely. NO editing affordances: the pointer path
   * hit-tests `clips` only, so MIDI clips are never draggable/selectable.
   */
  private drawMidiClip(clip: MidiClip, trackIndex: number): void {
    const { ctx } = this;
    if (clip.events.length === 0) return;
    const lenSamples = midiClipLength(clip, this.tempo);
    if (lenSamples <= 0) return;
    const x = this.sampleToX(clip.start);
    const w = Math.max(2, (lenSamples / SAMPLE_RATE) * this.pxPerSec);
    const y = RULER_H + trackIndex * TRACK_HEIGHT + 6;
    const h = Math.max(20, TRACK_HEIGHT - 2 * 6);
    if (x + w < 0 || x > this.cssW) return; // fully offscreen
    const sx = this.snapPx(x);
    const sy = this.snapPx(y);

    // Body + border (no bitmap cache: the note pass culls per note, so the
    // per-frame cost stays bounded even for thousands of events).
    ctx.fillStyle = MIDI_BODY_FILL;
    ctx.fillRect(sx, sy, w, h);
    ctx.strokeStyle = MIDI_BODY_BORDER;
    ctx.lineWidth = 1;
    ctx.strokeRect(sx + 0.5, sy + 0.5, w - 1, h - 1);

    // Title strip (name, like the audio clip's title area).
    ctx.fillStyle = MIDI_TITLE_TEXT;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    const title = clip.name.length > 26 ? `${clip.name.slice(0, 25)}…` : clip.name;
    ctx.fillText(title, sx + 6, sy + CLIP_TITLE_H - 4, Math.max(0, w - 10));

    // Note rectangles at their pitch lanes.
    const range = midiNoteRange(clip.events);
    const top = y + CLIP_TITLE_H;
    const bodyH = h - CLIP_TITLE_H;
    if (!range || bodyH < 6) return;
    const span = range.max - range.min + 1;
    const laneH = bodyH / span;
    // NOTE PIXEL LAW: px per tick at the project tempo — the ONE conversion,
    // mirrors tickToSeconds (tick/480 quarters × (60/tempo) s × pxPerSec).
    // At 120 BPM / 100 px/s a quarter (480 ticks) draws 50 px.
    const pxPerTick = ((60 / this.tempo) / 480) * this.pxPerSec;

    // Pair note-ons with the earliest later note-off on the same
    // channel+pitch (FIFO stacks handle overlaps/repeats).
    interface OpenNote {
      onTick: number;
      pitch: number;
      velocity: number;
      endTick: number;
    }
    const endTick = Math.max(...clip.events.map((e) => e.tick), 1);
    const openBy: number[][] = [];
    const keyOf = (channel: number, pitch: number): number => channel * 128 + pitch;
    const notes: OpenNote[] = [];
    for (const e of clip.events) {
      if (e.kind === 'note_on') {
        const key = keyOf(e.channel, e.byte1);
        (openBy[key] ??= []).push(notes.length);
        notes.push({ onTick: e.tick, pitch: e.byte1, velocity: e.byte2, endTick });
      } else if (e.kind === 'note_off') {
        const key = keyOf(e.channel, e.byte1);
        const open = openBy[key]?.pop();
        if (open !== undefined) notes[open].endTick = e.tick;
      }
    }
    for (const n of notes) {
      const nx = sx + n.onTick * pxPerTick;
      const nw = Math.max(2, (n.endTick - n.onTick) * pxPerTick);
      if (nx + nw < 0 || nx > this.cssW) continue; // cull offscreen notes
      const ny = this.snapPx(top + (range.max - n.pitch) * laneH);
      const nh = Math.max(2, Math.min(laneH - 1, laneH));
      const alpha = 0.45 + 0.55 * Math.min(1, Math.max(0, n.velocity / 127));
      ctx.globalAlpha = alpha;
      ctx.fillStyle = MIDI_NOTE_FILL;
      ctx.fillRect(this.snapPx(nx), ny, nw, nh);
      ctx.globalAlpha = 1;
    }
  }

  /** Body rectangle of a clip in canvas coordinates (the playable window). */
  private clipRect(clip: Clip, trackIndex: number): { x: number; y: number; w: number; h: number } {
    // ----- record ux 2 -----: an open comping zone compresses the clip
    // body upward — sub-lane rows can never overlap clip drawing, and the
    // lane height never grows (height-lock; the content compresses).
    const zoneH = this.takeZoneHFor(trackIndex);
    return {
      x: this.sampleToX(clip.start),
      // ----- time ruler -----: lanes start below the ruler strip.
      y: RULER_H + trackIndex * TRACK_HEIGHT + 6,
      w: Math.max(2, (clipLength(clip) / SAMPLE_RATE) * this.pxPerSec),
      h: Math.max(20, TRACK_HEIGHT - 2 * 6 - zoneH),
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

    // ----- hidpi (founder): the cache key carries dpr — a dpr change
    // (monitor move / zoom) re-rasterizes every clip bitmap at the new
    // resolution instead of blitting stale-dpr bitmaps upscaled. -----
    const key = `${this.lastDpr}|${Math.round(width)}|${selected ? 1 : 0}|${clipGain(clip)}|${Math.round(clip.trimStart)}|${Math.round(clip.trimEnd)}`;
    let byKey = clipBitmaps.get(clip.pcm);
    if (!byKey) {
      byKey = new Map();
      clipBitmaps.set(clip.pcm, byKey);
    }
    if (byKey.size >= BITMAP_KEYS_MAX && !byKey.has(key)) byKey.clear();
    const bwDev = Math.max(1, Math.min(BITMAP_MAX_W, Math.ceil(width * this.lastDpr)));
    let bmp = byKey.get(key);
    if (!bmp) {
      bmp = document.createElement('canvas');
      bmp.width = bwDev;
      bmp.height = Math.max(1, Math.ceil(h * this.lastDpr));
      const bctx = bmp.getContext('2d');
      if (bctx) {
        bctx.scale(bmp.width / width, bmp.height / h);
        this.paintClip(bctx, width, h, clip, selected);
      }
      byKey.set(key, bmp);
    }
    // Blit 1:1 on the device grid — device-exact size, device-aligned
    // origin: zero resample, zero fractional offset (pre-fix every clip
    // edge straddled device pixels at fractional dpr).
    ctx.drawImage(
      bmp,
      this.snapPx(x),
      this.snapPx(y),
      bwDev < width * this.lastDpr ? width : bmp.width / this.lastDpr,
      bmp.height / this.lastDpr,
    );

    // Trim rails: a teal strip marks each TRIMMED edge (trim is a view — the
    // rail tells the founder the edge can be dragged back out).
    if (clip.trimStart > 0 || clip.trimEnd > 0) {
      ctx.fillStyle = 'rgba(20, 184, 166, 0.45)';
      if (clip.trimStart > 0) ctx.fillRect(this.snapPx(x), y, 2, h);
      if (clip.trimEnd > 0) ctx.fillRect(this.snapPx(x + width - 2), y, 2, h);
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

    // ----- trim/hidpi (founder): affordance pass on the SELECTED clip —
    // bright outline, grip trim strips that inflate on hover, per-zone
    // cursors, fade handles with hover halo, drag-time readout + ghost of
    // the trimmed-away audio. Math/semantics untouched (visuals only). -----
    if (selected) {
      const fInPx = this.fadePx(clip.fadeInMs, width);
      const fOutPx = this.fadePx(clip.fadeOutMs, width);
      // Bright outline: the editable edges read instantly.
      const sx = this.snapPx(x);
      const sy = this.snapPx(y);
      const ex = this.snapPx(x + width);
      const ey = this.snapPx(y + h);
      ctx.strokeStyle = '#5eead4';
      ctx.lineWidth = 2;
      ctx.strokeRect(sx + 1, sy + 1, ex - sx - 2, ey - sy - 2);

      // Trim strips: grip pattern, inflate on hover/drag, bright boundary.
      const strip = (kind: 'trim-l' | 'trim-r'): void => {
        const hot = this.hoverKind === kind || this.drag?.kind === kind;
        const wpx = hot ? EDGE_HOVER_W : EDGE_REST_W;
        const x0 = kind === 'trim-l' ? sx : this.snapPx(x + width - wpx);
        const y0 = sy;
        const hh = ey - sy;
        ctx.fillStyle = hot ? 'rgba(20, 184, 166, 0.50)' : 'rgba(20, 184, 166, 0.30)';
        ctx.fillRect(x0, y0, wpx, hh);
        // Grip: two vertical hairlines.
        ctx.strokeStyle = hot ? 'rgba(154, 230, 221, 0.85)' : 'rgba(154, 230, 221, 0.45)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const gx of [x0 + wpx * 0.4, x0 + wpx * 0.6]) {
          const gxS = Math.round(gx * this.lastDpr) / this.lastDpr;
          ctx.moveTo(gxS + 0.5, y0 + 5);
          ctx.lineTo(gxS + 0.5, y0 + hh - 5);
        }
        ctx.stroke();
        // Bright boundary on the live trim edge while hot.
        if (hot) {
          const bx = (kind === 'trim-l' ? sx : ex) + (kind === 'trim-l' ? 0.5 : -0.5);
          ctx.strokeStyle = '#5eead4';
          ctx.beginPath();
          ctx.moveTo(bx, y0);
          ctx.lineTo(bx, y0 + hh);
          ctx.stroke();
        }
      };
      strip('trim-l');
      strip('trim-r');

      // Fade handles: solid ▶ (in) vs hollow ◀ (out) + hover halo — the
      // shapes are unambiguous at a glance and distinct from trim grips.
      const hyS = this.snapPx(y + CLIP_TITLE_H);
      const drawFadeHandle = (hx: number, kind: 'fade-in' | 'fade-out'): void => {
        const hot = this.hoverKind === kind || this.drag?.kind === kind;
        const hxS = this.snapPx(hx);
        if (hot) {
          ctx.beginPath();
          ctx.arc(hxS, hyS, HANDLE_HALO_R, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(20, 184, 166, 0.18)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(94, 234, 212, 0.9)';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        const rad = HANDLE_R + (hot ? 1 : 0);
        ctx.beginPath();
        if (kind === 'fade-in') {
          // Solid right-pointing triangle (drag right = longer fade-in).
          ctx.moveTo(hxS - rad, hyS - rad);
          ctx.lineTo(hxS + rad, hyS);
          ctx.lineTo(hxS - rad, hyS + rad);
        } else {
          // Hollow left-pointing triangle (drag left = longer fade-out).
          ctx.moveTo(hxS + rad, hyS - rad);
          ctx.lineTo(hxS - rad, hyS);
          ctx.lineTo(hxS + rad, hyS + rad);
        }
        ctx.closePath();
        if (kind === 'fade-in') {
          ctx.fillStyle = '#14b8a6';
          ctx.fill();
          ctx.strokeStyle = '#0f2f2b';
          ctx.lineWidth = 1;
          ctx.stroke();
        } else {
          ctx.strokeStyle = '#2dd4bf';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      };
      drawFadeHandle(x + fInPx, 'fade-in');
      drawFadeHandle(x + width - fOutPx, 'fade-out');

      // Drag-time feedback: ghost of the trimmed-away audio + floating
      // readout. Values read the LIVE clip (Studio re-pushes it on every
      // drag event) — no second math source.
      const drag = this.drag;
      if (drag && drag.clipId === clip.id) {
        const tsPx = (clip.trimStart / SAMPLE_RATE) * this.pxPerSec;
        const tePx = (clip.trimEnd / SAMPLE_RATE) * this.pxPerSec;
        if (drag.kind === 'trim-l' && tsPx > 0) {
          this.drawTrimGhost(Math.max(0, x - tsPx), x, x, y, h);
        }
        if (drag.kind === 'trim-r' && tePx > 0) {
          this.drawTrimGhost(x + width, Math.min(this.cssW, x + width + tePx), x + width, y, h);
        }
        const winS = clipLength(clip) / SAMPLE_RATE;
        if (drag.kind === 'trim-l') {
          this.drawReadout(`${winS.toFixed(2)} s · +${(clip.trimStart / SAMPLE_RATE).toFixed(2)} s hidden`, x, y);
        } else if (drag.kind === 'trim-r') {
          this.drawReadout(`${winS.toFixed(2)} s · +${(clip.trimEnd / SAMPLE_RATE).toFixed(2)} s hidden`, x + width, y);
        } else if (drag.kind === 'fade-in') {
          this.drawReadout(`fade-in ${Math.round(clip.fadeInMs)} ms`, x + fInPx, y);
        } else if (drag.kind === 'fade-out') {
          this.drawReadout(`fade-out ${Math.round(clip.fadeOutMs)} ms`, x + width - fOutPx, y);
        }
      }
    }
  }

  // ----- trim/hidpi (founder) -----

  /** Shaded ghost of the trimmed-away audio region (non-destructive trim:
   * show what is hidden). `edgeX` is the live trim boundary — dashed. */
  private drawTrimGhost(
    gx0: number,
    gx1: number,
    edgeX: number,
    y: number,
    h: number,
  ): void {
    const { ctx } = this;
    const x0 = this.snapPx(gx0);
    const x1 = this.snapPx(gx1);
    if (x1 - x0 < 1) return;
    const y0 = this.snapPx(y);
    const y1 = this.snapPx(y + h);
    ctx.fillStyle = 'rgba(94, 234, 212, 0.10)';
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(94, 234, 212, 0.65)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(this.snapPx(edgeX) + 0.5, y0);
    ctx.lineTo(this.snapPx(edgeX) + 0.5, y1);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** Floating drag readout: dark rounded chip near the handle, teal border.
   * Sits above the clip when there is headroom, else inside under the title. */
  private drawReadout(text: string, cx: number, clipTop: number): void {
    const { ctx } = this;
    ctx.font = '11px system-ui, sans-serif';
    const padX = 7;
    const bh = 19;
    const bw = Math.ceil(ctx.measureText(text).width) + padX * 2;
    let bx = this.snapPx(cx) - bw / 2;
    bx = Math.max(2, Math.min(bx, this.cssW - bw - 2));
    const by = clipTop >= bh + 4 ? this.snapPx(clipTop - bh - 4) : this.snapPx(clipTop + 22);
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 4);
    ctx.fillStyle = '#0c211e';
    ctx.fill();
    ctx.strokeStyle = 'rgba(20, 184, 166, 0.70)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#9ae6dd';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + padX, by + bh / 2 + 0.5);
    ctx.textBaseline = 'alphabetic';
  }
  // ----- end trim/hidpi (founder) -----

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
    // ----- hidpi (founder): paint on the bitmap's own device grid. The
    // bitmap is a device-resolution canvas (scale ≈ dpr); aligning bar x
    // and border strokes to it keeps every vertical crisp at 1.25/1.5
    // (pre-fix the 2-CSS-px bucket period fell between device pixels and
    // rendered the whole envelope as a half-tone smear). -----
    const sc = ctx.getTransform().a || 1;
    const fillX = (v: number) => Math.round(v * sc) / sc;
    const lineX = (v: number) => (Math.round(v * sc) + 0.5) / sc;
    const lineY = (v: number) => (Math.round(v * sc) + 0.5) / sc;
    ctx.fillStyle = selected ? '#1a5f57' : '#173f3a';
    ctx.fillRect(0, 0, width, h);
    ctx.strokeStyle = selected ? '#14b8a6' : '#2c6b63';
    ctx.strokeRect(
      lineX(0.5),
      lineY(0.5),
      lineX(width - 0.5) - lineX(0.5),
      lineY(h - 0.5) - lineY(0.5),
    );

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
    // Bucket period rounded to WHOLE device px so bars + gaps land on the
    // device grid at every dpr (at 1.25 the 2-CSS-px period is 2.5 device
    // px — no snapping can align it; an integer period aligns every edge
    // by construction, the pre-fix source of the 1.25 half-tone smear).
    const periodDev = Math.max(2, Math.round(2 * sc));
    const barDev = Math.max(1, Math.round(periodDev * 0.6));
    const buckets = Math.max(4, Math.round((innerW * sc) / periodDev));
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
      const bx = fillX(innerX + (b / buckets) * innerW);
      // Bar = barDev device px from a device-aligned start: the end edge is
      // device-aligned too, by construction. Same bars-with-gaps rhythm.
      const bw = barDev / sc;
      const y0 = midY - max * amp;
      const y1 = midY - min * amp;
      ctx.fillRect(bx, y0, bw, Math.max(1, y1 - y0));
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
    // ----- time ruler -----: y is canvas-relative — the strip is not a lane.
    if (y < RULER_H) return null;
    const trackIndex = Math.floor((y - RULER_H) / TRACK_HEIGHT);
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
      if (x >= r.x && x <= r.x + EDGE_HIT_W) return 'trim-l';
      if (x <= r.x + r.w && x >= r.x + r.w - EDGE_HIT_W) return 'trim-r';
    }
    return null;
  }

  // ----- trim/hidpi (founder) -----

  /** Distinct cursor per zone: west/east resize on the matching trim edge,
   * grab on fade handles (grabbing while dragging them). */
  private cursorFor(kind: DragState['kind'] | null): string {
    switch (kind) {
      case 'trim-l': return 'w-resize';
      case 'trim-r': return 'e-resize';
      case 'fade-in':
      case 'fade-out': return 'grab';
      default: return '';
    }
  }
  // ----- end trim/hidpi (founder) -----

  private localXY(event: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private onPointerDown = (event: PointerEvent): void => {
    const { x, y } = this.localXY(event);
    const raw = this.xToSample(x);
    // ----- time ruler -----: the strip owns its gestures (snap-aware click
    // seek, scrub, brace create/move/resize). It takes precedence over the
    // lane shift-drag path — the ruler has its own brace semantics, so
    // shift adds nothing there.
    if (y < RULER_H) {
      const snapped = snapToGrid(raw, this.tempo, this.snap);
      // Click = set playhead, snap-aware (card contract; lane seeks stay free).
      this.cb.onSeek(Math.max(0, Math.round(snapped)));
      const brace = this.loop.end > this.loop.start ? this.loop : null;
      const intent = brace
        ? rulerHitKind(x, this.sampleToX(brace.start), this.sampleToX(brace.end))
        : 'new';
      this.ruler = {
        intent,
        brace: null,
        downX: x,
        downSample: raw,
        grabLen: brace ? brace.end - brace.start : 0,
        grabOff: brace ? raw - brace.start : 0,
        anchor: snapped,
      };
      this.canvas.style.cursor =
        intent === 'brace-l' || intent === 'brace-r' ? 'ew-resize' : intent === 'brace-mid' ? 'grabbing' : '';
      this.canvas.setPointerCapture(event.pointerId);
      return;
    }
    if (event.shiftKey) {
      // Shift-drag sets the loop region: anchor here, preview until release.
      const sample = snapToGrid(raw, this.tempo, this.snap);
      this.loopDrag = { anchor: sample };
      this.loopPreview = { start: sample, end: sample };
      this.canvas.setPointerCapture(event.pointerId);
      return;
    }
    // ----- record ux 2 -----: comping sub-lane rows own their strip — a
    // row click promotes the whole take (v1 switch), the row's × zone
    // deletes it. Both commit instantly (no drag state).
    const takeHit = this.takeHitAt(x, y);
    if (takeHit) {
      if (takeHit.kind === 'delete') this.cb.onDeleteTake(takeHit.lane, takeHit.takeId);
      else this.cb.onPromoteTake(takeHit.lane, takeHit.takeId);
      return;
    }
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
        // ----- trim/hidpi (founder): grabbing cursor during fades. -----
        this.canvas.style.cursor = zone === 'fade-in' || zone === 'fade-out' ? 'grabbing' : this.cursorFor(zone);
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
    // ----- time ruler -----: live ruler gesture — scrub + brace ops.
    if (this.ruler) {
      const r = this.ruler;
      const { x } = this.localXY(event);
      const raw = this.xToSample(x);
      const snapped = Math.max(0, Math.round(snapToGrid(raw, this.tempo, this.snap)));
      const dx = x - r.downX;
      if (!r.brace) {
        if (r.intent === 'new') {
          // SCRUB: the playhead follows the cursor while held (live
          // transport seeks, snap-aware — consistent with the click).
          this.cb.onSeek(snapped);
          if (Math.abs(dx) > RULER_DRAG_PX) {
            // Drag > threshold opens loop-brace mode (BandLab pattern):
            // anchored at the down point, scrubbing continues.
            r.brace = 'brace-new';
            this.loopPreview = { start: Math.min(r.anchor, snapped), end: Math.max(r.anchor, snapped) };
          }
          return;
        }
        // Brace zones: hold past the threshold before the brace op starts,
        // so a plain click on the brace still seeks (predictable clicks).
        if (Math.abs(dx) > RULER_DRAG_PX) {
          r.brace = r.intent === 'brace-mid' ? 'brace-move' : (r.intent as 'brace-l' | 'brace-r');
        } else {
          return; // brace-zone drags never scrub (GarageBand cycle semantics)
        }
      }
      if (r.brace === 'brace-new') {
        this.cb.onSeek(snapped); // scrub continues through a new-brace drag
        this.loopPreview = { start: Math.min(r.anchor, snapped), end: Math.max(r.anchor, snapped) };
        return;
      }
      if (r.brace === 'brace-move') {
        const start = Math.max(0, Math.round(snapToGrid(raw - r.grabOff, this.tempo, this.snap)));
        this.loopPreview = { start, end: start + r.grabLen };
        return;
      }
      const minLen = samplesPerBeat(this.tempo);
      if (r.brace === 'brace-l') {
        const start = Math.min(Math.max(0, snapped), this.loop.end - minLen);
        this.loopPreview = { start, end: this.loop.end };
      } else {
        const end = Math.max(snapped, this.loop.start + minLen);
        this.loopPreview = { start: this.loop.start, end };
      }
      return;
    }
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
      // Hover feedback: per-zone cursor + affordance state over the
      // selected clip's handles (resize/grip strips inflate), and remember
      // the hovered lane (recording-aware UI: a hovered non-armed lane
      // stays at full opacity while another track records).
      const { x, y } = this.localXY(event);
      // ----- time ruler -----: over the strip the cursor mirrors the brace
      // zones (resize edges / move middle); no lane hover on the strip.
      if (y < RULER_H) {
        this.hoverLane = null;
        this.hoverKind = null;
        const brace = this.loop.end > this.loop.start ? this.loop : null;
        const zone = brace
          ? rulerHitKind(x, this.sampleToX(brace.start), this.sampleToX(brace.end))
          : 'new';
        this.canvas.style.cursor =
          zone === 'brace-l' || zone === 'brace-r' ? 'ew-resize' : zone === 'brace-mid' ? 'grab' : '';
        return;
      }
      this.hoverLane = Math.floor((y - RULER_H) / TRACK_HEIGHT); // clamped in draw; sentinel ok
      // ----- record ux 2 -----: pointer cursor over comping rows.
      if (this.takeHitAt(x, y)) {
        this.hoverKind = null;
        this.canvas.style.cursor = 'pointer';
        return;
      }
      // ----- trim/hidpi (founder): per-zone cursor + inflation state. -----
      this.hoverKind = this.handleHit(x, y);
      this.canvas.style.cursor = this.cursorFor(this.hoverKind);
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
      // ----- time ruler -----: y is canvas-relative (strip above lane 0).
      const trackIndex2 = Math.min(this.tracks.length - 1, Math.max(0, Math.floor((y - RULER_H) / TRACK_HEIGHT)));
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
    // ----- time ruler -----: commit a ruler brace drag through the SAME
    // onLoopRegion callback as the lane shift-drag (one Studio mutation,
    // loop checkbox flips on). A click (brace === null) already seeked.
    if (this.ruler) {
      const r = this.ruler;
      this.ruler = null;
      this.canvas.style.cursor = '';
      if (r.brace) {
        const preview = this.loopPreview;
        this.loopPreview = null;
        if (preview && preview.end > preview.start) {
          this.cb.onLoopRegion(Math.round(preview.start), Math.round(preview.end));
        }
      }
      return;
    }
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
    // ----- trim/hidpi (founder): restore the hover cursor for the zone
    // still under the pointer (or plain). -----
    this.canvas.style.cursor = this.cursorFor(this.hoverKind);
  };

  private onPointerLeave = (): void => {
    this.hoverLane = null;
    this.hoverKind = null;
    this.canvas.style.cursor = '';
  };
}
