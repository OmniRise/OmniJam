/**
 * Offline export worker: the same WASM engine renders the mixdown (the engine
 * renders offline itself — no OfflineAudioContext) and encodes WAV bytes.
 */

import init, { Engine } from '../wasm/engine.js';
import type { FxParams } from '../engine-bridge/types.js';

/** One timeline clip: the engine mixes it in with its own per-clip gain. */
export interface ExportClip {
  /** Timeline start in samples. */
  start: number;
  /** Linear gain 0–2 (engine clamps). */
  gain: number;
  pcm: Float32Array;
}

export interface ExportRequest {
  type: 'export';
  sampleRate: number;
  tracks: number;
  block: number;
  /** Per-track clip lists (structured-cloned copies — the live project's
   * buffers are never transferred/detached). */
  clips: ExportClip[][];
  /** Per-track gain/pan/mute/solo. */
  params: { gain: number; pan: number; mute: boolean; solo: boolean }[];
  /** Per-track FX. */
  fx: FxParams[];
  projectLen: number;
  bits: 16 | 24 | 32;
}

export interface ExportResponse {
  type: 'export';
  bytes: Uint8Array;
  samples: number;
}

self.onmessage = (event: MessageEvent<ExportRequest>) => {
  const req = event.data;
  if (req?.type !== 'export') return;
  init().then(() => {
    const engine = new Engine(req.sampleRate, req.tracks, req.block);
    try {
      req.params.forEach((p, i) => {
        engine.set_track_params(i, p.gain, p.pan, p.mute, p.solo);
        const fx = req.fx[i];
        engine.set_track_eq(i, fx.eqLowDb, fx.eqMidDb, fx.eqHighDb, fx.eqEnabled);
        engine.set_track_comp(i, fx.compThresholdDb, fx.compRatio, fx.compMakeupDb, fx.compEnabled);
        engine.set_track_delay(i, fx.delayTimeS, fx.delayFeedback, fx.delayWet, fx.delayDry, fx.delayEnabled);
        engine.set_track_reverb(i, fx.reverbRt60S, fx.reverbWet, fx.reverbDry, fx.reverbEnabled);
      });
      // The engine applies clip gain while composing the timeline — the same
      // add_track_clip path realtime playback uses, so master and stem
      // exports match what the user hears.
      req.clips.forEach((clips, i) => {
        engine.clear_track_pcm(i);
        clips.forEach((c) => {
          engine.add_track_clip(i, BigInt(Math.max(0, Math.floor(c.start))), c.gain, c.pcm);
        });
      });
      engine.set_project_len(BigInt(Math.floor(req.projectLen)));
      const bytes = engine.export_wav(req.bits);
      const response: ExportResponse = { type: 'export', bytes, samples: req.projectLen };
      (self as unknown as Worker).postMessage(response, [bytes.buffer]);
    } finally {
      engine.free();
    }
  });
};
