/**
 * Lock-free SPSC ring buffer over a SharedArrayBuffer, connecting the
 * AudioWorklet render thread to the WASM engine (see BUILD_SPEC: worklet shim
 * + ring buffers).
 *
 * Layout: header Int32Array(2) = [writeFrames, readFrames] (monotonic, may
 * wrap as unsigned 32-bit), then interleaved Float32 sample data.
 */

export interface RingBufferPair {
  sab: SharedArrayBuffer;
  writer: RingBufferWriter;
  reader: RingBufferReader;
}

const HEADER_BYTES = 8;

export function createRingBuffer(frames: number, channels: number): RingBufferPair {
  const capacity = frames * channels;
  const sab = new SharedArrayBuffer(HEADER_BYTES + capacity * 4);
  const writer = new RingBufferWriter(sab, capacity, channels);
  const reader = new RingBufferReader(sab, capacity, channels);
  return { sab, writer, reader };
}

abstract class RingBufferEnd {
  protected readonly header: Int32Array;
  protected readonly data: Float32Array;
  protected readonly capacity: number;
  protected readonly channels: number;

  constructor(sab: SharedArrayBuffer, capacity: number, channels: number) {
    this.header = new Int32Array(sab, 0, 2);
    this.data = new Float32Array(sab, HEADER_BYTES, capacity);
    this.capacity = capacity;
    this.channels = channels;
  }

  /** Frames currently available to this end. */
  protected get fill(): number {
    const write = Atomics.load(this.header, 0) >>> 0;
    const read = Atomics.load(this.header, 1) >>> 0;
    return (write - read) / this.channels;
  }
}

export class RingBufferWriter extends RingBufferEnd {
  /** Write `frames` frames from per-channel buffers; returns frames written. */
  write(channels: Float32Array[], frames: number): number {
    const free = this.capacity / this.channels - this.fill;
    const n = Math.min(frames, Math.max(0, Math.floor(free)));
    let pos = Atomics.load(this.header, 0) % this.capacity;
    for (let f = 0; f < n; f++) {
      for (let c = 0; c < this.channels; c++) {
        this.data[pos] = channels[c]?.[f] ?? 0;
        pos = (pos + 1) % this.capacity;
      }
    }
    Atomics.add(this.header, 0, n * this.channels);
    return n;
  }
}

export class RingBufferReader extends RingBufferEnd {
  /** Read up to `frames` frames into per-channel buffers; returns frames read. */
  read(channels: Float32Array[], frames: number): number {
    const available = this.fill;
    const n = Math.min(frames, Math.max(0, Math.floor(available)));
    let pos = Atomics.load(this.header, 1) % this.capacity;
    for (let f = 0; f < n; f++) {
      for (let c = 0; c < this.channels; c++) {
        const dst = channels[c];
        if (dst) dst[f] = this.data[pos];
        pos = (pos + 1) % this.capacity;
      }
    }
    Atomics.add(this.header, 1, n * this.channels);
    return n;
  }
}
