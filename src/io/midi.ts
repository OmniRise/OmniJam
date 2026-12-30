/**
 * ----- midi ----- (v0.3-M1) Standard MIDI File I/O for the UI: parse format
 * 0/1, write format 1 (PPQ 480, tempo meta from the project).
 *
 * Byte-format rules mirror engine/src/io/smf.rs — the Rust module is the
 * reference implementation; both are pinned to identical bytes by their test
 * suites (the vitest reference fixture equals the cargo one).
 *
 * IMPORT TEMPO LAW: the file's tempo metas (including mid-file changes) are
 * honoured for tick→seconds placement — every event lands at its REAL source
 * seconds converted to project samples — then ticks are rescaled into project
 * time (PROJECT_PPQ under the project tempo) via samplesToTick. EXPORT LAW:
 * format 1, PPQ 480, one tempo meta from the project tempo; audio tracks are
 * NOT converted — a mixed project exports only its MIDI tracks (stated in
 * the export dialog).
 */

import {
  MIDI_PPQ,
  newClipId,
  samplesToTick,
  type MidiEvent,
  type Project,
  type Track,
} from '../state/project.js';

/** Hostile-file cap: a real .mid is a few hundred KB at most. */
export const SMF_MAX_BYTES = 8 * 1024 * 1024;

/** Honest failure codes — every one renders a real reason on the status line. */
export type MidiIoError =
  | 'not-smf'
  | 'truncated'
  | 'unsupported-format'
  | 'unsupported-timing'
  | 'bad-event';

const ERROR_MESSAGES: Record<MidiIoError, string> = {
  'not-smf': 'not a Standard MIDI File (no MThd header)',
  truncated: 'the file ends in the middle of a chunk or event',
  'unsupported-format': 'SMF format 2 is not supported (only format 0 and 1)',
  'unsupported-timing': 'SMPTE-timed MIDI files are not supported (ticks-per-quarter only)',
  'bad-event': 'corrupt MIDI event stream',
};

/** One parsed event at its RAW tick (file PPQ units — the importer rescales). */
export interface SmfRawEvent {
  tick: number;
  kind: 'note_on' | 'note_off' | 'cc' | 'program' | 'tempo';
  /** MIDI channel 0-15 (0 for tempo metas). */
  channel: number;
  byte1: number;
  byte2: number;
  /** Tempo metas only: microseconds per quarter note. */
  usecPerQuarter?: number;
}

export interface SmfParsedTrack {
  events: SmfRawEvent[];
}

export interface SmfFile {
  format: number;
  /** Ticks per quarter note (SMPTE timing rejected at parse). */
  ppq: number;
  tracks: SmfParsedTrack[];
}

export type SmfParseResult =
  | { ok: true; file: SmfFile }
  | { ok: false; code: MidiIoError; message: string };

const fail = (code: MidiIoError): SmfParseResult => ({
  ok: false,
  code,
  message: ERROR_MESSAGES[code],
});

/** Read a variable-length quantity; returns [value, bytes consumed]. */
function readVlq(data: Uint8Array, pos: { i: number }): number | null {
  let value = 0;
  for (let n = 0; n < 4; n++) {
    const byte = data[pos.i++];
    if (byte === undefined) return null;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return value;
  }
  return null; // longer than 4 bytes
}

const dataByteCount = (status: number): number => {
  const nib = (status >> 4) & 0x07;
  return nib === 0x04 || nib === 0x05 ? 1 : 2; // program + channel pressure carry one
};

/** Parse one MTrk body (raw ticks, running status honoured — mirrors Rust). */
function parseTrackBody(data: Uint8Array): SmfParsedTrack | null {
  const events: SmfRawEvent[] = [];
  const pos = { i: 0 };
  let tick = 0;
  let running = -1;
  while (pos.i < data.length) {
    const delta = readVlq(data, pos);
    if (delta === null) return null;
    tick += delta;
    if (tick > 0xffff_ffff) return null; // the model stores u32 ticks
    let status = data[pos.i];
    if (status === undefined) return null;
    if (status < 0x80) {
      if (running < 0x80) return null; // data byte with no running status
      status = running;
    } else {
      pos.i += 1;
      if (status >= 0x80 && status < 0xf0) running = status;
    }
    if (status === 0xf0 || status === 0xf7) {
      const len = readVlq(data, pos);
      if (len === null || pos.i + len > data.length) return null;
      pos.i += len;
    } else if (status === 0xff) {
      const meta = data[pos.i++];
      if (meta === undefined) return null;
      const len = readVlq(data, pos);
      if (len === null || pos.i + len > data.length) return null;
      if (meta === 0x51 && len === 3) {
        const usec = ((data[pos.i] << 16) | (data[pos.i + 1] << 8) | data[pos.i + 2]) >>> 0;
        events.push({ tick, kind: 'tempo', channel: 0, byte1: 0, byte2: 0, usecPerQuarter: usec });
      }
      pos.i += len;
      if (meta === 0x2f) break; // end of track
    } else if (status === 0xf1 || status === 0xf3) {
      pos.i += 1; // system common: fixed data bytes, not modeled
    } else if (status === 0xf2) {
      pos.i += 2;
    } else if (status === 0xf6 || (status >= 0xf8 && status <= 0xfe)) {
      // Tune request / realtime: zero data bytes, running status unaffected.
    } else {
      const count = dataByteCount(status);
      const bytes: number[] = [0, 0];
      for (let k = 0; k < count; k++) {
        const v = data[pos.i++];
        if (v === undefined || v > 0x7f) return null;
        bytes[k] = v;
      }
      const channel = status & 0x0f;
      // Nibbles: 0=note-off, 1=note-on, 2=poly pressure, 3=CC, 4=program,
      // 5=channel pressure, 6=bend.
      const nib = (status >> 4) & 0x07;
      if (nib === 0x00) {
        events.push({ tick, kind: 'note_off', channel, byte1: bytes[0], byte2: bytes[1] });
      } else if (nib === 0x01) {
        // Note-on with velocity 0 IS a note-off (spec law).
        events.push(
          bytes[1] === 0
            ? { tick, kind: 'note_off', channel, byte1: bytes[0], byte2: 0 }
            : { tick, kind: 'note_on', channel, byte1: bytes[0], byte2: bytes[1] },
        );
      } else if (nib === 0x03) {
        events.push({ tick, kind: 'cc', channel, byte1: bytes[0], byte2: bytes[1] });
      } else if (nib === 0x04) {
        events.push({ tick, kind: 'program', channel, byte1: bytes[0], byte2: 0 });
      }
      // Poly pressure / bend: consumed for correctness, not modeled in M1.
    }
  }
  return { events };
}

/** Parse a Standard MIDI File (format 0 or 1). Honest typed failures. */
export function parseSmf(bytes: Uint8Array): SmfParseResult {
  if (bytes.length < 14) return fail('not-smf');
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'MThd') return fail('not-smf');
  const be32 = (o: number): number => ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
  const be16 = (o: number): number => ((bytes[o] << 8) | bytes[o + 1]) >>> 0;
  const headerLen = be32(4);
  if (headerLen < 6 || bytes.length < 8 + headerLen) return fail('truncated');
  const format = be16(8);
  if (format > 1) return fail('unsupported-format');
  const division = be16(12);
  if ((division & 0x8000) !== 0 || division === 0) return fail('unsupported-timing');
  const file: SmfFile = { format, ppq: division, tracks: [] };
  let pos = 8 + headerLen;
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const len = be32(pos + 4);
    pos += 8;
    if (pos + len > bytes.length) return fail('truncated');
    if (id === 'MTrk') {
      const track = parseTrackBody(bytes.subarray(pos, pos + len));
      if (track === null) return fail('truncated');
      file.tracks.push(track);
    }
    pos += len;
  }
  if (file.tracks.length === 0) return fail('not-smf');
  return { ok: true, file };
}

/** Every tempo change across tracks, sorted by tick: [tick, usec/quarter]. */
function tempoChanges(file: SmfFile): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const t of file.tracks) {
    for (const e of t.events) {
      if (e.kind === 'tempo' && typeof e.usecPerQuarter === 'number') out.push([e.tick, e.usecPerQuarter]);
    }
  }
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

/** Absolute seconds at `tick` under the file's tempo points (walks segments). */
function secondsAtTick(tick: number, points: Array<[number, number]>, ppq: number): number {
  let secs = 0;
  for (let k = 0; k + 1 < points.length; k++) {
    const [startTick, usec] = points[k];
    const [nextTick] = points[k + 1];
    if (startTick >= tick) break;
    const segEnd = Math.min(nextTick, tick);
    secs += ((segEnd - startTick) * (usec / 1_000_000)) / ppq;
  }
  const [lastTick, lastUsec] = points[points.length - 1] ?? [0, 500_000];
  if (lastTick < tick) secs += ((tick - lastTick) * (lastUsec / 1_000_000)) / ppq;
  return secs;
}

export interface SmfImportTrack {
  name: string;
  events: MidiEvent[];
}

export type SmfImportResult =
  | { ok: true; tracks: SmfImportTrack[]; eventCount: number }
  | { ok: false; message: string };

/**
 * Convert a .mid file into import-ready MIDI tracks: one track per SMF
 * musical track (tracks carrying no channel events are skipped — the usual
 * format-1 tempo track), events rescaled into project time. HONEST FAILURES:
 * every parse error names the real reason; a file with no musical events
 * says so.
 */
export function smfToProjectTracks(
  bytes: Uint8Array,
  fileName: string,
  projectTempo: number,
): SmfImportResult {
  const parsed = parseSmf(bytes);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const file = parsed.file;
  const points = tempoChanges(file).map(
    ([tick, usec]) => [tick, usec === 0 ? 500_000 : usec] as [number, number],
  );
  if (points.length === 0 || points[0][0] !== 0) points.unshift([0, 500_000]);
  const scale = (MIDI_PPQ * projectTempo) / 60;
  const base = fileName.replace(/\.[^.]+$/, '').trim() || 'Imported';
  const tracks: SmfImportTrack[] = [];
  let eventCount = 0;
  file.tracks.forEach((t) => {
    const events: MidiEvent[] = [];
    for (const e of t.events) {
      if (e.kind === 'tempo') continue;
      const tick = Math.min(2_147_483_647, Math.max(0, Math.floor(secondsAtTick(e.tick, points, file.ppq) * scale)));
      events.push({ tick, kind: e.kind, channel: e.channel, byte1: e.byte1, byte2: e.byte2 });
    }
    if (events.length === 0) return; // tempo-only track — nothing to show
    // Name by MUSICAL track order (tempo-only tracks never consume a number).
    tracks.push({ name: tracks.length === 0 ? base.slice(0, 40) : `${base.slice(0, 36)} ${tracks.length + 1}`, events });
    eventCount += events.length;
  });
  if (tracks.length === 0) {
    return { ok: false, message: 'the file has no notes or MIDI events to import' };
  }
  return { ok: true, tracks, eventCount };
}

/**
 * ----- export ----- Render the project's MIDI tracks as a format-1 SMF:
 * PPQ 480, one tempo meta from the project tempo, one track per MIDI track
 * (clips merged: each clip's ticks offset by its timeline start). Audio
 * tracks are NOT converted — a mixed project exports only its MIDI tracks.
 * Deterministic: events stably sort by tick, so identical projects produce
 * identical bytes (matches write_smf_format1 in the engine bit for bit).
 */
export function exportSmfFormat1(
  project: Project,
): { ok: true; bytes: Uint8Array; trackCount: number; eventCount: number } | { ok: false; message: string } {
  const midiTracks = project.tracks.filter((t) => t.kind === 'midi' && (t.midiClips?.length ?? 0) > 0);
  if (midiTracks.length === 0) {
    return { ok: false, message: 'no MIDI tracks with clips to export — MIDI export writes MIDI tracks only' };
  }
  const tracks = midiTracks.map((t) => mergeTrackClips(t, project.tempo));
  const eventCount = tracks.reduce((n, evs) => n + evs.length, 0);
  return { ok: true, bytes: writeSmfFormat1(MIDI_PPQ, project.tempo, tracks), trackCount: midiTracks.length, eventCount };
}

/** Merge a MIDI track's clips into one sorted event list in project ticks. */
function mergeTrackClips(track: Track, tempo: number): MidiEvent[] {
  const clips = [...(track.midiClips ?? [])].sort((a, b) => Math.floor(a.start) - Math.floor(b.start));
  const all: MidiEvent[] = [];
  for (const clip of clips) {
    const offset = samplesToTick(Math.max(0, Math.floor(clip.start)), tempo);
    for (const e of clip.events) {
      all.push({ ...e, tick: Math.min(2_147_483_647, offset + Math.max(0, Math.floor(e.tick))) });
    }
  }
  // Stable sort: equal-tick events keep their clip order (deterministic).
  all.sort((a, b) => a.tick - b.tick);
  return all;
}

/** Write a variable-length quantity. */
function writeVlq(out: number[], value: number): void {
  const groups: number[] = [];
  let v = Math.max(0, Math.floor(value));
  do {
    groups.push(v & 0x7f);
    v >>= 7;
  } while (v > 0);
  for (let k = groups.length - 1; k >= 0; k--) {
    out.push(groups[k] | (k === 0 ? 0x00 : 0x80));
  }
}

const EVENT_STATUS: Record<MidiEvent['kind'], number> = {
  note_on: 0x90,
  note_off: 0x80,
  cc: 0xb0,
  program: 0xc0,
};

/**
 * Render a format-1 SMF: PPQ division, tempo meta (from `tempoBpm`) in
 * track 0, then one track per entry of `tracks` (the byte-level twin of
 * `write_smf_format1` in engine/src/io/smf.rs).
 */
export function writeSmfFormat1(ppq: number, tempoBpm: number, tracks: MidiEvent[][]): Uint8Array {
  const out: number[] = [];
  // Header.
  for (const ch of 'MThd') out.push(ch.charCodeAt(0));
  pushBe32(out, 6);
  pushBe16(out, 1); // format 1
  pushBe16(out, tracks.length + 1);
  pushBe16(out, ppq);
  // Track 0: the tempo meta (project tempo) + end-of-track.
  const bpm = Number.isFinite(tempoBpm) ? Math.min(300, Math.max(20, tempoBpm)) : 120;
  const usec = Math.min(0xff_ff_ff, Math.max(1, Math.round(60_000_000 / bpm)));
  const t0: number[] = [0x00, 0xff, 0x51, 0x03, (usec >> 16) & 0xff, (usec >> 8) & 0xff, usec & 0xff, 0x00, 0xff, 0x2f, 0x00];
  pushTrack(out, t0);
  // Musical tracks: events stably sort by tick FIRST (byte parity with
  // write_smf_format1 — identical input, identical bytes).
  for (const events of tracks) {
    const sorted = [...events].sort((a, b) => a.tick - b.tick);
    const body: number[] = [];
    let last = 0;
    for (const e of sorted) {
      writeVlq(body, Math.max(0, e.tick) - last);
      last = Math.max(0, e.tick);
      body.push(EVENT_STATUS[e.kind] | (e.channel & 0x0f));
      body.push(e.byte1 & 0x7f);
      if (e.kind !== 'program') body.push(e.byte2 & 0x7f);
    }
    body.push(0x00, 0xff, 0x2f, 0x00); // end of track
    pushTrack(out, body);
  }
  return new Uint8Array(out);
}

function pushTrack(out: number[], body: number[]): void {
  for (const ch of 'MTrk') out.push(ch.charCodeAt(0));
  pushBe32(out, body.length);
  out.push(...body);
}

function pushBe32(out: number[], v: number): void {
  out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

function pushBe16(out: number[], v: number): void {
  out.push((v >> 8) & 0xff, v & 0xff);
}

/** A fresh MIDI clip id (same generator family as audio clips). */
export const newMidiClipId = (): string => newClipId();
