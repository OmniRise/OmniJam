/**
 * Snap selector model (v0.2): grid modes + the one px→grid helper, plus the
 * boolean → mode migration shared by .omnijam files and storage slots.
 */
import { describe, expect, it } from 'vitest';
import {
  makeInitialProject,
  samplesPerBar,
  samplesPerBeat,
  snapModeFrom,
  snapToGrid,
} from '../src/state/project.js';

describe('snapToGrid modes', () => {
  const tempo = 120; // 24000 samples/beat, 96000 samples/bar

  it('beat grid is 24000 samples at 120 bpm', () => {
    expect(samplesPerBeat(tempo)).toBe(24_000);
    expect(samplesPerBar(tempo)).toBe(96_000);
  });

  it("'off' = free placement (rounded to whole samples, clamped at 0)", () => {
    expect(snapToGrid(30_000, tempo, 'off')).toBe(30_000);
    expect(snapToGrid(30_000.6, tempo, 'off')).toBe(30_001);
    expect(snapToGrid(-5, tempo, 'off')).toBe(0);
  });

  it("'beat' = nearest beat boundary", () => {
    expect(snapToGrid(30_000, tempo, 'beat')).toBe(24_000);
    expect(snapToGrid(50_000, tempo, 'beat')).toBe(48_000);
    expect(snapToGrid(24_000, tempo, 'beat')).toBe(24_000);
    expect(snapToGrid(0.5, tempo, 'beat')).toBe(0);
  });

  it("'bar' = nearest bar boundary (4/4)", () => {
    expect(snapToGrid(50_000, tempo, 'bar')).toBe(96_000);
    expect(snapToGrid(95_999, tempo, 'bar')).toBe(96_000);
    expect(snapToGrid(96_001, tempo, 'bar')).toBe(96_000);
    expect(snapToGrid(47_999, tempo, 'bar')).toBe(0);
  });

  it('negative positions clamp to 0 in every mode', () => {
    for (const mode of ['off', 'beat', 'bar'] as const) {
      expect(snapToGrid(-12_345, tempo, mode)).toBe(0);
    }
  });

  it("new projects default to 'beat'", () => {
    expect(makeInitialProject().snap).toBe('beat');
  });
});

describe('snap boolean → mode migration', () => {
  it('maps true→beat and false→off', () => {
    expect(snapModeFrom(true)).toBe('beat');
    expect(snapModeFrom(false)).toBe('off');
  });

  it('passes valid modes through untouched', () => {
    expect(snapModeFrom('off')).toBe('off');
    expect(snapModeFrom('beat')).toBe('beat');
    expect(snapModeFrom('bar')).toBe('bar');
  });

  it('reads junk/absent values as the beat default', () => {
    expect(snapModeFrom(undefined)).toBe('beat');
    expect(snapModeFrom(null)).toBe('beat');
    expect(snapModeFrom(42)).toBe('beat');
    expect(snapModeFrom('nope')).toBe('beat');
  });
});
