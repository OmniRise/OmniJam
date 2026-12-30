/**
 * Clip trim + fades + crossfade (v0.2): window model, fade shapes, crossfade
 * zones, engine handoff (engineClipsOf), history safety and persistence.
 * The audio-truth invariant under test: engineClipsOf output (what realtime
 * AND export both feed the engine) carries the fades/trim — one bake, no
 * per-path drift.
 */
import { describe, expect, it } from 'vitest';
import {
  clampFadeMs,
  clampTrim,
  clipEnd,
  clipLength,
  clipXfZones,
  composeTimeline,
  engineClipsOf,
  FADE_MAX_MS,
  makeTrack,
  MIN_CLIP_SAMPLES,
  msToSamples,
  projectLength,
  renderClipAudio,
  sanitizeClipTiming,
  samplesToMs,
  splitClipAt,
  type Clip,
  type Project,
} from '../src/state/project.js';
import { parseProjectFileText, serializeProject } from '../src/io/project-file.js';
import { serializeProject as serializeStorage } from '../src/io/storage.js';
import { clearHistory, pushHistory, undo } from '../src/state/history.js';

const makeClip = (
  start: number,
  len: number,
  value = 0.5,
  extra: Partial<Clip> = {},
): Clip => ({
  id: `c-${start}-${len}-${Math.random().toString(36).slice(2, 6)}`,
  name: 'clip',
  start,
  pcm: new Float32Array(len).fill(value),
  gain: 1,
  trimStart: 0,
  trimEnd: 0,
  fadeInMs: 0,
  fadeOutMs: 0,
  ...extra,
});

const trackEndOf = (t: ReturnType<typeof makeTrack>): number =>
  t.clips.reduce((end, c) => Math.max(end, clipEnd(c)), 0);

describe('clip window helpers', () => {
  it('clipLength / clipEnd read the trim window, not the raw pcm', () => {
    const c = makeClip(1_000, 2_000, 0.5, { trimStart: 300, trimEnd: 500 });
    expect(clipLength(c)).toBe(1_200);
    expect(clipEnd(c)).toBe(2_200);
  });

  it('trackEnd and projectLength follow trimmed windows', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 2_000, 0.5, { trimEnd: 1_000 })];
    expect(trackEndOf(track)).toBe(1_000);
    const len = projectLength([track], 120);
    expect(len).toBeGreaterThanOrEqual(1_000);
  });

  it('clampTrim keeps the window inside the pcm with a minimum sliver', () => {
    expect(clampTrim(10_000, -5, -5)).toEqual({ trimStart: 0, trimEnd: 0 });
    expect(clampTrim(10_000, 99_000, 0).trimStart).toBe(10_000 - MIN_CLIP_SAMPLES);
    // Over-trim from both sides collapses to the minimum window.
    const r = clampTrim(10_000, 9_000, 9_000);
    expect(r.trimStart + r.trimEnd).toBeLessThanOrEqual(10_000 - MIN_CLIP_SAMPLES);
    expect(10_000 - r.trimStart - r.trimEnd).toBeGreaterThanOrEqual(MIN_CLIP_SAMPLES);
    expect(clampTrim(10_000, Number.NaN, Number.POSITIVE_INFINITY)).toEqual({
      trimStart: 0,
      trimEnd: 0,
    });
  });

  it('clampFadeMs clamps to 0–5000 and treats non-finite as 0', () => {
    expect(clampFadeMs(-1)).toBe(0);
    expect(clampFadeMs(0)).toBe(0);
    expect(clampFadeMs(FADE_MAX_MS + 1)).toBe(FADE_MAX_MS);
    expect(clampFadeMs(1_500.6)).toBe(1_501);
    expect(clampFadeMs(Number.NaN)).toBe(0);
  });
});

describe('renderClipAudio (window + fades)', () => {
  it('returns exactly the trimmed window content with no fades', () => {
    const pcm = new Float32Array(1_000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = i / 1_000;
    const c = makeClip(0, 0, 0, { pcm, trimStart: 100, trimEnd: 200 });
    const out = renderClipAudio(c);
    expect(out.length).toBe(700);
    expect(out[0]).toBeCloseTo(0.1);
    expect(out[699]).toBeCloseTo(0.799);
  });

  it('applies a linear fade-in: first sample silent, ramp to unity', () => {
    const c = makeClip(0, 2_000, 0.5, { fadeInMs: 1_000 }); // 1000 ms = 48000... window is 2000 → clamped
    const out = renderClipAudio(c);
    expect(out.length).toBe(2_000);
    expect(out[0]).toBe(0);
    // Fade clamps to the window: at local i env = i / 2000.
    expect(out[500]).toBeCloseTo(0.5 * (500 / 2_000));
    expect(out[1_999]).toBeCloseTo(0.5);
  });

  it('applies a linear fade-out down to (near) silence at the tail', () => {
    const fadeSamples = msToSamples(500); // 24_000 at 48 kHz
    const c = makeClip(0, 48_000, 0.4, { fadeOutMs: 500 });
    const out = renderClipAudio(c);
    expect(out.length).toBe(48_000);
    expect(out[47_999 - fadeSamples]).toBeCloseTo(0.4);
    expect(out[47_999]).toBeCloseTo(0.4 / 24_000, 5);
    expect(out[10_000]).toBeCloseTo(0.4); // untouched mid
  });

  it('clamps a long fade to a short window', () => {
    const c = makeClip(0, 1_000, 0.5, { fadeInMs: FADE_MAX_MS });
    const out = renderClipAudio(c);
    expect(out[0]).toBe(0);
    expect(out[999]).toBeCloseTo(0.5 * (1_000 / 1_000));
  });

  it('multiplies fade-in and fade-out when both cover the window', () => {
    const c = makeClip(0, 1_000, 1, { fadeInMs: 999, fadeOutMs: 999 });
    const out = renderClipAudio(c);
    // env = (i/999ish ramp) * (tail ramp) — midpoint ~0.5²-ish, ends ~0.
    expect(out[0]).toBe(0);
    expect(out[999]).toBeLessThan(0.05);
  });

  it('samplesToMs round-trips msToSamples within 1 ms', () => {
    expect(samplesToMs(msToSamples(1_234))).toBe(1_234);
  });
});

describe('auto-crossfade zones', () => {
  it('non-overlapping clips get no zones', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 1_000), makeClip(2_000, 1_000)];
    const zones = clipXfZones(track);
    for (const z of zones.values()) {
      expect(z.xfIn).toBeNull();
      expect(z.xfOut).toBeNull();
    }
    // Composition = plain sum, bit-comparable.
    const out = composeTimeline(track, 3_000);
    expect(out[500]).toBeCloseTo(0.5);
    expect(out[2_500]).toBeCloseTo(0.5);
  });

  it('an overlap produces one shared zone: earlier fades out, later fades in', () => {
    const a = makeClip(0, 2_000, 0.6);
    const b = makeClip(1_000, 2_000, 0.2);
    const track = makeTrack('t');
    track.clips = [a, b];
    const zones = clipXfZones(track);
    expect(zones.get(a.id)?.xfOut).toEqual({ zs: 1_000, ze: 2_000 });
    expect(zones.get(a.id)?.xfIn).toBeNull();
    expect(zones.get(b.id)?.xfIn).toEqual({ zs: 1_000, ze: 2_000 });
    expect(zones.get(b.id)?.xfOut).toBeNull();
    // At the zone start the later clip is silent; at the end the earlier is.
    const out = composeTimeline(track, 3_000);
    expect(out[1_000]).toBeCloseTo(0.6);
    expect(out[1_999]).toBeCloseTo(0.2, 2);
    expect(out[2_500]).toBeCloseTo(0.2);
  });

  it('keeps the zone sum ~constant for correlated (identical) material', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 2_000, 0.5), makeClip(1_000, 2_000, 0.5)];
    const out = composeTimeline(track, 3_000);
    // Linear complementary ramps: sum ≈ 0.5·(rampOut) + 0.5·(rampIn) = 0.5.
    expect(out[1_000]).toBeCloseTo(0.5, 3);
    expect(out[1_500]).toBeCloseTo(0.5, 3);
    expect(out[1_999]).toBeCloseTo(0.5, 2);
  });

  it('chained overlaps give the middle clip both ramps', () => {
    const a = makeClip(0, 2_000, 0.5);
    const b = makeClip(1_000, 3_000, 0.5);
    const c = makeClip(3_000, 1_000, 0.5);
    const track = makeTrack('t');
    track.clips = [a, b, c];
    const zones = clipXfZones(track);
    expect(zones.get(b.id)?.xfIn).toEqual({ zs: 1_000, ze: 2_000 });
    expect(zones.get(b.id)?.xfOut).toEqual({ zs: 3_000, ze: 4_000 });
  });
});

describe('trim audible in composition', () => {
  it('a trimmed clip plays only its window content', () => {
    const pcm = new Float32Array(2_000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = i < 1_000 ? 0.9 : 0.1;
    const c = makeClip(0, 0, 0, { pcm, trimStart: 1_000 }); // play only the 0.1 tail
    const track = makeTrack('t');
    track.clips = [c];
    const out = composeTimeline(track, 1_000);
    expect(out.length).toBe(1_000);
    expect(out.every((v) => Math.abs(v - 0.1) < 1e-6)).toBe(true);
  });

  it('fades land in the composed output (audible truth)', () => {
    const c = makeClip(0, 2_000, 0.5, { fadeInMs: 1_000 });
    const track = makeTrack('t');
    track.clips = [c];
    const out = composeTimeline(track, 2_000);
    expect(out[0]).toBeCloseTo(0);
    expect(out[1_999]).toBeCloseTo(0.5);
  });
});

describe('engineClipsOf (the audio-truth handoff)', () => {
  it('bakes window, fades and crossfade ramps into per-clip pcm', () => {
    const a = makeClip(0, 2_000, 0.5, { fadeInMs: 500 });
    const b = makeClip(1_000, 2_000, 0.5);
    const track = makeTrack('t');
    track.clips = [a, b];
    const clips = engineClipsOf(track);
    expect(clips.map((c) => c.start)).toEqual([0, 1_000]);
    expect(clips.map((c) => c.gain)).toEqual([1, 1]);
    expect(clips[0].pcm.length).toBe(2_000);
    // Fade-in baked: first samples silent, ramping (fade clamps to the 2k window).
    expect(clips[0].pcm[0]).toBe(0);
    expect(clips[0].pcm[500]).toBeCloseTo(0.5 * (500 / 2_000));
    // Crossfade baked: b's first sample (zone start) is silent.
    expect(clips[1].pcm[0]).toBe(0);
  });

  it('carries per-clip gain through to the engine payload', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 100, 0.5, { gain: 1.5 })];
    expect(engineClipsOf(track)[0].gain).toBe(1.5);
  });
});

describe('split keeps full audio (window model)', () => {
  it('splits a trimmed clip inside its window only', () => {
    // pcm 2_000, window [500, 1_500) → timeline [1_000, 2_000).
    const c = makeClip(1_000, 0, 0.5, { pcm: new Float32Array(2_000).fill(0.5), trimStart: 500, trimEnd: 500 });
    expect(splitClipAt(c, 1_000)).toBeNull(); // at window start
    expect(splitClipAt(c, 2_000)).toBeNull(); // at window end
    expect(splitClipAt(c, 3_000)).toBeNull(); // beyond
    const parts = splitClipAt(c, 1_500);
    expect(parts).not.toBeNull();
    const [a, b] = parts as [Clip, Clip];
    expect(clipLength(a)).toBe(500);
    expect(clipLength(b)).toBe(500);
    expect(b.start).toBe(1_500);
    expect(a.pcm).toBe(c.pcm);
    expect(b.pcm).toBe(c.pcm);
  });
});

describe('history restores trim/fade without touching audio', () => {
  it('undo after a trim restores the window and keeps the same pcm', () => {
    clearHistory();
    const track = makeTrack('t');
    const c0 = makeClip(0, 4_000, 0.5);
    track.clips = [c0];
    const before: Project = {
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 1,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [track],
    };
    // The app's trim mutation: a NEW clip object over the SAME pcm.
    const trimmedTrack = makeTrack('t2');
    const trimmed = { ...c0, trimStart: 1_000, trimEnd: 500 };
    trimmedTrack.clips = [trimmed];
    const after: Project = { ...before, tracks: [trimmedTrack] };
    pushHistory(before);
    const restored = undo(after);
    expect(restored).not.toBeNull();
    const restoredClip = restored!.tracks[0].clips[0];
    expect(restoredClip.trimStart).toBe(0);
    expect(restoredClip.trimEnd).toBe(0);
    expect(restoredClip.fadeInMs).toBe(0);
    expect(restoredClip.pcm).toBe(c0.pcm);
  });
});

describe('persistence: fade/trim round-trip + legacy defaults', () => {
  it('.omnijam round-trips trim and fade fields', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 1_000, 0.5, { trimStart: 100, trimEnd: 200, fadeInMs: 250, fadeOutMs: 750 })];
    const project = { tempo: 120, snap: 'beat', click: false, countInBars: 1, loop: { enabled: false, start: 0, end: 0 }, masterGain: 1, tracks: [track] };
    const file = serializeProject(project as never);
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (res.ok) {
      const c = res.project.tracks[0].clips[0];
      expect(c.trimStart).toBe(100);
      expect(c.trimEnd).toBe(200);
      expect(c.fadeInMs).toBe(250);
      expect(c.fadeOutMs).toBe(750);
    }
  });

  it('v1 files without the fields load untrimmed with no fades', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 1_000, 0.5)];
    const project = { tempo: 120, snap: 'beat', click: false, countInBars: 1, loop: { enabled: false, start: 0, end: 0 }, masterGain: 1, tracks: [track] };
    const file = serializeProject(project as never);
    for (const t of file.project.tracks) {
      for (const c of t.clips) {
        delete (c as unknown as Record<string, unknown>).trimStart;
        delete (c as unknown as Record<string, unknown>).trimEnd;
        delete (c as unknown as Record<string, unknown>).fadeInMs;
        delete (c as unknown as Record<string, unknown>).fadeOutMs;
      }
    }
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (res.ok) {
      const c = res.project.tracks[0].clips[0];
      expect(c.trimStart).toBe(0);
      expect(c.trimEnd).toBe(0);
      expect(c.fadeInMs).toBe(0);
      expect(c.fadeOutMs).toBe(0);
    }
  });

  it('clamps hostile fade/trim values instead of failing the load', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 1_000, 0.5)];
    const project = { tempo: 120, snap: 'beat', click: false, countInBars: 1, loop: { enabled: false, start: 0, end: 0 }, masterGain: 1, tracks: [track] };
    const file = serializeProject(project as never);
    const clip = file.project.tracks[0].clips[0] as unknown as Record<string, unknown>;
    clip.trimStart = 99_000;
    clip.trimEnd = -4;
    clip.fadeInMs = 99_999;
    clip.fadeOutMs = -999;
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (res.ok) {
      const c = res.project.tracks[0].clips[0];
      // Trim clamps into the pcm (min window), fades clamp to 0–5000.
      expect(c.trimStart + c.trimEnd).toBeLessThanOrEqual(1_000 - MIN_CLIP_SAMPLES);
      expect(c.fadeInMs).toBe(FADE_MAX_MS);
      expect(c.fadeOutMs).toBe(0);
    }
  });

  it('sanitizeClipTiming treats non-finite as 0 (autosave legacy records)', () => {
    expect(sanitizeClipTiming({}, 5_000)).toEqual({
      trimStart: 0,
      trimEnd: 0,
      fadeInMs: 0,
      fadeOutMs: 0,
    });
  });

  it('IndexedDB serialization carries the fields (native typed-array store)', () => {
    const track = makeTrack('t');
    track.clips = [makeClip(0, 100, 0.5, { trimStart: 10, trimEnd: 20, fadeInMs: 5, fadeOutMs: 7 })];
    const project = { tempo: 120, snap: 'beat', click: false, countInBars: 1, loop: { enabled: false, start: 0, end: 0 }, masterGain: 1, tracks: [track] };
    const rec = serializeStorage(project as never);
    const c = rec.tracks[0].clips[0];
    expect(c.trimStart).toBe(10);
    expect(c.trimEnd).toBe(20);
    expect(c.fadeInMs).toBe(5);
    expect(c.fadeOutMs).toBe(7);
  });
});
