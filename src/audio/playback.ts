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
import type { SinkContext } from './sink.js';
import { pacedTargetSamples } from './pacing.js';
import { setSampleRate, BLOCK_SIZE, MAX_TRACKS, SAMPLE_RATE, type MidiClipPush } from '../state/project.js';
import type { FxParams } from '../engine-bridge/types.js';
import type { StudioHost } from './host-factory.js';

const TARGET_FILL_FRAMES = 6144; // ~128 ms of queued audio (ring mode)
const TIMER_MS = 20;

export class EngineHost implements StudioHost {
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
  /** The web host IS the WebAudio path (host-factory picks the backend). */
  readonly isNative = false;

  /** After start(), the host is usable — with or without an audio sink. */
  async start(): Promise<void> {
    if (this.engine) return;
    const { startEngineAudio } = await import('./context.js');
    // Audio graph first: its resolved rate defines the project domain. If
    // the device refuses 48 kHz the context falls back to the native rate
    // and the whole project re-domains to it (setSampleRate). If NO
    // AudioContext can be created at all (broken browser audio stack — e.g.
    // Comet), the studio still boots in silent mode: timeline, seek, editing
    // and export work; playback runs without sound.
    let audio: EngineAudio | null = null;
    try {
      audio = await startEngineAudio();
    } catch {
      audio = null; // silent mode
    }
    if (audio && audio.context.sampleRate !== SAMPLE_RATE) {
      setSampleRate(audio.context.sampleRate);
    }
    try {
      this.engine = await loadEngine({
        sampleRate: SAMPLE_RATE,
        numTracks: MAX_TRACKS,
        blockSize: BLOCK_SIZE,
      });
    } catch (e) {
      throw new Error(`engine wasm — ${String(e)}`);
    }
    this.audio = audio;
    this.resetAnchor();
    this.timer = setInterval(() => this.pump(), TIMER_MS);
    if (audio) {
      // Autoplay policy: on a hosted page the AudioContext starts suspended
      // and resume() only settles after a gesture. Never await it here, or
      // the studio hangs on "Loading engine…" forever. Resume on the first
      // pointer/key press instead.
      void this.resumeWhenAllowed();
    }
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
  get audioMode(): 'sab' | 'chunk' | 'silent' | 'none' {
    if (!this.engine) return 'none';
    if (!this.audio) return 'silent';
    return this.audio.writer ? 'sab' : 'chunk';
  }

  /**
   * The live AudioContext, or null in silent mode (no device was created).
   * The output picker uses it for capability probing and setSinkId swaps —
   * always on THIS context; never recreate it to change device.
   */
  get audioContext(): SinkContext | null {
    return this.audio?.context ?? null;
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
    if (!engine || !engine.is_playing()) return;

    // A suspended context cannot consume audio; rendering ahead would queue
    // silence and desync the clock from what the user hears. Re-anchor when
    // it starts running so no stale backlog is rendered at once. (Silent
    // mode has no context — the wall clock is the only clock.)
    if (audio) {
      const state = audio.context.state;
      if (state !== 'running') {
        this.lastContextState = state;
        return;
      }
      if (this.lastContextState !== 'running') {
        this.lastContextState = 'running';
        this.resetAnchor();
      }
    }

    if (audio?.writer) {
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
    } else if (audio) {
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
    } else {
      // Silent mode: no audio sink — pace the transport clock against the
      // wall clock so playhead, seek and auto-stop keep working without
      // sound. Blocks are rendered to advance the engine clock (loop wraps,
      // metronome logic) and discarded.
      const elapsedSamples = pacedTargetSamples(this.anchorWallMs, 0, performance.now(), SAMPLE_RATE);
      const targetCumulative = elapsedSamples + TARGET_FILL_FRAMES;
      while (this.cumRendered < targetCumulative) {
        engine.render_play_block(this.outBlock);
        this.cumRendered += BLOCK_SIZE;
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

  /** ----- hear choice ----- (wave 6) See StudioHost.setClickWindow. */
  setClickWindow(until: number | null): void {
    if (!this.engine) return;
    this.engine.set_click_window(until === null ? null : BigInt(Math.max(0, Math.floor(until))));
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

  // ----- instruments ----- (v0.3-M3a) synth surface. The parked-audition
  // law: render_play_block drives the synth bus for BOTH playing and parked
  // transports (bus render_into advances NO cursors while parked), so an
  // audition while stopped is heard immediately and the playhead never
  // moves. Blocks are bounded by the audition length + release tail.
  setTrackInstrument(index: number, patchId: number): void {
    this.engine?.set_instrument(index, patchId);
  }

  // ----- fx ----- (v0.3 W10) shared reverb-room send (0..1). The wasm
  // method clamps engine-side; a patch pick already armed a default send.
  setTrackFxSend(index: number, amount: number): void {
    this.engine?.set_track_fx_send(index, amount);
  }

  setTrackMidi(index: number, clips: ReadonlyArray<MidiClipPush>, tempoBpm: number): void {
    const engine = this.engine;
    if (!engine) return;
    engine.clear_track_midi(index);
    for (const c of clips) {
      engine.add_track_midi_clip(
        index,
        BigInt(c.start),
        c.lenTicks,
        tempoBpm,
        c.ticks,
        c.kinds,
        c.channels,
        c.byte1,
        c.byte2,
      );
    }
  }

  auditionNote(index: number, midiNote: number, velocity: number, durSamples: number): boolean {
    const engine = this.engine;
    if (!engine) return false;
    const vel = Math.max(1, Math.min(127, Math.round(velocity)));
    const dur = BigInt(Math.max(1, Math.floor(durSamples)));
    if (!engine.note_audition(index, midiNote, vel, dur)) return false;
    if (!engine.is_playing()) {
      // Parked: pump the audition + release tail now (~0.6× the note length
      // covers the engine's release stage), bounded — never hangs, never
      // advances the transport clock.
      const blocks = Math.min(600, Math.ceil((durSamples * 1.6) / BLOCK_SIZE) + 1);
      this.renderParkedAudition(blocks);
    }
    return true;
  }

  /** Render `blocks` while parked into whichever sink exists (or discard). */
  private renderParkedAudition(blocks: number): void {
    const engine = this.engine;
    const audio = this.audio;
    if (!engine) return;
    for (let b = 0; b < blocks; b++) {
      engine.render_play_block(this.outBlock);
      if (!audio) continue; // silent mode: render to drain, discard
      if (audio.writer) {
        const frames = BLOCK_SIZE;
        const l = new Float32Array(frames);
        const r = new Float32Array(frames);
        for (let k = 0; k < frames; k++) {
          l[k] = this.outBlock[2 * k];
          r[k] = this.outBlock[2 * k + 1];
        }
        if (audio.writer.write([l, r], frames) < frames) break; // ring full
      } else {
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
  }

  /** Replace one track's timeline PCM in the engine. */
  setTrackPcm(index: number, pcm: Float32Array): void {
    this.engine?.set_track_pcm(index, pcm);
  }

  /**
   * Replace one track's timeline content clip by clip. The ENGINE applies
   * each clip's gain while mixing it into the timeline (clear first, then
   * one add per clip) — the same engine path serves realtime playback and
   * the offline export, so clip gain is audible everywhere from one truth.
   */
  setTrackClips(index: number, clips: ReadonlyArray<{ start: number; gain: number; pcm: Float32Array }>): void {
    const engine = this.engine;
    if (!engine) return;
    engine.clear_track_pcm(index);
    for (const c of clips) {
      engine.add_track_clip(index, BigInt(Math.max(0, Math.floor(c.start))), c.gain, c.pcm);
    }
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
  /**
   * Live take visibility (recording-aware UI): total captured samples and
   * an incremental min/max peak envelope over the LEFT channel, one bucket
   * per LIVE_PEAK_BUCKET samples (~21 ms — ≈2 px at the default zoom). The
   * recorder chunks already flow here for the take landing, so the peaks
   * cost one min/max pass per chunk on the main thread — cheap enough to
   * draw a real in-flight waveform outline instead of a bare region. The
   * landed take still mixes (L+R)/2; for the mono mic inputs the outline
   * is the same signal.
   */
  private recSamples = 0;
  private recPeakBuckets = 0;
  private recPeaks = new Float32Array(512);
  /**
   * Input-monitor chain: a dedicated MediaStreamAudioSourceNode (separate
   * from the recorder's source — disconnecting that would kill capture) fed
   * through a gain into the speakers. Connected only while a recording is
   * active, torn down on stop; a live monitor outside a recording would
   * feed the mic back into playback.
   */
  private monitorSource: MediaStreamAudioSourceNode | null = null;
  private monitorGain: GainNode | null = null;
  private monitorOn = false;
  /**
   * Input level meter tap: an AnalyserNode fed from the mic source, alive
   * only while a take is open. The meter UI polls RMS from it; a flat bar
   * here means the device produces no samples — the mic path is dead.
   */
  private meterAnalyser: AnalyserNode | null = null;
  /** Output latency compensation applied to the take currently being placed. */
  private recOffsetSamples = 0;

  /** Peak bucket size of the live take envelope, in samples (~21 ms @48k). */
  static readonly LIVE_PEAK_BUCKET = 1024;

  /**
   * Merge one recorder chunk into the live envelope. Recorder chunks are
   * 4096 frames — a multiple of the 1024-sample bucket — so every chunk
   * starts on a bucket boundary; only the disarm flush tail can end a
   * bucket early (min/max over the samples that exist).
   */
  private mergeChunkPeaks(chunk: Float32Array): void {
    const bucket = EngineHost.LIVE_PEAK_BUCKET;
    for (let start = 0; start < chunk.length; start += bucket) {
      const end = Math.min(chunk.length, start + bucket);
      let min = Infinity;
      let max = -Infinity;
      for (let i = start; i < end; i++) {
        const v = chunk[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      if (this.recPeakBuckets * 2 + 2 > this.recPeaks.length) {
        const grown = new Float32Array(this.recPeaks.length * 2);
        grown.set(this.recPeaks);
        this.recPeaks = grown;
      }
      this.recPeaks[this.recPeakBuckets * 2] = min;
      this.recPeaks[this.recPeakBuckets * 2 + 1] = max;
      this.recPeakBuckets += 1;
    }
  }

  /** Live capture snapshot for the timeline's growing take region. */
  captureInfo(): { samples: number; peaks: Float32Array; peakBuckets: number; bucketSamples: number } {
    return {
      samples: this.recSamples,
      peaks: this.recPeaks,
      peakBuckets: this.recPeakBuckets,
      bucketSamples: EngineHost.LIVE_PEAK_BUCKET,
    };
  }

  /**
   * Round-trip output latency in samples: what the engine plays now reaches
   * the speakers (ctx.baseLatency + ctx.outputLatency) later, so recorded
   * takes land offset late. `omnijam-latency-ms` overrides: 'auto' (or
   * absent) uses the computed value; a number −500..500 pins it manually
   * (wave 5 widened 0..500 to ±500 — a negative offset lands the take
   * later; takeStartSample clamps the anchor at startPos).
   * Read at record start so a mid-session settings change applies to the
   * NEXT take, never retroactively to a running one.
   */
  private resolveLatencyOffset(audio: EngineAudio): number {
    const ctx = audio.context;
    let offset = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * ctx.sampleRate);
    try {
      const raw = localStorage.getItem('omnijam-latency-ms');
      if (raw !== null && raw !== 'auto') {
        const ms = Number(raw);
        if (Number.isFinite(ms) && ms >= -500 && ms <= 500) {
          offset = Math.round((ms / 1000) * ctx.sampleRate);
        }
      }
    } catch {
      // No localStorage (private mode, sandboxed frame) — keep the computed value.
    }
    return offset;
  }

  /** Wire the mic into the speakers through the monitor gain. */
  private connectMonitor(audio: EngineAudio): void {
    if (!audio.micStream || this.monitorGain) return;
    const source = audio.context.createMediaStreamSource(audio.micStream);
    const gain = audio.context.createGain();
    gain.gain.value = this.monitorOn ? 1 : 0;
    source.connect(gain);
    gain.connect(audio.context.destination);
    this.monitorSource = source; // referenced, or Chromium GCs it mid-recording
    this.monitorGain = gain;
  }

  /** Tear the monitor chain down; never leave it live outside a recording. */
  private disconnectMonitor(): void {
    try {
      this.monitorGain?.disconnect();
      this.monitorSource?.disconnect();
    } catch {
      // Node or context already gone — nothing to tear down.
    }
    this.monitorGain = null;
    this.monitorSource = null;
  }

  /** Enable/disable audible input monitoring; takes effect immediately. */
  setMonitor(on: boolean): void {
    this.monitorOn = on;
    if (this.monitorGain) this.monitorGain.gain.value = on ? 1 : 0;
  }

  /** Latency offset (samples) resolved for the most recent record start. */
  get latencyOffsetSamples(): number {
    return this.recOffsetSamples;
  }

  /**
   * The live input meter tap, or null when no take is open. The meter UI
   * reads RMS here each animation frame; null means "meter not mounted".
   */
  get inputAnalyser(): AnalyserNode | null {
    return this.meterAnalyser;
  }

  /** Open the mic (picked input) and arm the recorder worklet. Start transport right after. */
  async startRecording(inputId = ''): Promise<{ fellBack: boolean }> {
    const audio = this.audio;
    if (!audio) throw new Error('no audio device — recording needs a working audio stack');
    const { fellBack } = await startMicInput(audio, inputId);
    this.recOffsetSamples = this.resolveLatencyOffset(audio);
    this.connectMonitor(audio);
    // Meter tap: one analyser on the existing mic source, no extra stream.
    // Torn down in stopRecording so nothing runs between takes.
    try {
      const analyser = audio.context.createAnalyser();
      analyser.fftSize = 1024;
      audio.micSource?.connect(analyser);
      this.meterAnalyser = analyser;
    } catch {
      this.meterAnalyser = null; // meter is a diagnostic — never block the take
    }
    this.recChunks = [];
    this.recSamples = 0;
    this.recPeakBuckets = 0;
    this.recHandler = (event: MessageEvent): void => {
      const msg = event.data as { type?: string; left?: Float32Array; right?: Float32Array };
      if (msg?.type === 'audio' && msg.left && msg.right) {
        this.recChunks.push({ left: msg.left, right: msg.right });
        // Live take envelope: totals grow with the same chunks the take
        // lands from, so the drawn region matches the landed clip exactly.
        this.recSamples += msg.left.length;
        this.mergeChunkPeaks(msg.left);
      }
    };
    audio.recorder.port.addEventListener('message', this.recHandler as EventListener);
    // MessagePort only delivers with addEventListener after an explicit
    // start(): onmessage auto-starts, addEventListener does not. Without
    // this the capture runs but the main thread receives zero chunks.
    audio.recorder.port.start();
    audio.recorder.port.postMessage({ type: 'arm' });
    return { fellBack };
  }

  /** Disarm the recorder and return the captured take as mono PCM. */
  async stopRecording(): Promise<Float32Array> {
    const audio = this.audio;
    if (!audio) return new Float32Array(0);
    audio.recorder.port.postMessage({ type: 'disarm' });
    // Recording is over: the monitor must not stay wired to the speakers.
    this.disconnectMonitor();
    // Meter tap goes with the take — no analyser work while idle.
    if (this.meterAnalyser) {
      try {
        audio.micSource?.disconnect(this.meterAnalyser);
        this.meterAnalyser.disconnect();
      } catch {
        // Node or context already gone — nothing to tear down.
      }
      this.meterAnalyser = null;
    }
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
  recorderState(): {
    chunks: number;
    ctxState: string;
    mic: boolean;
    monitorConnected: boolean;
    offsetSamples: number;
    meter: boolean;
    inputDeviceId: string;
    captureSamples: number;
  } {
    return {
      chunks: this.recChunks.length,
      ctxState: this.audio?.context.state ?? 'none',
      mic: !!this.audio?.micStream,
      monitorConnected: this.monitorGain !== null,
      offsetSamples: this.recOffsetSamples,
      meter: this.meterAnalyser !== null,
      inputDeviceId: this.audio?.micDeviceId ?? '',
      captureSamples: this.recSamples,
    };
  }

  dispose(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.disconnectMonitor();
    this.engine = null;
  }
}
