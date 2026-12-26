/**
 * Unit tests for the SharedArrayBuffer ring-buffer protocol between the
 * AudioWorklet shim and the engine.
 */
import { describe, expect, it } from 'vitest';
import { createRingBuffer, RingBufferReader, RingBufferWriter } from '../src/engine-bridge/ring-buffer.js';

/** Build a plain (non-shared) backing store for Node tests via createRingBuffer. */
function makePair(frames: number) {
  return createRingBuffer(frames, 2);
}

describe('ring buffer', () => {
  it('writes and reads interleaved frames in order', () => {
    const { writer, reader } = makePair(64);
    const srcL = new Float32Array([0.1, 0.2, 0.3]);
    const srcR = new Float32Array([0.4, 0.5, 0.6]);
    expect(writer.write([srcL, srcR], 3)).toBe(3);

    const dstL = new Float32Array(3);
    const dstR = new Float32Array(3);
    expect(reader.read([dstL, dstR], 3)).toBe(3);
    expect([...dstL]).toEqual([...srcL]);
    expect([...dstR]).toEqual([...srcR]);
  });

  it('reports available frames and never overreads', () => {
    const { writer, reader } = makePair(16);
    const dstL = new Float32Array(4);
    const dstR = new Float32Array(4);
    expect(reader.read([dstL, dstR], 4)).toBe(0);
    writer.write([new Float32Array(2).fill(0.5), new Float32Array(2)], 2);
    expect(reader.read([dstL, dstR], 4)).toBe(2);
    expect(reader.read([dstL, dstR], 4)).toBe(0);
  });

  it('wraps around capacity without losing data', () => {
    const frames = 8;
    const { writer, reader } = makePair(frames);
    const totalFrames = 60;
    for (let i = 0; i < totalFrames; i++) {
      const one = 1;
      writer.write([Float32Array.of(i), Float32Array.of(i + 1000)], one);
      const dstL = new Float32Array(1);
      const dstR = new Float32Array(1);
      expect(reader.read([dstL, dstR], 1)).toBe(1);
      expect(dstL[0]).toBe(i);
      expect(dstR[0]).toBe(i + 1000);
    }
    expect(totalFrames).toBeGreaterThan(frames); // wrap happened many times
  });

  it('refuses writes beyond capacity, never corrupting unread data', () => {
    const { writer, reader } = makePair(4);
    // Write far more than capacity without reading: newest frames are dropped.
    for (let i = 0; i < 20; i++) {
      writer.write([Float32Array.of(i), Float32Array.of(0)], 1);
    }
    const dstL = new Float32Array(8);
    const dstR = new Float32Array(8);
    const n = reader.read([dstL, dstR], 8);
    expect(n).toBe(4); // at most capacity frames
    expect([...dstL.slice(0, n)]).toEqual([0, 1, 2, 3]); // first-written data intact
  });

  it('handles partial reads at arbitrary frame counts', () => {
    const { writer, reader } = makePair(32);
    const srcL = new Float32Array(10);
    const srcR = new Float32Array(10);
    for (let i = 0; i < 10; i++) {
      srcL[i] = i;
      srcR[i] = -i;
    }
    writer.write([srcL, srcR], 10);
    let read = 0;
    while (read < 10) {
      const dstL = new Float32Array(3);
      const dstR = new Float32Array(3);
      const n = reader.read([dstL, dstR], 3);
      if (n === 0) break;
      for (let i = 0; i < n; i++) {
        expect(dstL[i]).toBe(read + i);
        expect(dstR[i]).toBe(-(read + i));
      }
      read += n;
    }
    expect(read).toBe(10);
  });

  it('exposes writer and reader as the right classes', () => {
    const { writer, reader } = makePair(8);
    expect(writer).toBeInstanceOf(RingBufferWriter);
    expect(reader).toBeInstanceOf(RingBufferReader);
  });
});
