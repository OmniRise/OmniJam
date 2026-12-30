/**
 * ----- timeline grid ----- (W2a) + ----- time ruler ----- (W2b): drop-target
 * lane math + the empty-project boot shape. Pure helpers — no DOM — so the
 * ONE clamped drop helper family is pinned here while the browser probe
 * proves the rendered behavior. W2b: y is CANVAS-relative and the ruler
 * strip (RULER_H) sits above lane 0, so every lane y is offset by RULER_H.
 */
import { describe, expect, it } from 'vitest';
import { RULER_H, TRACK_HEIGHT, dropLaneAt, resolveDropLane } from '../src/canvas/timeline.js';
import { makeInitialProject, MAX_TRACKS } from '../src/state/project.js';
import { trackNameFromFile } from '../src/io/import.js';

describe('dropLaneAt (the one clamp helper, ruler-aware)', () => {
  it('resolves real lanes 0..count-1 (canvas y, ruler offset applied)', () => {
    const n = 2;
    expect(dropLaneAt(RULER_H, n)).toBe(0);
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT - 1, n)).toBe(0);
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT, n)).toBe(1);
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT * 2 - 1, n)).toBe(1);
  });

  it('resolves empty space BELOW the last lane to the virtual new-track lane', () => {
    const n = 2;
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT * 2, n)).toBe(2);
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT * 5 + 30, n)).toBe(2);
  });

  it('resolves ANY y to lane 0 on a zero-track project', () => {
    expect(dropLaneAt(0, 0)).toBe(0);
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT * 3 + 17, 0)).toBe(0);
  });

  it('clamps negative y AND ruler-strip y into lane 0 (synthetic drops fire at 0,0)', () => {
    expect(dropLaneAt(-1, 2)).toBe(0);
    expect(dropLaneAt(-5000, 0)).toBe(0);
    // W2b: a point inside the ruler strip is not a lane — clamps to lane 0.
    expect(dropLaneAt(RULER_H - 1, 2)).toBe(0);
    expect(dropLaneAt(RULER_H / 2, 0)).toBe(0);
  });

  it('a FULL project has no virtual lane (clamps to the last track)', () => {
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT * MAX_TRACKS + 5, MAX_TRACKS)).toBe(MAX_TRACKS - 1);
    expect(dropLaneAt(RULER_H + TRACK_HEIGHT * MAX_TRACKS - 1, MAX_TRACKS)).toBe(MAX_TRACKS - 1);
  });
});

describe('resolveDropLane (create + land in one atomic step)', () => {
  it('in-range requests land as-is (no create)', () => {
    expect(resolveDropLane(0, 2)).toEqual({ create: false, idx: 0 });
    expect(resolveDropLane(1, 2)).toEqual({ create: false, idx: 1 });
  });

  it('the virtual lane (requested === count) signals CREATE at the new index', () => {
    expect(resolveDropLane(2, 2)).toEqual({ create: true, idx: 2 });
    expect(resolveDropLane(0, 0)).toEqual({ create: true, idx: 0 });
  });

  it('an out-of-range request degrades to the last existing track', () => {
    expect(resolveDropLane(5, 2)).toEqual({ create: false, idx: 1 });
    expect(resolveDropLane(3, 0)).toEqual({ create: false, idx: 0 });
  });

  it('a full project never creates (clamps to MAX_TRACKS - 1)', () => {
    expect(resolveDropLane(MAX_TRACKS - 1, MAX_TRACKS)).toEqual({ create: false, idx: MAX_TRACKS - 1 });
    expect(resolveDropLane(MAX_TRACKS, MAX_TRACKS)).toEqual({ create: false, idx: MAX_TRACKS - 1 });
  });

  it('clamps negative requests into range', () => {
    expect(resolveDropLane(-1, 2)).toEqual({ create: false, idx: 0 });
  });
});

describe('trackNameFromFile (drop-created track names)', () => {
  it('strips the extension (the CLIP keeps the full name)', () => {
    expect(trackNameFromFile('vocals.wav')).toBe('vocals');
    expect(trackNameFromFile('take.1.final.mp3')).toBe('take.1.final');
  });

  it('falls back when the base is empty and caps the length', () => {
    expect(trackNameFromFile('.wav')).toBe('Imported');
    expect(trackNameFromFile('   .wav')).toBe('Imported');
    expect(trackNameFromFile('x'.repeat(50))).toHaveLength(32);
  });
});

describe('empty-project boot shape (BandLab canvas-first)', () => {
  it('a brand-new project has ZERO tracks — grid + prompt state', () => {
    expect(makeInitialProject().tracks).toHaveLength(0);
    expect(makeInitialProject().snap).toBe('beat');
    expect(makeInitialProject().tempo).toBe(120);
  });
});
