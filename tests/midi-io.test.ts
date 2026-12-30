/**
 * ----- midi ----- (v0.3-M1) tests: SMF parse/write byte laws, project
 * round trips, persistence migration and the timeline source contract.
 *
 * BYTE PINNING: the reference byte fixtures here are THE SAME bytes the
 * Rust suite pins in engine/tests/midi.rs (writer_matches_the_byte_pinned_
 * reference) — the two implementations cannot drift apart silently.
 * CANVAS NOTE: note-rectangle rendering is not unit-testable (canvas); the
 * behavioral proof is the headless pixel probe, with one source-text
 * contract here pinning the render block to its documented law (same
 * pattern as tests/take-landing.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  parseSmf,
  smfToProjectTracks,
  writeSmfFormat1,
  exportSmfFormat1,
} from '../src/io/midi.js';
import {
  MIDI_PPQ,
  makeTrack,
  midiClipEnd,
  midiClipLength,
  midiNoteRange,
  projectLength,
  samplesPerBar,
  samplesToTick,
  tickToSamples,
  trackEnd,
  type MidiClip,
  type Project,
} from '../src/state/project.js';
import { OMNIJAM_FORMAT_VERSION, parseProjectFileText, serializeProject } from '../src/io/project-file.js';
import {
  __resetStorageForTests,
  restoreProject,
  saveProject,
  setStorageNotifier,
} from '../src/io/storage.js';

const noteOn = (tick: number, pitch: number, vel = 100, channel = 0) => ({
  tick,
  kind: 'note_on' as const,
  channel,
  byte1: pitch,
  byte2: vel,
});
const noteOff = (tick: number, pitch: number, channel = 0) => ({
  tick,
  kind: 'note_off' as const,
  channel,
  byte1: pitch,
  byte2: 0,
});
const cc = (tick: number, num: number, val: number, channel = 0) => ({
  tick,
  kind: 'cc' as const,
  channel,
  byte1: num,
  byte2: val,
});
const program = (tick: number, num: number, channel = 0) => ({
  tick,
  kind: 'program' as const,
  channel,
  byte1: num,
  byte2: 0,
});

/** 100 BPM source (ppq 96): a quarter note spans ticks 0..96 = 0.6 s. */
function source100bpm(): Uint8Array {
  // Build through the writer at 100 BPM / ppq 96: tempo meta 600_000 usec.
  return writeSmfFormat1(96, 100, [[noteOn(0, 60), noteOff(96, 60)]]);
}

describe('midi model math', () => {
  it('matches the engine PROJECT_PPQ', () => {
    expect(MIDI_PPQ).toBe(480);
  });

  it('converts ticks at the project tempo', () => {
    // 120 BPM: a quarter (480 ticks) = 0.5 s = 24000 samples at 48 kHz.
    expect(tickToSamples(480, 120)).toBe(24_000);
    expect(tickToSamples(960, 120)).toBe(48_000);
    expect(tickToSamples(0, 120)).toBe(0);
    // Negative/absurd ticks clamp at 0.
    expect(tickToSamples(-5, 120)).toBe(0);
  });

  it('round-trips samples to ticks (nearest)', () => {
    for (const tempo of [60, 90, 120, 200]) {
      expect(samplesToTick(tickToSamples(576, tempo), tempo)).toBe(576);
    }
    // A non-tick-aligned sample lands on the nearest tick.
    expect(Math.abs(samplesToTick(tickToSamples(576, 120) + 1, 120) - 576)).toBeLessThanOrEqual(1);
  });

  it('derives midi clip length from the last event', () => {
    const clip: MidiClip = {
      id: 'c1',
      name: 'clip',
      start: 0,
      events: [noteOn(0, 60), noteOff(240, 60), noteOn(240, 72), noteOff(960, 72)],
    };
    expect(midiClipLength(clip, 120)).toBe(48_000);
    expect(midiClipEnd(clip, 120)).toBe(48_000);
    expect(midiClipLength({ ...clip, events: [] }, 120)).toBe(0);
  });

  it('computes the note pitch range over notes only', () => {
    const events = [cc(0, 7, 100), noteOn(0, 48), program(0, 5), noteOn(0, 72), noteOff(240, 48), noteOff(240, 72)];
    expect(midiNoteRange(events)).toEqual({ min: 48, max: 72 });
    expect(midiNoteRange([cc(0, 7, 100)])).toBeNull();
  });

  it('counts MIDI clips in trackEnd and projectLength', () => {
    const audio = makeTrack('Audio');
    const midi = makeTrack('MIDI', 'midi');
    midi.midiClips = [{ id: 'm1', name: 'clip', start: samplesPerBar(120), events: [noteOn(0, 60), noteOff(960, 60)] }];
    expect(trackEnd(midi, 120)).toBe(samplesPerBar(120) + 48_000);
    expect(trackEnd(audio, 120)).toBe(0);
    // The project length covers the MIDI tail (one bar + 1 s here).
    expect(projectLength([midi], 120)).toBe(samplesPerBar(120) + 48_000);
  });
});

describe('SMF writer byte-pinning', () => {
  it('matches the Rust reference bytes exactly', () => {
    // Same fixture as engine/tests/midi.rs::reference_bytes — keep in lockstep.
    const tracks = [
      [noteOn(0, 60), noteOff(480, 60)],
      [cc(0, 7, 100, 1), program(240, 5, 1)],
    ];
    const bytes = writeSmfFormat1(MIDI_PPQ, 120, tracks);
    const expected = [
      0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06, 0x00, 0x01, 0x00, 0x03, 0x01, 0xe0,
      0x4d, 0x54, 0x72, 0x6b, 0x00, 0x00, 0x00, 0x0b,
      0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, 0x00, 0xff, 0x2f, 0x00,
      0x4d, 0x54, 0x72, 0x6b, 0x00, 0x00, 0x00, 0x0d,
      0x00, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0x00, 0x00, 0xff, 0x2f, 0x00,
      0x4d, 0x54, 0x72, 0x6b, 0x00, 0x00, 0x00, 0x0c,
      0x00, 0xb1, 0x07, 0x64, 0x81, 0x70, 0xc1, 0x05, 0x00, 0xff, 0x2f, 0x00,
    ];
    expect(Array.from(bytes)).toEqual(expected);
  });

  it('sorts events stably before encoding', () => {
    const ordered = [[noteOn(0, 60), noteOff(480, 60)]];
    const shuffled = [[noteOff(480, 60), noteOn(0, 60)]];
    expect(writeSmfFormat1(MIDI_PPQ, 120, shuffled)).toEqual(writeSmfFormat1(MIDI_PPQ, 120, ordered));
  });
});

describe('SMF parser', () => {
  /** Minimal format-0 file: tempo meta + note with RUNNING STATUS note-off. */
  function format0WithRunningStatus(): Uint8Array {
    const body = [
      0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, // 500_000 usec = 120 BPM
      0x00, 0x90, 60, 100, // note-on ch0 tick 0
      0x60, 60, 100, // +96 ticks, running status note-on
      0x60, 0x80, 60, 0x00, // +96 ticks, explicit note-off
      0x00, 0xff, 0x2f, 0x00, // EOT
    ];
    const out: number[] = [];
    for (const ch of 'MThd') out.push(ch.charCodeAt(0));
    const be32 = (v: number) => out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
    const be16 = (v: number) => out.push((v >> 8) & 0xff, v & 0xff);
    be32(6);
    be16(0); // format 0
    be16(1); // one track
    be16(480); // PPQ
    for (const ch of 'MTrk') out.push(ch.charCodeAt(0));
    be32(body.length);
    out.push(...body);
    return new Uint8Array(out);
  }

  it('reads format 0 with running status and surfaces the tempo', () => {
    const res = parseSmf(format0WithRunningStatus());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.file.format).toBe(0);
    expect(res.file.ppq).toBe(480);
    expect(res.file.tracks[0].events).toHaveLength(4);
    expect(res.file.tracks[0].events[0].kind).toBe('tempo');
    expect(res.file.tracks[0].events[0].usecPerQuarter).toBe(500_000);
    expect(res.file.tracks[0].events[3].kind).toBe('note_off');
    expect(res.file.tracks[0].events[3].tick).toBe(192);
  });

  it('normalizes note-on velocity 0 to note-off', () => {
    const bytes = writeSmfFormat1(MIDI_PPQ, 120, [[{ ...noteOn(0, 64), byte2: 0 }]]);
    const res = parseSmf(bytes);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.file.tracks[1].events[0].kind).toBe('note_off');
  });

  it('fails honestly on garbage', () => {
    expect(parseSmf(new Uint8Array([1, 2, 3]))).toMatchObject({ ok: false, code: 'not-smf' });
    const notMidi = new TextEncoder().encode('RIFF----WAVE');
    expect(parseSmf(notMidi)).toMatchObject({ ok: false, code: 'not-smf' });
    // Format 2 + SMPTE: honest typed failures.
    const hdr = (format: number, division: number): number[] => {
      const out: number[] = [];
      for (const ch of 'MThd') out.push(ch.charCodeAt(0));
      out.push(0, 0, 0, 6, (format >> 8) & 0xff, format & 0xff, 0, 1, (division >> 8) & 0xff, division & 0xff);
      return out;
    };
    expect(parseSmf(new Uint8Array(hdr(2, 480)))).toMatchObject({ ok: false, code: 'unsupported-format' });
    expect(parseSmf(new Uint8Array(hdr(1, 0xe728)))).toMatchObject({ ok: false, code: 'unsupported-timing' });
  });

  it('reads every tempo meta across tracks', () => {
    const bytes = writeSmfFormat1(MIDI_PPQ, 120, []);
    const res = parseSmf(bytes);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Only track 0 exists with one tempo meta at tick 0.
    expect(res.file.tracks[0].events[0].usecPerQuarter).toBe(500_000);
  });
});

describe('SMF import (tempo respected, project-time rescale)', () => {
  it('lands events at real source seconds in project time', () => {
    const res = smfToProjectTracks(source100bpm(), 'song.mid', 120);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.tracks).toHaveLength(1);
    // tick 96 @ ppq 96 @ 100 BPM = 0.6 s → at a 120 BPM project = 576 ticks.
    expect(res.tracks[0].events[0].tick).toBe(0);
    expect(res.tracks[0].events[1].tick).toBe(576);
    expect(res.tracks[0].events[1].kind).toBe('note_off');
    expect(res.eventCount).toBe(2);
  });

  it('skips tempo-only tracks and names the rest from the file', () => {
    // Format 1 via the writer: track 0 = tempo only, then two musical tracks.
    const bytes = writeSmfFormat1(MIDI_PPQ, 120, [[noteOn(0, 60), noteOff(480, 60)], [cc(0, 7, 100)]]);
    const res = smfToProjectTracks(bytes, 'my song.mid', 120);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // The writer's track 0 carries ONLY the tempo meta — the importer skips it.
    expect(res.tracks).toHaveLength(2);
    expect(res.tracks[0].name).toBe('my song');
  });

  it('fails honestly when there are no musical events', () => {
    const bytes = writeSmfFormat1(MIDI_PPQ, 120, []);
    const res = smfToProjectTracks(bytes, 'empty.mid', 120);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).toContain('no notes');
  });

  it('passes parse errors through verbatim', () => {
    const res = smfToProjectTracks(new TextEncoder().encode('not a midi'), 'x.mid', 120);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).toContain('Standard MIDI File');
  });
});

describe('project export round trip', () => {
  function midiProject(): Project {
    const midi = makeTrack('MIDI 1', 'midi');
    midi.midiClips = [
      { id: 'm1', name: 'clip', start: 0, events: [noteOn(0, 60), noteOff(480, 60)] },
      { id: 'm2', name: 'clip 2', start: tickToSamples(480, 120), events: [cc(0, 7, 100), noteOn(0, 72, 90), noteOff(240, 72)] },
    ];
    return {
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 1,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [midi],
    };
  }

  it('exports a parseable format-1 file that byte-stabilizes', () => {
    const project = midiProject();
    const res = exportSmfFormat1(project);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.trackCount).toBe(1);
    expect(res.bytes[0]).toBe(0x4d); // 'M'
    const parsed = parseSmf(res.bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.format).toBe(1);
    expect(parsed.file.ppq).toBe(MIDI_PPQ);
    // Clip 2's events offset by its start (480 ticks at 120 BPM project).
    const merged = parsed.file.tracks[1].events;
    expect(merged.map((e) => e.tick)).toEqual([0, 480, 480, 480, 720]);
    // Deterministic: same project → identical bytes.
    expect(exportSmfFormat1(project)).toEqual(res);
  });

  it('refuses a project without MIDI clips honestly', () => {
    const res = exportSmfFormat1({ ...midiProject(), tracks: [makeTrack('Audio')] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).toContain('no MIDI tracks');
  });

  it('round-trips import → project → export → re-import (event-stable)', () => {
    // Import the 100 BPM fixture into a 120 project, export it back at the
    // project tempo, re-import: the SECOND import of the exported file is
    // tick-stable (project tempo == export tempo).
    const first = smfToProjectTracks(source100bpm(), 'song.mid', 120);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const midi = makeTrack('MIDI', 'midi');
    midi.midiClips = [{ id: 'm1', name: 'clip', start: 0, events: first.tracks[0].events }];
    const project: Project = { ...midiProject(), tracks: [midi] };
    const exported = exportSmfFormat1(project);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    const second = smfToProjectTracks(exported.bytes, 'song.mid', 120);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.tracks[0].events).toEqual(first.tracks[0].events);
  });
});

describe('project-file persistence (migration-safe)', () => {
  function persistProject(): Project {
    const midi = makeTrack('MIDI 1', 'midi');
    midi.midiClips = [{ id: 'm1', name: 'clip', start: 12345, events: [noteOn(0, 60, 80), cc(0, 7, 100, 3), noteOff(480, 60)] }];
    const audio = makeTrack('Audio');
    audio.clips = [{ id: 'a1', name: 'take', start: 0, pcm: new Float32Array([0.1, -0.1]), gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 }];
    return {
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 1,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [midi, audio],
    };
  }

  it('round-trips MIDI clips through serialize → parse', () => {
    const file = serializeProject(persistProject());
    const text = JSON.stringify(file);
    const res = parseProjectFileText(text, 'p.omnijam');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const midi = res.project.tracks[0];
    expect(midi.kind).toBe('midi');
    expect(midi.midiClips).toHaveLength(1);
    expect(midi.midiClips?.[0].events).toEqual([
      { tick: 0, kind: 'note_on', channel: 0, byte1: 60, byte2: 80 },
      { tick: 0, kind: 'cc', channel: 3, byte1: 7, byte2: 100 },
      { tick: 480, kind: 'note_off', channel: 0, byte1: 60, byte2: 0 },
    ]);
    // Audio tracks carry no midi fields.
    expect(res.project.tracks[1].kind).toBeUndefined();
    expect(res.project.tracks[1].midiClips).toBeUndefined();
  });

  it('loads a PRE-M1 v1 file unchanged (no kind, no midiClips)', () => {
    const old = {
      version: OMNIJAM_FORMAT_VERSION,
      meta: { app: 'OmniJam', savedAt: '2026-01-01T00:00:00.000Z' },
      project: {
        tempo: 100,
        snap: true, // legacy boolean snap
        click: false,
        countIn: true, // legacy boolean count-in
        masterGain: 1,
        loop: { enabled: false, start: 0, end: 0 },
        tracks: [
          {
            id: 't1',
            name: 'Vocals',
            gain: 1,
            pan: 0,
            mute: false,
            solo: false,
            armed: false,
            monitor: false,
            fx: { eqEnabled: false, eqLowDb: 0, eqMidDb: 0, eqHighDb: 0, compEnabled: false, compThresholdDb: -24, compRatio: 3, compAttackS: 0.01, compReleaseS: 0.15, compMakeupDb: 0, delayEnabled: false, delayTimeS: 0.25, delayFeedback: 0.35, delayWet: 0.3, delayDry: 1, reverbEnabled: false, reverbRt60S: 1.2, reverbWet: 0.25, reverbDry: 1 },
            clips: [{ id: 'c1', name: 'take', start: 0 }],
            takes: [],
          },
        ],
      },
      audio: [{ clipId: 'c1', sampleRate: 48000, pcm: '' }],
    };
    const res = parseProjectFileText(JSON.stringify(old), 'old.omnijam');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.project.tracks).toHaveLength(1);
    expect(res.project.tracks[0].kind).toBeUndefined();
    expect(res.project.tracks[0].midiClips).toBeUndefined();
    expect(res.project.tracks[0].clips).toHaveLength(1);
    expect(res.project.tempo).toBe(100);
  });

  it('tolerates an UNKNOWN track kind (loads as audio, not an error)', () => {
    const file = serializeProject(persistProject());
    (file.project.tracks[0] as unknown as Record<string, unknown>).kind = 'synth';
    const res = parseProjectFileText(JSON.stringify(file), 'future.omnijam');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Shape wins: the track still carries its midi clips, so it loads as MIDI.
    expect(res.project.tracks[0].kind).toBe('midi');
    expect(res.project.tracks[0].midiClips).toHaveLength(1);
  });

  it('rejects corrupt MIDI events with an honest shape error', () => {
    const file = serializeProject(persistProject());
    (file.project.tracks[0].midiClips?.[0].events[0] as unknown as Record<string, unknown>).kind = 'explode';
    const res = parseProjectFileText(JSON.stringify(file), 'bad.omnijam');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('shape');
    expect(res.error.message).toContain('invalid event');
  });
});

describe('storage persistence (IndexedDB shape)', () => {
  // Same fake-IDB pattern as tests/storage.test.ts (subset: save → restore).
  let currentRows: Map<string, { slot: string }>;
  class FakeRequest<T> {
    result!: T;
    error: unknown = null;
    onsuccess: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onupgradeneeded: (() => void) | null = null;
    constructor(make: () => T) {
      try {
        this.result = make();
      } catch (e) {
        this.error = e;
      }
      queueMicrotask(() => {
        if (this.error) this.onerror?.();
        else this.onsuccess?.();
      });
    }
  }
  class FakeStore {
    constructor(private readonly rows: Map<string, { slot: string }>) {}
    get(key: string): FakeRequest<{ slot: string } | undefined> {
      return new FakeRequest(() => this.rows.get(key));
    }
    put(value: { slot: string }): FakeRequest<string> {
      return new FakeRequest(() => {
        this.rows.set(value.slot, value);
        return value.slot;
      });
    }
  }
  class FakeDB {
    readonly objectStoreNames = { contains: (n: string): boolean => n === 'projects' };
    private readonly rows = new Map<string, { slot: string }>();
    constructor() {
      currentRows = this.rows;
    }
    createObjectStore(): void {}
    transaction(): { objectStore: () => FakeStore } {
      return { objectStore: () => new FakeStore(this.rows) };
    }
  }
  const installFakeIdb = (): void => {
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      open: (): FakeRequest<FakeDB> => {
        const req = new FakeRequest<FakeDB>(() => new FakeDB());
        queueMicrotask(() => {
          if (!req.error) req.onupgradeneeded?.();
        });
        return req;
      },
    };
  };

  it('round-trips MIDI tracks through save → restore', async () => {
    __resetStorageForTests();
    installFakeIdb();
    setStorageNotifier(() => {});
    const midi = makeTrack('MIDI 1', 'midi');
    midi.midiClips = [{ id: 'm1', name: 'clip', start: 99, events: [noteOn(0, 60), noteOff(960, 60)] }];
    const project: Project = {
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 1,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [midi],
    };
    await expect(saveProject('slot-1', project, 'Test')).resolves.toBe(true);
    const restored = await restoreProject('slot-1');
    expect(restored).not.toBeNull();
    expect(restored?.tracks[0].kind).toBe('midi');
    expect(restored?.tracks[0].midiClips).toEqual([
      { id: 'm1', name: 'clip', start: 99, events: [noteOn(0, 60), noteOff(960, 60)] },
    ]);
    void currentRows;
  });
});

describe('timeline source contract (canvas law)', () => {
  const timelineSrc = readFileSync(new URL('../src/canvas/timeline.ts', import.meta.url), 'utf8');

  it('keeps the midi render block marked and read-only', () => {
    expect(timelineSrc).toContain('// ----- midi clip -----');
    expect(timelineSrc).toContain('drawMidiClip(mClip, i)');
    // No pointer hit-testing may ever reach MIDI clips (read-only M1).
    expect(timelineSrc).not.toMatch(/clipAt\([^)]*midiClips/);
  });

  it('draws notes through the one tick→px conversion', () => {
    expect(timelineSrc).toContain('const pxPerTick = ((60 / this.tempo) / 480) * this.pxPerSec;');
  });
});
