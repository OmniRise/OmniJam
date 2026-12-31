/**
 * .omnijam project files: JSON container with the project state plus
 * base64-encoded mono Float32 PCM per clip. Deliberately independent from the
 * IndexedDB autosave — the only shared contract is the state/project.ts model.
 *
 * Format (version 1):
 * {
 *   version: 1,
 *   meta: { app: 'OmniJam', savedAt: <ISO date> },
 *   project: {
 *     tempo, snap ('off'|'beat'|'bar'; v1 files store a boolean — migrated
 *     true→'beat', false→'off'), click, countIn, masterGain, loop,
 *     tracks: [{ ..., clips: [...], takes?: [...] }]   // takes = comping pool (additive)
 *   },
 *   audio: [{ clipId, sampleRate, pcm: <base64 of little-endian Float32> }]
 * }
 */

import {
  CLIP_GAIN_MAX,
  CLIP_GAIN_MIN,
  SAMPLE_RATE,
  sanitizeClipTiming,
  snapModeFrom,
  countInBarsFrom,
  hearChoiceFrom,
  instrumentFrom,
  isMidiTrack,
  trackKindFrom,
  monitorFrom,
  type Clip,
  type LoopRegion,
  type MidiClip,
  type MidiEvent,
  type Project,
  type SnapMode,
  type Track,
} from '../state/project.js';
import { defaultFxParams, type FxParams } from '../engine-bridge/types.js';

/** Current on-disk format version. Bump on breaking changes. */
export const OMNIJAM_FORMAT_VERSION = 1;

export interface OmnijamMeta {
  app: string;
  savedAt: string;
}

export interface SerializedClip {
  id: string;
  name: string;
  start: number;
  /** Per-clip gain (linear 0–2). Absent on v1 files written before clip gain — reads as unity. */
  gain?: number;
  /** Trim window (samples off head/tail). Absent on older v1 files — reads as untrimmed. */
  trimStart?: number;
  trimEnd?: number;
  /** Per-clip fades in ms (0–5000). Absent on older v1 files — reads as none. */
  fadeInMs?: number;
  fadeOutMs?: number;
}

export interface SerializedTrack {
  id: string;
  name: string;
  gain: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  armed: boolean;
  fx: FxParams;
  clips: SerializedClip[];
  /** Comping pool. Absent on files written before takes (v1) — reads as none. */
  takes?: SerializedClip[];
  /**
   * ----- record ux 1 ----- Per-track self-monitor flag (Auto mapping).
   * Additive: absent on older files — reads as OFF. Unknown-field readers
   * (older builds) ignore it, so new files stay loadable there too.
   *
   * ----- rec depth ----- (wave 5) LEGACY shape: kept as a boolean and
   * always written, so pre-W5 builds keep reading our files. The three-way
   * mode rides `monitorMode` (see below); on load monitorMode wins.
   */
  monitor?: boolean;
  /**
   * ----- rec depth ----- (wave 5) 'auto' | 'in' | 'off'. Written
   * alongside the legacy boolean (countInBars dual-write pattern);
   * `monitorFrom` validates on read — junk reads as OFF.
   */
  monitorMode?: string;
  /**
   * ----- midi ----- (v0.3-M1) Track content kind. Additive: absent on
   * pre-M1 files — reads as 'audio'. Unknown values (future kinds) read as
   * 'audio' too (trackKindFrom) — unknown-kind tolerance, the file loads.
   */
  kind?: string;
  /** ----- midi ----- (v0.3-M1) MIDI clips. Additive; absent reads as none. */
  midiClips?: SerializedMidiClip[];
  /**
   * ----- instruments ----- (v0.3-M3a) Synth patch name. Additive; absent or
   * garbage reads as none → the track default ('Grand Piano'). Validated
   * against INSTRUMENT_NAMES on load — unknown future names never poison a
   * track (instrumentFrom is the migration point).
   */
  instrument?: string;
}

/** ----- midi ----- (v0.3-M1) Persisted MIDI event (mirror of the model). */
export interface SerializedMidiEvent {
  tick: number;
  kind: string;
  channel: number;
  byte1: number;
  byte2: number;
}

/** ----- midi ----- (v0.3-M1) Persisted MIDI clip (no PCM — events only). */
export interface SerializedMidiClip {
  id: string;
  name: string;
  start: number;
  events: SerializedMidiEvent[];
}

export interface SerializedProject {
  tempo: number;
  /** v2+ writes a SnapMode; v1 files carry a boolean — accepted on read. */
  snap: SnapMode | boolean;
  click: boolean;
  /** Legacy boolean count-in (true = 1 bar). New files still write it so
   * pre-W3b builds keep reading our files; readers accept either field. */
  countIn?: boolean;
  /** Count-in length in bars, 0|1|2 (record ux 2). Absent on pre-W3b
   * files — migrated from the boolean by countInBarsFrom. */
  countInBars?: number;
  /** ----- hear choice ----- (wave 6) What to hear while a take runs;
   * absent on pre-W6c files — hearChoiceFrom migrates (default 'click'). */
  hearChoice?: string;
  masterGain: number;
  loop: LoopRegion;
  tracks: SerializedTrack[];
}

export interface OmnijamAudioEntry {
  clipId: string;
  sampleRate: number;
  /** base64 of little-endian Float32 samples. */
  pcm: string;
}

export interface OmnijamFile {
  version: number;
  meta: OmnijamMeta;
  project: SerializedProject;
  audio: OmnijamAudioEntry[];
}

/** Typed failure the caller can surface on the status line. */
export type ProjectReadError =
  | { code: 'parse'; message: string }
  | { code: 'version'; message: string }
  | { code: 'shape'; message: string }
  | { code: 'audio'; message: string };

export type ProjectReadResult =
  | { ok: true; project: Project }
  | { ok: false; error: ProjectReadError };

/**
 * Encode at most 2 MB of raw bytes per base64 chunk. The size must be a
 * multiple of 3 bytes — otherwise chunk boundaries carry base64 padding and
 * concatenating the chunks produces an invalid stream.
 */
const PCM_CHUNK_BYTES = 2_097_120; // 2 MiB rounded down to a multiple of 3
const PCM_CHUNK_FLOATS = PCM_CHUNK_BYTES / 4;
/** btoa() input is built in slices — strings beyond ~128 KB get slow. */
const B64_SLICE = 0x8000;
const EXTENSION = '.omnijam';

/**
 * base64-encode little-endian Float32 PCM in bounded chunks. DataView is used
 * explicitly so the encoding is endian-stable regardless of the host.
 */
export function encodePcmBase64(pcm: Float32Array): string {
  const out: string[] = [];
  const bytes = new Uint8Array(Math.min(PCM_CHUNK_BYTES, pcm.byteLength));
  const view = new DataView(bytes.buffer);
  for (let offset = 0; offset < pcm.length; offset += PCM_CHUNK_FLOATS) {
    const count = Math.min(PCM_CHUNK_FLOATS, pcm.length - offset);
    for (let i = 0; i < count; i++) {
      view.setFloat32(i * 4, pcm[offset + i], true);
    }
    const slice = bytes.subarray(0, count * 4);
    let bin = '';
    for (let i = 0; i < slice.length; i += B64_SLICE) {
      bin += String.fromCharCode(...slice.subarray(i, i + B64_SLICE));
    }
    out.push(btoa(bin));
  }
  return out.join('');
}

/** Inverse of encodePcmBase64. Returns null on malformed base64 or length. */
export function decodePcmBase64(b64: string): Float32Array | null {
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  if (bin.length % 4 !== 0) return null;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = new Float32Array(bin.length / 4);
  for (let i = 0; i < out.length; i++) {
    const v = view.getFloat32(i * 4, true);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  return out;
}

/** Strip the PCM out of a project into the plain-JSON file structure. */
export function serializeProject(project: Project): OmnijamFile {
  const audio: OmnijamAudioEntry[] = [];
  const emittedIds = new Set<string>();
  const pushAudio = (c: Clip): void => {
    // The active take sits in BOTH `clips` and the pool (same clip) — its
    // audio entry is emitted once, keyed by id; the parser fills both roles
    // from the same table.
    if (emittedIds.has(c.id)) return;
    emittedIds.add(c.id);
    audio.push({
      clipId: c.id,
      sampleRate: SAMPLE_RATE,
      pcm: encodePcmBase64(c.pcm),
    });
  };
  const serializeClip = (c: Clip): SerializedClip => {
    pushAudio(c);
    return {
      id: c.id,
      name: c.name,
      start: c.start,
      gain: c.gain,
      trimStart: c.trimStart,
      trimEnd: c.trimEnd,
      fadeInMs: c.fadeInMs,
      fadeOutMs: c.fadeOutMs,
    };
  };
  const tracks: SerializedTrack[] = project.tracks.map((t) => ({
    id: t.id,
    name: t.name,
    gain: t.gain,
    pan: t.pan,
    mute: t.mute,
    solo: t.solo,
    armed: t.armed,
    // ----- rec depth ----- (wave 5) dual-write: the legacy boolean keeps
    // pre-W5 readers shape-clean; monitorMode carries Auto/In/Off and wins
    // on load (same pattern as the countInBars migration).
    monitor: t.monitor !== 'off',
    monitorMode: t.monitor,
    // ----- midi ----- (v0.3-M1): the kind field is additive and always
    // written; pre-M1 readers ignore it (old files stay loadable there too).
    kind: trackKindFrom(t.kind),
    fx: { ...t.fx },
    clips: t.clips.map(serializeClip),
    takes: t.takes.map(serializeClip),
    // ----- midi ----- (v0.3-M1): midi clips ride as plain JSON (no PCM
    // table entry — they have no audio). Audio tracks write nothing here.
    ...(isMidiTrack(t) ? { midiClips: (t.midiClips ?? []).map(serializeMidiClip) } : {}),
    // ----- instruments ----- (v0.3-M3a) additive: written when set only.
    ...(t.instrument !== undefined ? { instrument: t.instrument } : {}),
  }));
  return {
    version: OMNIJAM_FORMAT_VERSION,
    meta: { app: 'OmniJam', savedAt: new Date().toISOString() },
    project: {
      tempo: project.tempo,
      snap: project.snap,
      click: project.click,
      // record ux 2: BOTH fields — the legacy boolean keeps pre-W3b builds
      // able to read our files, countInBars is the new truth (0|1|2).
      countIn: project.countInBars > 0,
      countInBars: project.countInBars,
      // ----- hear choice ----- (wave 6): the record flow's audible choice.
      hearChoice: project.hearChoice,
      masterGain: project.masterGain,
      loop: { ...project.loop },
      tracks,
    },
    audio,
  };
}

/** Build the download Blob for a .omnijam file. */
export function projectFileBlob(project: Project): Blob {
  const file = serializeProject(project);
  return new Blob([JSON.stringify(file)], { type: 'application/json' });
}

/**
 * Serialize and trigger a browser download named `<name>.omnijam`.
 * Pure DOM, no user prompt — same flow as the WAV/MP3 export path.
 */
export function writeProjectFile(project: Project, name = 'project'): void {
  const safe =
    name
      .replace(/[^\w.-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 80) || 'project';
  const url = URL.createObjectURL(projectFileBlob(project));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safe}${EXTENSION}`;
  a.click();
  URL.revokeObjectURL(url);
}

/** Read a File as text, with a FileReader fallback for locked Blob reads. */
async function readFileText(file: File): Promise<string> {
  try {
    return await file.text();
  } catch {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
      reader.readAsText(file);
    });
  }
}

const fail = (
  code: ProjectReadError['code'],
  message: string,
): ProjectReadResult => ({ ok: false, error: { code, message } });

// ----- midi ----- (v0.3-M1) -------------------------------------------------
/** Hostile-file cap: one MIDI clip never carries more events than this
 * (a 16k-event clip is ~13 min of 16th notes at 120 BPM — far beyond real
 * imports; the SMF importer itself is bounded by the 8 MB file cap). */
const MAX_MIDI_EVENTS_PER_CLIP = 16384;
/** Tick sanity bound (the Rust model stores u32 ticks). */
const MAX_MIDI_TICK = 2_147_483_647;

const clampMidiByte = (v: number, max: number): number =>
  Math.min(max, Math.max(0, Math.floor(v)));

/** Persist one MIDI clip (plain JSON — events only, no PCM table entry). */
export function serializeMidiClip(c: MidiClip): SerializedMidiClip {
  return {
    id: c.id,
    name: c.name,
    start: c.start,
    events: c.events.map((e) => ({
      tick: e.tick,
      kind: e.kind,
      channel: e.channel,
      byte1: e.byte1,
      byte2: e.byte2,
    })),
  };
}

/**
 * Validate + rebuild a persisted MIDI clip array. Same hostile-file law as
 * the audio path: required fields invalid / unknown event kinds / non-finite
 * numbers are CORRUPT (honest error); out-of-domain numbers clamp (the file
 * still loads). Absent `midiClips` reads as none (pre-M1 files).
 */
function parseMidiClipEntries(
  rawList: unknown[],
  label: string,
): { ok: true; clips: MidiClip[] } | { ok: false; error: ProjectReadError } {
  const bad = (message: string): { ok: false; error: ProjectReadError } => ({
    ok: false,
    error: { code: 'shape', message },
  });
  const clips: MidiClip[] = [];
  for (const mRaw of rawList) {
    if (typeof mRaw !== 'object' || mRaw === null) {
      return bad(`Corrupt .omnijam file${label}: a MIDI clip entry is invalid.`);
    }
    const m = mRaw as Record<string, unknown>;
    if (!isStr(m.id) || !isStr(m.name) || !isNum(m.start) || !Array.isArray(m.events)) {
      return bad(`Corrupt .omnijam file${label}: a MIDI clip entry is invalid.`);
    }
    if (m.events.length > MAX_MIDI_EVENTS_PER_CLIP) {
      return bad(`Corrupt .omnijam file${label}: MIDI clip "${m.name}" has too many events (${m.events.length}).`);
    }
    const events: MidiEvent[] = [];
    for (const eRaw of m.events) {
      if (typeof eRaw !== 'object' || eRaw === null) {
        return bad(`Corrupt .omnijam file${label}: MIDI clip "${m.name}" has an invalid event.`);
      }
      const e = eRaw as Record<string, unknown>;
      const kind = e.kind;
      if (
        !isNum(e.tick) ||
        !isNum(e.channel) ||
        !isNum(e.byte1) ||
        !isNum(e.byte2) ||
        (kind !== 'note_on' && kind !== 'note_off' && kind !== 'cc' && kind !== 'program')
      ) {
        return bad(`Corrupt .omnijam file${label}: MIDI clip "${m.name}" has an invalid event.`);
      }
      events.push({
        tick: Math.min(MAX_MIDI_TICK, Math.max(0, Math.floor(e.tick))),
        kind,
        channel: clampMidiByte(e.channel, 15),
        byte1: clampMidiByte(e.byte1, 127),
        byte2: clampMidiByte(e.byte2, 127),
      });
    }
    clips.push({ id: m.id, name: m.name, start: m.start, events });
  }
  return { ok: true, clips };
}
// ----- end midi -----

/**
 * Validate + rebuild one clip array (`clips` or the takes pool) from parsed
 * JSON. Both roles share EXACTLY the same contract: required id/name/start,
 * additive gain/trim/fade fields (absent = defaults), and a mandatory audio
 * entry keyed by clip id. Returns either the rebuilt clips or a typed
 * failure naming the role ("clip" / "take") for honest error lines.
 */
function parseClipEntries(
  rawList: unknown[],
  role: 'clip' | 'take',
  label: string,
  pcmById: Map<string, Float32Array>,
): { ok: true; clips: Clip[] } | { ok: false; error: ProjectReadError } {
  const bad = (message: string): { ok: false; error: ProjectReadError } => ({
    ok: false,
    error: { code: 'shape', message },
  });
  const clips: Clip[] = [];
  for (const cRaw of rawList) {
    if (typeof cRaw !== 'object' || cRaw === null) {
      return bad(`Corrupt .omnijam file${label}: a ${role} entry is invalid.`);
    }
    const c = cRaw as Record<string, unknown>;
    if (!isStr(c.id) || !isStr(c.name) || !isNum(c.start)) {
      return bad(`Corrupt .omnijam file${label}: a ${role} entry is invalid.`);
    }
    // Clip gain is additive (v1 files predate it): absent = unity. Present
    // but non-numeric is a corrupt entry, consistent with the other fields.
    if (c.gain !== undefined && !isNum(c.gain)) {
      return bad(`Corrupt .omnijam file${label}: a ${role} entry is invalid.`);
    }
    // Trim/fade fields are additive the same way (v1 files predate them):
    // absent = untrimmed / no fade; present but non-numeric = corrupt.
    if (
      (c.trimStart !== undefined && !isNum(c.trimStart)) ||
      (c.trimEnd !== undefined && !isNum(c.trimEnd)) ||
      (c.fadeInMs !== undefined && !isNum(c.fadeInMs)) ||
      (c.fadeOutMs !== undefined && !isNum(c.fadeOutMs))
    ) {
      return bad(`Corrupt .omnijam file${label}: a ${role} entry is invalid.`);
    }
    const pcm = pcmById.get(c.id);
    if (pcm === undefined) {
      return {
        ok: false,
        error: {
          code: 'audio',
          message: `Corrupt .omnijam file${label}: ${role} "${c.name}" (${c.id}) has no audio data.`,
        },
      };
    }
    clips.push({
      id: c.id,
      name: c.name,
      start: c.start,
      pcm,
      gain: c.gain ?? 1,
      // Trim clamps into the decoded PCM (min window); fades clamp to 0–5000 ms.
      ...sanitizeClipTiming(c, pcm.length),
    });
  }
  return { ok: true, clips };
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStr = (v: unknown): v is string => typeof v === 'string';

// Hardening caps for hostile files. Legit projects sit far below every limit
// (the UI allows 8 tracks; a 3-minute 48 kHz mono clip is ~44M base64 chars).
const MAX_TRACKS_IN_FILE = 64;
const MAX_CLIPS_PER_TRACK = 512;
const MAX_AUDIO_ENTRIES = 4096;
const MAX_B64_CHARS_PER_ENTRY = 134_217_728; // 128M chars ≈ 96 MB of PCM
const MAX_TOTAL_B64_CHARS = 1_342_177_280; // ≈ 1 GB of PCM across all clips
const MAX_FILE_BYTES = 1_500_000_000; // 1.5 GB .omnijam file precheck

/** Validate and rebuild a Project from parsed .omnijam JSON text. */
export function parseProjectFileText(text: string, fileName?: string): ProjectReadResult {
  const label = fileName ? ` "${fileName}"` : '';
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('parse', `Not a valid .omnijam project file${label}: it is not readable JSON.`);
  }
  if (typeof raw !== 'object' || raw === null) {
    return fail('shape', `Not a valid .omnijam project file${label}.`);
  }
  const obj = raw as Record<string, unknown>;

  if (!isNum(obj.version)) {
    return fail('shape', `Not a valid .omnijam project file${label}: missing format version.`);
  }
  if (obj.version > OMNIJAM_FORMAT_VERSION) {
    return fail(
      'version',
      `This project was saved in a newer OmniJam format (v${obj.version}); ` +
        `this app supports v${OMNIJAM_FORMAT_VERSION}. Update OmniJam to open it.`,
    );
  }
  if (obj.version < 1) {
    return fail('version', `Unsupported .omnijam format version ${obj.version}${label}.`);
  }

  const p = obj.project;
  if (typeof p !== 'object' || p === null) {
    return fail('shape', `Corrupt .omnijam file${label}: the "project" section is missing.`);
  }
  const proj = p as Record<string, unknown>;
  if (!Array.isArray(proj.tracks)) {
    return fail('shape', `Corrupt .omnijam file${label}: no tracks.`);
  }
  if (
    !isNum(proj.tempo) ||
    !(typeof proj.snap === 'boolean' || proj.snap === 'off' || proj.snap === 'beat' || proj.snap === 'bar') ||
    !isBool(proj.click) ||
    // record ux 2: legacy boolean OR the bar-count field (0|1|2) — at least
    // one must be valid; unknown/corrupt values fail the file honestly.
    (!isBool(proj.countIn) &&
      !(isNum(proj.countInBars) && (proj.countInBars === 0 || proj.countInBars === 1 || proj.countInBars === 2))) ||
    !isNum(proj.masterGain)
  ) {
    return fail('shape', `Corrupt .omnijam file${label}: project settings are incomplete.`);
  }
  const loopRaw = proj.loop;
  if (
    typeof loopRaw !== 'object' ||
    loopRaw === null ||
    !isBool((loopRaw as Record<string, unknown>).enabled) ||
    !isNum((loopRaw as Record<string, unknown>).start) ||
    !isNum((loopRaw as Record<string, unknown>).end)
  ) {
    return fail('shape', `Corrupt .omnijam file${label}: loop region is invalid.`);
  }
  const loop = loopRaw as unknown as LoopRegion;

  if (proj.tracks.length > MAX_TRACKS_IN_FILE) {
    return fail('shape', `Corrupt .omnijam file${label}: too many tracks (${proj.tracks.length}).`);
  }

  // Audio table keyed by clip id.
  const pcmById = new Map<string, Float32Array>();
  if (obj.audio !== undefined) {
    if (!Array.isArray(obj.audio)) {
      return fail('shape', `Corrupt .omnijam file${label}: the audio table is invalid.`);
    }
    if (obj.audio.length > MAX_AUDIO_ENTRIES) {
      return fail('audio', `Corrupt .omnijam file${label}: too many audio entries.`);
    }
    let totalB64 = 0;
    for (const entry of obj.audio) {
      if (typeof entry !== 'object' || entry === null) continue;
      const e = entry as Record<string, unknown>;
      if (!isStr(e.clipId) || !isStr(e.pcm)) continue;
      if (e.pcm.length > MAX_B64_CHARS_PER_ENTRY) {
        return fail('audio', `Corrupt .omnijam file${label}: audio of clip "${e.clipId}" is unreasonably large.`);
      }
      totalB64 += e.pcm.length;
      if (totalB64 > MAX_TOTAL_B64_CHARS) {
        return fail('audio', `Corrupt .omnijam file${label}: total audio is unreasonably large.`);
      }
      const pcm = decodePcmBase64(e.pcm);
      if (pcm === null) {
        return fail('audio', `Corrupt .omnijam file${label}: audio data of clip "${e.clipId}" is damaged.`);
      }
      pcmById.set(e.clipId, pcm);
    }
  }

  const tracks: Track[] = [];
  for (const tRaw of proj.tracks) {
    if (typeof tRaw !== 'object' || tRaw === null) {
      return fail('shape', `Corrupt .omnijam file${label}: a track entry is invalid.`);
    }
    const t = tRaw as Record<string, unknown>;
    if (!isStr(t.id) || !isStr(t.name) || !Array.isArray(t.clips)) {
      return fail('shape', `Corrupt .omnijam file${label}: a track entry is invalid.`);
    }
    if (
      !isNum(t.gain) ||
      !isNum(t.pan) ||
      !isBool(t.mute) ||
      !isBool(t.solo) ||
      !isBool(t.armed) ||
      typeof t.fx !== 'object' ||
      t.fx === null
    ) {
      return fail('shape', `Corrupt .omnijam file${label}: track "${t.name}" is incomplete.`);
    }
    const fxRaw = t.fx as Record<string, unknown>;
    const fx = defaultFxParams();
    const writable = fx as unknown as Record<keyof FxParams, boolean | number>;
    for (const key of Object.keys(fx) as (keyof FxParams)[]) {
      const v = fxRaw[key];
      if (typeof v === 'boolean' || typeof v === 'number') {
        writable[key] = v;
      }
    }
    if (t.clips.length > MAX_CLIPS_PER_TRACK) {
      return fail('shape', `Corrupt .omnijam file${label}: track "${t.name}" has too many clips.`);
    }
    const parsedClips = parseClipEntries(t.clips, 'clip', label, pcmById);
    if (!parsedClips.ok) return { ok: false, error: parsedClips.error };
    // Takes pool: additive (v1 files predate it) — absent reads as none.
    let takes: Clip[] = [];
    if (t.takes !== undefined) {
      if (!Array.isArray(t.takes)) {
        return fail('shape', `Corrupt .omnijam file${label}: track "${t.name}" has an invalid takes pool.`);
      }
      if (t.takes.length > MAX_CLIPS_PER_TRACK) {
        return fail('shape', `Corrupt .omnijam file${label}: track "${t.name}" has too many takes.`);
      }
      const parsedTakes = parseClipEntries(t.takes, 'take', label, pcmById);
      if (!parsedTakes.ok) return { ok: false, error: parsedTakes.error };
      takes = parsedTakes.clips;
    }
    // ----- midi ----- (v0.3-M1): midiClips additive; absent reads as none.
    // UNKNOWN-KIND TOLERANCE: the kind field migrates through trackKindFrom
    // (absent/garbage/future values → 'audio'), but a track that CARRIES midi
    // clips loads as a midi track regardless — shape wins over the label, so
    // no hostile or forward-versioned kind can silently strand MIDI content.
    const kind = trackKindFrom(t.kind);
    let midiClips: MidiClip[] = [];
    if (t.midiClips !== undefined) {
      if (!Array.isArray(t.midiClips)) {
        return fail('shape', `Corrupt .omnijam file${label}: track "${t.name}" has an invalid midiClips pool.`);
      }
      if (t.midiClips.length > MAX_CLIPS_PER_TRACK) {
        return fail('shape', `Corrupt .omnijam file${label}: track "${t.name}" has too many MIDI clips.`);
      }
      const parsedMidi = parseMidiClipEntries(t.midiClips, label);
      if (!parsedMidi.ok) return { ok: false, error: parsedMidi.error };
      midiClips = parsedMidi.clips;
    }
    const midiTrack = midiClips.length > 0 || kind === 'midi';
    // ----- instruments ----- (v0.3-M3a): additive; absent/garbage reads as
    // none → the track default. Unknown future names never fail the file.
    const instrument = instrumentFrom(t.instrument);
    tracks.push({
      id: t.id,
      name: t.name,
      gain: t.gain,
      pan: t.pan,
      mute: t.mute,
      solo: t.solo,
      armed: t.armed,
      // ----- rec depth ----- (wave 5) monitorMode wins over the legacy
      // boolean; monitorFrom is the ONE migration point (junk → OFF).
      monitor: monitorFrom(t.monitorMode ?? t.monitor),
      fx,
      clips: parsedClips.clips,
      takes,
      ...(midiTrack ? { kind: 'midi' as const, midiClips } : {}),
      ...(instrument !== undefined ? { instrument } : {}),
    });
  }

  return {
    ok: true,
    project: {
      tempo: clampNum(proj.tempo, 120, 20, 300),
      // Boolean (v1) → mode migration; corrupt values already rejected above.
      snap: snapModeFrom(proj.snap),
      click: proj.click,
      // Boolean (pre-W3b) → bar-count migration; corrupt values already
      // rejected above. countInBars wins when present.
      countInBars: countInBarsFrom(proj.countInBars ?? proj.countIn),
      // ----- hear choice ----- (wave 6): ONE migration point, absent/garbage
      // reads the boot default 'click'.
      hearChoice: hearChoiceFrom(proj.hearChoice),
      masterGain: clampNum(proj.masterGain, 1, 0, 4),
      loop: {
        enabled: loop.enabled,
        start: clampNum(loop.start, 0, 0, Number.MAX_SAFE_INTEGER),
        end: clampNum(loop.end, 0, 0, Number.MAX_SAFE_INTEGER),
      },
      tracks: tracks.map((t) => ({
        ...t,
        gain: clampNum(t.gain, 1, 0, 4),
        pan: clampNum(t.pan, 0, -1, 1),
        clips: t.clips.map((c) => ({
          ...c,
          start: clampNum(c.start, 0, 0, Number.MAX_SAFE_INTEGER),
          gain: clampNum(c.gain, 1, CLIP_GAIN_MIN, CLIP_GAIN_MAX),
        })),
        takes: t.takes.map((c) => ({
          ...c,
          start: clampNum(c.start, 0, 0, Number.MAX_SAFE_INTEGER),
          gain: clampNum(c.gain, 1, CLIP_GAIN_MIN, CLIP_GAIN_MAX),
        })),
        // ----- midi ----- (v0.3-M1): start clamps like every clip start —
        // but ONLY on tracks that carry midi clips (audio tracks keep the
        // field absent, exactly as a pre-M1 file has it).
        ...(t.midiClips?.length
          ? { midiClips: t.midiClips.map((m) => ({ ...m, start: clampNum(m.start, 0, 0, Number.MAX_SAFE_INTEGER) })) }
          : {}),
      })),
    },
  };
}

/** Clamp a parsed number into a sane domain (hostile files carry 1e308s). */
function clampNum(v: number, fallback: number, min: number, max: number): number {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** Read + validate a .omnijam File chosen or dropped by the user. */
export async function readProjectFile(file: File): Promise<ProjectReadResult> {
  // Cheap precheck before pulling a hostile file into memory as text.
  if (file.size > MAX_FILE_BYTES) {
    return fail(
      'shape',
      `Not a valid .omnijam project file${file.name ? ` "${file.name}"` : ''}: ${(file.size / 1e6).toFixed(0)} MB is far beyond any real project.`,
    );
  }
  let text: string;
  try {
    text = await readFileText(file);
  } catch (err) {
    return fail('parse', `Could not read "${file.name}" (${file.size} bytes): ${String(err)}`);
  }
  return parseProjectFileText(text, file.name);
}
