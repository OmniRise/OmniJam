/**
 * OmniJam AudioWorklet shim (valid ES module, no window/document usage).
 *
 * Registers two processors:
 * - 'omnijam-engine': pulls engine-rendered stereo frames toward the speakers.
 *   Transport is either a SharedArrayBuffer ring (when the page is
 *   cross-origin isolated) or transferred chunks posted over the node port.
 * - 'omnijam-recorder': captures the (mono or stereo) live input and posts
 *   transferred Float32 chunks to the main thread while armed.
 *
 * The audio callback never blocks and always returns true (Chrome lifetime
 * behaviour); underruns output silence.
 */

class OmniJamEngineProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ringHeader = null;
    this.ringData = null;
    this.ringCapacity = 0;
    this.queue = [];
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg?.type === 'sab') {
        this.ringHeader = new Int32Array(msg.sab, 0, 2);
        this.ringData = new Float32Array(msg.sab, 8);
        this.ringCapacity = (msg.sab.byteLength - 8) / 4 / 2;
      } else if (msg?.type === 'chunk') {
        // msg.left / msg.right are transferred Float32Arrays.
        this.queue.push(msg);
      } else if (msg?.type === 'clear') {
        if (this.ringHeader) {
          Atomics.store(this.ringHeader, 1, Atomics.load(this.ringHeader, 0));
        }
        this.queue = [];
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const frames = out[0] ? out[0].length : 0;

    if (this.ringHeader) {
      const writeFrames = Atomics.load(this.ringHeader, 0) >>> 0;
      const readFrames = Atomics.load(this.ringHeader, 1) >>> 0;
      const available = (writeFrames - readFrames) / 2;
      const n = Math.min(frames, Math.max(0, Math.floor(available)));
      let pos = readFrames % this.ringCapacity;
      for (let f = 0; f < n; f++) {
        if (out[0]) out[0][f] = this.ringData[pos] ?? 0;
        if (out[1]) out[1][f] = this.ringData[pos + 1] ?? 0;
        pos = (pos + 2) % this.ringCapacity;
      }
      Atomics.add(this.ringHeader, 1, n * 2);
      for (let f = n; f < frames; f++) {
        if (out[0]) out[0][f] = 0;
        if (out[1]) out[1][f] = 0;
      }
    } else {
      // Chunk queue mode: drain posted chunks.
      let f = 0;
      while (f < frames && this.queue.length > 0) {
        const chunk = this.queue[0];
        const n = Math.min(frames - f, chunk.left.length - chunk.offset);
        for (let k = 0; k < n; k++) {
          if (out[0]) out[0][f + k] = chunk.left[chunk.offset + k] ?? 0;
          if (out[1]) out[1][f + k] = chunk.right[chunk.offset + k] ?? 0;
        }
        chunk.offset += n;
        f += n;
        if (chunk.offset >= chunk.left.length) this.queue.shift();
      }
      for (let k = f; k < frames; k++) {
        if (out[0]) out[0][k] = 0;
        if (out[1]) out[1][k] = 0;
      }
    }
    return true;
  }
}

class OmniJamRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.armed = false;
    this.capacity = 4096;
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.filled = 0;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg?.type === 'arm') {
        this.armed = true;
        this.filled = 0;
      } else if (msg?.type === 'disarm') {
        this.armed = false;
        this.flush();
      }
    };
  }

  flush() {
    if (this.filled > 0) {
      const l = this.left.slice(0, this.filled);
      const r = this.right.slice(0, this.filled);
      this.port.postMessage({ type: 'audio', left: l, right: r, frames: this.filled }, [
        l.buffer,
        r.buffer,
      ]);
      this.filled = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!this.armed || !input || !input[0]) return true;
    const frames = input[0].length;
    for (let f = 0; f < frames; f++) {
      this.left[this.filled] = input[0][f] ?? 0;
      this.right[this.filled] = (input[1] ? input[1][f] : input[0][f]) ?? 0;
      this.filled++;
      if (this.filled >= this.capacity) {
        this.flush();
      }
    }
    return true;
  }
}

registerProcessor('omnijam-engine', OmniJamEngineProcessor);
registerProcessor('omnijam-recorder', OmniJamRecorderProcessor);
