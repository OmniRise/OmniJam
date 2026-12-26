/**
 * OmniJam AudioWorklet shim.
 *
 * A valid ES module (no window/document usage): swaps audio frames with the
 * engine through a SharedArrayBuffer ring buffer, so the worklet render
 * callback never touches the WASM heap directly.
 *
 * processorOptions: { ringBuffer?: SharedArrayBuffer } — interleaved stereo
 * ring with an Int32 header [writeFrames, readFrames].
 */
class OmniJamEngineProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sab = options.processorOptions?.ringBuffer;
    this.capacity = sab ? (sab.byteLength - 8) / 4 / 2 : 0;
    this.ringHeader = sab ? new Int32Array(sab, 0, 2) : new Int32Array(2);
    this.ringData = sab ? new Float32Array(sab, 8) : new Float32Array(0);
  }

  /** Returns true to keep the processor alive for the context lifetime. */
  process(inputs, outputs) {
    const out = outputs[0];
    const frames = out[0] ? out[0].length : 0;

    // Pull engine-rendered audio from the ring buffer (interleaved stereo).
    const writeFrames = this.ringHeader[0] >>> 0;
    const readFrames = this.ringHeader[1] >>> 0;
    const available = (writeFrames - readFrames) / 2;
    const n = Math.min(frames, Math.max(0, Math.floor(available)));
    let pos = readFrames % this.capacity;
    for (let f = 0; f < n; f++) {
      if (out[0]) out[0][f] = this.ringData[pos] ?? 0;
      if (out[1]) out[1][f] = this.ringData[pos + 1] ?? 0;
      pos = (pos + 2) % this.capacity;
    }
    // Underrun: output silence (never block the audio thread).
    for (let f = n; f < frames; f++) {
      if (out[0]) out[0][f] = 0;
      if (out[1]) out[1][f] = 0;
    }

    // Push live input (track 1 record path) back to the engine if present.
    const inChannels = inputs[0];
    if (inChannels && inChannels[0]) {
      const have = (this.capacity * 2) - (writeFrames - readFrames);
      const m = Math.min(frames, Math.max(0, Math.floor(have / 2)));
      let wpos = writeFrames % this.capacity;
      for (let f = 0; f < m; f++) {
        this.ringData[wpos] = inChannels[0][f] ?? 0;
        this.ringData[wpos + 1] = (inChannels[1] ? inChannels[1][f] : inChannels[0][f]) ?? 0;
        wpos = (wpos + 2) % this.capacity;
      }
      if (m > 0) Atomics.add(this.ringHeader, 0, m * 2);
    }

    return true;
  }
}

registerProcessor('omnijam-engine', OmniJamEngineProcessor);
