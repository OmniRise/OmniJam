/**
 * OmniJam project model: tracks, clips, timeline composition, grid/peaks and
 * time formatting. Pure data + pure functions — fully unit-testable.
 *
 * CLIP WINDOW MODEL (v0.2): trim is a VIEW over the clip's PCM, never a cut.
 * `trimStart` / `trimEnd` are sample offsets carved off the head/tail; the
 * full audio always stays in memory, so undo/redo of a trim restores the
 * complete waveform with zero data loss. Every span consumer reads the
 * window through `clipLength` / `clipEnd` — never `clip.pcm.length`.
 * Fades (`fadeInMs` / `fadeOutMs`, 0–5000 ms) are measured over the WINDOW
 * (what you hear): fade-in ramps from the first window sample, fade-out down
 * to the last. Composition applies both as linear gains; two clips that
 * overlap on one track auto-crossfade (pairwise linear ramps in the overlap
 * zone — see composeTimeline).
 */

import type { FxParams, TrackParams } from '../engine-bridge/types.js';
import { defaultFxParams } from '../engine-bridge/types.js';

/** Fixed project sample rate; the AudioContext is created at this rate.
 * Falls back to the device-native rate at boot when 48 kHz is refused; every
 * consumer reads this binding at runtime, so the whole project domain moves
 * with it. */
export let SAMPLE_RATE = 48_000;
export function setSampleRate(rate: number): void {
  SAMPLE_RATE = Math.max(8000, Math.min(192_000, Math.round(rate)));
}
/** DSP block size (frames) — matches the AudioWorklet quantum. */
export const BLOCK_SIZE = 128;
/** Engine tracks fixed at graph-build time; UI allows adding up to this. */
export const MAX_TRACKS = 8;
/** Beats per bar (v0.1: fixed 4/4). */
export const BEATS_PER_BAR = 4;

/** Per-clip gain bounds (linear). 1 = unity; 2 = +6 dB equivalent. */
export const CLIP_GAIN_MIN = 0;
export const CLIP_GAIN_MAX = 2;

/** Fade length cap per clip, in milliseconds (UI drag + persistence clamp). */
export const FADE_MAX_MS = 5000;
/** Trim never collapses a clip below this many samples (~2.7 ms at 48 kHz),
 * so a dragged edge always leaves a visible, playable sliver. */
export const MIN_CLIP_SAMPLES = 128;

export interface Clip {
  id: string;
  name: string;
  /** Timeline start position in samples. */
  start: number;
  /** Mono PCM of the clip itself (always FULL audio — trim never cuts it). */
  pcm: Float32Array;
  /**
   * Per-clip gain (linear 0–2, default 1). Applied during composition
   * (realtime + export). Edits are immutable: a gain change replaces the
   * clip object, which breaks the sameClipList identity and repaints the
   * timeline bitmap (keyed on gain).
   */
  gain: number;
  /** Samples trimmed off the head of `pcm` (0 = untrimmed). */
  trimStart: number;
  /** Samples trimmed off the tail of `pcm` (0 = untrimmed). */
  trimEnd: number;
  /** Fade-in length in ms (0–5000), measured from the window start. */
  fadeInMs: number;
  /** Fade-out length in ms (0–5000), measured down to the window end. */
  fadeOutMs: number;
}

/** The effective gain of a clip — legacy/missing values read as unity. */
export const clipGain = (c: Pick<Clip, 'gain'>): number =>
  Number.isFinite(c.gain) ? Math.min(CLIP_GAIN_MAX, Math.max(CLIP_GAIN_MIN, c.gain)) : 1;

/** ms <-> samples at the live project rate. */
export const msToSamples = (ms: number): number => Math.round((ms / 1000) * SAMPLE_RATE);
export const samplesToMs = (s: number): number => Math.round((s / SAMPLE_RATE) * 1000);

/** Clamp a fade length to the 0–FADE_MAX_MS domain (non-finite reads as 0). */
export const clampFadeMs = (ms: number): number =>
  Number.isFinite(ms) ? Math.min(FADE_MAX_MS, Math.max(0, Math.round(ms))) : 0;

/**
 * Clamp trim offsets so the window stays inside the PCM with at least
 * MIN_CLIP_SAMPLES playable samples. Pure; used by the trim drag, the split
 * path and both persistence loaders. Non-finite offsets read as 0.
 */
export const clampTrim = (
  pcmLen: number,
  trimStart: number,
  trimEnd: number,
): { trimStart: number; trimEnd: number } => {
  let ts = Number.isFinite(trimStart) ? Math.round(trimStart) : 0;
  let te = Number.isFinite(trimEnd) ? Math.round(trimEnd) : 0;
  ts = Math.min(Math.max(0, ts), Math.max(0, pcmLen - MIN_CLIP_SAMPLES));
  te = Math.min(Math.max(0, te), Math.max(0, pcmLen - MIN_CLIP_SAMPLES - ts));
  return { trimStart: ts, trimEnd: te };
};

/** Playable window length of a clip (pcm minus both trim offsets). */
export const clipLength = (c: Pick<Clip, 'pcm' | 'trimStart' | 'trimEnd'>): number =>
  Math.max(0, c.pcm.length - Math.max(0, Math.floor(c.trimStart)) - Math.max(0, Math.floor(c.trimEnd)));

/** Timeline end sample of a clip (start + window length). */
export const clipEnd = (c: Clip): number => c.start + clipLength(c);

export interface Track {
  id: string;
  name: string;
  gain: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  armed: boolean;
  fx: FxParams;
  clips: Clip[];
  /**
   * Comping pool: every take recorded on this track, oldest first. A take IS
   * a full recorded clip (own PCM, own window fields). The ACTIVE take is the
   * pool member whose clip currently sits in `clips` — derived by id, never
   * stored, so it cannot go stale (see activeTakeOf). Invariant: at most ONE
   * pooled clip is in `clips` at any time; inactive takes live ONLY here and
   * never feed playback/export (engineClipsOf reads `clips` alone).
   */
  takes: Clip[];
  /**
   * ----- rec depth ----- (wave 5) Per-track self-monitor mode (research
   * doc §3, Ableton/Reaper three-way): 'auto' = hear the armed input while
   * it captures, 'in' = always hear it (native only — the web monitor chain
   * exists mid-take only, so web degrades 'in' to 'auto'), 'off' = never
   * (default, feedback-safe). W3a shipped this field as a boolean;
   * `monitorFrom` is the ONE migration point (true → 'auto', false/absent →
   * 'off'). The AUDIBLE side is per-backend: web = the WebAudio
   * mic→destination chain (playback.ts connectMonitor); native = the Rust
   * MonitorBus (engine monitor.rs), whose activity gate (Auto vs In) lives
   * in audio.rs refresh_monitor.
   */
  monitor: MonitorMode;
  /**
   * ----- midi ----- (v0.3-M1) Track content kind: 'audio' (default — the
   * field is OPTIONAL so pre-M1 files/slots load unchanged) or 'midi'.
   * A track is audio OR midi in M1: an audio track holds `clips` (PCM) and
   * never `midiClips`; a midi track holds `midiClips` and its `clips` stays
   * empty — which is exactly why playback skips MIDI silently by
   * construction (engineClipsOf reads `clips` alone and pushes nothing).
   * `trackKindFrom` is the ONE migration point (absent/garbage → 'audio',
   * so unknown future kinds load tolerantly instead of failing the file).
   */
  kind?: TrackKind;
  /**
   * ----- midi ----- (v0.3-M1) MIDI clips (read-only preview in M1 — no
   * piano-roll editing, no synth yet). Only midi tracks carry the field;
   * the data model mirrors engine/src/graph/midi.rs.
   */
  midiClips?: MidiClip[];
  /**
   * ----- instruments ----- (v0.3-M3a) The track's synth voice (one of the
   * five W8b patches, named verbatim after PATCH_NAMES in
   * engine/src/synth/instruments.rs). OPTIONAL for migration safety:
   * absent/garbage reads as 'Grand Piano' (patch 0) — pre-instrument files
   * and slots load unchanged. Persisted in both .omnijam and IndexedDB;
   * `instrumentFrom` is the ONE migration point.
   */
  instrument?: InstrumentName;
}

/** ----- rec depth ----- (wave 5) Self-monitor modes, see {@link Track.monitor}. */
export type MonitorMode = 'auto' | 'in' | 'off';

/**
 * ----- rec depth ----- (wave 5) The ONE monitor migration point: the
 * three-way mode passes through, W3a's legacy boolean migrates
 * (true → 'auto', false → 'off'), anything else reads OFF (feedback-safe).
 */
export const monitorFrom = (v: unknown): MonitorMode => {
  if (v === 'auto' || v === 'in' || v === 'off') return v;
  if (v === true) return 'auto';
  return 'off';
};

// ----- midi ----- (v0.3-M1) ==================================================
/**
 * MIDI data model — the TS mirror of engine/src/graph/midi.rs (PROJECT_PPQ,
 * MidiEvent, tick→seconds). M1 scope: data + files + a read-only timeline
 * preview. NO piano-roll editing, NO synth: MIDI tracks push zero audio
 * clips, so playback and WAV export skip them silently by construction.
 *
 * TEMPO LAW (documented M1 limitation): a clip's ticks convert to seconds
 * through the PROJECT tempo (one fixed tempo). SMF import honours the file's
 * tempo metas for timeline placement, then rescales ticks into project time,
 * so imported placement is correct for any source tempo; a project-wide
 * tempo map is an M2 concern (the Rust TempoMap already carries points).
 */

/** The project-wide PPQ — matches PROJECT_PPQ in engine/src/graph/midi.rs. */
export const MIDI_PPQ = 480;

export type MidiEventKind = 'note_on' | 'note_off' | 'cc' | 'program';

export interface MidiEvent {
  /** Position in PPQ ticks from the clip start (0 = clip start). */
  tick: number;
  kind: MidiEventKind;
  /** MIDI channel 0-15. */
  channel: number;
  /** Note/cc/program number (0-127). */
  byte1: number;
  /** Velocity/cc value (0-127; 0 for program changes). */
  byte2: number;
  /**
   * ----- pianoroll ----- (v0.3-M2a) RUNTIME-ONLY note identity: pairs a
   * note_on with its note_off across edits. Assigned lazily by the piano
   * roll mutation helpers, never persisted (serializeMidiClip whitelists
   * the five SMF fields, so a saved + reloaded clip re-pairs FIFO — the
   * same pairing law the timeline renderer has always applied).
   */
  id?: string;
}

export interface MidiClip {
  id: string;
  name: string;
  /** Timeline start position in samples (same law as audio clips). */
  start: number;
  events: MidiEvent[];
}

/** Track content kind; the ONE migration point (absent/garbage → 'audio'). */
export type TrackKind = 'audio' | 'midi';
export const trackKindFrom = (v: unknown): TrackKind => (v === 'midi' ? 'midi' : 'audio');
/** Effective kind of a track (the field is optional for migration safety). */
export const trackKind = (t: Pick<Track, 'kind'>): TrackKind => (t.kind === 'midi' ? 'midi' : 'audio');
export const isMidiTrack = (t: Pick<Track, 'kind'>): boolean => trackKind(t) === 'midi';

// ----- instruments ----- (v0.3-M3a) per-track synth voice ================
// The five W8b starter patches, named VERBATIM after PATCH_NAMES in
// engine/src/synth/instruments.rs — the array index IS the engine patch id
// (set_instrument). UI labels render these strings; never re-order.
export type InstrumentName = 'Grand Piano' | 'Electric Piano' | 'Strings' | 'Bass' | 'Drum Kit';
export const INSTRUMENT_NAMES: ReadonlyArray<InstrumentName> = [
  'Grand Piano',
  'Electric Piano',
  'Strings',
  'Bass',
  'Drum Kit',
];
export const DEFAULT_INSTRUMENT: InstrumentName = 'Grand Piano';
/** The ONE migration point: absent/garbage/future values → undefined. */
export const instrumentFrom = (v: unknown): InstrumentName | undefined =>
  typeof v === 'string' && (INSTRUMENT_NAMES as ReadonlyArray<string>).includes(v)
    ? (v as InstrumentName)
    : undefined;
/** Effective instrument of a track (the field is optional; absent = default). */
export const trackInstrument = (t: Pick<Track, 'instrument'>): InstrumentName =>
  t.instrument ?? DEFAULT_INSTRUMENT;
/** Engine patch id (wasm set_instrument) for a track's instrument. */
export const trackPatchId = (t: Pick<Track, 'instrument'>): number =>
  INSTRUMENT_NAMES.indexOf(trackInstrument(t));

/** Audition length (samples): short, natural — the engine auto-releases. */
export const AUDITION_DUR_SAMPLES = Math.floor(SAMPLE_RATE * 0.35);

/** Flat parallel-array push shape for engine add_track_midi_clip. */
export interface MidiClipPush {
  /** Timeline start in samples (BigInt-converted at the host boundary). */
  start: number;
  /** Clip length in ticks: the max event tick (min 1 — never zero-length). */
  lenTicks: number;
  ticks: Uint32Array;
  /** Engine kind codes: 0=NoteOn 1=NoteOff 2=Cc 3=Program. */
  kinds: Uint8Array;
  channels: Uint8Array;
  byte1: Uint8Array;
  byte2: Uint8Array;
}

const MIDI_PUSH_KINDS: ReadonlyArray<string> = ['note_on', 'note_off', 'cc', 'program'];

/** Pack a MidiClip for the engine (pure; clamps every field to engine range). */
export const midiClipPushArrays = (clip: MidiClip): MidiClipPush => {
  const n = clip.events.length;
  const ticks = new Uint32Array(n);
  const kinds = new Uint8Array(n);
  const channels = new Uint8Array(n);
  const byte1 = new Uint8Array(n);
  const byte2 = new Uint8Array(n);
  let lenTicks = 1;
  for (let i = 0; i < n; i++) {
    const e = clip.events[i];
    ticks[i] = Math.max(0, Math.min(0xffffffff, Math.floor(e.tick)));
    if (ticks[i] + 1 > lenTicks) lenTicks = ticks[i] + 1;
    kinds[i] = Math.max(0, MIDI_PUSH_KINDS.indexOf(e.kind));
    channels[i] = Math.max(0, Math.min(15, Math.floor(e.channel)));
    byte1[i] = Math.max(0, Math.min(127, Math.floor(e.byte1)));
    byte2[i] = Math.max(0, Math.min(127, Math.floor(e.byte2)));
  }
  return { start: Math.max(0, Math.floor(clip.start)), lenTicks, ticks, kinds, channels, byte1, byte2 };
};

/** Ticks → seconds at the project tempo (single fixed tempo — M1 law). */
export const tickToSeconds = (tick: number, tempo: number): number =>
  (Math.max(0, tick) / MIDI_PPQ) * (60 / Math.max(20, Math.min(300, tempo)));

/** Ticks → samples at the project tempo + project rate (floor). */
export const tickToSamples = (tick: number, tempo: number): number =>
  Math.floor(tickToSeconds(tick, tempo) * SAMPLE_RATE);

/** Samples → ticks at the project tempo + project rate (nearest tick). */
export const samplesToTick = (samples: number, tempo: number): number =>
  Math.round((Math.max(0, samples) / SAMPLE_RATE) * Math.max(20, Math.min(300, tempo)) * (MIDI_PPQ / 60));

/** Clip length in samples: last event tick converted (0 for an empty clip). */
export const midiClipLength = (clip: Pick<MidiClip, 'events'>, tempo: number): number => {
  let end = 0;
  for (const e of clip.events) end = Math.max(end, e.tick);
  return tickToSamples(end, tempo);
};

/** Timeline end sample of a MIDI clip (start + derived length). */
export const midiClipEnd = (clip: MidiClip, tempo: number): number =>
  clip.start + midiClipLength(clip, tempo);

// ----- pianoroll ----- (v0.3-M2a) ============================================
/**
 * Piano-roll editing helpers — pure, immutable views over a MidiClip's
 * note_on/note_off pairs. Editing NEVER invents a second representation:
 * a note IS a pair of events in `clip.events`, addressed at runtime by the
 * optional `id` above. Helpers replace the clip/events objects (copy-on-write,
 * same law as audio clips) so history snapshots stay sound.
 *
 * PAIRING LAW (identical to the timeline renderer + SMF import): note_off
 * pairs with the earliest earlier unpaired note_on carrying the same runtime
 * id, else FIFO per (channel, pitch); an unpaired note_on reads as a note
 * that runs to the clip end (max event tick), and a stray note_off is
 * ignored. Velocity lives on the note_on byte2 (1–127; 0 would be SMF
 * note-off semantics and is clamped away).
 */

/** Hostile-input cap, mirroring the .omnijam serializer's per-clip bound. */
export const PR_MAX_MIDI_EVENTS = 16384;

let noteSeq = 0;
/** Runtime note id factory (never persisted — see {@link MidiEvent.id}). */
export const newMidiNoteId = (): string => `note-${++noteSeq}`;

export interface MidiNoteView {
  id: string;
  pitch: number;
  channel: number;
  /** note_on tick (>= 0). */
  startTick: number;
  /** Paired note_off tick; an unpaired note_on runs to the clip end. */
  endTick: number;
  /** note_on velocity 1–127. */
  velocity: number;
  /** The actual events backing this view (identity, not copies). */
  on: MidiEvent;
  off: MidiEvent | null;
}

/** Pair a clip's events into editable note views (pure, allocation-light). */
export const midiNotesOf = (clip: Pick<MidiClip, 'events'>): MidiNoteView[] => {
  const clipEndTick = Math.max(0, ...clip.events.map((e) => e.tick), 1);
  const openById = new Map<string, MidiNoteView>();
  const openByFifo = new Map<number, MidiNoteView[]>();
  const notes: MidiNoteView[] = [];
  for (const e of clip.events) {
    if (e.kind === 'note_on') {
      const view: MidiNoteView = {
        id: e.id ?? `on:${notes.length}`,
        pitch: e.byte1,
        channel: e.channel,
        startTick: Math.max(0, e.tick),
        endTick: clipEndTick,
        velocity: Math.min(127, Math.max(1, e.byte2 || 1)),
        on: e,
        off: null,
      };
      notes.push(view);
      if (e.id !== undefined) openById.set(e.id, view);
      const key = e.channel * 128 + e.byte1;
      const fifo = openByFifo.get(key);
      if (fifo) fifo.push(view);
      else openByFifo.set(key, [view]);
    } else if (e.kind === 'note_off') {
      let open: MidiNoteView | undefined;
      if (e.id !== undefined) open = openById.get(e.id);
      const key = e.channel * 128 + e.byte1;
      const fifo = openByFifo.get(key);
      if (!open && fifo && fifo.length > 0) open = fifo[0];
      if (open) {
        open.endTick = Math.max(open.startTick + 1, e.tick);
        open.off = e;
        openById.delete(open.on.id ?? '');
        if (fifo) {
          const i = fifo.indexOf(open);
          if (i >= 0) fifo.splice(i, 1);
        }
      }
    }
  }
  return notes;
};

/** Stable tick sort — equal-tick events keep insertion order (SMF writer law). */
const sortMidiEvents = (events: MidiEvent[]): MidiEvent[] => [...events].sort((a, b) => a.tick - b.tick);

const clampByte = (v: number, max: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : 0;

/** Assign runtime ids to every note event lacking one (idempotent). */
export const midiClipEnsureIds = (clip: MidiClip): MidiClip => {
  if (clip.events.every((e) => (e.kind !== 'note_on' && e.kind !== 'note_off') || e.id !== undefined)) {
    return clip;
  }
  const idByRef = new Map<MidiEvent, string>();
  for (const n of midiNotesOf(clip)) {
    idByRef.set(n.on, n.id);
    if (n.off) idByRef.set(n.off, n.id);
  }
  let changed = false;
  const events = clip.events.map((e) => {
    const id = idByRef.get(e);
    if (id !== undefined && e.id !== id) {
      changed = true;
      return { ...e, id };
    }
    return e;
  });
  return changed ? { ...clip, events } : clip;
};

export interface MidiNoteDraft {
  pitch: number;
  startTick: number;
  durTicks: number;
  velocity: number;
  channel?: number;
  /** Pre-allocated id (the caller wants to select the note after adding). */
  id?: string;
}

/** Insert one note (note_on + paired note_off), sorted by tick. Pure. */
export const midiClipAddNote = (clip: MidiClip, draft: MidiNoteDraft): MidiClip | null => {
  if (clip.events.length + 2 > PR_MAX_MIDI_EVENTS) return null;
  const c = midiClipEnsureIds(clip);
  const id = draft.id ?? newMidiNoteId();
  const channel = clampByte(draft.channel ?? 0, 15);
  const pitch = clampByte(draft.pitch, 127);
  const velocity = Math.min(127, Math.max(1, Math.round(draft.velocity || 100)));
  const startTick = Math.max(0, Math.round(Number.isFinite(draft.startTick) ? draft.startTick : 0));
  const durTicks = Math.max(1, Math.round(Number.isFinite(draft.durTicks) ? draft.durTicks : 480));
  const on: MidiEvent = { tick: startTick, kind: 'note_on', channel, byte1: pitch, byte2: velocity, id };
  const off: MidiEvent = { tick: startTick + durTicks, kind: 'note_off', channel, byte1: pitch, byte2: 0, id };
  return { ...c, events: sortMidiEvents([...c.events, on, off]) };
};

export interface MidiNoteEdit {
  id: string;
  pitch?: number;
  startTick?: number;
  /** Wanted end tick; clamps to startTick + 1 minimum. */
  endTick?: number;
  velocity?: number;
}

/**
 * Apply id-addressed edits to the paired events (move = startTick+pitch,
 * resize = endTick, velocity paint = velocity). Unknown ids and unpaired
 * note_offs are skipped; unchanged events keep their references, so a
 * no-op edit returns the SAME clip (cheap for React identity).
 */
export const midiClipEditNotes = (clip: MidiClip, edits: ReadonlyArray<MidiNoteEdit>): MidiClip => {
  if (edits.length === 0) return clip;
  const c = midiClipEnsureIds(clip);
  const editById = new Map(edits.map((e) => [e.id, e]));
  const viewById = new Map(midiNotesOf(c).map((n) => [n.id, n]));
  let changed = false;
  const events = c.events.map((e) => {
    if (e.id === undefined) return e;
    const edit = editById.get(e.id);
    const view = viewById.get(e.id);
    if (!edit || !view) return e;
    const pitch = edit.pitch !== undefined ? clampByte(edit.pitch, 127) : view.pitch;
    const velocity = edit.velocity !== undefined ? Math.min(127, Math.max(1, Math.round(edit.velocity || 1))) : view.velocity;
    const startTick = edit.startTick !== undefined ? Math.max(0, Math.round(edit.startTick)) : view.startTick;
    const endTick = edit.endTick !== undefined ? Math.round(edit.endTick) : view.endTick;
    if (e.kind === 'note_on') {
      if (e.tick === startTick && e.byte1 === pitch && e.byte2 === velocity) return e;
      changed = true;
      return { ...e, tick: startTick, byte1: pitch, byte2: velocity };
    }
    const offTick = Math.max(startTick + 1, endTick);
    if (e.tick === offTick && e.byte1 === pitch) return e;
    changed = true;
    return { ...e, tick: offTick, byte1: pitch };
  });
  return changed ? { ...c, events: sortMidiEvents(events) } : c;
};

/** Delete the notes with these ids (both events of each pair). Pure. */
export const midiClipDeleteNotes = (clip: MidiClip, ids: ReadonlyArray<string>): MidiClip => {
  if (ids.length === 0) return clip;
  const c = midiClipEnsureIds(clip);
  const kill = new Set(ids);
  const dead = new Set<MidiEvent>();
  for (const n of midiNotesOf(c)) {
    if (kill.has(n.id)) {
      dead.add(n.on);
      if (n.off) dead.add(n.off);
    }
  }
  if (dead.size === 0) return c;
  return { ...c, events: c.events.filter((e) => !dead.has(e)) };
};

/**
 * Clone the notes with `ids`, shifted by `byTicks` (Ctrl+D duplicates one
 * bar right = 1920). `newIds` pre-allocates the clone identities so the
 * caller can select them after the mutation (StrictMode-safe: the updater
 * runs twice on the same input and produces the identical result).
 */
export const midiClipDuplicateNotes = (
  clip: MidiClip,
  ids: ReadonlyArray<string>,
  byTicks: number,
  newIds?: ReadonlyArray<string>,
): { clip: MidiClip; newIds: string[] } => {
  const c = midiClipEnsureIds(clip);
  const want = new Set(ids);
  const views = midiNotesOf(c).filter((n) => want.has(n.id));
  if (views.length === 0 || c.events.length + views.length * 2 > PR_MAX_MIDI_EVENTS) {
    return { clip: c, newIds: [] };
  }
  const gen = views.map((_, i) => newIds?.[i] ?? newMidiNoteId());
  const shift = Math.round(Number.isFinite(byTicks) ? byTicks : 0);
  const clones: MidiEvent[] = [];
  views.forEach((n, i) => {
    const onTick = Math.max(0, n.startTick + shift);
    clones.push({ ...n.on, id: gen[i], tick: onTick });
    if (n.off) clones.push({ ...n.off, id: gen[i], tick: Math.max(onTick + 1, n.endTick + shift) });
  });
  return { clip: { ...c, events: sortMidiEvents([...c.events, ...clones]) }, newIds: gen };
};
// ----- end pianoroll -----

/** Highest note pitch in a clip, or null when it has no notes (renderer lane math). */
export const midiNoteRange = (events: ReadonlyArray<MidiEvent>): { min: number; max: number } | null => {
  let min = Infinity;
  let max = -Infinity;
  for (const e of events) {
    if (e.kind === 'note_on' || e.kind === 'note_off') {
      if (e.byte1 < min) min = e.byte1;
      if (e.byte1 > max) max = e.byte1;
    }
  }
  return min <= max ? { min, max } : null;
};

// ----- end midi -----

/**
 * ----- record ux 1 ----- Effective monitor state (pure): ONE input stream
 * feeds the monitor path, so the audible state is "some armed track wants
 * monitoring". Studio pushes this to the host after every arm or monitor
 * mutation; per-backend Auto gating (capture-only audibility) lives host-side.
 */
export const anyArmedMonitor = (tracks: ReadonlyArray<Track>): boolean =>
  tracks.some((t) => t.armed && (t.monitor ?? 'off') !== 'off');

/**
 * ----- rec depth ----- (wave 5) 'In' mode wants the input audible even
 * while nothing is armed or capturing (native only). Armed-INDEPENDENT by
 * definition — this is the flag the native host maps to `always`.
 */
export const anyMonitorAlways = (tracks: ReadonlyArray<Track>): boolean =>
  tracks.some((t) => t.monitor === 'in');

export interface LoopRegion {
  enabled: boolean;
  start: number;
  end: number;
}

export interface Project {
  tempo: number;
  /** Where edits land: free placement, or the tempo grid (beats / bars, 4/4). */
  snap: SnapMode;
  click: boolean;
  /** Count-in length in bars (record ux 2): 0 = off, 1/2 = that many bars
   * of click before the capture. Migrated from the legacy boolean by
   * countInBarsFrom (true → 1 bar, false → off). */
  countInBars: CountInBars;
  /**
   * ----- hear choice ----- (wave 6) What the user hears during a take —
   * the record flow's click/monitor master choice (see {@link HearChoice}).
   * Migrated by hearChoiceFrom; boot default 'click' (count-in click only —
   * the take itself stays silent unless the monitor control or the playback
   * metronome gives something).
   */
  hearChoice: HearChoice;
  /**
   * ----- midi in ----- (v0.3-M4 W9b) Optional quantize-to-grid for MIDI-In
   * recording. 'off' is the DEFAULT and the recorded truth — a non-'off'
   * setting snaps captured ticks at landing time (see midiQuantizeTick).
   * Absent/garbage → 'off' (midiQuantizeFrom).
   */
  midiQuantize?: MidiQuantizeSetting;
  loop: LoopRegion;
  masterGain: number;
  tracks: Track[];
}

let clipSeq = 0;
let trackSeq = 0;
/** Global take counter — take NAMES stay unique across takes, tracks,
 * deletes and lane re-promotes (pool POSITION labels T1/T2 in the lane are
 * derived at render time and may shift on delete; names never do). */
let takeSeq = 0;

export const newClipId = (): string => `clip-${++clipSeq}`;
export const newTrackId = (): string => `track-${++trackSeq}`;
export const nextTakeName = (): string => `Take ${++takeSeq}`;
/** Test-only: reset the module counters. */
export const __resetSequencesForTests = (): void => {
  clipSeq = 0;
  trackSeq = 0;
  takeSeq = 0;
  noteSeq = 0; // ----- pianoroll -----
};

export const makeTrack = (name: string, kind: TrackKind = 'audio'): Track => ({
  id: newTrackId(),
  name,
  gain: 1,
  pan: 0,
  mute: false,
  solo: false,
  armed: false,
  // ----- rec depth ----- self-monitor defaults OFF (feedback-safe);
  // wave 5 widened the W3a boolean to the Auto/In/Off mode.
  monitor: 'off',
  fx: defaultFxParams(),
  clips: [],
  takes: [],
  // ----- midi ----- (v0.3-M1) midi tracks carry midiClips and never audio
  // clips (a track is audio OR midi in M1 — see {@link Track.kind}).
  ...(kind === 'midi' ? { kind: 'midi' as const, midiClips: [] } : {}),
});

export const makeInitialProject = (): Project => ({
  tempo: 120,
  snap: 'beat',
  click: false,
  countInBars: 1,
  hearChoice: 'click',
  loop: { enabled: false, start: 0, end: 0 },
  masterGain: 1,
  // ----- timeline grid -----: brand-new sessions boot EMPTY (BandLab
  // canvas-first): the full-width grid renders immediately over a
  // zero-track canvas with a centered Add Track prompt, and a drop
  // anywhere on the grid creates the first track + clip in one gesture.
  // Saved projects (any track count) load unchanged.
  tracks: [],
});

/** Samples per beat at the given tempo. */
export const samplesPerBeat = (tempo: number): number =>
  (SAMPLE_RATE * 60) / Math.max(20, Math.min(300, tempo));

/** Samples per bar at the given tempo (4/4). */
export const samplesPerBar = (tempo: number): number => samplesPerBeat(tempo) * BEATS_PER_BAR;

/**
 * Recording-aware UI math — THE single source for where a running take
 * sits on the timeline. The live region (timeline.ts) draws with these
 * helpers and the landing path (Studio stopRec) places the clip with the
 * SAME helpers, so what you see while recording is exactly what lands.
 */

/**
 * Timeline anchor of a take: the record start plus the count-in trim,
 * shifted EARLIER by the resolved output-latency offset — but never
 * before the record start itself (offset 0 is bit-identical to the
 * pre-compensation placement: startPos + trim).
 */
export const takeStartSample = (startPos: number, trim: number, latencyOffset: number): number =>
  Math.max(Math.floor(startPos), Math.floor(startPos) + Math.floor(trim) - Math.floor(latencyOffset));

/**
 * Landed length of an in-flight take: captured samples minus the count-in
 * cut (cut clamps to what actually arrived). Equals the pcm length the
 * landed clip will carry: pcm.slice(min(trim, pcm.length)).
 */
export const takeLandedLength = (capturedSamples: number, trim: number): number =>
  Math.max(0, Math.floor(capturedSamples) - Math.floor(trim));

/** Recording readout: m:ss.d elapsed format (`0:07.4`). Rounds in tenths,
 * so 59.96 s reads `1:00.0`, never a bogus `0:60.0`. */
export const formatElapsed = (samples: number): string => {
  const totalTenths = Math.round((Math.max(0, samples) / SAMPLE_RATE) * 10);
  const mm = Math.floor(totalTenths / 600);
  const ss = (totalTenths % 600) / 10;
  return `${mm}:${ss < 10 ? '0' : ''}${ss.toFixed(1)}`;
};

/** Where edits land: free placement, or the tempo grid (beats / bars, 4/4). */
export type SnapMode = 'off' | 'beat' | 'bar';

/** Migrate a persisted snap value to a SnapMode. Old files/slots store a
 * boolean (true = snap to beats); anything unrecognized reads as the
 * 'beat' default. ONE migration point for both .omnijam files and storage. */
export const snapModeFrom = (v: unknown): SnapMode =>
  v === 'off' || v === 'beat' || v === 'bar' ? v : v === false ? 'off' : 'beat';

// ----- record ux 2 -----
/** Count-in length in bars: 0 = off, otherwise 1 or 2 bars of click. */
export type CountInBars = 0 | 1 | 2;

/** Migrate a persisted count-in to CountInBars. Pre-W3b files/slots store a
 * boolean (true = 1 bar, false = off); the extended field stores 0|1|2
 * directly. Anything unrecognized reads as the boot default (1 bar). ONE
 * migration point for .omnijam files, IndexedDB slots and probe fixtures. */
export const countInBarsFrom = (v: unknown): CountInBars =>
  v === 0 || v === 1 || v === 2 ? v : v === false ? 0 : 1;

/** Count-in trim in samples: the configured bar count × one bar (4/4).
 * THE generalized trim — record start, live region and the landing cut
 * all read this instead of assuming one bar. */
export const countInTrim = (bars: CountInBars, tempo: number): number =>
  bars * samplesPerBar(tempo);

/**
 * Count-in transport readout (record ux 2): a UI-computed NEGATIVE
 * bars·beats·sixteenths countdown toward the capture downbeat — Ableton's
 * `-2.1.1 → 1.1.1` pattern. The engine clock cannot run negative
 * (position() is a non-negative sample counter and seeks clamp at 0), so
 * this is display-only math over the SAME window the trim cuts. Returns ''
 * outside the count-in window (trim 0, before start, or capture started).
 */
export const formatCountIn = (pos: number, startPos: number, trim: number, tempo: number): string => {
  const spbBar = samplesPerBar(tempo);
  if (trim <= 0 || spbBar <= 0) return '';
  const elapsed = Math.floor(pos) - Math.floor(startPos);
  if (elapsed < 0 || elapsed >= trim) return '';
  const spb16 = spbBar / 16;
  const totalBars = Math.max(1, Math.round(trim / spbBar));
  const step = Math.min(totalBars * 16 - 1, Math.max(0, Math.floor(elapsed / spb16)));
  const bar = Math.floor(step / 16) - totalBars; // negative — bar 0 does not exist
  const beat = Math.floor((step % 16) / 4) + 1;
  const six = (step % 4) + 1;
  return `${bar}.${beat}.${six} → 1.1.1`;
};

/** Whole bars of count-in left (minimum 1) — the `● count-in 2` readout. */
export const countInBarsRemaining = (pos: number, startPos: number, trim: number, tempo: number): number =>
  Math.max(1, Math.ceil((Math.floor(startPos) + Math.floor(trim) - Math.floor(pos)) / samplesPerBar(tempo)));
// ----- end record ux 2 -----

// ----- hear choice ----- (wave 6)
/**
 * What the user HEARS during a take (founder verdict on v0.2.6 hardware: the
 * forced metronome is unusable — the user must choose):
 *  - 'click'   count-in click sounds; after the capture downbeat, click only
 *              if the playback metronome toggle is on. The per-track Monitor
 *              control still governs self-audibility.
 *  - 'self'    hear yourself (per the track Monitor control) — no click.
 *  - 'both'    count-in click AND yourself; during the take, click only if
 *              the playback metronome toggle is on.
 *  - 'nothing' silent count-in AND silent take (the monitor feed is masked
 *              for the whole flow; 'In' keeps auditioning between takes).
 * The record flow obeys this ALWAYS — the count-in click is NEVER forced
 * (the v0.2.5 "count-in click always sounds" design is rejected). The
 * playback metronome toggle stays as-is for playback.
 */
export type HearChoice = 'click' | 'self' | 'both' | 'nothing';

/**
 * The ONE hear-choice migration point: recognized values pass through,
 * anything else (legacy files, hostile slots) reads the boot default
 * 'click' — the v0.2.6 audible contract minus the forced take-long click.
 */
export const hearChoiceFrom = (v: unknown): HearChoice =>
  v === 'self' || v === 'both' || v === 'nothing' ? v : 'click';

/** Does this choice want the CLICK source at all? */
export const hearWantsClick = (c: HearChoice): boolean => c === 'click' || c === 'both';

/** Does this choice want the SELF (monitor) source at all? */
export const hearWantsSelf = (c: HearChoice): boolean => c === 'self' || c === 'both';

/**
 * The transport "hearing:" chip label while a take runs (pure — the sampler
 * renders it per frame). `clickOn` = the playback metronome toggle;
 * `selfLive` = the track Monitor control currently feeds the bus (AUTO/IN
 * armed, never masked). The click part is windowed to the count-in unless
 * the playback metronome is on.
 */
export const hearChipLabel = (
  choice: HearChoice,
  o: { inCountIn: boolean; clickOn: boolean; selfLive: boolean },
): string => {
  const click = hearWantsClick(choice) && (o.inCountIn || o.clickOn);
  const self = hearWantsSelf(choice) && o.selfLive;
  return `hearing: ${click && self ? 'click + you' : click ? 'click' : self ? 'yourself' : 'nothing'}`;
};
// ----- end hear choice -----

/**
 * Snap a sample position to the project's grid: 'beat' = nearest beat
 * boundary, 'bar' = nearest bar boundary (4/4), 'off' = free placement
 * (rounded to whole samples, clamped at 0). THE one px→grid helper —
 * drop placement, clip drag, trim edges and the split point all go
 * through it; playhead seek deliberately does not.
 */
export const snapToGrid = (pos: number, tempo: number, mode: SnapMode): number => {
  const p = Math.max(0, Math.round(pos));
  if (mode === 'off') return p;
  const grid = mode === 'bar' ? samplesPerBar(tempo) : samplesPerBeat(tempo);
  return Math.max(0, Math.round(p / grid) * grid);
};

/** End sample of a track's content (0 for an empty track). MIDI clips count:
 * the project length covers the whole arrangement (the timeline canvas and
 * the WAV/SMF export lengths both read this). */
export const trackEnd = (track: Track, tempo: number): number => {
  let end = track.clips.reduce((e, c) => Math.max(e, clipEnd(c)), 0);
  for (const m of track.midiClips ?? []) end = Math.max(end, midiClipEnd(m, tempo));
  return end;
};

/** Project length in samples (max over tracks; at least one bar). */
export const projectLength = (tracks: Track[], tempo: number): number => {
  let len = samplesPerBar(tempo);
  for (const t of tracks) len = Math.max(len, trackEnd(t, tempo));
  return len;
};

/**
 * True when both lists hold the SAME clip objects (identity). Every clip
 * edit in this app is immutable — move/trim/fade/split/import/undo all
 * replace the clip object — so identity is a sound signal for "timeline
 * content unchanged". Used by the engine-push memoization to skip recompose.
 */
export const sameClipList = (a: Clip[], b: Clip[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

/**
 * ============================================================================
 * TAKES / COMPING (v0.2)
 * ============================================================================
 * A take is a full recorded clip with its own PCM. Every take recorded on a
 * track joins that track's `takes` pool; the ACTIVE take is the pool member
 * whose clip currently sits in `clips` — derived by id, never stored, so the
 * state cannot lie. Rules that keep the invariant ("at most one pooled clip
 * in clips") true by construction:
 *
 *  - landRecording: the new take joins the pool. When the recording overlaps
 *    at least one pooled take's window, the previous active take's clip
 *    leaves `clips` and the new take's clip enters (stacking). The very
 *    first take also lands its clip (nothing to demote). A recording that
 *    overlaps NO pooled take is plain arrangement material: it enters
 *    `clips` but NOT the pool.
 *  - promoteTake: swaps which pooled clip sits in `clips` (one undo step).
 *  - deleteTake: removes a take from the pool (and its clip, if it was the
 *    active one) — PCM dropped, undoable.
 *  - Timeline edits of the ACTIVE take's clip (trim/fade/gain/move) keep the
 *    pool entry in sync via reconcileTakes, so a re-promote restores exactly
 *    what was on the timeline. Splitting a pooled take EVICTS it from the
 *    pool (evictTakeByClipId, called by the split path): the halves become
 *    arrangement clips, so promoting the take again can never resurrect a
 *    pre-split version over its own halves.
 *  - Timeline-deleting the active take's clip KEEPS the pool entry (the lane
 *    is the archive; promote brings it back).
 *
 * AUDIO TRUTH: inactive takes never enter `clips`, and engineClipsOf reads
 * `clips` alone — so only the active take feeds realtime playback AND every
 * export format. The Rust engine never sees the word "take".
 */

/** The active take: the pool member whose clip is currently in `clips`
 * (at most one by construction), or null when no take is live. */
export const activeTakeOf = (t: Track): Clip | null => {
  if (t.takes.length === 0) return null;
  const ids = new Set(t.clips.map((c) => c.id));
  return t.takes.find((k) => ids.has(k.id)) ?? null;
};

/** True when the clip's trim window overlaps the timeline span [start, end).
 * Pure predicate for the stacking trigger; touches at a boundary do not
 * count (strict inequalities on both sides). */
export const clipOverlapsSpan = (c: Clip, start: number, end: number): boolean =>
  start < clipEnd(c) && c.start < end;

/**
 * Land a freshly recorded take on a track (pure; the single recording-lane
 * rule). `clip` is the complete recorded clip (latency/trim already
 * applied by the caller). Returns the new track — pool and clips updated:
 *
 *  - overlapping a pooled take  -> stacking: take joins the pool, previous
 *    active leaves clips, the new take's clip enters clips (last take wins;
 *    the lane picker decides from here).
 *  - pool empty                 -> first take: joins pool AND clips.
 *  - otherwise (no overlap)     -> plain clip in clips only (arrangement).
 */
export const landRecording = (t: Track, clip: Clip): Track => {
  const stacks = t.takes.some((k) => clipOverlapsSpan(k, clip.start, clip.start + clipLength(clip)));
  if (stacks) {
    const active = activeTakeOf(t);
    return {
      ...t,
      takes: [...t.takes, clip],
      clips: [...t.clips.filter((c) => c.id !== active?.id), clip],
    };
  }
  if (t.takes.length === 0) {
    return { ...t, takes: [clip], clips: [...t.clips, clip] };
  }
  return { ...t, clips: [...t.clips, clip] };
};

/**
 * Make `takeId` the active take: its clip replaces the currently active
 * pooled clip in `clips` (inactive takes are never in `clips`, so at most
 * one swap). Returns null when `takeId` is not in the pool or is already
 * the active take (no-op guard for double clicks).
 */
export const promoteTake = (t: Track, takeId: string): Track | null => {
  const take = t.takes.find((k) => k.id === takeId);
  if (!take) return null;
  const active = activeTakeOf(t);
  if (active?.id === takeId) return null;
  return {
    ...t,
    clips: [...t.clips.filter((c) => c.id !== active?.id), take],
  };
};

/**
 * Delete a take from the pool: PCM reference dropped (undo restores it from
 * the history snapshot). If it was the active take, its clip leaves `clips`
 * too. Returns null when `takeId` is not in the pool.
 */
export const deleteTake = (t: Track, takeId: string): Track | null => {
  if (!t.takes.some((k) => k.id === takeId)) return null;
  return {
    ...t,
    takes: t.takes.filter((k) => k.id !== takeId),
    clips: t.clips.filter((c) => c.id !== takeId),
  };
};

/**
 * Remove the pool entry whose clip id is `clipId` (used by the SPLIT path:
 * splitting a take's clip graduates it to arrangement material). Returns
 * the SAME track reference when nothing matched — cheap for the common case.
 */
export const evictTakeByClipId = (t: Track, clipId: string): Track => {
  if (!t.takes.some((k) => k.id === clipId)) return t;
  return { ...t, takes: t.takes.filter((k) => k.id !== clipId) };
};

/**
 * Keep every pool entry pointing at the SAME object as the timeline clip of
 * that id (per track), so edits made to the active take on the timeline are
 * what a re-promote restores. Runs on EVERY mutateProject — must be a no-op
 * returning identical references when nothing changed (the common case), so
 * the engine push memo and React identity stay quiet. Pure + idempotent:
 * StrictMode may double-invoke the updater, the result is the same.
 *
 * A pool entry whose clip moved to a DIFFERENT track deliberately stays as
 * it was on this track: the pool archives what was recorded here.
 */
export const reconcileTakes = (p: Project): Project => {
  let changed = false;
  const tracks = p.tracks.map((t) => {
    if (t.takes.length === 0) return t;
    const byId = new Map(t.clips.map((c) => [c.id, c]));
    let trackChanged = false;
    const takes = t.takes.map((k) => {
      const live = byId.get(k.id);
      if (live === undefined || live === k) return k;
      trackChanged = true;
      return live;
    });
    if (!trackChanged) return t;
    changed = true;
    return { ...t, takes };
  });
  return changed ? { ...p, tracks } : p;
};

/** Position label of a pooled take in its track's lane (T1, T2, …).
 * An id outside the pool reads "T?" — the lane only renders pooled ids,
 * so this is a visible canary, never a plausible wrong number. */
export const takeLaneLabel = (t: Track, takeId: string): string => {
  const idx = t.takes.findIndex((k) => k.id === takeId);
  return idx >= 0 ? `T${idx + 1}` : 'T?';
};

/**
 * Per-clip crossfade ramps, computed pairwise for a whole track: clips
 * sorted by start; each ADJACENT pair whose windows overlap shares one
 * linear ramp zone spanning the overlap (timeline-sample coordinates). The
 * earlier clip ramps 1 -> 0 across it, the later ramps 0 -> 1. Three-way
 * overlaps chain pairwise ramps; same-start ties resolve by insertion order
 * (stable sort). Clips that do not overlap get no zone — their render is
 * bit-identical to the raw window.
 */
export interface ClipXf {
  xfIn: { zs: number; ze: number } | null;
  xfOut: { zs: number; ze: number } | null;
}

export const clipXfZones = (track: Track): Map<string, ClipXf> => {
  const zones = new Map<string, ClipXf>();
  const order = [...track.clips].sort((a, b) => Math.floor(a.start) - Math.floor(b.start));
  for (const c of order) zones.set(c.id, { xfIn: null, xfOut: null });
  for (let i = 0; i + 1 < order.length; i++) {
    const cur = order[i];
    const next = order[i + 1];
    const zs = Math.max(0, Math.floor(next.start));
    const ze = Math.min(clipEnd(cur), clipEnd(next));
    if (ze > zs) {
      const curXf = zones.get(cur.id);
      const nextXf = zones.get(next.id);
      if (curXf) curXf.xfOut = { zs, ze };
      if (nextXf) nextXf.xfIn = { zs, ze };
    }
  }
  return zones;
};

/**
 * Render ONE clip's audible contribution: the trim window with its own
 * linear fades and any crossfade ramps applied. NOT the per-clip gain —
 * that is applied by the engine (add_track_clip), the single accumulator
 * for realtime playback AND offline export. Zone coordinates arrive in
 * timeline samples and are converted to window-local indices here.
 *
 *   out[local] = pcm[trimStart + local] * ownFade(local) * xfRamp(local)
 *
 * ownFade: fadeInMs ramps 0 -> 1 over the first window samples, fadeOutMs
 * ramps 1 -> 0 over the last; both clamp to the window. Linear curves only
 * — simple, deterministic, documented. No cursor-dependent behaviour.
 */
export const renderClipAudio = (clip: Clip, xf?: ClipXf): Float32Array => {
  const pcmLen = clip.pcm.length;
  const trim = clampTrim(pcmLen, clip.trimStart, clip.trimEnd);
  const winLen = Math.max(0, pcmLen - trim.trimStart - trim.trimEnd);
  const out = new Float32Array(winLen);
  if (winLen === 0) return out;
  const tlStart = Math.max(0, Math.floor(clip.start));
  const fadeIn = Math.min(msToSamples(clip.fadeInMs), winLen);
  const fadeOut = Math.min(msToSamples(clip.fadeOutMs), winLen);
  // Ramp zone bounds in window-local samples (sentinel when absent).
  const ziS = xf?.xfOut ? Math.max(0, xf.xfOut.zs - tlStart) : winLen;
  const ziE = xf?.xfOut ? Math.min(winLen, xf.xfOut.ze - tlStart) : winLen;
  const zoS = xf?.xfIn ? Math.max(0, xf.xfIn.zs - tlStart) : 0;
  const zoE = xf?.xfIn ? Math.min(winLen, xf.xfIn.ze - tlStart) : 0;
  const ziLen = Math.max(1, ziE - ziS);
  const zoLen = Math.max(1, zoE - zoS);
  const hasXfOut = xf?.xfOut != null;
  const hasXfIn = xf?.xfIn != null;
  for (let local = 0; local < winLen; local++) {
    let env = 1;
    if (fadeIn > 0 && local < fadeIn) env *= local / fadeIn;
    if (fadeOut > 0 && local >= winLen - fadeOut) env *= (winLen - local) / fadeOut;
    if (hasXfOut && local >= ziS) env *= (ziE - local) / ziLen;
    if (hasXfIn && local < zoE) env *= (local - zoS) / zoLen;
    out[local] = clip.pcm[trim.trimStart + local] * env;
  }
  return out;
};

/**
 * The per-clip audio+params pushed into the engine — THE audio-truth handoff
 * for BOTH realtime playback (setTrackClips -> add_track_clip) and offline
 * export (export worker -> the same add_track_clip). Fades/trim/crossfade
 * are baked into each clip's samples HERE, once, so every consumer hears
 * identical audio. Every push site MUST go through this helper.
 *
 * ----- midi ----- (v0.3-M1): a MIDI track's `clips` is always empty, so this
 * returns [] and the engine receives NO audio for it — MIDI playback (and
 * its presence in WAV mixdowns) is skipped SILENTLY by construction. There
 * is no synth yet (v0.3-M2); MIDI content reaches the outside world only
 * through SMF export (format 'midi' in io/export.ts). The timeline still
 * renders MIDI clips and their length counts into projectLength.
 */
export const engineClipsOf = (
  t: Track,
): Array<{ start: number; gain: number; pcm: Float32Array }> => {
  const zones = clipXfZones(t);
  return t.clips.map((c) => ({
    start: Math.max(0, Math.floor(c.start)),
    gain: clipGain(c),
    pcm: renderClipAudio(c, zones.get(c.id)),
  }));
};

/**
 * Reference TS composition of a track into a timeline-resident mono buffer
 * of `len` samples (overlaps sum, per-clip gain multiplied, fades/trim/
 * crossfades applied exactly as renderClipAudio does). The LIVE audio path
 * is engineClipsOf -> the engine's add_track_clip (f32 accumulation); this
 * f64 helper exists for unit tests and offline analysis of the same math.
 */
export const composeTimeline = (track: Track, len: number): Float32Array => {
  const out = new Float32Array(Math.max(0, Math.ceil(len)));
  if (out.length === 0) return out;
  const zones = clipXfZones(track);
  for (const clip of track.clips) {
    const rendered = renderClipAudio(clip, zones.get(clip.id));
    const start = Math.max(0, Math.floor(clip.start));
    const end = Math.min(out.length, start + rendered.length);
    // Per-clip gain (parallel card): linear multiplier, unity-safe default.
    const gain = clipGain(clip);
    for (let i = start; i < end; i++) {
      out[i] += rendered[i - start] * gain;
    }
  }
  return out;
};

/**
 * Peak envelope for waveform drawing: `buckets` min/max pairs interleaved
 * (min, max) computed over the PCM.
 */
export const computePeaks = (pcm: Float32Array, buckets: number): Float32Array => {
  const peaks = new Float32Array(Math.max(1, buckets) * 2);
  if (pcm.length === 0 || buckets < 1) return peaks;
  const per = Math.max(1, Math.floor(pcm.length / buckets));
  for (let b = 0; b < buckets; b++) {
    let min = 0;
    let max = 0;
    const start = b * per;
    const end = Math.min(pcm.length, start + per);
    for (let i = start; i < end; i++) {
      const v = pcm[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    peaks[b * 2] = min;
    peaks[b * 2 + 1] = max;
  }
  return peaks;
};

/**
 * Split a clip at an absolute timeline sample; returns the two new clips.
 * Splitting is a pure view change: both halves keep the SAME pcm array
 * (never copied, never cut) and their windows carve the halves — undo of a
 * split therefore cannot lose audio. Fades split by convention: the left
 * half keeps the fade-in, the right keeps the fade-out, and the split edge
 * itself gets no fade on either side.
 */
export const splitClipAt = (clip: Clip, at: number): [Clip, Clip] | null => {
  const rel = Math.round(at - clip.start);
  if (rel <= 0 || rel >= clipLength(clip)) return null;
  const a: Clip = {
    ...clip,
    id: newClipId(),
    name: clip.name,
    trimEnd: clip.pcm.length - clip.trimStart - rel,
    fadeOutMs: 0,
  };
  const b: Clip = {
    ...clip,
    id: newClipId(),
    start: clip.start + rel,
    name: `${clip.name} (2)`,
    trimStart: clip.trimStart + rel,
    fadeInMs: 0,
  };
  return [a, b];
};

// ----- kbd qol -----
/**
 * Duplicate a clip so its LEFT edge lands at `at` (the caller snaps `at`
 * to the source's right edge via snapToGrid — FL/Reaper duplicate law).
 * Pure view change: shares the SAME pcm array by reference (copy-on-write
 * law — nothing copied, nothing mutated in place), fresh id, every other
 * field (name, gain, trims, fades) carried over unchanged.
 */
export const duplicateClipAt = (clip: Clip, at: number): Clip => ({
  ...clip,
  id: newClipId(),
  start: Math.max(0, Math.round(at)),
});

/**
 * Snap-toggle state math (research doc §5 row 5: the `G` key flips the
 * snap selector between 'off' and its last non-off value). Pure: returns
 * the next selector value and the value to remember — switching OFF
 * records where we were; switching back ON restores it. A 'off' in the
 * remembered slot (junk state) falls back to the fresh-project default
 * so the toggle can never restore OFF onto OFF.
 */
export const toggleSnapMode = (
  current: SnapMode,
  lastNonOff: SnapMode,
): { next: SnapMode; remember: SnapMode } => {
  if (current !== 'off') return { next: 'off', remember: current };
  const restore: SnapMode = lastNonOff === 'off' ? 'beat' : lastNonOff;
  return { next: restore, remember: restore };
};

/**
 * Sanitize fade/trim fields read from persistence (hostile files, legacy
 * records): non-finite reads as 0, fades clamp to 0–FADE_MAX_MS, trims clamp
 * into the PCM with a minimum window. Returns exactly the four fields.
 */
export const sanitizeClipTiming = (
  src: { trimStart?: unknown; trimEnd?: unknown; fadeInMs?: unknown; fadeOutMs?: unknown },
  pcmLen: number,
): Pick<Clip, 'trimStart' | 'trimEnd' | 'fadeInMs' | 'fadeOutMs'> => {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const trim = clampTrim(pcmLen, num(src.trimStart), num(src.trimEnd));
  return {
    ...trim,
    fadeInMs: clampFadeMs(num(src.fadeInMs)),
    fadeOutMs: clampFadeMs(num(src.fadeOutMs)),
  };
};

/** Track params mirrored into the engine (gain/pan/mute/solo only). */
export const trackParamsOf = (t: Track): TrackParams => ({
  gain: t.gain,
  pan: t.pan,
  mute: t.mute,
  solo: t.solo,
  fx: t.fx,
});

/** bars.beats.ticks-style position label, plus wall-clock m:ss. */
export const formatPosition = (samples: number, tempo: number): string => {
  const beat = samplesPerBeat(tempo);
  const totalBeats = samples / beat;
  const bar = Math.floor(totalBeats / BEATS_PER_BAR) + 1;
  const beatInBar = Math.floor(totalBeats % BEATS_PER_BAR) + 1;
  const ticks = Math.floor(((totalBeats % 1) * 960) % 960);
  const secs = samples / SAMPLE_RATE;
  const mm = Math.floor(secs / 60);
  const ss = Math.floor(secs % 60);
  return `${bar}.${beatInBar}.${String(ticks).padStart(3, '0')}  ${mm}:${String(ss).padStart(2, '0')}`;
};

// ----- midi in ----- (v0.3-M4 W9b) ===========================================
/**
 * MIDI hardware input support: the quantize-to-grid setting (the record core
 * is UNQUANTIZED — 'off' is the default and the recorded truth), the last
 * MIDI In device (localStorage, sticky across restarts) and the pure
 * capture→clip assembly used by the MIDI record flow (deterministic
 * fake-input-testable without hardware).
 */

/** Quantize grid for MIDI-In recording; 'off' records raw ticks. */
export type MidiQuantizeSetting = 'off' | '1/1' | '1/2' | '1/4' | '1/8' | '1/16' | '1/32';

const MIDI_QUANTIZE_VALUES: readonly MidiQuantizeSetting[] = [
  'off',
  '1/1',
  '1/2',
  '1/4',
  '1/8',
  '1/16',
  '1/32',
];

/** The ONE quantize migration point: absent/garbage → 'off'. */
export const midiQuantizeFrom = (v: unknown): MidiQuantizeSetting =>
  (MIDI_QUANTIZE_VALUES as readonly unknown[]).includes(v) ? (v as MidiQuantizeSetting) : 'off';

const MIDI_QUANTIZE_TICKS: Record<Exclude<MidiQuantizeSetting, 'off'>, number> = {
  '1/1': 4 * MIDI_PPQ,
  '1/2': 2 * MIDI_PPQ,
  '1/4': MIDI_PPQ,
  '1/8': MIDI_PPQ / 2,
  '1/16': MIDI_PPQ / 4,
  '1/32': MIDI_PPQ / 8,
};

/** Snap a captured tick to the grid ('off' keeps the raw tick). */
export const midiQuantizeTick = (tick: number, setting: MidiQuantizeSetting): number => {
  const t = Math.max(0, tick);
  return setting === 'off' ? t : Math.round(t / MIDI_QUANTIZE_TICKS[setting]) * MIDI_QUANTIZE_TICKS[setting];
};

const MIDI_LAST_INPUT_KEY = 'omnijam-midi-last-input';

/** Last chosen MIDI In device (empty = none chosen). */
export const getMidiLastInput = (): string => {
  try {
    return localStorage.getItem(MIDI_LAST_INPUT_KEY) ?? '';
  } catch {
    return '';
  }
};

/** Remember a MIDI In choice; '' clears it. Storage failures stay silent. */
export const setMidiLastInput = (v: string): void => {
  try {
    if (v === '') localStorage.removeItem(MIDI_LAST_INPUT_KEY);
    else localStorage.setItem(MIDI_LAST_INPUT_KEY, v);
  } catch {
    /* storage unavailable — the pick just does not persist */
  }
};

/** One raw captured message: absolute timeline sample + raw MIDI bytes. */
export interface MidiCaptureEvent {
  sampleAt: number;
  bytes: readonly number[];
}

/**
 * Assemble a MidiClip from captured raw messages. Timestamps arrive as
 * absolute timeline samples (drain time minus MIDI-thread age); events
 * before the clip start are the count-in — they compose, never record.
 * note-on-vel-0 lands as note_off (the SMF law); channel voice messages
 * only (note_on/note_off/cc — program/pressure/sysex are honest limits).
 * Fields are exactly the serializeMidiClip whitelist, so the clip
 * round-trips .omnijam persistence unchanged.
 */
export const midiClipFromCapture = (
  id: string,
  name: string,
  clipStartSample: number,
  tempo: number,
  events: readonly MidiCaptureEvent[],
  quantize: MidiQuantizeSetting = 'off',
): MidiClip => {
  const out: MidiEvent[] = [];
  for (const ev of events) {
    const rel = ev.sampleAt - clipStartSample;
    if (rel < 0) continue; // count-in: composes, never recorded
    const status = ev.bytes[0] ?? 0;
    const nib = (status >> 4) & 7;
    const d1 = ev.bytes[1] ?? 0;
    const d2 = ev.bytes[2] ?? 0;
    const tick = midiQuantizeTick(samplesToTick(rel, tempo), quantize);
    if (nib === 1 && d2 > 0) {
      out.push({ tick, kind: 'note_on', channel: status & 15, byte1: d1, byte2: d2 });
    } else if (nib === 1 || nib === 0) {
      out.push({ tick, kind: 'note_off', channel: status & 15, byte1: d1, byte2: nib === 0 ? d2 : 0 });
    } else if (nib === 3) {
      out.push({ tick, kind: 'cc', channel: status & 15, byte1: d1, byte2: d2 });
    }
  }
  out.sort((a, b) => a.tick - b.tick || (a.kind === 'note_off' ? -1 : 1));
  return { id, name, start: clipStartSample, events: out };
};
