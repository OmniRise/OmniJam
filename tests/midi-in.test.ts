// ----- midi in ----- (W9b) MIDI hardware input core tests: the pure
// capture→clip assembly, the quantize setting, .omnijam persistence of a
// recorded take, and the native-host message plumbing — all deterministic,
// no hardware.
import { describe, expect, it } from 'vitest';
import {
  AUDITION_DUR_SAMPLES,
  SAMPLE_RATE,
  midiClipFromCapture,
  midiQuantizeFrom,
  midiQuantizeTick,
  type MidiCaptureEvent,
} from '../src/state/project.js';
import { serializeMidiClip } from '../src/io/project-file.js';
import { NativeAudioHost, type MidiInJson, type NativeRpc } from '../src/audio/native-host.js';

const TEMPO = 120; // 1 beat = 0.5 s = 24000 samples = 480 ticks

const fakeTake = (): MidiCaptureEvent[] => [
  { sampleAt: 40000, bytes: [0x90, 60, 100] }, // count-in — never recorded
  { sampleAt: 60000, bytes: [0x90, 60, 100] }, // note_on C4 vel 100
  { sampleAt: 66000, bytes: [0xb0, 64, 127] }, // CC64 sustain
  { sampleAt: 72000, bytes: [0x80, 60, 64] }, // note_off C4
  { sampleAt: 84000, bytes: [0x90, 72, 0] }, // note-on vel 0 == note_off (SMF law)
];

describe('quantize setting', () => {
  it("defaults to 'off' and tolerates garbage", () => {
    expect(midiQuantizeFrom('off')).toBe('off');
    expect(midiQuantizeFrom(undefined)).toBe('off');
    expect(midiQuantizeFrom('1/3')).toBe('off');
    expect(midiQuantizeFrom(42)).toBe('off');
    expect(midiQuantizeFrom('1/16')).toBe('1/16');
  });

  it("snaps ticks only when not 'off'", () => {
    expect(midiQuantizeTick(240, 'off')).toBe(240);
    expect(midiQuantizeTick(-5, 'off')).toBe(0);
    expect(midiQuantizeTick(240, '1/4')).toBe(480);
    expect(midiQuantizeTick(1200, '1/4')).toBe(1440); // 2.5 → 3
    expect(midiQuantizeTick(360, '1/16')).toBe(360); // 1/16 grid = 120
  });
});

describe('midiClipFromCapture (the fake-input record path)', () => {
  it('lands a raw take: count-in cut, velocity, CC64, vel-0 note-off', () => {
    const clip = midiClipFromCapture('clip-x', 'MIDI take 1', 48000, TEMPO, fakeTake());
    expect(clip.start).toBe(48000);
    expect(clip.events.map((e) => [e.tick, e.kind, e.byte1, e.byte2])).toEqual([
      [240, 'note_on', 60, 100],
      [360, 'cc', 64, 127],
      [480, 'note_off', 60, 64],
      [720, 'note_off', 72, 0],
    ]);
    expect(clip.events.every((e) => e.channel === 0)).toBe(true);
  });

  it('quantizes at landing when the project asks for it', () => {
    const clip = midiClipFromCapture('clip-x', 'MIDI take 1', 48000, TEMPO, fakeTake(), '1/8');
    expect(clip.events.map((e) => e.tick)).toEqual([240, 480, 480, 720]);
    // The RAW take stays recomputable: quantize is a landing-time view.
    const raw = midiClipFromCapture('clip-x', 'MIDI take 1', 48000, TEMPO, fakeTake());
    expect(raw.events.map((e) => e.tick)).toEqual([240, 360, 480, 720]);
  });

  it('survives the .omnijam whitelist unchanged (persistence)', () => {
    const clip = midiClipFromCapture('clip-x', 'MIDI take 1', 48000, TEMPO, fakeTake());
    const saved = JSON.parse(JSON.stringify(serializeMidiClip(clip))) as {
      id: string;
      name: string;
      start: number;
      events: Array<Record<string, number | string>>;
    };
    expect(Object.keys(saved).sort()).toEqual(['events', 'id', 'name', 'start']);
    expect(saved.events.length).toBe(4);
    expect(saved.events[0]).toEqual({ tick: 240, kind: 'note_on', channel: 0, byte1: 60, byte2: 100 });
  });
});

/** Minimal rpc: only the members under test; the rest is honest absence. */
function midiFakeRpc(events: MidiInJson['events'], dropped = 0): NativeRpc & { midiCalls: Array<[string, Record<string, unknown>]> } {
  const midiCalls: Array<[string, Record<string, unknown>]> = [];
  const base = {
    enumerate: () => Promise.resolve({ outputs: [], inputs: [] }),
    openOutput: () => Promise.resolve({ device: '', rate: 48000, bufferFrames: 512, estimateMs: 10, playing: false, position: 0 }),
    position: () => Promise.resolve({ enginePos: 0, blocks: 0, src: 0, playing: false, underruns: 0 }),
    play: () => Promise.resolve(0),
    pause: () => Promise.resolve({ enginePos: 0, blocks: 0, src: 0, playing: false, underruns: 0 }),
    seek: () => Promise.resolve(0),
    setAutoStop: () => Promise.resolve(),
    setTempo: () => Promise.resolve(),
    setMasterGain: () => Promise.resolve(),
    setClick: () => Promise.resolve(),
    setClickWindow: () => Promise.resolve(),
    setLoop: () => Promise.resolve(),
    setProjectLen: () => Promise.resolve(),
    setTrackParams: () => Promise.resolve(),
    setTrackFx: () => Promise.resolve(),
    setTrackClips: () => Promise.resolve(),
    armInput: () => Promise.resolve({ ok: true, fellBack: false, rate: 48000, error: undefined, device: undefined }),
    capture: () => Promise.resolve({ pairs: new Float32Array(0), start: 0, samples: 0, done: false }),
    disarmInput: () => Promise.resolve({ id: null, samples: 0, error: undefined }),
    takePcm: () => Promise.resolve(''),
    closeInput: () => Promise.resolve(),
    setMonitor: () => Promise.resolve({ active: false, note: '' }),
    roundTrip: () => Promise.resolve({ estimateMs: 10 }),
    // ----- midi in -----
    midiInputs: () => {
      midiCalls.push(['midiInputs', {}]);
      return Promise.resolve(['USB Keyboard']);
    },
    midiInOpen: (name: string) => {
      midiCalls.push(['midiInOpen', { name }]);
      return Promise.resolve({ open: true, device: name, dropped: 0, nowUs: 0, events: [] });
    },
    midiInClose: () => {
      midiCalls.push(['midiInClose', {}]);
      return Promise.resolve();
    },
    midiDrain: () => {
      midiCalls.push(['midiDrain', {}]);
      return Promise.resolve({ open: true, device: 'USB Keyboard', dropped, nowUs: 1_000, events });
    },
    midiLiveNote: (track: number, note: number, vel: number, durSamples: number) => {
      midiCalls.push(['midiLiveNote', { track, note, vel, dur: durSamples }]);
      return Promise.resolve(track >= 0);
    },
  };
  return Object.assign(base, { midiCalls }) as unknown as NativeRpc & { midiCalls: Array<[string, Record<string, unknown>]> };
}

describe('native host midi plumbing', () => {
  it('passes through drain, open and live-note with exact args', async () => {
    const rpc = midiFakeRpc([{ us: 900, bytes: [0x90, 60, 100] }]);
    const host = new NativeAudioHost(rpc);
    await expect(host.midiInputs()).resolves.toEqual(['USB Keyboard']);
    await expect(host.midiInOpen('USB Keyboard')).resolves.toMatchObject({ open: true, device: 'USB Keyboard' });
    const drained = await host.midiDrain();
    expect(drained.events).toEqual([{ us: 900, bytes: [0x90, 60, 100] }]);
    await expect(host.midiLiveNote(2, 60, 100, AUDITION_DUR_SAMPLES)).resolves.toBe(true);
    const live = rpc.midiCalls.find(([c]) => c === 'midiLiveNote');
    expect(live?.[1]).toEqual({ track: 2, note: 60, vel: 100, dur: AUDITION_DUR_SAMPLES });
  });

  it('reports an honest error on builds without the midi commands', async () => {
    const rpc = midiFakeRpc([]);
    delete (rpc as Partial<NativeRpc>).midiDrain;
    const host = new NativeAudioHost(rpc);
    await expect(host.midiDrain()).rejects.toThrow('unavailable');
  });

  it('exposes capture geometry at the project rate', () => {
    expect(SAMPLE_RATE).toBe(48000);
  });
});
