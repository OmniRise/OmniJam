/**
 * Recording-aware UI math tests (v0.2): the pure helpers that keep the
 * drawn live region and the landed take in exact agreement. takeStartSample
 * is THE one start computation — the timeline region draws its anchor there
 * and Studio's landing places the clip with the same call — so the region
 * can never disagree with where landRecording puts the take.
 */
import { describe, expect, it } from 'vitest';
import {
  formatElapsed,
  SAMPLE_RATE,
  takeLandedLength,
  takeStartSample,
} from '../src/state/project.js';

describe('takeStartSample', () => {
  it('lands at startPos + count-in trim with zero latency offset', () => {
    // 120 bpm -> one bar = 96000 samples @48k (the audit P11c constant).
    expect(takeStartSample(0, 96_000, 0)).toBe(96_000);
    expect(takeStartSample(480_000, 96_000, 0)).toBe(576_000);
  });

  it('shifts EARLIER by the latency offset, never before the record start', () => {
    expect(takeStartSample(0, 96_000, 12_000)).toBe(84_000);
    // Offset larger than the trim clamps at the record start (never negative).
    expect(takeStartSample(0, 96_000, 200_000)).toBe(0);
    expect(takeStartSample(50_000, 96_000, 200_000)).toBe(50_000);
  });

  it('offset 0 is bit-identical to the pre-compensation placement', () => {
    expect(takeStartSample(0, 0, 0)).toBe(0);
    expect(takeStartSample(123_456, 96_000, 0)).toBe(219_456);
  });

  it('floors fractional inputs (engine domain is integer samples)', () => {
    expect(takeStartSample(1000.9, 96_000.5, 0)).toBe(97_000);
  });
});

describe('takeLandedLength', () => {
  it('cuts the count-in head from the captured total', () => {
    expect(takeLandedLength(96_000 + 48_000, 96_000)).toBe(48_000);
  });

  it('never goes negative while still inside the count-in', () => {
    expect(takeLandedLength(0, 96_000)).toBe(0);
    expect(takeLandedLength(48_000, 96_000)).toBe(0);
  });

  it('clamps when capture stops mid-count-in and lands everything', () => {
    // count-in of 96k never arrived in full: cut clamps to the capture.
    expect(takeLandedLength(96_000, 96_000)).toBe(0);
    expect(takeLandedLength(120_000, 96_000)).toBe(24_000);
  });
});

describe('formatElapsed', () => {
  it('formats m:ss.d with the leading zero (`0:07.4`)', () => {
    expect(formatElapsed(0)).toBe('0:00.0');
    expect(formatElapsed(Math.round(7.4 * SAMPLE_RATE))).toBe('0:07.4');
    expect(formatElapsed(Math.round(59.96 * SAMPLE_RATE))).toBe('1:00.0');
    expect(formatElapsed(Math.round(75.3 * SAMPLE_RATE))).toBe('1:15.3');
  });

  it('clamps negative input to zero', () => {
    expect(formatElapsed(-4800)).toBe('0:00.0');
  });
});
