/**
 * AudioContext lifecycle for the OmniJam studio (P1: engine graph wiring;
 * recording arrives in P3).
 */
import { createRingBuffer, RingBufferWriter } from '../engine-bridge/ring-buffer.js';

export interface EngineAudio {
  context: AudioContext;
  node: AudioWorkletNode;
  writer: RingBufferWriter;
}

const WORKLET_URL = new URL('./worklet-processor.js', import.meta.url);

/** Create the audio context, load the worklet module and wire the ring buffer. */
export async function startEngineAudio(numTracks: number): Promise<EngineAudio> {
  const context = new AudioContext({ latencyHint: 'interactive' });
  await context.audioWorklet.addModule(WORKLET_URL.href);
  const capacityFrames = Math.ceil(context.sampleRate * 0.25); // 250 ms of headroom
  const ring = createRingBuffer(capacityFrames * 2, 2);
  const node = new AudioWorkletNode(context, 'omnijam-engine', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: { ringBuffer: ring.sab },
  });
  node.connect(context.destination);
  void numTracks;
  return { context, node, writer: ring.writer };
}

/** Suspend the audio graph without destroying it. */
export async function stopEngineAudio(audio: EngineAudio): Promise<void> {
  audio.node.disconnect();
  await audio.context.close();
}
