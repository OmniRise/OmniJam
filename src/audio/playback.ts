/**
 * Realtime playback host: owns the WASM engine on the main thread and keeps
 * the worklet's transport (ring buffer or chunk queue) fed ahead of the audio
 * callback by rendering engine blocks on a timer.
 *
 * The engine is the single source of transport truth: `render_play_block`
 * advances the sample-accurate clock, applies the loop region, mixes track
 * timeline PCM through the FX graph and adds metronome clicks.
 *
 * Pacing: ring-buffer mode (cross-origin isolated pages) is paced by the
 * ring's finite capacity. Chunk mode has no natural backpressure, so it is
 * paced against the wall clock — the transport clock must never outrun the
 * audio the user actually hears, or the playhead, pause, seek and split all
 * read garbage positions.
 */

import { loadEngine, type Engine } from '../engine-bridge/loader.js';
import type { EngineAudio } from './context.js';
import { sendChunk, startMicInput } from './context.js';
import { pacedTargetSamples } from './pacing.js';
import { BLOCK_SIZE, MAX_TRACKS, SAMPLE_RATE } from '../state/project.js';
import type { FxParams } from '../engine-bridge/types.js';

const TARGET_FILL_FRAMES = 6144; // ~128 ms of queued audio (ring mode)
const TIMER_MS = 20;

export class EngineHost {
  private engine: Engine | null = null;
  private audio: EngineAudio | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stoppedPosition = 0;
  private outBlock = new Float32Array(BLOCK_SIZE * 2);
  private pendingLeft = new Float32Array(4096);
  private pendingRight = new Float32Array(4096);
  private pendingFill = 0;
  /** Wall-clock pacing anchor: performance.now() taken at resetAnchor(). */
  private anchorWallMs = 0;
  /** Cumulative samples rendered since the anchor — wrap-safe pacing basis. */
  private cumRendered = 0;
  private lastContextState = '';
  /** Project length in samples; reaching it auto-stops (unless looping/recording). */
  private autoStopLen = 0;
  private loopActive = false;
  private suppressAutoStop = false;

  /** After start(), the host is usable. */
  async start(): Promise<void> {
    if (this.engine) return;
    const { startEngineAudio } = await import('./context.js');
    // Engine first: loading it never needs a user gesture.
    this.engine = await loadEngine({
      sampleRate: SAMPLE_RATE,
      numTracks: MAX_TRACKS,
      blockSize: BLOCK_SIZE,
    });
    this.audio = await startEngineAudio();
    this.resetAnchor();
    this.timer = setInterval(() => this.pump(), TIMER_MS);
    // Autoplay policy: on a hosted page the AudioContext starts suspended
    // and resume() only settles after a gesture. Never await it here, or
    // the studio hangs on "Loading engine…" forever. Resume on the first
    // pointer/key press instead.
    void this.resumeWhenAllowed();
  }

  private async resumeWhenAllowed(): Promise<void> {
    const audio = this.audio;
    if (!audio || audio.context.state !== 'suspended') return;
    const ctx = audio.context;
    const resume = (): void => {
      void ctx.resume().catch(() => undefined);
      window.removeEventListener('pointerdown', resume);
      window.removeEventListener('keydown', resume);
    };
    window.addEventListener('pointerdown', resume);
    window.addEventListener('keydown', resume);
  }

  get ready(): boolean {
    return this.engine !== null;
  }

  /** How engine output reaches the speakers (diagnostics for bug reports). */
  get audioMode(): 'sab' | 'chunk' | 'none' {
    if (!this.audio) return 'none';
    return this.audio.writer ? 'sab' : 'chunk';
  }

  /** Recording flows keep transport rolling past the project end. */
  setSuppressAutoStop(suppress: boolean): void {
    this.suppressAutoStop = suppress;
  }

  private resetAnchor(): void {
    this.anchorWallMs = performance.now();
    this.cumRendered = 0;
  }

  private pump(): void {
    const engine = this.engine;
    const audio = this.audio;
    if (!engine || !audio || !engine.is_playing()) return;

    // A suspended context cannot consume audio; rendering ahead would queue
    // silence and desync the clock from what the user hears. Re-anchor when
    // it starts running so no stale backlog is rendered at once.
    const state = audio.context.state;
    if (state !== 'running') {
      this.lastContextState = state;
      return;
    }
    if (this.lastContextState !== 'running') {
      this.lastContextState = 'running';
      this.resetAnchor();
    }

    if (audio.writer) {
      while (audio.ringHeader !== null) {
        const write = Atomics.load(audio.ringHeader, 0) >>> 0;
        const read = Atomics.load(audio.ringHeader, 1) >>> 0;
        const fill = (write - read) / 2;
        if (fill >= TARGET_FILL_FRAMES) break;
        engine.render_play_block(this.outBlock);
        const frames = BLOCK_SIZE;
        const l = new Float32Array(frames);
        const r = new Float32Array(frames);
        for (let k = 0; k < frames; k++) {
          l[k] = this.outBlock[2 * k];
          r[k] = this.outBlock[2 * k + 1];
        }
        if (audio.writer.write([l, r], frames) < frames) break; // ring full
      }
    } else {
      // Chunk mode: pace the cumulative rendered amount against the wall
      // clock so audio renders at 1x realtime (the old loop rendered ~6x and
      // the playhead raced off the timeline). The basis is cumulative
      // samples, NOT the engine clock: inside a loop region the clock wraps
      // backwards and a clock-vs-target comparison would never terminate.
      const elapsedSamples = pacedTargetSamples(this.anchorWallMs, 0, performance.now(), SAMPLE_RATE);
      const targetCumulative = elapsedSamples + TARGET_FILL_FRAMES;
      while (this.cumRendered < targetCumulative) {
        engine.render_play_block(this.outBlock);
        this.cumRendered += BLOCK_SIZE;
        for (let k = 0; k < BLOCK_SIZE; k++) {
          this.pendingLeft[this.pendingFill + k] = this.outBlock[2 * k];
          this.pendingRight[this.pendingFill + k] = this.outBlock[2 * k + 1];
        }
        this.pendingFill += BLOCK_SIZE;
        if (this.pendingFill >= this.pendingLeft.length) {
          const l = this.pendingLeft.slice();
          const r = this.pendingRight.slice();
          this.pendingFill = 0;
          sendChunk(audio, l, r);
        }
      }
    }
    this.autoStopIfAtEnd();
  }

  /** Stop transport when playback runs past the end of the project content. */
  private autoStopIfAtEnd(): void {
    const engine = this.engine;
    if (!engine || !engine.is_playing() || this.suppressAutoStop || this.loopActive) return;
    if (this.autoStopLen > 0 && Number(engine.position()) >= this.autoStopLen) {
      this.stop();
    }
  }

  play(from: number): void {
    const engine = this.engine;
    if (!engine) return;
    this.stoppedPosition = Math.max(0, Math.floor(from));
    engine.play_from(BigInt(this.stoppedPosition));
    this.flushTransport();
    this.pump();
  }

  /** Pause: park the playhead at the live position, keep it for resume. */
  stop(): void {
    const engine = this.engine;
    if (!engine) return;
    this.stoppedPosition = Number(engine.position());
    engine.pause();
    this.flushTransport();
  }

  /** Position in samples — the audible position, not the render-ahead clock. */
  position(): number {
    const engine = this.engine;
    if (!engine) return this.stoppedPosition;
    if (!engine.is_playing()) return this.stoppedPosition;
    let pos = Number(engine.position());
    const audio = this.audio;
    if (audio?.ringHeader) {
      // Ring mode: the engine clock leads the audible audio by whatever sits
      // in the ring; subtract it so the playhead tracks the sound.
      const write = Atomics.load(audio.ringHeader, 0) >>> 0;
      const read = Atomics.load(audio.ringHeader, 1) >>> 0;
      pos = Math.max(this.stoppedPosition, pos - (write - read) / 2);
    } else if (audio) {
      // Chunk mode: subtract the render-ahead estimate the same way.
      const elapsedSamples = pacedTargetSamples(this.anchorWallMs, 0, performance.now(), SAMPLE_RATE);
      const inflight = Math.max(0, this.cumRendered - elapsedSamples);
      pos = Math.max(this.stoppedPosition, pos - inflight);
    }
    return pos;
  }

  /** True while the engine clock runs. */
  isPlaying(): boolean {
    return this.engine?.is_playing() ?? false;
  }

  /** Park the playhead; when playing, flush queued audio so seeks are instant. */
  seek(sample: number): void {
    const pos = Math.max(0, Math.floor(sample));
    this.stoppedPosition = pos;
    if (this.engine && this.engine.is_playing()) {
      this.engine.play_from(BigInt(pos));
      this.flushTransport();
      this.pump();
    }
  }

  // ----- project state push -----

  setTempo(bpm: number): void {
    this.engine?.set_tempo(bpm);
  }

  setClick(enabled: boolean, gain = 0.6): void {
    this.engine?.set_click(enabled, gain);
  }

  setLoop(enabled: boolean, start: number, end: number): void {
    if (!this.engine) return;
    if (enabled && end > start) {
      this.engine.set_loop(BigInt(Math.floor(start)), BigInt(Math.floor(end)));
      this.loopActive = true;
    } else {
      this.engine.clear_loop();
      this.loopActive = false;
    }
  }

  setTrackParams(index: number, gain: number, pan: number, mute: boolean, solo: boolean): void {
    this.engine?.set_track_params(index, gain, pan, mute, solo);
  }

  setTrackFx(index: number, fx: FxParams): void {
    const engine = this.engine;
    if (!engine) return;
    engine.set_track_eq(index, fx.eqLowDb, fx.eqMidDb, fx.eqHighDb, fx.eqEnabled);
    engine.set_track_comp(
      index,
      fx.compThresholdDb,
      fx.compRatio,
      fx.compMakeupDb,
      fx.compEnabled,
    );
    engine.set_track_delay(index, fx.delayTimeS, fx.delayFeedback, fx.delayWet, fx.delayDry, fx.delayEnabled);
    engine.set_track_reverb(index, fx.reverbRt60S, fx.reverbWet, fx.reverbDry, fx.reverbEnabled);
  }

  setMasterGain(gain: number): void {
    this.engine?.set_master_gain(gain);
  }

  /** Replace one track's timeline PCM in the engine. */
  setTrackPcm(index: number, pcm: Float32Array): void {
    this.engine?.set_track_pcm(index, pcm);
  }

  setProjectLen(len: number): void {
    this.autoStopLen = Math.floor(len);
    this.engine?.set_project_len(BigInt(this.autoStopLen));
  }

  /** Drop queued audio so stops/seeks don't replay stale frames. */
  flushTransport(): void {
    this.audio?.node.port.postMessage({ type: 'clear' });
    this.pendingFill = 0;
    this.resetAnchor();
  }

  // ----- mic recording -----

  private recChunks: Array<{ left: Float32Array; right: Float32Array }> = [];
  private recHandler: ((event: MessageEvent) => void) | null = null;

  /** Open the mic and arm the recorder worklet. Start transport right after. */
  async startRecording(): Promise<void> {
    const audio = this.audio;
    if (!audio) throw new Error('audio host not started');
    await startMicInput(audio);
    this.recChunks = [];
    this.recHandler = (event: MessageEvent): void => {
      const msg = event.data as { type?: string; left?: Float32Array; right?: Float32Array };
      if (msg?.type === 'audio' && msg.left && msg.right) {
        this.recChunks.push({ left: msg.left, right: msg.right });
      }
    };
    audio.recorder.port.addEventListener('message', this.recHandler as EventListener);
    // MessagePort only delivers with addEventListener after an explicit
    // start(): onmessage auto-starts, addEventListener does not. Without
    // this the capture runs but the main thread receives zero chunks.
    audio.recorder.port.start();
    audio.recorder.port.postMessage({ type: 'arm' });
  }

  /** Disarm the recorder and return the captured take as mono PCM. */
  async stopRecording(): Promise<Float32Array> {
    const audio = this.audio;
    if (!audio) return new Float32Array(0);
    audio.recorder.port.postMessage({ type: 'disarm' });
    // Give the worklet a beat to flush its tail chunk before detaching.
    await new Promise((resolve) => setTimeout(resolve, 60));
    if (this.recHandler) {
      audio.recorder.port.removeEventListener('message', this.recHandler as EventListener);
      this.recHandler = null;
    }
    const parts = this.recChunks;
    this.recChunks = [];
    let total = 0;
    for (const p of parts) total += p.left.length;
    const mono = new Float32Array(total);
    let offset = 0;
    for (const p of parts) {
      const l = p.left;
      const r = p.right;
      for (let i = 0; i < l.length; i++) {
        mono[offset + i] = (l[i] + (r[i] ?? l[i])) * 0.5;
      }
      offset += l.length;
    }
    return mono;
  }

  /** Diagnostics for bug reports: is the mic wired and capturing? */
  recorderState(): { chunks: number; ctxState: string; mic: boolean } {
    return {
      chunks: this.recChunks.length,
      ctxState: this.audio?.context.state ?? 'none',
      mic: !!this.audio?.micStream,
    };
  }

  dispose(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.engine = null;
  }
}
