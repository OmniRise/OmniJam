/**
 * ----- record ux 1 ----- Armed-track visuals + per-track self-monitor
 * (native first) + native latency readout.
 *
 * Layers proven here:
 * - `anyArmedMonitor` — the ONE effective-monitor computation Studio pushes
 *   to the host after every arm/monitor mutation;
 * - migration safety — Track.monitor round-trips through .omnijam files AND
 *   IndexedDB slots; files/slots without the field read as OFF;
 * - NativeAudioHost monitor orchestration — scripted rpc (no Tauri): the
 *   awaitable setMonitorState records intent and returns the REAL Rust gate,
 *   while recorderState().monitorConnected stays honest (live gate AND an
 *   actually-armed capture);
 * - source contracts — the render gating that cannot run headless (the
 *   native-only latency readout behind isNative, the per-track monitor
 *   toggle, the armed head/record-button classes) is pinned by code-shaped
 *   assertions on the sources, per the established source-contract pattern.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { anyArmedMonitor, makeTrack, type MonitorMode } from '../src/state/project.js';
import { parseProjectFileText, serializeProject } from '../src/io/project-file.js';
import { serializeProject as storageSerialize } from '../src/io/storage.js';
import { NativeAudioHost, type NativeRpc } from '../src/audio/native-host.js';
import { encodePcmBase64 } from '../src/io/project-file.js';

// ---------------------------------------------------------------------------
// anyArmedMonitor (pure model helper)
// ---------------------------------------------------------------------------

describe('anyArmedMonitor — the effective monitor state', () => {
  it('is false for fresh tracks (monitor defaults OFF)', () => {
    expect(anyArmedMonitor([makeTrack('A'), makeTrack('B')])).toBe(false);
  });

  it('is true only when an ARMED track wants monitoring', () => {
    const armed = makeTrack('A');
    armed.armed = true;
    armed.monitor = 'auto';
    expect(anyArmedMonitor([armed])).toBe(true);

    const disarmedButWanted = makeTrack('B');
    disarmedButWanted.monitor = 'auto';
    expect(anyArmedMonitor([disarmedButWanted])).toBe(false);

    const armedSilent = makeTrack('C');
    armedSilent.armed = true;
    expect(anyArmedMonitor([armedSilent, disarmedButWanted])).toBe(false);
  });

  it('reads legacy tracks without the field as OFF', () => {
    const legacy = makeTrack('A');
    armed(legacy, true);
    delete (legacy as { monitor?: MonitorMode }).monitor;
    expect(anyArmedMonitor([legacy])).toBe(false);
  });

  it('flips with an exclusive disarm of the monitored track', () => {
    const monitored = makeTrack('A');
    monitored.armed = true;
    monitored.monitor = 'auto';
    const other = makeTrack('B');
    // Exclusive plain-click arm of `other`: monitored disarms, other arms.
    const after = [monitored, other].map((t) => ({ ...t, armed: t === other }));
    expect(anyArmedMonitor(after)).toBe(false);
  });
});

function armed(t: ReturnType<typeof makeTrack>, on: boolean): void {
  t.armed = on;
}

// ---------------------------------------------------------------------------
// Serialization migration (additive optional field, old data loads as OFF)
// ---------------------------------------------------------------------------

describe('Track.monitor serialization migration', () => {
  it('round-trips through .omnijam files', () => {
    const t = makeTrack('Vocals');
    t.armed = true;
    t.monitor = 'auto';
    const file = serializeProject({
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 1,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [t],
    });
    // ----- rec depth ----- dual-write: legacy boolean (true = not off) AND
    // the mode string.
    expect(file.project.tracks[0].monitor).toBe(true);
    expect(file.project.tracks[0].monitorMode).toBe('auto');
    const res = parseProjectFileText(JSON.stringify(file));
    if (!res.ok) throw new Error(`parse failed: ${res.error.message}`);
    expect(res.project.tracks[0].monitor).toBe('auto');
  });

  it('reads legacy files without the field as OFF', () => {
    const file = serializeProject({
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 1,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [makeTrack('Vocals')],
    });
    // Simulate a pre-monitor file: strip the field the way an old writer
    // would have left it absent.
    const legacy = JSON.parse(JSON.stringify(file)) as typeof file;
    delete (legacy.project.tracks[0] as { monitor?: boolean }).monitor;
    const res = parseProjectFileText(JSON.stringify(legacy));
    if (!res.ok) throw new Error(`parse failed: ${res.error.message}`);
    expect(res.project.tracks[0].monitor).toBe('off');
  });

  it('IndexedDB slot records carry the flag explicitly', () => {
    const on = makeTrack('A');
    on.monitor = 'in';
    const rec = storageSerialize({
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 1,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [on, makeTrack('B')],
    });
    expect(rec.tracks[0].monitor).toBe(true); // legacy boolean: not off
    expect(rec.tracks[0].monitorMode).toBe('in');
    expect(rec.tracks[1].monitor).toBe(false);
    expect(rec.tracks[1].monitorMode).toBe('off');
  });
});

// ---------------------------------------------------------------------------
// NativeAudioHost monitor orchestration (scripted rpc — no Tauri, no cpal)
// ---------------------------------------------------------------------------

/** Reply-fixated rpc: setMonitor records and answers with `reply`. */
function rpcWithMonitor(reply: { active: boolean; note: string }) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const rpc: NativeRpc = {
    enumerate: async () => ({
      outputs: [{ name: 'Speakers', isDefault: true }],
      inputs: [{ name: 'Mic', isDefault: true }],
    }),
    openOutput: async () => ({
      device: 'Speakers',
      rate: 48000,
      bufferFrames: 512,
      estimateMs: 14,
      playing: false,
      position: 0,
    }),
    position: async () => ({ src: 0, enginePos: 0, blocks: 0, playing: false, underruns: 0 }),
    play: async () => 1,
    pause: async () => ({ src: 0, enginePos: 0, blocks: 0, playing: false, underruns: 0 }),
    seek: async () => 1,
    setAutoStop: async () => undefined,
    setTempo: async () => undefined,
    setMasterGain: async () => undefined,
    setClick: async () => undefined,
    setClickWindow: async () => undefined,
    setLoop: async () => undefined,
    setProjectLen: async () => undefined,
    setTrackParams: async () => undefined,
    setTrackFx: async () => undefined,
    setTrackClips: async () => undefined,
    armInput: async () => ({
      device: 'Mic',
      rate: 48000,
      bufferFrames: 512,
      channels: 1,
      format: 'F32',
      captureEpoch: 1,
    }),
    capture: async () => ({
      captured: 0,
      buckets: 0,
      bucketSamples: 1024,
      newStart: 0,
      pairs: [],
      armed: true,
      epoch: 1,
    }),
    disarmInput: async () => ({
      id: 'take-1',
      framesCaptured: 48000,
      captureRate: 48000,
      projectRate: 48000,
      frames: 48000,
      peaks: [],
      bucketSamples: 1024,
    }),
    takePcm: async () => encodePcmBase64(new Float32Array(48000)),
    closeInput: async () => undefined,
    setMonitor: async (on, always) => {
      calls.push(['setMonitor', { on, always }]);
      return reply;
    },
    roundTrip: async () => ({ estimateMs: 14 }),
  };
  return { rpc, calls };
}

/** Flush microtasks so fire-and-forget rpc calls land before assertions. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('NativeAudioHost.setMonitorState — the REAL gate comes back', () => {
  it('records the intent and resolves with the Rust gate state', async () => {
    const { rpc, calls } = rpcWithMonitor({ active: true, note: '' });
    const host = new NativeAudioHost(rpc);
    await host.start();
    const res = await host.setMonitorState(true);
    expect(res).toEqual({ active: true, note: '' });
    expect(calls).toEqual([['setMonitor', { on: true, always: false }]]);
    expect(host.monitorState()).toEqual({ active: true, note: '' });
  });

  it("carries the 'In' always-flag through to the rpc", async () => {
    const { rpc, calls } = rpcWithMonitor({ active: true, note: '' });
    const host = new NativeAudioHost(rpc);
    await host.start();
    await host.setMonitorState(true, true);
    expect(calls).toEqual([['setMonitor', { on: true, always: true }]]);
    // ----- rec depth ----- 'In' is audible BETWEEN takes: connected even
    // with no capture running (the Rust gate paused the monitor during a
    // loopback test would read false — this is the model-side honest view).
    expect(host.recorderState().monitorConnected).toBe(true);
  });

  it('carries an honest refusal note (rate mismatch) instead of pretending', async () => {
    const note = 'input runs at 44100 Hz, output at 48000 Hz — a monitor would pitch-shift';
    const { rpc } = rpcWithMonitor({ active: false, note });
    const host = new NativeAudioHost(rpc);
    await host.start();
    const res = await host.setMonitorState(true);
    expect(res.active).toBe(false);
    expect(res.note).toBe(note);
    expect(host.monitorState().note).toBe(note);
  });

  it('monitorConnected stays false until a take is actually armed', async () => {
    const { rpc } = rpcWithMonitor({ active: true, note: '' });
    const host = new NativeAudioHost(rpc);
    await host.start();
    await host.setMonitorState(true);
    // Gate live but no capture: the honest diagnostic is still "not
    // connected" — the Auto mapping makes the bus inaudible outside a take.
    expect(host.recorderState().monitorConnected).toBe(false);
  });

  it('the fire-and-forget setMonitor still records intent (StudioHost contract)', async () => {
    const { rpc, calls } = rpcWithMonitor({ active: false, note: '' });
    const host = new NativeAudioHost(rpc);
    await host.start();
    host.setMonitor(false);
    await settle();
    expect(calls).toEqual([['setMonitor', { on: false, always: false }]]);
    expect(host.monitorWantedFlag).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Source contracts — render gating that cannot run headless
// ---------------------------------------------------------------------------

const studioSrc = readFileSync(new URL('../src/pages/Studio.tsx', import.meta.url), 'utf8');
const timelineSrc = readFileSync(new URL('../src/canvas/timeline.ts', import.meta.url), 'utf8');
const stylesSrc = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

describe('record-ux source contracts', () => {
  it('native latency readout renders ONLY behind isNative with a real estimate', () => {
    expect(studioSrc).toContain('isNative && nativeEstMs !== null');
    expect(studioSrc).toContain('oj-lat-readout');
    expect(studioSrc).toContain('latency ~');
  });

  it('armed head + record-button armed states are code-real', () => {
    expect(studioSrc).toContain("t.armed ? ' is-armed' : ''");
    expect(studioSrc).toContain("!recording && anyArmed ? ' is-armed' : ''");
    expect(stylesSrc).toContain('.oj-track-head.is-armed');
    expect(stylesSrc).toContain('.oj-record.is-armed');
  });

  it('the monitor control is per-track (t.monitor), not a global flag', () => {
    expect(studioSrc).toContain("t.monitor !== 'off' ? ' is-on' : ''");
    expect(studioSrc).toContain("mutateTrack(i, (tr) => ({ ...tr, monitor: next }), 'track-monitor')");
    // The old global state is gone (code-shaped absence — prose inside
    // marker comments must not false-fail).
    expect(studioSrc).not.toMatch(/const \[monitorOn/);
    expect(studioSrc).not.toContain('setMonitorOn');
    // The stale "not wired in native audio yet" note is gone — native IS
    // wired through the Rust MonitorBus now.
    expect(studioSrc).not.toContain('not wired in native audio yet');
    // ----- rec depth ----- (wave 5) the push carries BOTH flags now;
    // ----- hear choice ----- (wave 6) the pair is the MASKED one — the
    // record flow's 'click'/'nothing' choices silence the self feed inside
    // the ONE choke point.
    expect(studioSrc).toContain('.setMonitorState(effOn, effAlways)');
  });

  it('every armed lane gets the canvas accent, per frame', () => {
    expect(timelineSrc).toContain('private drawArmedLanes');
    expect(timelineSrc).toContain('this.drawArmedLanes(w)');
  });

  it('plain click = exclusive arm, Ctrl+click = additive', () => {
    expect(studioSrc).toContain('const additive = e.ctrlKey || e.metaKey;');
    expect(studioSrc).toContain("'track-arm'");
  });
});
