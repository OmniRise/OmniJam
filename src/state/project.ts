/**
 * OmniJam project model: tracks, clips, timeline composition, grid/peaks and
 * time formatting. Pure data + pure functions — fully unit-testable.
 */

import type { FxParams, TrackParams } from '../engine-bridge/types.js';
import { defaultFxParams } from '../engine-bridge/types.js';

/** Fixed project sample rate; the AudioContext is created at this rate.
 * Falls back to the device-native rate at boot when 48 kHz is refused; every
 * consumer reads this binding at runtime, so the whole project domain moves
 * with it. */
export let SAMPLE_RATE = 48_000;
export function setSampleRate(rate: number): void {
  SAMPLE_RATE = Math.max(8000, Math.min(192_000, Math.round(rate)));
}
/** DSP block size (frames) — matches the AudioWorklet quantum. */
export const BLOCK_SIZE = 128;
/** Engine tracks fixed at graph-build time; UI allows adding up to this. */
export const MAX_TRACKS = 8;
/** Beats per bar (v0.1: fixed 4/4). */
export const BEATS_PER_BAR = 4;

export interface Clip {
  id: string;
  name: string;
  /** Timeline start position in samples. */
  start: number;
  /** Mono PCM of the clip itself. */
  pcm: Float32Array;
}

export interface Track {
  id: string;
  name: string;
  gain: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  armed: boolean;
  fx: FxParams;
  clips: Clip[];
}

export interface LoopRegion {
  enabled: boolean;
  start: number;
  end: number;
}

export interface Project {
  tempo: number;
  snap: boolean;
  click: boolean;
  countIn: boolean;
  loop: LoopRegion;
  masterGain: number;
  tracks: Track[];
}

let clipSeq = 0;
let trackSeq = 0;

export const newClipId = (): string => `clip-${++clipSeq}`;
export const newTrackId = (): string => `track-${++trackSeq}`;

export const makeTrack = (name: string): Track => ({
  id: newTrackId(),
  name,
  gain: 1,
  pan: 0,
  mute: false,
  solo: false,
  armed: false,
  fx: defaultFxParams(),
  clips: [],
});

export const makeInitialProject = (): Project => ({
  tempo: 120,
  snap: true,
  click: false,
  countIn: true,
  loop: { enabled: false, start: 0, end: 0 },
  masterGain: 1,
  tracks: [makeTrack('Track 1'), makeTrack('Track 2')],
});

/** Samples per beat at the given tempo. */
export const samplesPerBeat = (tempo: number): number =>
  (SAMPLE_RATE * 60) / Math.max(20, Math.min(300, tempo));

/** Samples per bar at the given tempo (4/4). */
export const samplesPerBar = (tempo: number): number => samplesPerBeat(tempo) * BEATS_PER_BAR;

/** Snap a sample position to the beat grid (nearest boundary). */
export const snapToGrid = (pos: number, tempo: number, enabled: boolean): number => {
  if (!enabled) return Math.max(0, Math.round(pos));
  const beat = samplesPerBeat(tempo);
  return Math.max(0, Math.round(Math.max(0, pos) / beat) * beat);
};

/** End sample of a track's content (0 for an empty track). */
export const trackEnd = (track: Track): number =>
  track.clips.reduce((end, c) => Math.max(end, c.start + c.pcm.length), 0);

/** Project length in samples (max over tracks; at least one bar). */
export const projectLength = (tracks: Track[], tempo: number): number => {
  let len = samplesPerBar(tempo);
  for (const t of tracks) len = Math.max(len, trackEnd(t));
  return len;
};

/**
 * True when both lists hold the SAME clip objects (identity). Every clip
 * edit in this app is immutable — move/split/import/undo all replace the
 * clip object — so identity is a sound signal for "timeline content
 * unchanged". Used by the engine-push memoization to skip recompose.
 */
export const sameClipList = (a: Clip[], b: Clip[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

/**
 * Compose a track's clips into a single timeline-resident mono buffer of
 * `len` samples (overlaps sum). This is what gets pushed into the engine.
 */
export const composeTimeline = (track: Track, len: number): Float32Array => {
  const out = new Float32Array(Math.max(0, Math.ceil(len)));
  for (const clip of track.clips) {
    const start = Math.max(0, Math.floor(clip.start));
    const end = Math.min(out.length, start + clip.pcm.length);
    for (let i = start; i < end; i++) {
      out[i] += clip.pcm[i - start];
    }
  }
  return out;
};

/**
 * Peak envelope for waveform drawing: `buckets` min/max pairs interleaved
 * (min, max) computed over the PCM.
 */
export const computePeaks = (pcm: Float32Array, buckets: number): Float32Array => {
  const peaks = new Float32Array(Math.max(1, buckets) * 2);
  if (pcm.length === 0 || buckets < 1) return peaks;
  const per = Math.max(1, Math.floor(pcm.length / buckets));
  for (let b = 0; b < buckets; b++) {
    let min = 0;
    let max = 0;
    const start = b * per;
    const end = Math.min(pcm.length, start + per);
    for (let i = start; i < end; i++) {
      const v = pcm[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    peaks[b * 2] = min;
    peaks[b * 2 + 1] = max;
  }
  return peaks;
};

/** Split a clip at an absolute timeline sample; returns the two new clips. */
export const splitClipAt = (clip: Clip, at: number): [Clip, Clip] | null => {
  const rel = Math.round(at - clip.start);
  if (rel <= 0 || rel >= clip.pcm.length) return null;
  const a: Clip = { ...clip, id: newClipId(), pcm: clip.pcm.slice(0, rel) };
  const b: Clip = {
    ...clip,
    id: newClipId(),
    start: clip.start + rel,
    name: `${clip.name} (2)`,
    pcm: clip.pcm.slice(rel),
  };
  return [a, b];
};

/** Track params mirrored into the engine (gain/pan/mute/solo only). */
export const trackParamsOf = (t: Track): TrackParams => ({
  gain: t.gain,
  pan: t.pan,
  mute: t.mute,
  solo: t.solo,
  fx: t.fx,
});

/** bars.beats.ticks-style position label, plus wall-clock m:ss. */
export const formatPosition = (samples: number, tempo: number): string => {
  const beat = samplesPerBeat(tempo);
  const totalBeats = samples / beat;
  const bar = Math.floor(totalBeats / BEATS_PER_BAR) + 1;
  const beatInBar = Math.floor(totalBeats % BEATS_PER_BAR) + 1;
  const ticks = Math.floor(((totalBeats % 1) * 960) % 960);
  const secs = samples / SAMPLE_RATE;
  const mm = Math.floor(secs / 60);
  const ss = Math.floor(secs % 60);
  return `${bar}.${beatInBar}.${String(ticks).padStart(3, '0')}  ${mm}:${String(ss).padStart(2, '0')}`;
};
