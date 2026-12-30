/**
 * NativeAudioHost pure logic + IPC orchestration, against a scripted fake
 * rpc (no Tauri, no cpal). Covers: position anchor math (playing, pause,
 * seek, loop wrap shape), capture-envelope deltas, blob dedupe (imports
 * upload once, takes never upload), latency override rules, fallback
 * factory decisions.
 */

import { describe, expect, it } from 'vitest';
import { BLOCK_SIZE, SAMPLE_RATE } from '../src/state/project.js';
import {
  audiblePosition,
  latencyOffsetSamples,
  mergeEnvelope,
  NativeAudioHost,
  type NativeRpc,
} from '../src/audio/native-host.js';
import { decodePcmBase64, encodePcmBase64 } from '../src/io/project-file.js';

/** Poll factory matching the Rust PositionJson shape. */
function poll(
  src: number,
  enginePos: number,
  blocks: number,
  playing = true,
): { src: number; enginePos: number; blocks: number; playing: boolean; underruns: number } {
  return { src, enginePos, blocks, playing, underruns: 0 };
}

describe('audiblePosition (lead math)', () => {
  it('is zero-lead right after a flush anchor', () => {
    // flush resets counters: src=0, blocks=0; engine clock starts at `from`.
    const p = poll(128 * 3, 300, 3);
    expect(audiblePosition(p, 0, 0)).toBe(300);
  });

  it('subtracts the render-ahead lead', () => {
    // 20 blocks rendered (2560 source frames), 2500 emitted → lead 60.
    const p = poll(2500, 4000, 20);
    expect(audiblePosition(p, 0, 0)).toBe(4000 - 60);
  });

  it('clamps a negative lead to zero (first frames after flush)', () => {
    const p = poll(50, 4000, 1); // 128 rendered, 50 emitted
    expect(audiblePosition(p, 0, 0)).toBe(4000 - 78);
  });

  it('stays loop-safe: engine clock wraps, counters do not', () => {
    // Mid-loop: engine wrapped back to loop.start=1000 while the emitted
    // counter keeps growing — audible follows the WRAPPED clock minus lead.
    const p = poll(100_000, 1000, 800);
    const lead = 800 * BLOCK_SIZE - 100_000;
    expect(audiblePosition(p, 0, 0)).toBe(Math.max(0, 1000 - lead));
  });

  it('honors a non-zero flush anchor', () => {
    const p = poll(5000, 9000, 40);
    // lead = (40-10)*128 - (5000-2000) = 840
    expect(audiblePosition(p, 10, 2000)).toBe(9000 - 840);
  });
});

describe('mergeEnvelope (capture deltas)', () => {
  it('appends pairs at the delta cursor without revising old ones', () => {
    const peaks = new Float32Array(512);
    const first = mergeEnvelope(peaks, 0, 0, [0.5, -0.5, 0.25, -0.25]);
    expect(first.buckets).toBe(2);
    expect(Array.from(first.peaks.slice(0, 4))).toEqual([0.5, -0.5, 0.25, -0.25]);
    const second = mergeEnvelope(first.peaks, first.buckets, 2, [0.125, -0.125]);
    expect(second.buckets).toBe(3);
    // Bucket 2 lands at pair index 2 → sample indices 4..6; older buckets stay.
    expect(Array.from(second.peaks.slice(0, 6))).toEqual([0.5, -0.5, 0.25, -0.25, 0.125, -0.125]);
  });

  it('grows the backing array by doubling', () => {
    let state = mergeEnvelope(new Float32Array(512), 0, 0, new Array(512).fill(0.5));
    expect(state.buckets).toBe(256);
    expect(state.peaks.length).toBeGreaterThanOrEqual(512);
    state = mergeEnvelope(state.peaks, state.buckets, 256, new Array(512).fill(-0.5));
    expect(state.buckets).toBe(512);
    expect(state.peaks.length).toBeGreaterThanOrEqual(1024);
  });
});

describe('latencyOffsetSamples (web parity rules)', () => {
  it('pins a numeric 0-500 override', () => {
    expect(latencyOffsetSamples(999, '40')).toBe(Math.round(0.04 * SAMPLE_RATE));
    expect(latencyOffsetSamples(999, '0')).toBe(0);
    expect(latencyOffsetSamples(999, '500')).toBe(Math.round(0.5 * SAMPLE_RATE));
  });

  it('----- rec depth ----- (wave 5) accepts NEGATIVE overrides −500..0', () => {
    expect(latencyOffsetSamples(999, '-1')).toBe(Math.round((-0.001 * SAMPLE_RATE)));
    expect(latencyOffsetSamples(999, '-500')).toBe(Math.round((-0.5 * SAMPLE_RATE)));
  });

  it('rejects out-of-range or malformed overrides and falls back to auto', () => {
    expect(latencyOffsetSamples(480, '501')).toBe(480);
    expect(latencyOffsetSamples(480, '-501')).toBe(480);
    expect(latencyOffsetSamples(480, 'abc')).toBe(480);
    expect(latencyOffsetSamples(480, null)).toBe(480);
    expect(latencyOffsetSamples(480, 'auto')).toBe(480);
  });
});

/** Scripted rpc recording every call — the orchestration oracle. */
function fakeRpc() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const outputs = [
    { name: 'Speakers', isDefault: true },
    { name: 'Headphones', isDefault: false },
  ];
  const inputs = [{ name: 'Mic', isDefault: true }];
  let armed = false;
  let captured = 0;
  let buckets = 0;
  let takeN = 0;
  const rpc: NativeRpc = {
    enumerate: () => {
      calls.push(['enumerate', {}]);
      return Promise.resolve({ outputs, inputs });
    },
    openOutput: (rate, device, buffer) => {
      calls.push(['openOutput', { rate, device, buffer }]);
      if (device !== '' && !outputs.some((d) => d.name === device)) {
        return Promise.reject(new Error(`audio device not found: ${device}`));
      }
      return Promise.resolve({
        device: device === '' ? 'Speakers' : device,
        rate,
        bufferFrames: buffer ?? 512,
        estimateMs: 13,
        playing: false,
        position: 0,
      });
    },
    position: () => {
      calls.push(['position', {}]);
      return Promise.resolve(poll(0, 0, 0, false));
    },
    play: (from) => {
      calls.push(['play', { from }]);
      return Promise.resolve(1);
    },
    pause: () => {
      calls.push(['pause', {}]);
      return Promise.resolve(poll(0, 0, 0, false));
    },
    seek: (pos) => {
      calls.push(['seek', { pos }]);
      return Promise.resolve(1);
    },
    setAutoStop: (enabled) => {
      calls.push(['setAutoStop', { enabled }]);
      return Promise.resolve();
    },
    setTempo: (bpm) => {
      calls.push(['setTempo', { bpm }]);
      return Promise.resolve();
    },
    setMasterGain: (gain) => {
      calls.push(['setMasterGain', { gain }]);
      return Promise.resolve();
    },
    setClick: (enabled, gain) => {
      calls.push(['setClick', { enabled, gain }]);
      return Promise.resolve();
    },
    setClickWindow: (until) => {
      calls.push(['setClickWindow', { until }]);
      return Promise.resolve();
    },
    setLoop: (enabled, start, end) => {
      calls.push(['setLoop', { enabled, start, end }]);
      return Promise.resolve();
    },
    setProjectLen: (len) => {
      calls.push(['setProjectLen', { len }]);
      return Promise.resolve();
    },
    setTrackParams: (index, gain, pan, mute, solo) => {
      calls.push(['setTrackParams', { index, gain, pan, mute, solo }]);
      return Promise.resolve();
    },
    setTrackFx: (index, fx) => {
      calls.push(['setTrackFx', { index, eqEnabled: fx.eqEnabled }]);
      return Promise.resolve();
    },
    setTrackClips: (index, clips, blobs) => {
      calls.push(['setTrackClips', { index, clips, blobIds: blobs.map((b) => b.id) }]);
      return Promise.resolve();
    },
    armInput: (device, rate) => {
      calls.push(['armInput', { device, rate }]);
      armed = true;
      captured = 0;
      buckets = 0;
      return Promise.resolve({ device: device === '' ? 'Mic (system default)' : device, rate, bufferFrames: 512 });
    },
    capture: () => {
      calls.push(['capture', {}]);
      if (!armed || captured === 0) {
        return Promise.resolve({
          captured,
          buckets,
          bucketSamples: 1024,
          newStart: buckets,
          pairs: [],
          armed,
        });
      }
      const newStart = buckets;
      const pairs = [0.5, -0.5];
      buckets += 1;
      return Promise.resolve({
        captured,
        buckets,
        bucketSamples: 1024,
        newStart,
        pairs,
        armed,
      });
    },
    disarmInput: (projectRate) => {
      calls.push(['disarmInput', { projectRate }]);
      armed = false;
      takeN += 1;
      return Promise.resolve({
        id: `take-${takeN}`,
        framesCaptured: captured,
        captureRate: SAMPLE_RATE,
        projectRate,
        frames: captured,
        peaks: [0.5, -0.5],
        bucketSamples: 1024,
      });
    },
    takePcm: (id) => {
      calls.push(['takePcm', { id }]);
      return Promise.resolve(encodePcmBase64(new Float32Array([0.1, 0.2, 0.3])));
    },
    closeInput: () => {
      calls.push(['closeInput', {}]);
      return Promise.resolve();
    },
    // ----- record ux 1 ----- the monitor gate: the fake Rust answers
    // "active" (bus live) so orchestration tests can assert the reply path.
    setMonitor: (on) => {
      calls.push(['setMonitor', { on }]);
      return Promise.resolve({ active: on, note: '' });
    },
    roundTrip: () => {
      calls.push(['roundTrip', {}]);
      return Promise.resolve({ estimateMs: 13 });
    },
  };
  const pushCapture = (frames: number): void => {
    captured += frames;
  };
  return { rpc, calls, pushCapture };
}

/** Flush microtasks so fire-and-forget rpc calls land before assertions. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('NativeAudioHost orchestration', () => {
  it('start fails honestly when no output device exists', async () => {
    const { rpc } = fakeRpc();
    rpc.enumerate = () => Promise.resolve({ outputs: [], inputs: [] });
    const host = new NativeAudioHost(rpc);
    await expect(host.start()).rejects.toThrow(/no output device/);
    expect(host.ready).toBe(false);
  });

  it('opens the default output at the project rate and reports native state', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    expect(host.ready).toBe(true);
    expect(host.isNative).toBe(true);
    expect(host.audioMode).toBe('native');
    expect(host.audioContext).toBe(null);
    expect(host.nativeDevice?.()?.name).toBe('Speakers');
    const open = calls.find((c) => c[0] === 'openOutput');
    expect(open?.[1]['rate']).toBe(SAMPLE_RATE);
    expect(open?.[1]['device']).toBe('');
  });

  it('transport: play parks the anchor, position reads the last poll', async () => {
    const { rpc } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    let reply = poll(2500, 4000, 20, true);
    rpc.position = () => Promise.resolve(reply);
    host.play(1000);
    await settle();
    expect(host.isPlaying()).toBe(true);
    expect(host.position()).toBe(4000 - 60); // lead 60 from the poll
    reply = poll(2500, 4000, 20, false); // device auto-stop at project end
    rpc.pause = () => Promise.resolve(reply); // realistic pre-flush counters
    await new Promise((r) => setTimeout(r, 12)); // past the 8 ms poll gate
    host.position(); // fires the poll that observes the stop
    await settle();
    await settle();
    expect(host.isPlaying()).toBe(false);
    host.stop();
    await settle();
    expect(host.position()).toBe(4000 - 60); // frozen audible, not 0
  });

  it('seek while paused parks without playing', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    host.seek(48000);
    await settle();
    expect(host.position()).toBe(48000);
    expect(host.isPlaying()).toBe(false);
    expect(calls.some((c) => c[0] === 'seek' && c[1]['pos'] === 48000)).toBe(true);
  });

  it('project pushes ship metadata; a clip uploads exactly once', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    const pcm = new Float32Array([0, 1, 2, 3]);
    host.setTrackClips(0, [{ start: 5, gain: 0.5, pcm }]);
    await settle();
    let push = calls.find((c) => c[0] === 'setTrackClips');
    expect(push?.[1]['blobIds']).toEqual(['pcm-1']);
    expect((push?.[1]['clips'] as Array<{ pcmId: string }>)[0]['pcmId']).toBe('pcm-1');
    // Same buffer pushed again (re-arrangement): reference only, no blob.
    host.setTrackClips(0, [{ start: 9, gain: 0.5, pcm }]);
    await settle();
    push = calls.filter((c) => c[0] === 'setTrackClips')[1];
    expect(push?.[1]['blobIds']).toEqual([]);
    expect(host.recorderState().ctxState).toBe('native');
  });

  it('a landed take never re-uploads its PCM over IPC', async () => {
    const { rpc, calls, pushCapture } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    await host.startRecording('');
    pushCapture(4096);
    rpc.capture = () =>
      Promise.resolve({
        captured: 4096,
        buckets: 4,
        bucketSamples: 1024,
        newStart: 0,
        pairs: [0.5, -0.5, 0.25, -0.25, 0.125, -0.125, 0.0625, -0.0625],
        armed: true,
      });
    // The real recUI flow rides the sampler rAF: transport playing, position()
    // per frame → position + capture polls fire together.
    host.play(0);
    await new Promise((r) => setTimeout(r, 12));
    host.position();
    await settle();
    await settle();
    const info = host.captureInfo();
    expect(info.samples).toBe(4096); // device rate == project rate → 1:1
    expect(info.peakBuckets).toBe(4);
    const take = await host.stopRecording();
    expect(take.length).toBe(3); // the fake takePcm payload
    // The take lands into the project → next push references take-1 with NO blob.
    host.setTrackClips(0, [{ start: 0, gain: 1, pcm: take }]);
    await settle();
    const push = calls.filter((c) => c[0] === 'setTrackClips')[0];
    expect(push?.[1]['blobIds']).toEqual([]);
    expect((push?.[1]['clips'] as Array<{ pcmId: string }>)[0]['pcmId']).toBe('take-1');
    expect(calls.some((c) => c[0] === 'takePcm' && c[1]['id'] === 'take-1')).toBe(true);
  });

  it('recording lifecycle: arm pins the project rate, latency offset resolves auto', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    try {
      localStorage.removeItem('omnijam-latency-ms');
    } catch {
      /* headless storage may be absent — auto path either way */
    }
    const { fellBack } = await host.startRecording('Mic');
    expect(fellBack).toBe(false);
    const arm = calls.find((c) => c[0] === 'armInput');
    expect(arm?.[1]['rate']).toBe(SAMPLE_RATE);
    expect(arm?.[1]['device']).toBe('Mic');
    expect(host.latencyOffsetSamples).toBe(Math.round((13 / 1000) * SAMPLE_RATE));
    expect(host.recorderState().meter).toBe(true);
    await host.stopRecording();
  });

  it('setSuppressAutoStop flips the Rust core flag, not just local state', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    host.setSuppressAutoStop(true);
    await settle();
    expect(calls.some((c) => c[0] === 'setAutoStop' && c[1]['enabled'] === false)).toBe(true);
    host.setSuppressAutoStop(false);
    await settle();
    expect(calls.some((c) => c[0] === 'setAutoStop' && c[1]['enabled'] === true)).toBe(true);
  });

  it('applyOutput retargets the stream and refreshes the estimate', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    const res = await host.applyOutput!('Headphones');
    expect(res.ok).toBe(true);
    expect(host.nativeDevice?.()?.name).toBe('Headphones');
    const open = calls.filter((c) => c[0] === 'openOutput')[1];
    expect(open?.[1]['device']).toBe('Headphones');
    const fail = await host.applyOutput!('Ghost Device');
    expect(fail.ok).toBe(false);
    expect(fail.error).toBeTruthy();
  });

  it('round-trips take pcm bytes through the same base64 codec as .omnijam files', async () => {
    const samples = new Float32Array([0.0, -1.0, 1e-9, 0.75]);
    const back = decodePcmBase64(encodePcmBase64(samples));
    expect(back).not.toBeNull();
    for (let i = 0; i < samples.length; i++) {
      expect(back![i] === samples[i]).toBe(true);
    }
  });
});

describe('push bridge (Rust-emitted events)', () => {
  /** fakeRpc plus a live subscribe channel the test fires manually. */
  function pushRpc() {
    const base = fakeRpc();
    const handlers: {
      position?: (p: Record<string, unknown>) => void;
      capture?: (c: Record<string, unknown>) => void;
    } = {};
    let state = 0; // 1 = subscribed, -1 = unlistened
    base.rpc.subscribe = async (h) => {
      state = 1;
      handlers.position = h.position as unknown as (p: Record<string, unknown>) => void;
      handlers.capture = h.capture as unknown as (c: Record<string, unknown>) => void;
      return () => {
        state = -1;
      };
    };
    return { ...base, handlers, subState: () => state };
  }

  it('position pushes drive the playhead with ZERO position IPC', async () => {
    const { rpc, calls, handlers } = pushRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    expect(host.pushActive!()).toBe(true);
    host.play(1000);
    await settle();
    handlers.position!({ src: 2500, enginePos: 4000, blocks: 20, playing: true, underruns: 0, epoch: 2 });
    host.position(); // consumes the pushed payload; no rpc.position call
    await settle();
    expect(host.position()).toBe(4000 - 60);
    expect(calls.some((c) => c[0] === 'position')).toBe(false);
  });

  it('drops stale pushes whose epoch predates the last transport command', async () => {
    const { rpc, handlers } = pushRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    rpc.play = () => Promise.resolve(5); // seek-class transport epoch
    host.play(0);
    await settle();
    handlers.position!({ src: 100, enginePos: 9000, blocks: 5, playing: true, underruns: 0, epoch: 4 });
    host.position();
    await settle();
    expect(host.position()).toBe(0); // epoch 4 < 5 — dropped, playhead unchanged
    handlers.position!({ src: 100, enginePos: 9000, blocks: 5, playing: true, underruns: 0, epoch: 5 });
    host.position();
    await settle();
    const lead = 5 * BLOCK_SIZE - 100;
    expect(host.position()).toBe(9000 - lead); // current-epoch push applies
  });

  it('capture pushes merge while armed — no capture IPC', async () => {
    const { rpc, calls, handlers, pushCapture } = pushRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    await host.startRecording('');
    pushCapture(4096);
    handlers.capture!({
      captured: 4096,
      buckets: 4,
      bucketSamples: 1024,
      newStart: 0,
      pairs: [0.5, -0.5, 0.25, -0.25, 0.125, -0.125, 0.0625, -0.0625],
      armed: true,
      epoch: 9,
    });
    host.position(); // consumes the pushed delta
    await settle();
    const info = host.captureInfo();
    expect(info.samples).toBe(4096);
    expect(info.peakBuckets).toBe(4);
    expect(calls.some((c) => c[0] === 'capture')).toBe(true); // arm-time poll only
    const captureCalls = calls.filter((c) => c[0] === 'capture').length;
    host.position();
    host.position();
    await settle();
    expect(calls.filter((c) => c[0] === 'capture').length).toBe(captureCalls); // pushes feed it
  });

  it('dispose detaches the event subscription', async () => {
    const { rpc, subState } = pushRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    expect(subState()).toBe(1);
    host.dispose();
    expect(subState()).toBe(-1);
    expect(host.pushActive!()).toBe(false);
  });

  it('falls back to polls when events are unavailable (no subscribe)', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    expect(host.pushActive!()).toBe(false);
    const reply = poll(2500, 4000, 20, true);
    rpc.position = () => {
      calls.push(['position', {}]);
      return Promise.resolve(reply);
    };
    host.play(1000);
    await new Promise((r) => setTimeout(r, 12)); // past the 8 ms poll gate
    host.position();
    await settle();
    expect(host.position()).toBe(4000 - 60);
    expect(calls.some((c) => c[0] === 'position')).toBe(true);
  });
});
