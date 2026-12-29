/**
 * AudioContext lifecycle for the OmniJam studio: one context at the fixed
 * project sample rate, the engine output node (ring buffer when the page is
 * cross-origin isolated, transferred chunks otherwise) and the mic recorder.
 */

import { createRingBuffer, RingBufferWriter } from '../engine-bridge/ring-buffer.js';

export interface EngineAudio {
  context: AudioContext;
  node: AudioWorkletNode;
  recorder: AudioWorkletNode;
  /** Defined only when a SharedArrayBuffer ring is in use. */
  writer: RingBufferWriter | null;
  /** Main-thread view of the ring header [writeFrames, readFrames]. */
  ringHeader: Int32Array | null;
  /** True when the engine node is fed via posted chunks (no SAB). */
  chunkMode: boolean;
  micStream: MediaStream | null;
  /**
   * Keep the source node referenced: Chromium garbage-collects unreferenced
   * MediaStreamAudioSourceNodes even when connected, which silently starves
   * the recorder (v0.1.0 record bug).
   */
  micSource: MediaStreamAudioSourceNode | null;
}

const WORKLET_URL = new URL('./worklet-processor.js', import.meta.url);

/** Create the audio context, load the worklets and wire the transport. */
export async function startEngineAudio(preferProjectRate = true): Promise<EngineAudio> {
  let context: AudioContext;
  try {
    context = new AudioContext({
      latencyHint: 'interactive',
      ...(preferProjectRate ? { sampleRate: 48_000 } : {}),
    });
  } catch {
    // Some devices/browser states refuse a forced rate — use the native one.
    context = new AudioContext({ latencyHint: 'interactive' });
  }
  await context.audioWorklet.addModule(WORKLET_URL.href);

  const node = new AudioWorkletNode(context, 'omnijam-engine', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });

  const canShare = typeof SharedArrayBuffer !== 'undefined' && crossOriginIsolated === true;
  let writer: RingBufferWriter | null = null;
  let ringHeader: Int32Array | null = null;
  let chunkMode = false;
  if (canShare) {
    const capacityFrames = Math.ceil(context.sampleRate * 0.5); // 500 ms of headroom
    const ring = createRingBuffer(capacityFrames * 2, 2);
    node.port.postMessage({ type: 'sab', sab: ring.sab });
    writer = ring.writer;
    ringHeader = new Int32Array(ring.sab, 0, 2);
  } else {
    // No cross-origin isolation: fall back to transferred chunks.
    chunkMode = true;
  }

  const recorder = new AudioWorkletNode(context, 'omnijam-recorder', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
  });

  node.connect(context.destination);
  return { context, node, recorder, writer, ringHeader, chunkMode, micStream: null, micSource: null };
}

/** Request the microphone and route it into the recorder node. */
export async function startMicInput(audio: EngineAudio): Promise<MediaStream> {
  if (audio.micStream) return audio.micStream;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const source = audio.context.createMediaStreamSource(stream);
  source.connect(audio.recorder);
  audio.micStream = stream;
  audio.micSource = source; // referenced, or Chromium GCs it mid-recording
  return stream;
}

/** Suspend and tear down the audio graph. */
export async function stopEngineAudio(audio: EngineAudio): Promise<void> {
  audio.node.disconnect();
  audio.recorder.disconnect();
  audio.micStream?.getTracks().forEach((t) => t.stop());
  await audio.context.close();
}

/** Post one chunk of audio to the engine node (transfers the buffers). */
export function sendChunk(audio: EngineAudio, left: Float32Array, right: Float32Array): void {
  audio.node.port.postMessage({ type: 'chunk', left, right, offset: 0 }, [left.buffer, right.buffer]);
}
