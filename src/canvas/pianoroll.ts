/**
 * ----- pianoroll ----- (v0.3-M2a) ===========================================
 * The piano-roll editor canvas: pitch lanes × beats, a fixed piano-key
 * column, a beat ruler strip, a velocity lane and the transport playhead —
 * BandLab's bottom-drawer MIDI editor.
 *
 * LAWS THIS FILE OBEYS:
 *  - ONE data model: notes are the note_on/note_off pairs of the clip's
 *    events (state/project.ts midiNotesOf). This canvas never invents a
 *    second representation; every edit ships an id-addressed mutation to
 *    Studio, which routes it through mutateProject + a coalescing actionKey
 *    ('midi-note-*') — the same history law as every timeline drag.
 *  - LIVE DRAG LAW (mirrors timeline.ts): a drag previews by mutating live
 *    — each pointermove = one coalesced actionKey event in the history, so
 *    a continuous drag is ONE undo step and pixel-truth == state truth.
 *  - SNAP LAW: the editor reads the GLOBAL project snap mode (the G-key
 *    selector) — 'beat' = nearest 480 ticks, 'bar' = nearest 1920, 'off' =
 *    free (rounded to the tick). Grid SUBDIVISION lines are display-only.
 *  - SCROLL: internal (no element scroll) — the key column stays frozen
 *    while the grid pans; wheel/Ctrl+wheel zoom keep the cursor anchored.
 *  - SESSION VIEW STATE: scroll/zoom/drum persist per clip while the app
 *    is open (module map keyed by clip id). NOT persisted to disk — the
 *    editor is a view over the clip, and M3 owns real drum kits.
 *  - PIXEL LAW: px per tick = pxPerBeat / MIDI_PPQ; canvas-local CSS px ==
 *    draw coords (device-exact resize, same hidpi law as timeline.ts).
 *  - CANVAS COLORS: constants below follow the timeline.ts convention (the
 *    violet MIDI family + the shared dark theme); DOM chrome uses styles.css
 *    vars. No new color sources outside these two files.
 */

import {
  BEATS_PER_BAR,
  MIDI_PPQ,
  samplesToTick,
  midiNotesOf,
  type MidiClip,
  type MidiNoteView,
  type SnapMode,
} from '../state/project.js';

// ----- layout constants ------------------------------------------------------
/** Frozen piano-key column width (CSS px). */
export const PR_KEYS_W = 72;
/** Beat-number ruler strip at the top of the grid. */
export const PR_RULER_H = 18;
/** Velocity lane height at the bottom of the grid. */
export const PR_VEL_H = 56;
/** Right-edge resize hit strip (px) — generous, same founder law as trims. */
const EDGE_HIT_PX = 7;
/** Drag threshold before a click becomes a gesture (marquee/move). */
const DRAG_START_PX = 4;

/** Horizontal zoom bounds (px per beat) — 1.3 steps like the timeline. */
const PBB_DEFAULT = 32;
const PBB_MIN = 4;
const PBB_MAX = 220;
/** Vertical zoom bounds (px per key row). */
const PPK_DEFAULT = 11;
const PPK_MIN = 6;
const PPK_MAX = 40;
/** Zoom step — consistent with the timeline's ZOOM_STEP. */
const ZOOM_STEP = 1.3;

const BAR_TICKS = MIDI_PPQ * BEATS_PER_BAR;

// ----- palette (timeline.ts convention: named canvas constants) -------------
const PR_BG = '#121212';
const PR_LANE_WHITE = '#1d1d1d';
const PR_LANE_BLACK = '#161616';
const PR_LANE_LINE = '#262626';
const PR_LANE_DIM = 'rgba(0, 0, 0, 0.42)'; // off-scale dim (scale-lock)
const PR_BEAT_LINE = '#242424';
const PR_SUB_LINE = '#1c1c1c';
const PR_BAR_LINE = '#333333';
const PR_LOOP_FILL = 'rgba(20, 184, 166, 0.10)';
const PR_LOOP_EDGE = 'rgba(20, 184, 166, 0.45)';
const PR_PLAYHEAD = '#14b8a6';
const PR_NOTE_FILL = '#a78bfa';
const PR_NOTE_FILL_SELECTED = '#d6c9ff';
const PR_NOTE_EDGE = 'rgba(30, 20, 60, 0.8)';
const PR_NOTE_EDGE_SELECTED = '#14b8a6';
const PR_VEL_LANE_BG = '#141414';
const PR_VEL_BAR = 'rgba(167, 139, 250, 0.55)';
const PR_VEL_BAR_SELECTED = '#c4b5fd';
const PR_VEL_CAP = '#e9deff';
const PR_KEY_WHITE = '#c9ced4';
const PR_KEY_BLACK = '#191919';
const PR_KEY_LINE = '#0c0c0c';
const PR_KEY_LABEL = '#5c636b';
const PR_KEY_PRESSED = 'rgba(20, 184, 166, 0.55)';
const PR_RULER_TEXT = '#8a9199';
const PR_MARQUEE_STROKE = 'rgba(20, 184, 166, 0.9)';
const PR_MARQUEE_FILL = 'rgba(20, 184, 166, 0.08)';
const PR_EMPTY_TEXT = '#5c636b';

const PITCH_CLASSES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

/** Scale-root picker options (the toolbar's Key select). */
export const PR_ROOT_NAMES: ReadonlyArray<string> = PITCH_CLASSES;

/** MIDI pitch number → name ('C4', 'A#2'); octave = floor(p/12) − 1. */
export const pitchName = (pitch: number): string =>
  `${PITCH_CLASSES[((Math.round(pitch) % 12) + 12) % 12]}${Math.floor(Math.round(pitch) / 12) - 1}`;

const WHITE_PITCH_CLASS = new Set([0, 2, 4, 5, 7, 9, 11]);
const isWhitePitch = (pitch: number): boolean => WHITE_PITCH_CLASS.has(((pitch % 12) + 12) % 12);

// ----- scale-lock helpers ----------------------------------------------------
/** Supported scales (semitone offsets from the root). */
export const PR_SCALES: Record<string, number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10],
  'harmonic minor': [0, 2, 3, 5, 7, 8, 11],
  'pentatonic major': [0, 2, 4, 7, 9],
  'pentatonic minor': [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
};

export interface PrScale {
  /** Root pitch class 0–11 (0 = C). */
  root: number;
  /** Semitone offsets from {@link PR_SCALES}. */
  intervals: number[];
}

const pitchClassSet = (scale: PrScale): Set<number> => new Set(scale.intervals.map((i) => ((i + scale.root) % 12 + 12) % 12));

/** Is `pitch` inside the scale? (Drum mode never scale-locks.) */
export const pitchInScale = (pitch: number, scale: PrScale | null): boolean =>
  scale === null || pitchClassSet(scale).has(((Math.round(pitch) % 12) + 12) % 12);

/** Nearest pitch inside the scale (walks ±1 semitone, clamped 0–127). */
export const nearestScalePitch = (pitch: number, scale: PrScale | null): number => {
  const p = Math.min(127, Math.max(0, Math.round(pitch)));
  if (pitchInScale(p, scale)) return p;
  for (let d = 1; d <= 12; d++) {
    if (p - d >= 0 && pitchInScale(p - d, scale)) return p - d;
    if (p + d <= 127 && pitchInScale(p + d, scale)) return p + d;
  }
  return p;
};

// ----- drum rows (M1 GM map, C1..A2) -----------------------------------------
/** One row per GM drum note, C1 (24) through A2 (45); unnamed rows keep the
 * pitch label. Editing is IDENTICAL to pitch mode (M3 adds real kits). */
export const PR_DRUM_ROWS: ReadonlyArray<{ pitch: number; name: string }> = [
  { pitch: 24, name: '' },
  { pitch: 25, name: '' },
  { pitch: 26, name: '' },
  { pitch: 27, name: '' },
  { pitch: 28, name: '' },
  { pitch: 29, name: '' },
  { pitch: 30, name: '' },
  { pitch: 31, name: '' },
  { pitch: 32, name: '' },
  { pitch: 33, name: '' },
  { pitch: 34, name: '' },
  { pitch: 35, name: 'Bass Drum' },
  { pitch: 36, name: 'Kick' },
  { pitch: 37, name: 'Side Stick' },
  { pitch: 38, name: 'Snare' },
  { pitch: 39, name: 'Hand Clap' },
  { pitch: 40, name: 'Elec Snare' },
  { pitch: 41, name: 'Low Floor Tom' },
  { pitch: 42, name: 'Closed HH' },
  { pitch: 43, name: 'High Floor Tom' },
  { pitch: 44, name: 'Pedal HH' },
  { pitch: 45, name: 'Low Tom' },
];

// ----- session view state ----------------------------------------------------
/** Per-clip (open session) view state — scroll/zoom/drum persist while the
 * editor session lives; never written to the project or disk. */
interface PrViewState {
  scrollTick: number;
  /** Lowest fully-visible pitch (drum mode clamps into PR_DRUM_ROWS). */
  topKey: number;
  pxPerBeat: number;
  pxPerKey: number;
}
const viewStates = new Map<string, PrViewState>();

export interface PianoRollCallbacks {
  /** Double-click create (snapped start, scale-locked pitch, vel 100). */
  onAddNote(pitch: number, startTick: number, durTicks: number, velocity: number, id: string): void;
  /** Id-addressed note edits (move/resize/velocity/nudge), one actionKey each. */
  onEditNotes(clipId: string, edits: Array<{ id: string; pitch?: number; startTick?: number; endTick?: number; velocity?: number }>, actionKey: string): void;
  onDeleteNotes(clipId: string, ids: string[]): void;
  /** Alt+drag copy / Ctrl+D: clones carry pre-allocated ids. */
  onDuplicateNotes(clipId: string, ids: string[], byTicks: number, newIds: string[]): void;
  /** ----- instruments ----- (v0.3-M3a) Audition: piano-key click, note
   * place and drag-pitch all fire this — Studio routes it to the track's
   * instrument through the engine note_audition path (velocity-correct:
   * placed/dragged notes pass their velocity; key clicks use 100). */
  onKeyAudition(pitch: number, name: string, velocity?: number): void;
}

interface PrDrag {
  mode: 'maybe-marquee' | 'marquee' | 'move' | 'resize' | 'velocity';
  downX: number;
  downY: number;
  moved: boolean;
  /** Cursor tick/pitch at pointerdown (unsnapped; pitch null off-grid). */
  grabTick: number;
  grabPitch: number | null;
  /** Gesture-start snapshot of every affected note. */
  notes: Array<{ id: string; startTick: number; endTick: number; pitch: number; velocity: number }>;
  lastDtick: number;
  lastDpitch: number;
  lastVel: number;
  marquee: { x0: number; y0: number; x1: number; y1: number } | null;
}

export interface PianoRollUpdate {
  clip: MidiClip | null;
  tempo: number;
  snap: SnapMode;
  loop: { enabled: boolean; start: number; end: number };
  drum: boolean;
  scale: PrScale | null;
}

export class PianoRollView {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private cb: PianoRollCallbacks;
  private args: PianoRollUpdate = {
    clip: null,
    tempo: 120,
    snap: 'beat',
    loop: { enabled: false, start: 0, end: 0 },
    drum: false,
    scale: null,
  };
  private clipId = '';
  private state: PrViewState = { scrollTick: 0, topKey: 60, pxPerBeat: PBB_DEFAULT, pxPerKey: PPK_DEFAULT };
  private sel = new Set<string>();
  private drag: PrDrag | null = null;
  private position = 0;
  private playing = false;
  /** Piano-key audition stub: pressed row + wall-clock press time. */
  private auditionPitch: number | null = null;
  private auditionAt = 0;
  private raf = 0;
  private cssW = 0;
  private cssH = 0;
  private lastDpr = 0;
  private ro: ResizeObserver | null = null;

  constructor(canvas: HTMLCanvasElement, cb: PianoRollCallbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    this.cb = cb;
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas.addEventListener('dblclick', this.onDoubleClick);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    const box = this.canvas.parentElement;
    if (box && typeof ResizeObserver === 'function') {
      this.ro = new ResizeObserver(() => this.resize());
      this.ro.observe(box);
    }
    this.resize();
    this.scheduleFrame();
  }

  dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.ro?.disconnect();
    this.ro = null;
    cancelAnimationFrame(this.raf);
  }

  /** Push project state (Studio calls this on every relevant render). */
  update(args: PianoRollUpdate): void {
    this.args = args;
    const clip = args.clip;
    const id = clip?.id ?? '';
    if (id !== this.clipId) {
      // Clip switch (or first open): load the session state or center the
      // clip's own notes so the editor always opens looking at the music.
      this.clipId = id;
      const saved = id !== '' ? viewStates.get(id) : undefined;
      if (saved) {
        this.state = { ...saved };
      } else {
        const range = clip !== null ? midiNotesOf(clip) : [];
        const rows = this.rowCount();
        const pitches = range.map((n) => n.pitch);
        const mid = pitches.length > 0 ? (Math.max(...pitches) + Math.min(...pitches)) / 2 : 60;
        const startTick = range.length > 0 ? Math.min(...range.map((n) => n.startTick)) : 0;
        // Center the note range: topKey is the LOWEST visible pitch, so the
        // window spans [mid − rows/2, mid + rows/2 − 1] and the music sits
        // mid-view on open (56 rows below the top row, not above it).
        this.state = {
          scrollTick: Math.max(0, startTick - MIDI_PPQ),
          topKey: Math.round(Math.min(127 - rows + 1, Math.max(0, mid - rows / 2))),
          pxPerBeat: PBB_DEFAULT,
          pxPerKey: PPK_DEFAULT,
        };
      }
      this.sel = new Set();
    }
    // Defensive: prune selections that no longer resolve (undo/redo/delete).
    if (clip !== null && this.sel.size > 0) {
      const live = new Set(midiNotesOf(clip).map((n) => n.id));
      let changed = false;
      for (const s of this.sel) {
        if (!live.has(s)) {
          this.sel.delete(s);
          changed = true;
        }
      }
      if (changed) this.saveState();
    }
    this.clampScroll();
  }

  /** Transport position (absolute samples) + playing flag, per frame. */
  setPosition(sample: number, playing: boolean): void {
    this.position = sample;
    this.playing = playing;
  }

  // ----- selection / zoom / drum controls (keyboard + toolbar) --------------
  select(ids: ReadonlyArray<string>): void {
    this.sel = new Set(ids);
  }

  selectAll(): void {
    this.sel = new Set(this.notes().map((n) => n.id));
  }

  selectedIds(): string[] {
    return [...this.sel];
  }

  /** Nudge the selection by grid steps (arrow keys; Shift = fine, via args). */
  nudgeSelection(dtick: number, dpitch: number): void {
    const clip = this.args.clip;
    if (clip === null || this.sel.size === 0) return;
    const edits = midiNotesOf(clip)
      .filter((n) => this.sel.has(n.id))
      .map((n) => ({
        id: n.id,
        startTick: Math.max(0, n.startTick + dtick),
        pitch: nearestScalePitch(Math.min(127, Math.max(0, n.pitch + dpitch)), this.args.scale),
      }));
    if (edits.length > 0) this.cb.onEditNotes(this.clipId, edits, 'midi-note-nudge');
  }

  /** Horizontal zoom (px per beat), cursor-anchored at the grid center. */
  zoomH(factor: number): void {
    const old = this.tickPerPx();
    this.state.pxPerBeat = Math.min(PBB_MAX, Math.max(PBB_MIN, this.state.pxPerBeat * factor));
    // Keep the center tick under the center pixel (scroll compensates).
    const centerPx = (this.cssW - PR_KEYS_W) / 2;
    this.state.scrollTick = Math.max(0, this.state.scrollTick + centerPx * (old - this.tickPerPx()));
    this.saveState();
  }

  /** Vertical zoom (px per key), anchored at the grid center. */
  zoomV(factor: number): void {
    const midPitch = this.bottomKey() + this.rowSpan() / 2;
    this.state.pxPerKey = Math.min(PPK_MAX, Math.max(PPK_MIN, this.state.pxPerKey * factor));
    this.state.topKey = Math.round(midPitch - this.rowSpan() / 2);
    this.clampScroll();
    this.saveState();
  }

  toggleDrum(): void {
    // Drum view state is Studio-owned (flows back through update());
    // this method only re-clamps the scroll for the new row set.
    this.clampScroll();
    this.saveState();
  }

  // ----- geometry ------------------------------------------------------------
  private resize(): void {
    const box = this.canvas.parentElement;
    const w = Math.max(200, box ? box.clientWidth : 300);
    const h = Math.max(120, box ? box.clientHeight : 200);
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.max(1, Math.round(w * dpr));
    const bh = Math.max(1, Math.round(h * dpr));
    this.canvas.width = bw;
    this.canvas.height = bh;
    this.canvas.style.width = `${bw / dpr}px`;
    this.canvas.style.height = `${bh / dpr}px`;
    this.cssW = bw / dpr;
    this.cssH = bh / dpr;
    this.lastDpr = dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private gridH(): number {
    return Math.max(20, this.cssH - PR_RULER_H - PR_VEL_H);
  }

  private rowCount(): number {
    return Math.max(1, Math.floor(this.gridH() / this.state.pxPerKey));
  }

  private drumPitchAt(row: number): number {
    return PR_DRUM_ROWS[Math.min(PR_DRUM_ROWS.length - 1, Math.max(0, row))].pitch;
  }

  private drumRowMax(): number {
    return Math.max(0, PR_DRUM_ROWS.length - this.rowCount());
  }

  /** Lowest VISIBLE pitch (clamped to the mode's range). `topKey` always
   * stores a pitch; drum mode maps it to the nearest drum row. */
  private bottomKey(): number {
    const want = Math.round(this.state.topKey);
    if (this.args.drum) {
      let idx = PR_DRUM_ROWS.findIndex((r) => r.pitch === want);
      if (idx < 0) idx = PR_DRUM_ROWS.reduce((best, r, i) => (Math.abs(r.pitch - want) < Math.abs(PR_DRUM_ROWS[best].pitch - want) ? i : best), 0);
      return this.drumPitchAt(Math.min(this.drumRowMax(), Math.max(0, idx)));
    }
    const rows = Math.min(128, this.rowCount());
    return Math.min(127 - rows + 1, Math.max(0, want));
  }

  private rowSpan(): number {
    return Math.min(this.args.drum ? PR_DRUM_ROWS.length : 128, this.rowCount());
  }

  /** Canvas-local y of a pitch (top of its row); NaN when out of view.
   * Drum mode maps through PR_DRUM_ROWS indices RELATIVE to the visible
   * bottom row (rowY/pitchAtY must agree, or notes vanish off-window). */
  private rowY(pitch: number): number {
    const bottom = this.bottomKey();
    let row: number;
    if (this.args.drum) {
      const idx = PR_DRUM_ROWS.findIndex((r) => r.pitch === pitch);
      if (idx < 0) return NaN;
      row = idx - PR_DRUM_ROWS.findIndex((r) => r.pitch === bottom);
    } else {
      row = pitch - bottom;
    }
    if (row < 0 || row >= this.rowSpan()) return NaN;
    return PR_RULER_H + (this.rowSpan() - 1 - row) * this.state.pxPerKey;
  }

  /** Pitch under canvas-local y (null outside the grid rows). */
  private pitchAtY(y: number): number | null {
    if (y < PR_RULER_H || y >= PR_RULER_H + this.gridH()) return null;
    const fromTop = Math.floor((y - PR_RULER_H) / this.state.pxPerKey);
    const row = this.rowSpan() - 1 - fromTop;
    if (row < 0 || row >= this.rowSpan()) return null;
    if (this.args.drum) {
      const bottomIdx = PR_DRUM_ROWS.findIndex((r) => r.pitch === this.bottomKey());
      return this.drumPitchAt(bottomIdx + row);
    }
    return this.bottomKey() + row;
  }

  private tickPerPx(): number {
    return this.state.pxPerBeat / MIDI_PPQ;
  }

  /** Canvas-local x of a clip-relative tick. */
  private tickX(tick: number): number {
    return PR_KEYS_W + (tick - this.state.scrollTick) * this.tickPerPx();
  }

  /** Clip-relative tick under canvas-local x. */
  private xToTick(x: number): number {
    return this.state.scrollTick + (x - PR_KEYS_W) / this.tickPerPx();
  }

  /** GLOBAL snap law in tick space (G selector): beat/bar/off. */
  private snapTick(tick: number): number {
    const t = Math.max(0, tick);
    if (this.args.snap === 'off') return Math.round(t);
    const grid = this.args.snap === 'bar' ? BAR_TICKS : MIDI_PPQ;
    return Math.round(t / grid) * grid;
  }

  private clampScroll(): void {
    this.state.topKey = this.bottomKey();
    this.state.scrollTick = Math.max(0, Math.round(this.state.scrollTick));
  }

  private saveState(): void {
    if (this.clipId !== '') viewStates.set(this.clipId, { ...this.state });
  }

  private notes(): MidiNoteView[] {
    return this.args.clip === null ? [] : midiNotesOf(this.args.clip);
  }

  /** Note view whose rect contains (x, y), or null. */
  private noteAt(x: number, y: number): MidiNoteView | null {
    if (x < PR_KEYS_W) return null;
    for (const n of this.notes()) {
      const ny = this.rowY(n.pitch);
      if (Number.isNaN(ny)) continue;
      const nx = this.tickX(n.startTick);
      const nw = Math.max(3, (n.endTick - n.startTick) * this.tickPerPx());
      if (x >= nx && x < nx + nw && y >= ny && y < ny + this.state.pxPerKey - 1) return n;
    }
    return null;
  }

  /** True when (x, y) sits on a note's right-edge resize strip. */
  private onResizeEdge(x: number, y: number): boolean {
    const n = this.noteAt(x, y);
    if (n === null) return false;
    const nx = this.tickX(n.startTick);
    const nw = Math.max(3, (n.endTick - n.startTick) * this.tickPerPx());
    return x >= nx + nw - EDGE_HIT_PX;
  }

  private cursorTickAt(x: number): number {
    return this.xToTick(x);
  }

  // ----- pointer pipeline ------------------------------------------------------
  private localXY(e: PointerEvent | MouseEvent | WheelEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.button !== 2) return;
    const { x, y } = this.localXY(e);
    const grabTick = this.cursorTickAt(x);
    const grabPitch = this.pitchAtY(y);
    if (e.button === 2) return; // right-click deletes via contextmenu
    this.canvas.setPointerCapture(e.pointerId);

    // Piano-key column: audition stub (no sound yet — synth lands next wave).
    if (x < PR_KEYS_W && y >= PR_RULER_H && y < PR_RULER_H + this.gridH()) {
      if (grabPitch !== null) {
        this.auditionPitch = grabPitch;
        this.auditionAt = performance.now();
        this.cb.onKeyAudition(grabPitch, pitchName(grabPitch), 100);
      }
      return;
    }

    // Velocity lane: click/drag paints velocity (selection-filtered).
    if (y >= PR_RULER_H + this.gridH()) {
      const vel = this.velFromY(y);
      const targets = this.velTargetsAt(grabTick).filter((n) => n.velocity !== vel);
      if (targets.length === 0) return;
      this.drag = {
        mode: 'velocity',
        downX: x,
        downY: y,
        moved: false,
        grabTick,
        grabPitch,
        notes: targets.map((n) => ({ id: n.id, startTick: n.startTick, endTick: n.endTick, pitch: n.pitch, velocity: n.velocity })),
        lastDtick: 0,
        lastDpitch: 0,
        lastVel: vel,
        marquee: null,
      };
      this.applyVelocity(targets, vel);
      return;
    }

    // Grid area.
    const note = this.noteAt(x, y);
    if (note !== null) {
      const resize = this.onResizeEdge(x, y);
      if (e.shiftKey) {
        // Shift-click = pure multi-select toggle, no drag.
        if (this.sel.has(note.id)) this.sel.delete(note.id);
        else this.sel.add(note.id);
        this.saveState();
        return;
      }
      if (e.altKey) {
        // Alt+drag = duplicate-drag: clone now (same position), drag the clones.
        const ids = this.sel.has(note.id) ? [...this.sel] : [note.id];
        const newIds = ids.map(() => `dup-${Math.random().toString(36).slice(2, 10)}`);
        this.cb.onDuplicateNotes(this.clipId, ids, 0, newIds);
        this.sel = new Set(newIds);
        this.drag = this.startMoveDrag(x, y, grabTick, grabPitch, newIds);
        return;
      }
      if (!this.sel.has(note.id)) this.sel = new Set([note.id]);
      if (resize) {
        this.drag = {
          mode: 'resize',
          downX: x,
          downY: y,
          moved: false,
          grabTick,
          grabPitch,
          notes: [{ id: note.id, startTick: note.startTick, endTick: note.endTick, pitch: note.pitch, velocity: note.velocity }],
          lastDtick: 0,
          lastDpitch: 0,
          lastVel: 0,
          marquee: null,
        };
      } else {
        this.drag = this.startMoveDrag(x, y, grabTick, grabPitch, [...this.sel]);
      }
      return;
    }
    // Empty lane: potential marquee (arm; becomes a real marquee after the
    // drag threshold, otherwise the up clears the selection).
    this.drag = {
      mode: 'maybe-marquee',
      downX: x,
      downY: y,
      moved: false,
      grabTick,
      grabPitch,
      notes: [],
      lastDtick: 0,
      lastDpitch: 0,
      lastVel: 0,
      marquee: null,
    };
  };

  private startMoveDrag(x: number, y: number, grabTick: number, grabPitch: number | null, ids: string[]): PrDrag {
    const byId = new Map(this.notes().map((n) => [n.id, n]));
    return {
      mode: 'move',
      downX: x,
      downY: y,
      moved: false,
      grabTick,
      grabPitch,
      notes: ids
        .map((id) => byId.get(id))
        .filter((n): n is MidiNoteView => n !== undefined)
        .map((n) => ({ id: n.id, startTick: n.startTick, endTick: n.endTick, pitch: n.pitch, velocity: n.velocity })),
      lastDtick: 0,
      lastDpitch: 0,
      lastVel: 0,
      marquee: null,
    };
  }

  private onPointerMove = (e: PointerEvent): void => {
    const { x, y } = this.localXY(e);
    if (this.drag === null) {
      this.updateCursor(x, y);
      return;
    }
    const d = this.drag;
    if (Math.abs(x - d.downX) > DRAG_START_PX || Math.abs(y - d.downY) > DRAG_START_PX) d.moved = true;

    if (d.mode === 'maybe-marquee' && d.moved) {
      d.mode = 'marquee';
      d.marquee = { x0: d.downX, y0: d.downY, x1: x, y1: y };
    }
    if (d.mode === 'marquee') {
      d.marquee = { x0: d.downX, y0: d.downY, x1: x, y1: y };
      return;
    }
    if (d.mode === 'velocity') {
      const vel = this.velFromY(y);
      if (vel !== d.lastVel) {
        d.lastVel = vel;
        this.applyVelocity(this.velTargetsAt(this.cursorTickAt(x)), vel);
      }
      return;
    }
    if (d.mode === 'move') {
      if (d.notes.length === 0) return;
      const anchor = d.notes[0];
      const wantStart = this.snapTick(this.cursorTickAt(x) - (d.grabTick - anchor.startTick));
      const dtick = wantStart - anchor.startTick;
      const dpitch = (this.pitchAtY(y) ?? anchor.pitch) - anchor.pitch;
      if (dtick === d.lastDtick && dpitch === d.lastDpitch) return;
      d.lastDtick = dtick;
      d.lastDpitch = dpitch;
      const edits = d.notes.map((n) => ({
        id: n.id,
        startTick: Math.max(0, n.startTick + dtick),
        pitch: nearestScalePitch(Math.min(127, Math.max(0, n.pitch + dpitch)), this.args.scale),
      }));
      this.cb.onEditNotes(this.clipId, edits, 'midi-note-move');
      // ----- instruments ----- audible drag: the anchor's new pitch sounds
      // with its own velocity, once per pitch change (not per pointermove).
      if (dpitch !== 0) {
        this.cb.onKeyAudition(edits[0].pitch, pitchName(edits[0].pitch), d.notes[0].velocity);
      }
      return;
    }
    if (d.mode === 'resize') {
      const n = d.notes[0];
      const wantEnd = Math.max(n.startTick + 1, this.snapTick(this.cursorTickAt(x)));
      if (wantEnd === n.endTick || wantEnd === d.lastDtick) return;
      d.lastDtick = wantEnd;
      this.cb.onEditNotes(this.clipId, [{ id: n.id, endTick: wantEnd }], 'midi-note-resize');
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    const d = this.drag;
    this.drag = null;
    if (d === null) return;
    if (d.mode === 'maybe-marquee' && !d.moved) {
      // Plain click on empty space clears the selection.
      this.sel = new Set();
    }
    if (d.mode === 'marquee' && d.marquee !== null) {
      const m = d.marquee;
      const x0 = Math.min(m.x0, m.x1);
      const x1 = Math.max(m.x0, m.x1);
      const y0 = Math.min(m.y0, m.y1);
      const y1 = Math.max(m.y0, m.y1);
      const hits = this.notes().filter((n) => {
        const ny = this.rowY(n.pitch);
        if (Number.isNaN(ny)) return false;
        const nx = this.tickX(n.startTick);
        const nw = Math.max(3, (n.endTick - n.startTick) * this.tickPerPx());
        return nx < x1 && nx + nw > x0 && ny < y1 && ny + this.state.pxPerKey > y0;
      });
      this.sel = e.shiftKey ? new Set([...this.sel, ...hits.map((n) => n.id)]) : new Set(hits.map((n) => n.id));
      this.saveState();
    }
  };

  private onPointerLeave = (): void => {
    this.canvas.style.cursor = '';
  };

  private onDoubleClick = (e: MouseEvent): void => {
    const { x, y } = this.localXY(e);
    if (x < PR_KEYS_W || y < PR_RULER_H || y >= PR_RULER_H + this.gridH()) return;
    if (this.noteAt(x, y) !== null) return;
    const pitchRaw = this.pitchAtY(y);
    if (pitchRaw === null) return;
    const pitch = nearestScalePitch(pitchRaw, this.args.scale);
    const startTick = this.snapTick(this.cursorTickAt(x));
    const id = `new-${Math.random().toString(36).slice(2, 10)}`;
    this.cb.onAddNote(pitch, startTick, MIDI_PPQ, 100, id);
    // ----- instruments ----- audible place: the new note sounds at once.
    this.cb.onKeyAudition(pitch, pitchName(pitch), 100);
    this.sel = new Set([id]);
  };

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    const { x, y } = this.localXY(e);
    if (y >= PR_RULER_H + this.gridH() || x < PR_KEYS_W) return;
    const note = this.noteAt(x, y);
    if (note === null) return;
    const ids = this.sel.has(note.id) ? [...this.sel] : [note.id];
    this.cb.onDeleteNotes(this.clipId, ids);
    for (const id of ids) this.sel.delete(id);
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const { x, y } = this.localXY(e);
    if (e.ctrlKey || e.metaKey) {
      if (e.shiftKey) {
        // Ctrl+Shift+wheel = vertical zoom (research row 8), cursor-anchored.
        const pitch = this.pitchAtY(y);
        this.state.pxPerKey = Math.min(PPK_MAX, Math.max(PPK_MIN, this.state.pxPerKey * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)));
        if (pitch !== null) {
          const rowsFromBottom = this.rowSpan() - 1 - Math.floor((y - PR_RULER_H) / this.state.pxPerKey);
          this.state.topKey = Math.round(pitch - rowsFromBottom);
        }
        this.clampScroll();
        this.saveState();
        return;
      }
      // Ctrl+wheel = horizontal zoom, cursor tick stays under the cursor.
      const cursorTick = this.xToTick(x);
      this.state.pxPerBeat = Math.min(PBB_MAX, Math.max(PBB_MIN, this.state.pxPerBeat * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)));
      this.state.scrollTick = Math.max(0, cursorTick - (x - PR_KEYS_W) * this.tickPerPx());
      this.clampScroll();
      this.saveState();
      return;
    }
    if (e.shiftKey) {
      // Shift+wheel = horizontal scroll (~one beat per notch).
      this.state.scrollTick = Math.max(0, this.state.scrollTick + (e.deltaY / 100) * MIDI_PPQ);
      this.clampScroll();
      this.saveState();
      return;
    }
    // Plain wheel = vertical scroll (a quarter of the visible rows per notch).
    const dir = e.deltaY > 0 ? -1 : 1;
    const step = Math.max(1, Math.round(this.rowSpan() / 4));
    if (this.args.drum) {
      const idx = PR_DRUM_ROWS.findIndex((r) => r.pitch === this.bottomKey());
      this.state.topKey = this.drumPitchAt(Math.min(this.drumRowMax(), Math.max(0, idx + dir * step)));
    } else {
      this.state.topKey = Math.min(127 - this.rowSpan() + 1, Math.max(0, this.bottomKey() + dir * step));
    }
    this.clampScroll();
    this.saveState();
  };

  private updateCursor(x: number, y: number): void {
    if (y >= PR_RULER_H + this.gridH()) {
      this.canvas.style.cursor = 'ns-resize';
      return;
    }
    if (x < PR_KEYS_W) {
      this.canvas.style.cursor = 'pointer';
      return;
    }
    this.canvas.style.cursor = this.onResizeEdge(x, y) ? 'ew-resize' : this.noteAt(x, y) !== null ? 'move' : 'crosshair';
  }

  // ----- velocity lane -------------------------------------------------------
  /** Velocity from a lane y: bars span [velTop+3, velTop+PR_VEL_H-3],
   * top = 127, bottom = 1. */
  private velFromY(y: number): number {
    const velTop = PR_RULER_H + this.gridH();
    const top = velTop + 3;
    const usable = PR_VEL_H - 6;
    const rel = Math.min(1, Math.max(0, (top + usable - y) / usable));
    return Math.round(1 + rel * 126);
  }

  /** Notes the velocity lane gesture touches (selection-filtered). */
  private velTargetsAt(tick: number): MidiNoteView[] {
    let targets = this.notes().filter((n) => tick >= n.startTick && tick < n.endTick);
    if (this.sel.size > 0) targets = targets.filter((n) => this.sel.has(n.id));
    return targets;
  }

  private applyVelocity(targets: MidiNoteView[], vel: number): void {
    if (targets.length === 0) return;
    this.cb.onEditNotes(
      this.clipId,
      targets.map((n) => ({ id: n.id, velocity: vel })),
      'midi-note-vel',
    );
  }

  // ----- draw ----------------------------------------------------------------
  private scheduleFrame(): void {
    this.raf = requestAnimationFrame(() => {
      this.draw();
      this.scheduleFrame();
    });
  }

  private draw(): void {
    const dprNow = window.devicePixelRatio || 1;
    if (dprNow !== this.lastDpr) this.resize();
    const { ctx } = this;
    const w = this.cssW;
    const h = this.cssH;
    const gridTop = PR_RULER_H;
    const gridH = this.gridH();
    const velTop = PR_RULER_H + gridH;

    ctx.fillStyle = PR_BG;
    ctx.fillRect(0, 0, w, h);

    const rows = this.rowSpan();
    const bottom = this.bottomKey();
    const drumNames = new Map(PR_DRUM_ROWS.map((r) => [r.pitch, r.name]));

    // Pitch lanes + horizontal lines + off-scale dim.
    for (let row = 0; row < rows; row++) {
      const pitch = this.args.drum ? this.drumPitchAt(row) : bottom + row;
      const y = gridTop + (rows - 1 - row) * this.state.pxPerKey;
      const white = this.args.drum ? row % 2 === 0 : isWhitePitch(pitch);
      ctx.fillStyle = white ? PR_LANE_WHITE : PR_LANE_BLACK;
      ctx.fillRect(PR_KEYS_W, y, w - PR_KEYS_W, this.state.pxPerKey);
      if (!this.args.drum && !pitchInScale(pitch, this.args.scale)) {
        ctx.fillStyle = PR_LANE_DIM;
        ctx.fillRect(PR_KEYS_W, y, w - PR_KEYS_W, this.state.pxPerKey);
      }
      ctx.fillStyle = PR_LANE_LINE;
      ctx.fillRect(PR_KEYS_W, Math.round(y) + this.state.pxPerKey - 1, w - PR_KEYS_W, 1);
    }

    // Vertical grid: bars / beats / 16ths (density-gated, ruler-division style).
    const firstTick = this.state.scrollTick;
    const lastTick = this.xToTick(w);
    const pxPerBeat = this.state.pxPerBeat;
    const drawLines = (step: number, color: string, width = 1): void => {
      const first = Math.ceil(firstTick / step) * step;
      ctx.fillStyle = color;
      for (let t = first; t <= lastTick; t += step) {
        ctx.fillRect(Math.round(this.tickX(t)), gridTop, width, gridH + PR_VEL_H);
      }
    };
    if (pxPerBeat >= 12) drawLines(MIDI_PPQ / 4, PR_SUB_LINE); // 16ths
    drawLines(MIDI_PPQ, PR_BEAT_LINE);
    drawLines(BAR_TICKS, PR_BAR_LINE, 2);

    // Loop region (project loop, converted to clip-relative ticks).
    const loop = this.args.loop;
    if (loop.enabled && loop.end > loop.start && this.args.clip !== null) {
      const t0 = samplesToTick(Math.max(0, loop.start - this.args.clip.start), this.args.tempo);
      const t1 = samplesToTick(loop.end - this.args.clip.start, this.args.tempo);
      const lx0 = this.tickX(t0);
      const lx1 = this.tickX(t1);
      if (lx1 > PR_KEYS_W && lx0 < w) {
        ctx.fillStyle = PR_LOOP_FILL;
        ctx.fillRect(Math.max(PR_KEYS_W, lx0), gridTop, Math.min(w, lx1) - Math.max(PR_KEYS_W, lx0), gridH + PR_VEL_H);
        ctx.strokeStyle = PR_LOOP_EDGE;
        ctx.lineWidth = 1;
        ctx.strokeRect(Math.max(PR_KEYS_W, lx0) + 0.5, gridTop + 0.5, Math.min(w, lx1) - Math.max(PR_KEYS_W, lx0) - 1, gridH + PR_VEL_H - 1);
      }
    }

    // Notes.
    for (const n of this.notes()) {
      const ny = this.rowY(n.pitch);
      if (Number.isNaN(ny)) continue;
      const nx = this.tickX(n.startTick);
      const nw = Math.max(3, (n.endTick - n.startTick) * this.tickPerPx());
      if (nx + nw < PR_KEYS_W || nx > w) continue;
      const selected = this.sel.has(n.id);
      ctx.fillStyle = selected ? PR_NOTE_FILL_SELECTED : PR_NOTE_FILL;
      ctx.fillRect(Math.round(nx), Math.round(ny) + 1, Math.round(nw) - 1, Math.max(2, Math.round(this.state.pxPerKey) - 2));
      ctx.strokeStyle = selected ? PR_NOTE_EDGE_SELECTED : PR_NOTE_EDGE;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(nx) + 0.5, Math.round(ny) + 1.5, Math.round(nw) - 2, Math.max(2, Math.round(this.state.pxPerKey) - 3));
    }

    // Velocity lane.
    ctx.fillStyle = PR_VEL_LANE_BG;
    ctx.fillRect(0, velTop, w, PR_VEL_H);
    ctx.fillStyle = PR_LANE_LINE;
    ctx.fillRect(0, velTop, w, 1);
    const velH = PR_VEL_H - 6;
    const anySel = this.sel.size > 0;
    for (const n of this.notes()) {
      const nx = this.tickX(n.startTick);
      const nw = Math.max(3, (n.endTick - n.startTick) * this.tickPerPx());
      if (nx + nw < PR_KEYS_W || nx > w) continue;
      const bh = Math.max(2, (n.velocity / 127) * velH);
      ctx.fillStyle = anySel && this.sel.has(n.id) ? PR_VEL_BAR_SELECTED : PR_VEL_BAR;
      ctx.fillRect(Math.round(nx) + 1, velTop + PR_VEL_H - 3 - bh, Math.max(2, Math.round(nw) - 2), bh);
      ctx.fillStyle = PR_VEL_CAP;
      ctx.fillRect(Math.round(nx) + 1, velTop + PR_VEL_H - 3 - bh, Math.max(2, Math.round(nw) - 2), 2);
    }
    ctx.fillStyle = PR_KEY_LABEL;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('velocity', PR_KEYS_W + 6, velTop + 12);

    // Piano-key column (frozen left).
    ctx.fillStyle = PR_BG;
    ctx.fillRect(0, 0, PR_KEYS_W, h);
    for (let row = 0; row < rows; row++) {
      const pitch = this.args.drum ? this.drumPitchAt(row) : bottom + row;
      const y = gridTop + (rows - 1 - row) * this.state.pxPerKey;
      const pressed = this.auditionPitch !== null && pitch === this.auditionPitch && performance.now() - this.auditionAt < 260;
      if (this.args.drum) {
        ctx.fillStyle = pressed ? 'rgba(20, 184, 166, 0.30)' : '#22262b';
        ctx.fillRect(0, y, PR_KEYS_W, this.state.pxPerKey - 1);
        const name = drumNames.get(pitch) ?? '';
        ctx.fillStyle = pressed ? '#9ff2e6' : name !== '' ? '#aab2bb' : '#565d66';
        ctx.font = '9px system-ui, sans-serif';
        const label = name !== '' ? name : pitchName(pitch);
        ctx.fillText(label.length > 10 ? `${label.slice(0, 9)}…` : label, 4, y + this.state.pxPerKey - 4);
      } else {
        const white = isWhitePitch(pitch);
        ctx.fillStyle = pressed ? PR_KEY_PRESSED : white ? PR_KEY_WHITE : PR_KEY_BLACK;
        ctx.fillRect(0, y, PR_KEYS_W, this.state.pxPerKey - 1);
        ctx.fillStyle = PR_KEY_LINE;
        ctx.fillRect(0, Math.round(y) + this.state.pxPerKey - 1, PR_KEYS_W, 1);
        if (pitch % 12 === 0) {
          ctx.fillStyle = PR_KEY_LABEL;
          ctx.font = '10px system-ui, sans-serif';
          ctx.fillText(pitchName(pitch), PR_KEYS_W - 24, y + this.state.pxPerKey - 3);
        }
      }
    }
    ctx.fillStyle = PR_LANE_LINE;
    ctx.fillRect(PR_KEYS_W - 1, 0, 1, h);

    // Ruler strip: bar numbers (and beats when zoomed in).
    ctx.fillStyle = PR_BG;
    ctx.fillRect(PR_KEYS_W, 0, w - PR_KEYS_W, PR_RULER_H);
    ctx.fillStyle = PR_RULER_TEXT;
    ctx.font = '10px system-ui, sans-serif';
    const firstBar = Math.max(0, Math.floor(firstTick / BAR_TICKS));
    const lastBar = Math.ceil(lastTick / BAR_TICKS);
    for (let bar = firstBar; bar <= lastBar; bar++) {
      const bx = this.tickX(bar * BAR_TICKS);
      if (bx >= PR_KEYS_W - 1 && bx < w) ctx.fillText(String(bar + 1), bx + 4, 12);
    }
    if (pxPerBeat >= 18) {
      const firstBeat = Math.max(0, Math.ceil(firstTick / MIDI_PPQ));
      const lastBeat = Math.ceil(lastTick / MIDI_PPQ);
      for (let b = firstBeat; b <= lastBeat; b++) {
        if (b % BEATS_PER_BAR === 0) continue;
        const bx = this.tickX(b * MIDI_PPQ);
        if (bx >= PR_KEYS_W && bx < w) ctx.fillRect(Math.round(bx), PR_RULER_H - 4, 1, 4);
      }
    }
    ctx.fillStyle = PR_LANE_LINE;
    ctx.fillRect(PR_KEYS_W, PR_RULER_H - 1, w - PR_KEYS_W, 1);

    // Marquee.
    const marquee = this.drag !== null ? this.drag.marquee : null;
    if (marquee !== null) {
      const x0 = Math.min(marquee.x0, marquee.x1);
      const y0 = Math.min(marquee.y0, marquee.y1);
      ctx.fillStyle = PR_MARQUEE_FILL;
      ctx.fillRect(x0, y0, Math.abs(marquee.x1 - marquee.x0), Math.abs(marquee.y1 - marquee.y0));
      ctx.strokeStyle = PR_MARQUEE_STROKE;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(x0 + 0.5, y0 + 0.5, Math.abs(marquee.x1 - marquee.x0) - 1, Math.abs(marquee.y1 - marquee.y0) - 1);
      ctx.setLineDash([]);
    }

    // Playhead (absolute transport position → clip-relative ticks).
    if (this.args.clip !== null) {
      const rel = this.position - this.args.clip.start;
      if (rel >= 0) {
        const t = samplesToTick(rel, this.args.tempo);
        const px = this.tickX(t);
        if (px >= PR_KEYS_W && px <= w) {
          ctx.fillStyle = PR_PLAYHEAD;
          ctx.fillRect(Math.round(px), gridTop, this.playing ? 2 : 1, gridH + PR_VEL_H);
          ctx.beginPath();
          ctx.moveTo(px - 4, gridTop - 6);
          ctx.lineTo(px + 4, gridTop - 6);
          ctx.lineTo(px, gridTop);
          ctx.closePath();
          ctx.fill();
        }
      }
    }

    // Empty / deleted clip state.
    if (this.args.clip === null) {
      ctx.fillStyle = PR_EMPTY_TEXT;
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText('Clip is gone — close the editor (Esc)', PR_KEYS_W + 16, gridTop + 24);
    }
  }

  // ----- probe snapshot --------------------------------------------------------
  /** Read-only geometry + state snapshot for headless probes (__oj.pianoroll). */
  info(): {
    open: boolean;
    clipId: string;
    clipName: string;
    drum: boolean;
    snap: SnapMode;
    tempo: number;
    pxPerBeat: number;
    pxPerKey: number;
    scrollTick: number;
    topKey: number;
    selection: string[];
    scale: { root: number; intervals: number[] } | null;
    keysW: number;
    rulerH: number;
    velH: number;
    grid: { x0: number; y0: number; w: number; h: number };
    notes: Array<{ id: string; pitch: number; name: string; startTick: number; endTick: number; velocity: number; selected: boolean; x: number; y: number; w: number; h: number }>;
  } | null {
    if (this.clipId === '' && this.args.clip === null) return null;
    const gridH = this.gridH();
    return {
      open: true,
      clipId: this.clipId,
      clipName: this.args.clip?.name ?? '',
      drum: this.args.drum,
      snap: this.args.snap,
      tempo: this.args.tempo,
      pxPerBeat: this.state.pxPerBeat,
      pxPerKey: this.state.pxPerKey,
      scrollTick: this.state.scrollTick,
      topKey: this.bottomKey(),
      selection: [...this.sel],
      scale: this.args.scale === null ? null : { root: this.args.scale.root, intervals: [...this.args.scale.intervals] },
      keysW: PR_KEYS_W,
      rulerH: PR_RULER_H,
      velH: PR_VEL_H,
      grid: { x0: PR_KEYS_W, y0: PR_RULER_H, w: this.cssW - PR_KEYS_W, h: gridH },
      notes: this.notes().map((n) => {
        const ny = this.rowY(n.pitch);
        const nx = this.tickX(n.startTick);
        return {
          id: n.id,
          pitch: n.pitch,
          name: pitchName(n.pitch),
          startTick: n.startTick,
          endTick: n.endTick,
          velocity: n.velocity,
          selected: this.sel.has(n.id),
          x: nx,
          y: ny,
          w: Math.max(3, (n.endTick - n.startTick) * this.tickPerPx()),
          h: this.state.pxPerKey - 1,
        };
      }),
    };
  }
}
