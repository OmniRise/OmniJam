/**
 * Studio host seam: the ONE interface Studio.tsx drives playback through.
 *
 * Two implementations:
 * - `EngineHost` (playback.ts) — the web path (WebAudio + wasm engine on the
 *   main thread), unchanged behavior;
 * - `NativeAudioHost` (native-host.ts) — the desktop path: the Rust cpal
 *   host renders in its device callback; the UI ships metadata + one-shot
 *   PCM blobs only.
 *
 * `createStudioHost()` picks behind the `isNative && nativeAudio` flag, with
 * an honest fallback: if the Rust side cannot enumerate/open a device, the
 * web host boots and the note lands in the status line verbatim. The web
 * bundle dynamic-imports native-host only inside Tauri, so the web path is
 * byte-identical in behavior.
 */

import { EngineHost } from './playback.js';
import type { FxParams } from '../engine-bridge/types.js';
import type { MidiInJson } from './native-host.js';
import type { OutputDevice, SinkContext } from './sink.js';
import type { InputDevice } from './input.js';
import { isNative } from '../native/tauri.js';
import type { MidiClipPush } from '../state/project.js';

/** localStorage kill switch: 'omnijam-native-audio' = 'off' forces WebAudio. */
export const NATIVE_AUDIO_KEY = 'omnijam-native-audio';

/** Recorder diagnostics, identical shape on both hosts (probe + status line). */
export interface RecorderStateInfo {
  chunks: number;
  ctxState: string;
  mic: boolean;
  monitorConnected: boolean;
  offsetSamples: number;
  meter: boolean;
  inputDeviceId: string;
  captureSamples: number;
  /** Native-only: the format-ladder outcome for the open input. */
  inputFormat?: string;
  inputChannels?: number;
  /** Native-only: true when the Rust push bridge is live (poll fallback otherwise). */
  pushActive?: boolean;
}

/** The live-capture snapshot the recording-aware UI consumes per frame. */
export interface CaptureInfo {
  samples: number;
  peaks: Float32Array;
  peakBuckets: number;
  bucketSamples: number;
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  /**
   * The device ACTUALLY opened — Rust's `open.device` truth, not the
   * requested id. Selection and sound can never disagree: the picker
   * reflects THIS value on success (a '' pick stays '' = follow the OS
   * default; the concrete endpoint goes to the status line instead).
   */
  device?: string;
  /** Sample rate the opened stream runs at (native success only). */
  rate?: number;
}

/**
 * The host surface Studio uses. Core members are required (both hosts
 * implement them); native-only extras are optional and never called on the
 * web host.
 */
export interface StudioHost {
  /** True for the desktop (Tauri + cpal) host. */
  readonly isNative: boolean;
  start(): Promise<void>;
  get ready(): boolean;
  /** How engine output reaches the speakers (status line + probes). */
  get audioMode(): 'sab' | 'chunk' | 'silent' | 'none' | 'native';
  /** The live AudioContext — always null on the native host. */
  get audioContext(): SinkContext | null;
  /** Mic analyser for the level meter — null on the native host. */
  get inputAnalyser(): AnalyserNode | null;
  /** Latency offset (samples) resolved for the most recent record start. */
  get latencyOffsetSamples(): number;
  play(from: number): void;
  stop(): void;
  seek(sample: number): void;
  position(): number;
  isPlaying(): boolean;
  setSuppressAutoStop(suppress: boolean): void;
  setTempo(bpm: number): void;
  setClick(enabled: boolean, gain?: number): void;
  /**
   * ----- hear choice ----- (wave 6) Bound the metronome click to
   * `[0, until)` samples — the record flow passes the capture downbeat so
   * the count-in click stops exactly there. `null` restores the
   * unrestricted playback metronome. Optional: hosts without the window
   * simply keep the metronome unrestricted (tests' minimal hosts).
   */
  setClickWindow?(until: number | null): void;
  setLoop(enabled: boolean, start: number, end: number): void;
  setTrackParams(index: number, gain: number, pan: number, mute: boolean, solo: boolean): void;
  setTrackFx(index: number, fx: FxParams): void;
  setMasterGain(gain: number): void;
  setTrackClips(
    index: number,
    clips: ReadonlyArray<{ start: number; gain: number; pcm: Float32Array }>,
  ): void;

  // ----- instruments ----- (v0.3-M3a) synth wiring — OPTIONAL members:
  // hosts and test fakes without the synth surface simply omit them; Studio
  // calls through `?.` so the native host (no synth transport until the
  // src-tauri push commands land) and minimal hosts stay safe no-ops.
  /** Select a track's synth patch (index into INSTRUMENT_NAMES). */
  setTrackInstrument?(index: number, patchId: number): void;
  /**
   * Replace a track's scheduled MIDI timeline in the engine: clear +
   * one push per clip (the PCM law). `tempoBpm` converts ticks → samples
   * engine-side; re-pushed on every tempo change by the Studio effect.
   */
  setTrackMidi?(index: number, clips: ReadonlyArray<MidiClipPush>, tempoBpm: number): void;
  /**
   * Audition one note through the track's instrument (engine note_audition:
   * auto-releases after durSamples — never hangs). Returns TRUE when the
   * host actually rendered sound (audible-path probe assertion); false on
   * silent mode / missing engine / refused audition.
   */
  auditionNote?(index: number, midiNote: number, velocity: number, durSamples: number): boolean;
  /** ----- fx ----- (v0.3 W10) shared reverb-room send for the track's
   * synth, 0.0..1.0. EngineHost implements it; the native host has no
   * synth members by design (native transport carries no MIDI yet) —
   * Studio calls through `?.`. */
  setTrackFxSend?(index: number, amount: number): void;
  setProjectLen(len: number): void;
  captureInfo(): CaptureInfo;
  startRecording(inputId?: string): Promise<{ fellBack: boolean }>;
  stopRecording(): Promise<Float32Array>;
  setMonitor(on: boolean): void;
  recorderState(): RecorderStateInfo;
  dispose(): void;

  // ----- native-only extras -----
  /**
   * ----- record ux 1 ----- Awaitable self-monitor set (native only).
   * Resolves with the REAL gate state: active = the bus is live right now
   * (Auto mapping: audible while a take captures), note = honest reason
   * when it cannot go live. The web host's setMonitor above IS the live
   * chain, so it does not implement this.
   *
   * ----- rec depth ----- (wave 5) `always` carries the 'In' mode: audible
   * even between takes (native only). Absent/false = Auto/Off rules.
   */
  setMonitorState?(on: boolean, always?: boolean): Promise<{ active: boolean; note: string }>;
  /**
   * ----- rec depth ----- (wave 5) In-app loopback latency test (native
   * only): plays a click burst out the output, captures it on the input,
   * correlates. Resolves with the measured round trip in ms when the
   * correlation is trustworthy, or an honest note when it is not
   * (hardware-dependent: a cable or speaker→mic loopback must exist).
   */
  loopbackTest?(): Promise<{ ok: boolean; measuredMs: number | null; confidence: number; note: string }>;
  /** Enumerated output devices ('' = System default first), native ids are names. */
  listOutputs?(): Promise<OutputDevice[]>;
  listInputs?(): Promise<InputDevice[]>;
  /** Retarget the output stream to a device id (name); transport is preserved. */
  applyOutput?(deviceId: string): Promise<ApplyResult>;
  /** Reopen the output with a buffer-size preference (frames; 0 = host default). */
  setBufferPreference?(frames: number): Promise<ApplyResult>;
  bufferPreference?(): number;
  /** Round-trip estimate in ms from the Rust side (null while unknown). */
  roundTripEstMs?(): number | null;
  /** The live native output info for status lines. */
  nativeDevice?(): { name: string; rate: number; bufferFrames: number | null } | null;
  /** Approximate input level in dBFS from the capture envelope (native meter). */
  inputLevelDb?(): number | null;

  // ----- midi in ----- (W9b) native MIDI hardware input — OPTIONAL members:
  // the web host never implements them (the picker/flow are isNative-gated).
  /** System MIDI input names (exact; empty list = none plugged in). */
  midiInputs?(): Promise<string[]>;
  /** Open the ONE global MIDI In (exact-name law); reply carries the REAL device. */
  midiInOpen?(name: string): Promise<MidiInJson>;
  midiInClose?(): Promise<void>;
  /** Drain captured raw messages + the device state (poll surface). */
  midiDrain?(): Promise<MidiInJson>;
  /**
   * One live note THROUGH the armed MIDI track's instrument (engine
   * note_audition; auto-releases after durSamples). False = refused (no
   * output open / bad track / full queue) — the UI reports it honestly.
   */
  midiLiveNote?(track: number, note: number, vel: number, durSamples: number): Promise<boolean>;
}

/** True when the Tauri shell is present AND the native audio flag is on. */
export function nativeAudioWanted(): boolean {
  if (!isNative) return false;
  try {
    return localStorage.getItem(NATIVE_AUDIO_KEY) !== 'off';
  } catch {
    return true; // no storage — flag defaults on inside Tauri
  }
}

export interface PickedHost {
  host: StudioHost;
  /** Honest degradation note for the status line ('' = native or plain web). */
  note: string;
}

/**
 * Boot decision, in one place:
 * 1. web (not Tauri) → EngineHost, no note;
 * 2. Tauri with the kill switch off → EngineHost + note;
 * 3. Tauri, native wanted → NativeAudioHost; if the Rust side fails to
 *    enumerate/open a device, EngineHost + the reason as the note
 *    (the status line says which backend is live).
 */
export async function createStudioHost(): Promise<PickedHost> {
  if (!nativeAudioWanted()) {
    return {
      host: new EngineHost(),
      note: isNative ? 'native audio disabled (omnijam-native-audio=off) — WebAudio backend' : '',
    };
  }
  // Probe-only perf harness (inert without the OJ_PERF env on the shell) —
  // starts BEFORE host boot so the frame sampler covers startup too.
  const { bootPerfHarness } = await import('../native/perf.js');
  bootPerfHarness();
  const { NativeAudioHost } = await import('./native-host.js');
  const nat = new NativeAudioHost();
  try {
    await nat.start();
    return { host: nat, note: '' };
  } catch (e) {
    nat.dispose();
    const reason = e instanceof Error ? e.message : String(e);
    return {
      host: new EngineHost(),
      note: `native audio unavailable (${reason}) — WebAudio backend`,
    };
  }
}
