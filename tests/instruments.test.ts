/**
 * ----- instruments ----- (v0.3-M3a) per-track synth voice:
 * model helpers (patch ids, migration point, push packing), .omnijam
 * persistence round-trip, and source contracts for the audible wiring
 * (Studio push + audition, EngineHost synth members, native honesty).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AUDITION_DUR_SAMPLES,
  DEFAULT_INSTRUMENT,
  INSTRUMENT_NAMES,
  instrumentFrom,
  makeInitialProject,
  makeTrack,
  midiClipPushArrays,
  trackInstrument,
  trackPatchId,
  type MidiClip,
  type Project,
} from '../src/state/project.js';
import { parseProjectFileText, serializeProject } from '../src/io/project-file.js';

const midiClip = (): MidiClip => ({
  id: 'mc-1',
  name: 'riff',
  start: 96000,
  events: [
    { tick: 0, kind: 'note_on', channel: 0, byte1: 60, byte2: 100 },
    { tick: 240, kind: 'note_off', channel: 0, byte1: 60, byte2: 0 },
    { tick: 480, kind: 'cc', channel: 0, byte1: 7, byte2: 96 },
    { tick: 960, kind: 'program', channel: 0, byte1: 4, byte2: 0 },
  ],
});

const midiProject = (instrument?: string): Project => {
  const t = makeTrack('Synth');
  t.kind = 'midi';
  t.midiClips = [midiClip()];
  if (instrument !== undefined) {
    (t as unknown as { instrument?: string }).instrument = instrument;
  }
  const p = makeInitialProject();
  p.tracks = [t];
  return p;
};

const readSrc = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('instrument model', () => {
  it('maps the five W8b patch names to engine patch ids (PATCH_NAMES order)', () => {
    expect(INSTRUMENT_NAMES).toEqual(['Grand Piano', 'Electric Piano', 'Strings', 'Bass', 'Drum Kit']);
    INSTRUMENT_NAMES.forEach((n, i) => {
      const t = makeTrack('m');
      t.instrument = n;
      expect(trackPatchId(t)).toBe(i);
      expect(trackInstrument(t)).toBe(n);
    });
  });

  it('absent/garbage reads as the default piano — the ONE migration point', () => {
    const t = makeTrack('m');
    expect(t.instrument).toBeUndefined();
    expect(trackInstrument(t)).toBe(DEFAULT_INSTRUMENT);
    expect(trackPatchId(t)).toBe(0);
    expect(instrumentFrom('Theremin')).toBeUndefined();
    expect(instrumentFrom(42)).toBeUndefined();
    expect(instrumentFrom(null)).toBeUndefined();
    expect(instrumentFrom('Drum Kit')).toBe('Drum Kit');
  });

  it('audition length is short, positive and sub-second', () => {
    expect(AUDITION_DUR_SAMPLES).toBeGreaterThan(0);
    expect(AUDITION_DUR_SAMPLES).toBeLessThan(48000);
  });
});

describe('midi push packing (engine add_track_midi_clip shape)', () => {
  it('packs flat arrays with engine kind codes and max-tick length', () => {
    const p = midiClipPushArrays(midiClip());
    expect(p.start).toBe(96000);
    expect(p.lenTicks).toBe(961); // last event tick 960 → len 961 (never zero)
    expect(Array.from(p.kinds)).toEqual([0, 1, 2, 3]); // NoteOn NoteOff Cc Program
    expect(Array.from(p.ticks)).toEqual([0, 240, 480, 960]);
    expect(Array.from(p.byte1)).toEqual([60, 60, 7, 4]);
    expect(Array.from(p.byte2)).toEqual([100, 0, 96, 0]);
    expect(Array.from(p.channels)).toEqual([0, 0, 0, 0]);
  });

  it('clamps out-of-range fields and never emits a zero length', () => {
    const p = midiClipPushArrays({
      id: 'x',
      name: 'x',
      start: -5,
      events: [{ tick: -9, kind: 'note_on', channel: 99, byte1: 300, byte2: -3 }],
    });
    expect(p.start).toBe(0);
    expect(Array.from(p.ticks)).toEqual([0]);
    expect(p.lenTicks).toBe(1);
    expect(Array.from(p.kinds)).toEqual([0]); // unknown kind → NoteOn floor? no: -1 → 0
    expect(Array.from(p.channels)).toEqual([15]);
    expect(Array.from(p.byte1)).toEqual([127]);
    expect(Array.from(p.byte2)).toEqual([0]);
  });
});

describe('instrument persistence (.omnijam)', () => {
  it('survives serialize → parse', () => {
    const back = parseProjectFileText(JSON.stringify(serializeProject(midiProject('Bass'))));
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    const t = back.project.tracks[0];
    expect(t?.instrument).toBe('Bass');
    expect(t?.midiClips?.length).toBe(1);
  });

  it('drops garbage instrument names on load (migration point)', () => {
    const file = serializeProject(midiProject('Theremin'));
    const written = (file.project.tracks[0] as unknown as { instrument?: string }).instrument;
    expect(written).toBe('Theremin'); // written verbatim
    const back = parseProjectFileText(JSON.stringify(file));
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.project.tracks[0]?.instrument).toBeUndefined();
    expect(trackInstrument(back.project.tracks[0] ?? makeTrack('x'))).toBe('Grand Piano');
  });

  it('a pre-instrument file loads with the field absent', () => {
    const file = serializeProject(midiProject('Drum Kit'));
    delete (file.project.tracks[0] as unknown as { instrument?: string }).instrument;
    const back = parseProjectFileText(JSON.stringify(file));
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.project.tracks[0]?.instrument).toBeUndefined();
  });
});

describe('wiring contracts (audible path)', () => {
  it('Studio pushes the synth surface through the host with optional calls', () => {
    const s = readSrc('../src/pages/Studio.tsx');
    expect(s).toContain('host.setTrackInstrument?.(i, trackPatchId(t))');
    expect(s).toContain('host.setTrackMidi?.(i, (t.midiClips ?? []).map(midiClipPushArrays), project.tempo)');
    expect(s).toContain('auditionNote?.(cur.trackIdx, pitch, velocity, AUDITION_DUR_SAMPLES)');
    // Push memo covers the synth surface (instrument + midi + tempo).
    expect(s).toContain('entry.patch === t.instrument');
    expect(s).toContain('entry.tempo === project.tempo');
  });

  it('piano roll fires the audition on keys, place and drag-pitch', () => {
    const pr = readSrc('../src/canvas/pianoroll.ts');
    expect(pr.match(/this\.cb\.onKeyAudition\(/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('EngineHost implements the synth members (web audible path)', () => {
    const pb = readSrc('../src/audio/playback.ts');
    expect(pb).toContain('note_audition');
    expect(pb).toContain('add_track_midi_clip');
    expect(pb).toContain('renderParkedAudition');
  });

  it('native host stays WITHOUT synth members (?. no-ops until src-tauri lands)', () => {
    const nh = readSrc('../src/audio/native-host.ts');
    expect(nh).not.toContain('setTrackInstrument');
    expect(nh).not.toContain('note_audition');
    expect(nh).not.toContain('setTrackMidi');
  });

  it('io both surfaces persist the additive instrument field', () => {
    expect(readSrc('../src/io/project-file.ts')).toContain('instrumentFrom(t.instrument)');
    const st = readSrc('../src/io/storage.ts');
    expect(st).toContain("...(t.instrument !== undefined ? { instrument: t.instrument } : {})");
    expect(st).toContain('instrumentFrom(t.instrument)');
  });
});
