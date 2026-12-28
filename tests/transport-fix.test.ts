/**
 * Pure data tests for the parts the transport fix depends on: wall-clock
 * pacing, clip splitting and audio file detection.
 */
import { describe, expect, it } from 'vitest';
import { pacedTargetSamples } from '../src/audio/pacing.js';
import { isAudioFile } from '../src/io/import.js';
import {
  composeTimeline,
  formatPosition,
  makeTrack,
  samplesPerBar,
  samplesPerBeat,
  snapToGrid,
  splitClipAt,
  type Clip,
} from '../src/state/project.js';

const SR = 48_000;

const makeClip = (start: number, len: number, value = 0.5): Clip => ({
  id: `c-${start}-${len}`,
  name: 'clip',
  start,
  pcm: new Float32Array(len).fill(value),
});

describe('chunk-mode wall-clock pacing', () => {
  it('advances at 1x sample rate', () => {
    const t0 = 1_000;
    const target = pacedTargetSamples(t0, 0, t0 + 1_000, SR);
    expect(target).toBe(SR);
  });

  it('never goes backwards when the clock jitters', () => {
    expect(pacedTargetSamples(1_000, 5_000, 900, SR)).toBe(5_000);
    expect(pacedTargetSamples(1_000, 5_000, 1_000, SR)).toBe(5_000);
  });

  it('keeps a fractional millisecond budget exact (floors)', () => {
    const target = pacedTargetSamples(0, 0, 500, SR);
    expect(target).toBe(Math.floor((500 / 1000) * SR));
  });
});

describe('splitClipAt', () => {
  it('rejects splits at or before the clip start', () => {
    const clip = makeClip(1_000, 1_000);
    expect(splitClipAt(clip, 0)).toBeNull();
    expect(splitClipAt(clip, 1_000)).toBeNull();
  });

  it('rejects splits at or past the clip end', () => {
    const clip = makeClip(1_000, 1_000);
    expect(splitClipAt(clip, 2_000)).toBeNull();
    expect(splitClipAt(clip, 5_000)).toBeNull();
  });

  it('splits into two parts whose PCM joins back to the original', () => {
    const clip = makeClip(1_000, 1_000);
    const parts = splitClipAt(clip, 1_400);
    expect(parts).not.toBeNull();
    const [a, b] = parts as [Clip, Clip];
    expect(a.pcm.length).toBe(400);
    expect(b.pcm.length).toBe(600);
    expect(b.start).toBe(1_400);
    expect(a.id).not.toBe(b.id);
    expect(a.id).not.toBe(clip.id);
    const joined = new Float32Array(a.pcm.length + b.pcm.length);
    joined.set(a.pcm, 0);
    joined.set(b.pcm, a.pcm.length);
    expect([...joined]).toEqual([...clip.pcm]);
  });
});

describe('snapToGrid', () => {
  it('snaps to the nearest beat when enabled', () => {
    const beat = samplesPerBeat(120);
    expect(snapToGrid(beat * 1.6, 120, true)).toBe(beat * 2);
    expect(snapToGrid(beat * 1.4, 120, true)).toBe(beat * 1);
  });

  it('passes through (rounded, non-negative) when disabled', () => {
    expect(snapToGrid(1234.7, 120, false)).toBe(1235);
    expect(snapToGrid(-50, 120, false)).toBe(0);
  });
});

describe('composeTimeline', () => {
  it('sums overlapping clips', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 4, 0.5), makeClip(2, 4, 0.25)];
    const out = composeTimeline(track, 8);
    expect(out.length).toBe(8);
    expect(out[0]).toBeCloseTo(0.5);
    expect(out[2]).toBeCloseTo(0.75);
    expect(out[5]).toBeCloseTo(0.25);
  });
});

describe('formatPosition', () => {
  it('formats bars.beats.ticks plus wall clock', () => {
    const bar = samplesPerBar(120);
    expect(formatPosition(0, 120)).toBe('1.1.000  0:00');
    expect(formatPosition(bar, 120).startsWith('2.1.000')).toBe(true);
    expect(formatPosition(SR * 61, 120).endsWith('1:01')).toBe(true);
  });
});

describe('isAudioFile', () => {
  it('accepts audio mime types and known extensions', () => {
    expect(isAudioFile({ name: 'x.bin', type: 'audio/wav' })).toBe(true);
    expect(isAudioFile({ name: 'song.mp3', type: '' })).toBe(true);
    expect(isAudioFile({ name: 'take.FLAC', type: '' })).toBe(true);
  });

  it('rejects non-audio files', () => {
    expect(isAudioFile({ name: 'notes.txt', type: 'text/plain' })).toBe(false);
    expect(isAudioFile({ name: 'photo.png', type: 'image/png' })).toBe(false);
    expect(isAudioFile({ name: 'noext', type: '' })).toBe(false);
  });
});
