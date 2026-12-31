/**
 * Native (Tauri + cpal) audio host implementing the StudioHost surface.
 *
 * The Rust side (src-tauri/src/audio.rs) owns the engine and the cpal
 * streams; renders happen in its device callback. This class ships
 * METADATA only — clip PCM crosses the IPC once per NEW clip source
 * (id-deduped blobs), takes land Rust-side and are pulled once at disarm.
 * No realtime audio ever crosses IPC (that is the whole point of native).
 *
 * POSITION: the Rust `audio_position` poll returns raw counters (resampler
 * source position, engine clock, blocks rendered since flush). The audible
 * position is enginePos − lead, lead = blocks*128 − (src − src@flush) —
 * exact while playing, loop-safe under wrap, frozen while paused. One
 * in-flight poll rides the Studio sampler's rAF (≈60 Hz, tiny payload).
 *
 * RPC is injected (`NativeRpc`) so the pure logic — position anchor math,
 * envelope deltas, blob dedupe, latency resolution — is unit-testable
 * without Tauri. The default rpc calls `audio_*` commands via
 * @tauri-apps/api/core, dynamic-imported at construction (web bundles
 * never fetch it).
 */

import { SAMPLE_RATE, BLOCK_SIZE } from '../state/project.js';
import { decodePcmBase64, encodePcmBase64 } from '../io/project-file.js';
import type { FxParams } from '../engine-bridge/types.js';
import type { OutputDevice } from './sink.js';
import type { InputDevice } from './input.js';
import type { ApplyResult, CaptureInfo, RecorderStateInfo, StudioHost } from './host-factory.js';

// ----- wire shapes (mirror src-tauri/src/audio.rs serde structs) -----

interface DevJson {
  name: string;
  isDefault: boolean;
  /** The host's default config (inputs only — the picker's rate/ch annotation). */
  defaultConfig?: {
    sampleFormat: string;
    channels: number;
    rate: number;
  } | null;
}
interface EnumerateJson {
  outputs: DevJson[];
  inputs: DevJson[];
}
interface OpenOutputJson {
  device: string;
  rate: number;
  bufferFrames: number | null;
  estimateMs: number;
  playing: boolean;
  position: number;
}
interface PositionJson {
  src: number;
  enginePos: number;
  blocks: number;
  playing: boolean;
  underruns: number;
  /** Transport epoch (bumped on play/pause/seek/reopen) — stale pushes drop. */
  epoch?: number;
}
interface ArmInputJson {
  device: string;
  rate: number;
  bufferFrames: number | null;
  /** Channels the device opened with (1 dup, 2 as-is, >2 folded). */
  channels?: number;
  /** Sample format the ladder picked ("F32"/"I16"). */
  format?: string;
  /** Capture epoch (bumped on arm/disarm/close) — stale pushes drop. */
  captureEpoch?: number;
}
interface CaptureJson {
  captured: number;
  buckets: number;
  bucketSamples: number;
  newStart: number;
  pairs: number[];
  armed: boolean;
  /** Capture epoch — stale pushes drop. */
  epoch?: number;
}
interface DisarmJson {
  id: string;
  framesCaptured: number;
  captureRate: number;
  projectRate: number;
  frames: number;
  peaks: number[];
  bucketSamples: number;
}
/** ----- record ux 1 ----- audio_set_monitor reply: the REAL bus gate. */
interface MonitorJson {
  /** True when the bus is LIVE right now (wanted+capturing, or 'In'). */
  active: boolean;
  /** '' when exact; else the reason monitoring cannot go live. */
  note: string;
}

/** ----- rec depth ----- (wave 5) One in-app loopback measurement. */
export interface LoopbackJson {
  ok: boolean;
  measuredMs: number | null;
  confidence: number;
  note: string;
}

/** ----- midi in ----- One captured MIDI message (raw bytes from the ring). */
export interface MidiEventJson {
  us: number;
  bytes: number[];
}

/** ----- midi in ----- State + drain reply of the global MIDI input. */
export interface MidiInJson {
  open: boolean;
  device: string | null;
  dropped: number;
  nowUs: number;
  events: MidiEventJson[];
}

/** The transport surface native-host needs from the Rust audio bridge. */
export interface NativeRpc {
  enumerate(): Promise<EnumerateJson>;
  openOutput(rate: number, device: string, buffer: number | null): Promise<OpenOutputJson>;
  position(): Promise<PositionJson>;
  play(from: number): Promise<number>;
  pause(): Promise<PositionJson>;
  seek(pos: number): Promise<number>;
  setAutoStop(enabled: boolean): Promise<void>;
  setTempo(bpm: number): Promise<void>;
  setMasterGain(gain: number): Promise<void>;
  setClick(enabled: boolean, gain: number): Promise<void>;
  /** ----- hear choice ----- (wave 6) Click window end; `null` clears it. */
  setClickWindow(until: number | null): Promise<void>;
  setLoop(enabled: boolean, start: number, end: number): Promise<void>;
  setProjectLen(len: number): Promise<void>;
  setTrackParams(
    index: number,
    gain: number,
    pan: number,
    mute: boolean,
    solo: boolean,
  ): Promise<void>;
  setTrackFx(index: number, fx: FxParams): Promise<void>;
  setTrackClips(
    index: number,
    clips: Array<{ start: number; gain: number; pcmId: string }>,
    blobs: Array<{ id: string; data: string }>,
  ): Promise<void>;
  armInput(device: string, rate: number): Promise<ArmInputJson>;
  capture(): Promise<CaptureJson>;
  disarmInput(projectRate: number): Promise<DisarmJson>;
  takePcm(id: string): Promise<string>;
  closeInput(): Promise<void>;
  /** ----- record ux 1 ----- Self-monitor intent; reply = the REAL gate.
   * ----- rec depth ----- (wave 5) `always` carries the 'In' mode. */
  setMonitor(on: boolean, always?: boolean): Promise<MonitorJson>;
  /** ----- rec depth ----- (wave 5) In-app loopback latency test. */
  loopbackTest?(durationMs: number): Promise<LoopbackJson>;
  roundTrip(): Promise<{ estimateMs: number }>;
  // ----- midi in ----- (W9b) native MIDI hardware input (poll surface).
  // Optional like the other native-only extras — test fakes without them
  // keep type-checking; the host methods guard with an honest error.
  midiInputs?(): Promise<string[]>;
  midiInOpen?(name: string): Promise<MidiInJson>;
  midiInClose?(): Promise<void>;
  midiDrain?(): Promise<MidiInJson>;
  midiLiveNote?(track: number, note: number, vel: number, durSamples: number): Promise<boolean>;
  /**
   * Subscribe to the Rust-pushed position/capture events (the perf bridge).
   * Returns an unlisten fn, or null when events are unavailable — the host
   * then falls back to the `position`/`capture` poll commands (web parity
   * fallback). Optional so test rpcs without events still type-check.
   */
  subscribe?(handlers: {
    position: (p: PositionJson) => void;
    capture: (c: CaptureJson) => void;
  }): Promise<(() => void) | null>;
}

/** The default rpc: Tauri `invoke` + `listen` on the audio_* surface. */
export function defaultRpc(): NativeRpc {
  const call = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(cmd, args);
  };
  return {
    enumerate: () => call<EnumerateJson>('audio_enumerate'),
    openOutput: (rate, device, buffer) =>
      call<OpenOutputJson>('audio_open_output', { rate, device, buffer }),
    position: () => call<PositionJson>('audio_position'),
    play: (from) => call<number>('audio_play', { from }),
    pause: () => call<PositionJson>('audio_pause'),
    seek: (pos) => call<number>('audio_seek', { pos }),
    setAutoStop: (enabled) => call<void>('audio_set_auto_stop', { enabled }),
    setTempo: (bpm) => call<void>('audio_set_tempo', { bpm }),
    setMasterGain: (gain) => call<void>('audio_set_master_gain', { gain }),
    setClick: (enabled, gain) => call<void>('audio_set_click', { enabled, gain }),
    setClickWindow: (until) =>
      call<void>('audio_set_click_window', { until: until === null ? null : Math.max(0, Math.floor(until)) }),
    setLoop: (enabled, start, end) => call<void>('audio_set_loop', { enabled, start, end }),
    setProjectLen: (len) => call<void>('audio_set_project_len', { len }),
    setTrackParams: (index, gain, pan, mute, solo) =>
      call<void>('audio_set_track_params', { index, gain, pan, mute, solo }),
    setTrackFx: (index, fx) => call<void>('audio_set_track_fx', { index, fx }),
    setTrackClips: (index, clips, blobs) =>
      call<void>('audio_set_track_clips', { index, clips, blobs }),
    armInput: (device, rate) => call<ArmInputJson>('audio_arm_input', { device, rate }),
    capture: () => call<CaptureJson>('audio_capture'),
    disarmInput: (projectRate) => call<DisarmJson>('audio_disarm_input', { projectRate }),
    takePcm: (id) => call<string>('audio_take_pcm', { id }),
    closeInput: () => call<void>('audio_close_input'),
    setMonitor: (on, always) =>
      call<MonitorJson>('audio_set_monitor', { on, always: always ?? false }),
    loopbackTest: (durationMs) => call<LoopbackJson>('audio_loopback_test', { durationMs }),
    roundTrip: () => call<{ estimateMs: number }>('audio_round_trip'),
    // ----- midi in -----
    midiInputs: () => call<string[]>('audio_midi_inputs'),
    midiInOpen: (name) => call<MidiInJson>('audio_midi_in_open', { name }),
    midiInClose: () => call<void>('audio_midi_in_close'),
    midiDrain: () => call<MidiInJson>('audio_midi_in_events'),
    midiLiveNote: (track, note, vel, durSamples) =>
      call<boolean>('audio_midi_live_note', { track, note, vel, dur: durSamples }),
    subscribe: async (handlers) => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const offPos = await listen<PositionJson>('oj-position', (e) => handlers.position(e.payload));
        let offCap: (() => void) | null = null;
        try {
          offCap = await listen<CaptureJson>('oj-capture', (e) => handlers.capture(e.payload));
        } catch (err) {
          offPos();
          throw err;
        }
        return () => {
          offPos();
          offCap?.();
        };
      } catch {
        return null; // events unavailable — the host falls back to polls
      }
    },
  };
}

// ----- pure logic (unit-tested) -----

/**
 * Audible position from one poll + the flush anchor. lead = rendered source
 * frames since flush − emitted source coverage since flush; audible =
 * enginePos − lead. The engine clock may wrap in a loop region — the
 * counters do not — so this stays correct mid-loop. A negative lead (right
 * after a flush, before the first emitted frame) clamps to 0.
 */
export function audiblePosition(poll: PositionJson, anchorBlocks: number, anchorSrc: number): number {
  const lead = Math.max(0, (poll.blocks - anchorBlocks) * BLOCK_SIZE - (poll.src - anchorSrc));
  return Math.max(0, poll.enginePos - lead);
}

/**
 * Merge one capture delta into the local envelope copy (the Rust side
 * appends, never revises — same rule as the web recorder worklet chunks).
 * Grows the backing array by doubling, exactly like EngineHost.
 */
export function mergeEnvelope(
  peaks: Float32Array<ArrayBuffer>,
  buckets: number,
  newStart: number,
  pairs: ArrayLike<number>,
): { peaks: Float32Array<ArrayBuffer>; buckets: number } {
  let out = peaks;
  while (out.length < (buckets + pairs.length / 2) * 2) {
    const grown = new Float32Array(out.length * 2);
    grown.set(out);
    out = grown;
  }
  for (let i = 0; i < pairs.length; i++) {
    out[(newStart) * 2 + i] = pairs[i];
  }
  return { peaks: out, buckets: Math.max(buckets, newStart + pairs.length / 2) };
}

/**
 * Latency override resolution — the web `resolveLatencyOffset` rules: a
 * numeric `omnijam-latency-ms` −500..500 pins the offset; 'auto'/absent
 * falls back to `autoSamples`. Returns samples at the given rate.
 *
 * ----- rec depth ----- (wave 5) NEGATIVE values now flow (research doc §3
 * "Manual offset per input (±ms)"): a negative offset lands the take LATER
 * (less head cut) — `takeStartSample` already clamps the anchor at
 * startPos, so over-correction can never move a clip before its start.
 */
export function latencyOffsetSamples(autoSamples: number, raw: string | null): number {
  if (raw !== null && raw !== 'auto') {
    const ms = Number(raw);
    if (Number.isFinite(ms) && ms >= -500 && ms <= 500) {
      return Math.round((ms / 1000) * SAMPLE_RATE);
    }
  }
  return Math.round(autoSamples);
}

// ----- the host -----

export class NativeAudioHost implements StudioHost {
  readonly isNative = true;
  private rpc: NativeRpc;
  private started = false;
  private outputOpen = false;
  private playing = false;
  /** Audible position estimate — updated by polls and transport commands. */
  private audible = 0;
  private anchorBlocks = 0;
  private anchorSrc = 0;
  private lastPollAt = Number.NEGATIVE_INFINITY;
  private pollInFlight = false;

  // push bridge (Rust-emitted oj-position / oj-capture at ~60 Hz): latest
  // payloads wait here; the sampler rAF consumes them with ZERO IPC. The
  // poll commands remain the fallback when events are unavailable.
  private pushOn = false;
  private unlisten: (() => void) | null = null;
  private pushPos: PositionJson | null = null;
  private pushCap: CaptureJson | null = null;
  private posEpochSeen = 0;
  private capEpochSeen = 0;

  // capture state (local mirror of the Rust InputCore envelope)
  private armed = false;
  private inputOpen = false;
  private inputId = '';
  private captureEvents = 0;
  private recSamplesRaw = 0;
  private recPeaks = new Float32Array(512) as Float32Array<ArrayBuffer>;
  private recBuckets = 0;
  private recBucketSamples = 1024;
  /** device→project rate ratio (1 when the device honors the project rate). */
  private capRatio = 1;
  private captureInFlight = false;
  private lastBucketPeak = 0;
  private recOffset = 0;
  private monitorWanted = false;
  /** ----- rec depth ----- (wave 5) 'In' mode mirror: audible even between takes. */
  private monitorAlways = false;
  // ----- record ux 1 ----- the REAL bus gate, refreshed by every setMonitor
  // reply: active = wanted AND a take capturing AND device rates matching.
  private monitorLive = false;
  /** Honest unavailability reason from the last setMonitor reply ('' = none). */
  private monitorNote = '';
  /** Opened input shape (format ladder outcome) for honest status lines. */
  private inputFormat = '';
  private inputChannels = 0;

  // output info
  private deviceName = '';
  private deviceRate = 0;
  private deviceBuffer: number | null = null;
  private roundTripMs: number | null = null;
  private bufferPref = 0;

  // PCM id registry (UI side)
  private pcmIds = new WeakMap<Float32Array, string>();
  private pcmCounter = 0;
  private uploaded = new Set<string>();
  private recentTake: { pcm: Float32Array; id: string } | null = null;

  constructor(rpc: NativeRpc = defaultRpc()) {
    this.rpc = rpc;
    try {
      const raw = localStorage.getItem('omnijam-native-buffer');
      const n = raw === null ? 0 : Number(raw);
      if (Number.isFinite(n) && n >= 0) this.bufferPref = n;
    } catch {
      // no storage — host default
    }
  }

  /** Enumerate + open the default output, then subscribe to Rust pushes. Throws when Rust reports no usable device — the factory falls back to WebAudio with the reason. */
  async start(): Promise<void> {
    if (this.started) return;
    const devices = await this.rpc.enumerate();
    if (devices.outputs.length === 0) {
      throw new Error('no output device found');
    }
    const open = await this.rpc.openOutput(SAMPLE_RATE, '', this.bufferPref > 0 ? this.bufferPref : null);
    this.outputOpen = true;
    this.deviceName = open.device;
    this.deviceRate = open.rate;
    this.deviceBuffer = open.bufferFrames;
    this.roundTripMs = open.estimateMs;
    this.playing = open.playing;
    this.audible = open.position;
    this.started = true;
    // Perf bridge: Rust pushes position/meter at ~60 Hz; the sampler consumes
    // them IPC-free. Poll commands stay the fallback when events are missing.
    if (this.rpc.subscribe) {
      const un = await this.rpc.subscribe({
        position: (p) => {
          this.pushPos = p;
        },
        capture: (c) => {
          this.pushCap = c;
        },
      });
      if (un) {
        this.unlisten = un;
        this.pushOn = true;
      }
    }
  }

  /** True when the Rust push bridge is live (poll fallback otherwise). */
  pushActive(): boolean {
    return this.pushOn;
  }

  get ready(): boolean {
    return this.started;
  }

  get audioMode(): 'native' {
    return 'native';
  }

  get audioContext(): null {
    return null;
  }

  get inputAnalyser(): null {
    return null;
  }

  get latencyOffsetSamples(): number {
    return this.recOffset;
  }

  roundTripEstMs(): number | null {
    return this.roundTripMs;
  }

  nativeDevice(): { name: string; rate: number; bufferFrames: number | null } | null {
    if (!this.outputOpen) return null;
    return { name: this.deviceName, rate: this.deviceRate, bufferFrames: this.deviceBuffer };
  }

  /** Fire-and-forget IPC: transport/mutation failures are logged, never thrown into UI handlers mid-gesture. */
  private fire(p: Promise<unknown>): void {
    p.catch((e) => console.warn(`omnijam native audio: ${String(e)}`));
  }

  /**
   * Advance the transport picture once per sampler tick. Push mode: drain
   * the latest Rust-emitted payloads — ZERO IPC on this path. Fallback (no
   * events): one in-flight position poll riding the rAF, exactly like the
   * pre-push host.
   */
  private tickPosition(): void {
    if (this.pushOn) {
      const p = this.pushPos;
      if (p) {
        this.pushPos = null;
        this.applyPosition(p);
      }
      if (this.armed) {
        const c = this.pushCap;
        if (c) {
          this.pushCap = null;
          this.acceptCapture(c);
        }
      }
      return;
    }
    if (!this.outputOpen) return;
    // Poll fallback keeps pre-push parity exactly: the transport only polls
    // while PLAYING (parked = zero IPC). Push mode above consumes capture
    // events whenever armed, so a parked-transport take still grows live.
    if (!this.playing) return;
    if (this.pollInFlight) return;
    const now = performance.now();
    if (now - this.lastPollAt < 8) return;
    this.pollInFlight = true;
    this.lastPollAt = now;
    this.rpc
      .position()
      .then((p) => {
        this.applyPosition(p);
        if (this.armed) void this.pollCapture();
      })
      .catch((e) => console.warn(`omnijam native audio: ${String(e)}`))
      .finally(() => {
        this.pollInFlight = false;
      });
  }

  /** Apply one position payload (poll reply or pushed event) with epoch drop. */
  private applyPosition(p: PositionJson): void {
    if (typeof p.epoch === 'number') {
      if (p.epoch < this.posEpochSeen) return; // stale pre-seek push
      this.posEpochSeen = p.epoch;
    }
    this.playing = p.playing;
    if (p.playing) {
      this.audible = audiblePosition(p, this.anchorBlocks, this.anchorSrc);
    }
  }

  /** Accept one capture delta with epoch drop; shared by poll and push. */
  private acceptCapture(c: CaptureJson): void {
    if (c.pairs.length > 0) {
      const merged = mergeEnvelope(this.recPeaks, this.recBuckets, c.newStart, c.pairs);
      this.recPeaks = merged.peaks;
      this.recBuckets = merged.buckets;
      this.captureEvents += 1;
      // Input meter approximation: strongest peak of the newest pairs.
      let m = 0;
      for (let i = 0; i < c.pairs.length; i += 2) {
        m = Math.max(m, Math.abs(c.pairs[i]), Math.abs(c.pairs[i + 1]));
      }
      this.lastBucketPeak = m;
    }
    this.recSamplesRaw = c.captured;
    if (c.bucketSamples > 0) {
      this.recBucketSamples = Math.max(1, Math.round(c.bucketSamples * this.capRatio));
    }
  }

  /**
   * One capture-envelope delta poll. Awaitable: `startRecording` awaits
   * the arm-time poll so the first envelope lands before the first draw;
   * the position path fires it void. Guarded against overlap.
   */
  private pollCapture(): Promise<void> {
    if (this.captureInFlight) return Promise.resolve();
    this.captureInFlight = true;
    return this.rpc
      .capture()
      .then((c) => {
        if (typeof c.epoch === 'number') {
          if (c.epoch < this.capEpochSeen) return; // stale pre-arm delta
          this.capEpochSeen = c.epoch;
        }
        this.acceptCapture(c);
      })
      .catch((e) => console.warn(`omnijam native audio: ${String(e)}`))
      .finally(() => {
        this.captureInFlight = false;
      });
  }

  // ----- transport -----

  play(from: number): void {
    const start = Math.max(0, Math.floor(from));
    this.playing = true;
    this.anchorBlocks = 0;
    this.anchorSrc = 0;
    this.audible = start;
    this.fire(
      this.rpc.play(start).then((epoch) => {
        if (epoch > this.posEpochSeen) this.posEpochSeen = epoch;
      }),
    );
    this.tickPosition();
  }

  /** Pause: park the playhead at the live audible position. */
  stop(): void {
    this.playing = false;
    this.rpc
      .pause()
      .then((p) => {
        if (typeof p.epoch === 'number' && p.epoch > this.posEpochSeen) {
          this.posEpochSeen = p.epoch;
        }
        this.audible = audiblePosition(p, this.anchorBlocks, this.anchorSrc);
        this.anchorBlocks = 0;
        this.anchorSrc = 0;
      })
      .catch((e) => console.warn(`omnijam native audio: ${String(e)}`));
  }

  seek(sample: number): void {
    const pos = Math.max(0, Math.floor(sample));
    this.audible = pos;
    this.anchorBlocks = 0;
    this.anchorSrc = 0;
    this.fire(
      this.rpc.seek(pos).then((epoch) => {
        if (epoch > this.posEpochSeen) this.posEpochSeen = epoch;
      }),
    );
    this.tickPosition();
  }

  position(): number {
    this.tickPosition();
    return this.audible;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  setSuppressAutoStop(suppress: boolean): void {
    // The Rust core auto-stops the ENGINE at project length in its callback
    // (device keeps running, exactly like the web transport). While a take
    // records the transport must roll past the end — flip the core flag,
    // not just a local bool.
    this.fire(this.rpc.setAutoStop(!suppress));
  }

  // ----- project pushes (metadata + one-shot blobs) -----

  setTempo(bpm: number): void {
    this.fire(this.rpc.setTempo(bpm));
  }

  setClick(enabled: boolean, gain = 0.6): void {
    this.fire(this.rpc.setClick(enabled, gain));
  }

  /** ----- hear choice ----- (wave 6) Fire-and-forget click window (the
   * count-in boundary); `null` restores the unrestricted metronome. Negative
   * values clamp to 0 at the host boundary (same law as setLoop). */
  setClickWindow(until: number | null): void {
    this.fire(this.rpc.setClickWindow(until === null ? null : Math.max(0, Math.floor(until))));
  }

  setLoop(enabled: boolean, start: number, end: number): void {
    this.fire(this.rpc.setLoop(enabled, Math.max(0, Math.floor(start)), Math.max(0, Math.floor(end))));
  }

  setTrackParams(index: number, gain: number, pan: number, mute: boolean, solo: boolean): void {
    this.fire(this.rpc.setTrackParams(index, gain, pan, mute, solo));
  }

  setTrackFx(index: number, fx: FxParams): void {
    this.fire(this.rpc.setTrackFx(index, fx));
  }

  setMasterGain(gain: number): void {
    this.fire(this.rpc.setMasterGain(gain));
  }

  /**
   * Replace one track's clips. PCM ids are stable per Float32Array identity
   * (WeakMap); blobs ride only on ids the Rust registry has not stored —
   * edits re-ship references alone. A just-landed take reuses the id the
   * Rust side registered at disarm, so recording never re-uploads audio.
   */
  setTrackClips(
    index: number,
    clips: ReadonlyArray<{ start: number; gain: number; pcm: Float32Array }>,
  ): void {
    const refs: Array<{ start: number; gain: number; pcmId: string }> = [];
    const blobs: Array<{ id: string; data: string }> = [];
    let usedTake = false;
    for (const c of clips) {
      let id: string;
      if (this.recentTake && c.pcm === this.recentTake.pcm) {
        id = this.recentTake.id;
        usedTake = true;
      } else {
        let known = this.pcmIds.get(c.pcm);
        if (known === undefined) {
          known = `pcm-${++this.pcmCounter}`;
          this.pcmIds.set(c.pcm, known);
        }
        id = known;
      }
      if (!this.uploaded.has(id)) {
        blobs.push({ id, data: encodePcmBase64(c.pcm) });
      }
      refs.push({ start: Math.max(0, Math.floor(c.start)), gain: c.gain, pcmId: id });
    }
    this.rpc
      .setTrackClips(index, refs, blobs)
      .then(() => {
        for (const r of refs) this.uploaded.add(r.pcmId);
        if (usedTake) this.recentTake = null;
      })
      .catch((e) => console.warn(`omnijam native audio: ${String(e)}`));
  }

  setProjectLen(len: number): void {
    this.fire(this.rpc.setProjectLen(Math.max(0, Math.floor(len))));
  }

  // ----- recording -----

  async startRecording(inputId = ''): Promise<{ fellBack: boolean }> {
    const arm = await this.rpc.armInput(inputId, SAMPLE_RATE);
    this.inputOpen = true;
    this.inputId = inputId;
    this.armed = true;
    this.capRatio = arm.rate === SAMPLE_RATE ? 1 : SAMPLE_RATE / arm.rate;
    if (typeof arm.captureEpoch === 'number' && arm.captureEpoch > this.capEpochSeen) {
      this.capEpochSeen = arm.captureEpoch;
    }
    this.pushCap = null; // never merge a stale pre-arm delta
    this.inputFormat = arm.format ?? '';
    this.inputChannels = arm.channels ?? 0;
    this.recSamplesRaw = 0;
    this.recBuckets = 0;
    this.recPeaks = new Float32Array(512);
    this.captureEvents = 0;
    this.lastBucketPeak = 0;
    // Round-trip estimate refresh (input buffer now included), then the
    // latency offset for THIS take — web rules (pinned ms wins).
    try {
      const rt = await this.rpc.roundTrip();
      this.roundTripMs = rt.estimateMs;
    } catch {
      // keep the last estimate
    }
    let raw: string | null = null;
    try {
      raw = localStorage.getItem('omnijam-latency-ms');
    } catch {
      // no storage — auto
    }
    const autoSamples = ((this.roundTripMs ?? 0) / 1000) * SAMPLE_RATE;
    this.recOffset = latencyOffsetSamples(autoSamples, raw);
    // The arm-time poll settles before the take's first draw, so the live
    // region starts from a real envelope snapshot.
    await this.pollCapture();
    return { fellBack: false };
  }

  async stopRecording(): Promise<Float32Array> {
    this.armed = false;
    const d = await this.rpc.disarmInput(SAMPLE_RATE);
    const b64 = await this.rpc.takePcm(d.id);
    const pcm = decodePcmBase64(b64);
    if (!pcm) throw new Error('native take pcm decode failed');
    this.recentTake = { pcm, id: d.id };
    // The landed PCM is ALREADY registered Rust-side (disarm stored it) —
    // mark it so the first push ships the reference without re-uploading.
    this.uploaded.add(d.id);
    this.inputOpen = true; // the stream stays open (armed off) for the next take
    return pcm;
  }

  setMonitor(on: boolean): void {
    // Fire-and-forget form (StudioHost contract). The awaitable twin below
    // returns the REAL gate so the UI can surface honest degradation.
    this.monitorWanted = on;
    this.fire(
      this.rpc.setMonitor(on, this.monitorAlways).then((res) => {
        this.monitorLive = res.active;
        this.monitorNote = res.note;
      }),
    );
  }

  /**
   * ----- record ux 1 ----- Awaitable self-monitor set: resolves with the
   * Rust gate state (active = bus live right now) plus an honest note when
   * monitoring cannot go live (rate mismatch / missing stream). The Auto
   * mapping (audible only while a take captures) is enforced Rust-side —
   * takes record with or without monitoring, identically.
   *
   * ----- rec depth ----- (wave 5) `always` = 'In' mode: audible even
   * between takes (research doc §3). The reply's active reflects the REAL
   * gate either way.
   */
  async setMonitorState(on: boolean, always = false): Promise<{ active: boolean; note: string }> {
    this.monitorWanted = on;
    this.monitorAlways = always;
    const res = await this.rpc.setMonitor(on, always);
    this.monitorLive = res.active;
    this.monitorNote = res.note;
    return { active: res.active, note: res.note };
  }

  /**
   * ----- rec depth ----- (wave 5) Run the in-app loopback test: the Rust
   * side arms the shared probe (monitor paused for the window), ~1.5 s of
   * click out + capture in, then correlates. The reply carries the measured
   * round trip or the honest reason it failed.
   */
  async loopbackTest(): Promise<LoopbackJson> {
    if (!this.rpc.loopbackTest) {
      throw new Error('loopback test unavailable in this build');
    }
    return this.rpc.loopbackTest(1_500);
  }

  // ----- midi in ----- (W9b) poll-surface passthroughs (the UI owns
  // timing, gating and clip assembly — this class adds no policy). A build
  // without the commands throws an honest error, never a silent no-op.
  async midiInputs(): Promise<string[]> {
    if (!this.rpc.midiInputs) throw new Error('MIDI input commands unavailable in this build');
    return this.rpc.midiInputs();
  }

  async midiInOpen(name: string): Promise<MidiInJson> {
    if (!this.rpc.midiInOpen) throw new Error('MIDI input commands unavailable in this build');
    return this.rpc.midiInOpen(name);
  }

  async midiInClose(): Promise<void> {
    if (!this.rpc.midiInClose) throw new Error('MIDI input commands unavailable in this build');
    return this.rpc.midiInClose();
  }

  async midiDrain(): Promise<MidiInJson> {
    if (!this.rpc.midiDrain) throw new Error('MIDI input commands unavailable in this build');
    return this.rpc.midiDrain();
  }

  async midiLiveNote(track: number, note: number, vel: number, durSamples: number): Promise<boolean> {
    if (!this.rpc.midiLiveNote) throw new Error('MIDI input commands unavailable in this build');
    return this.rpc.midiLiveNote(track, note, vel, durSamples);
  }

  /** Last known gate state + note (diagnostics). */
  monitorState(): { active: boolean; note: string } {
    return { active: this.monitorLive, note: this.monitorNote };
  }

  get monitorWantedFlag(): boolean {
    return this.monitorWanted;
  }

  /** Approximate input level in dBFS from the newest capture envelope pair. */
  inputLevelDb(): number | null {
    if (!this.armed && !this.inputOpen) return null;
    return 20 * Math.log10(this.lastBucketPeak + 1e-9);
  }

  captureInfo(): CaptureInfo {
    return {
      samples: Math.round(this.recSamplesRaw * this.capRatio),
      peaks: this.recPeaks,
      peakBuckets: this.recBuckets,
      bucketSamples: this.recBucketSamples,
    };
  }

  recorderState(): RecorderStateInfo {
    return {
      chunks: this.captureEvents,
      ctxState: 'native',
      mic: this.inputOpen,
      // ----- record ux 1 ----- honest: the bus is live only while the
      // Rust gate says so AND this session is actually capturing (the
      // Rust-side armed flag flips between takes; this mirrors it).
      // ----- rec depth ----- (wave 5) 'In' mode is audible BETWEEN takes
      // too — live + always is connected without a take.
      monitorConnected: this.monitorLive && (this.armed || this.monitorAlways),
      offsetSamples: this.recOffset,
      meter: this.armed || this.inputOpen,
      inputDeviceId: this.inputId,
      captureSamples: this.recSamplesRaw,
      inputFormat: this.inputFormat,
      inputChannels: this.inputChannels,
      pushActive: this.pushOn,
    };
  }

  // ----- device pickers -----

  async listOutputs(): Promise<OutputDevice[]> {
    const devices = await this.rpc.enumerate();
    return [
      { deviceId: '', label: 'System default' },
      ...devices.outputs.map((d) => ({ deviceId: d.name, label: d.name })),
    ];
  }

  async listInputs(): Promise<InputDevice[]> {
    const devices = await this.rpc.enumerate();
    return [
      { deviceId: '', label: 'System default' },
      ...devices.inputs.map((d) => ({
        deviceId: d.name,
        label: d.defaultConfig
          ? `${d.name} — ${d.defaultConfig.rate} Hz ${
              d.defaultConfig.channels === 1
                ? 'mono'
                : `${d.defaultConfig.channels}-ch`
            } (${d.defaultConfig.sampleFormat})`
          : d.name,
      })),
    ];
  }

  async applyOutput(deviceId: string): Promise<ApplyResult> {
    try {
      const open = await this.rpc.openOutput(
        SAMPLE_RATE,
        deviceId,
        this.bufferPref > 0 ? this.bufferPref : null,
      );
      this.outputOpen = true;
      this.deviceName = open.device;
      this.deviceRate = open.rate;
      this.deviceBuffer = open.bufferFrames;
      this.roundTripMs = open.estimateMs;
      this.playing = open.playing;
      this.audible = open.position;
      // The EFFECTIVE device rides the result: open.device is what Rust
      // actually opened, and the picker must reflect that, never the
      // requested id (selection follows sound).
      return { ok: true, device: open.device, rate: open.rate };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async setBufferPreference(frames: number): Promise<ApplyResult> {
    this.bufferPref = Math.max(0, Math.floor(frames));
    try {
      localStorage.setItem('omnijam-native-buffer', String(this.bufferPref));
    } catch {
      // session-only preference
    }
    return this.applyOutput(this.deviceName === '' || !this.outputOpen ? '' : this.deviceName);
  }

  bufferPreference(): number {
    return this.bufferPref;
  }

  dispose(): void {
    this.armed = false;
    this.playing = false;
    if (this.unlisten) {
      const un = this.unlisten;
      this.unlisten = null;
      this.pushOn = false;
      try {
        un();
      } catch {
        // already gone with the webview
      }
    }
    this.fire(this.rpc.closeInput());
    // The audio control thread outlives the webview session (it is process
    // state); dropping the output on app exit is Rust's lifecycle.
    this.started = false;
  }
}
