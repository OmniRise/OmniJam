/**
 * Takes / comping model tests (v0.2): the pure rules in src/state/project.ts.
 * Covers the landing rule (stack / first take / plain clip), the derived
 * active take, promote + delete (one undo step in Studio), pool edit sync
 * (reconcileTakes), split eviction, and the invariant that at most ONE
 * pooled clip sits in `clips` at any time.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeTakeOf,
  clipOverlapsSpan,
  deleteTake,
  engineClipsOf,
  evictTakeByClipId,
  landRecording,
  makeTrack,
  nextTakeName,
  promoteTake,
  reconcileTakes,
  takeLaneLabel,
  __resetSequencesForTests,
  type Clip,
  type Project,
  type Track,
} from '../src/state/project.js';

const mkClip = (id: string, start: number, len: number, name = id): Clip => ({
  id,
  name,
  start,
  pcm: new Float32Array(len),
  gain: 1,
  trimStart: 0,
  trimEnd: 0,
  fadeInMs: 0,
  fadeOutMs: 0,
});

const takeAt = (start: number, len = 48_000): Clip => mkClip(`take-${start}-${Math.random().toString(36).slice(2, 6)}`, start, len, nextTakeName());

const trackWith = (...clips: Clip[]): Track => {
  const t = makeTrack('Voice');
  t.clips = clips;
  return t;
};

const clipIds = (t: Track): string[] => t.clips.map((c) => c.id);

describe('nextTakeName', () => {
  beforeEach(() => __resetSequencesForTests());
  afterEach(() => __resetSequencesForTests());

  it('numbers takes globally and monotonically', () => {
    expect(nextTakeName()).toBe('Take 1');
    expect(nextTakeName()).toBe('Take 2');
    expect(nextTakeName()).toBe('Take 3');
  });
});

describe('clipOverlapsSpan', () => {
  it('detects overlap and ignores boundary touches', () => {
    const c = mkClip('c', 1000, 500); // window [1000, 1500)
    expect(clipOverlapsSpan(c, 1200, 2000)).toBe(true);
    expect(clipOverlapsSpan(c, 0, 1000)).toBe(false); // touches start
    expect(clipOverlapsSpan(c, 1500, 2000)).toBe(false); // touches end
    expect(clipOverlapsSpan(c, 1499, 2000)).toBe(true);
  });

  it('is trim-window aware', () => {
    // trimStart removes head samples: the timeline window shrinks to
    // [start, start + clipLength) = [0, 1000) here.
    const c = { ...mkClip('c', 0, 2000), trimStart: 1000 };
    expect(clipOverlapsSpan(c, 500, 900)).toBe(true);
    expect(clipOverlapsSpan(c, 1500, 1600)).toBe(false); // past the trimmed end
    expect(clipOverlapsSpan(c, 1000, 2000)).toBe(false); // touches the end
  });
});

describe('landRecording', () => {
  beforeEach(() => __resetSequencesForTests());

  it('first take joins the pool AND the timeline (badge counts 1)', () => {
    const t = trackWith();
    const k = takeAt(0);
    const out = landRecording(t, k);
    expect(out.takes).toHaveLength(1);
    expect(clipIds(out)).toEqual([k.id]);
    expect(activeTakeOf(out)?.id).toBe(k.id);
    // Source untouched (immutable updates).
    expect(t.takes).toHaveLength(0);
    expect(t.clips).toHaveLength(0);
  });

  it('overlapping recording STACKS: new take live, previous demoted to pool', () => {
    const k1 = takeAt(0);
    let t = landRecording(trackWith(), k1);
    const k2 = takeAt(1000); // overlaps k1's window
    t = landRecording(t, k2);
    expect(t.takes).toHaveLength(2);
    expect(clipIds(t)).toEqual([k2.id]); // only the new take plays
    expect(activeTakeOf(t)?.id).toBe(k2.id);
    // The pool kept the first take with its own PCM.
    expect(t.takes[0].id).toBe(k1.id);
    expect(t.takes[0].pcm).toBe(k1.pcm);
  });

  it('three passes over the same loop keep stacking (last wins)', () => {
    let t = trackWith();
    for (const start of [0, 100, 200]) t = landRecording(t, takeAt(start));
    expect(t.takes).toHaveLength(3);
    expect(t.clips).toHaveLength(1);
    expect(activeTakeOf(t)?.id).toBe(t.takes[2].id);
  });

  it('non-overlapping recording while a pool exists stays a PLAIN clip', () => {
    const k1 = takeAt(0);
    let t = landRecording(trackWith(), k1);
    const far = mkClip('far', 1_000_000, 48_000, 'far');
    t = landRecording(t, far);
    expect(t.takes).toHaveLength(1); // far material never enters the pool
    expect(clipIds(t)).toEqual([k1.id, far.id]); // both play (arrangement)
    expect(activeTakeOf(t)?.id).toBe(k1.id);
  });

  it('non-overlapping material never unplugs the live take elsewhere', () => {
    const k1 = takeAt(0);
    let t = landRecording(trackWith(), k1);
    t = landRecording(t, takeAt(2_000_000, 48_000)); // plain clip far away
    expect(clipIds(t)).toContain(k1.id); // live take untouched
  });

  it('recording over an INACTIVE pooled take still stacks on the active one', () => {
    const k1 = takeAt(0);
    let t = landRecording(trackWith(), k1);
    const k2 = takeAt(1000);
    t = landRecording(t, k2); // k2 live, k1 pooled at [0, 48000)
    const k3 = takeAt(500); // overlaps k1's (inactive) region
    t = landRecording(t, k3);
    expect(t.takes).toHaveLength(3);
    expect(clipIds(t)).toEqual([k3.id]);
    expect(activeTakeOf(t)?.id).toBe(k3.id);
  });
});

describe('promoteTake', () => {
  beforeEach(() => __resetSequencesForTests());

  it('swaps the live clip (one whole-take switch)', () => {
    let t = landRecording(trackWith(), takeAt(0));
    const k2 = takeAt(500);
    t = landRecording(t, k2);
    const k1 = t.takes[0];
    const out = promoteTake(t, k1.id)!;
    expect(out).not.toBeNull();
    expect(clipIds(out)).toEqual([k1.id]);
    expect(activeTakeOf(out)?.id).toBe(k1.id);
    expect(out.takes).toHaveLength(2); // pool unchanged by promote
  });

  it('promote keeps the promoted take IN the pool (archive semantics)', () => {
    let t = landRecording(trackWith(), takeAt(0));
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    const out = promoteTake(t, t.takes[0].id)!;
    expect(out.takes.map((k) => k.id)).toEqual(t.takes.map((k) => k.id));
  });

  it('returns null for unknown ids and for the already-active take', () => {
    const t = landRecording(trackWith(), takeAt(0));
    expect(promoteTake(t, 'nope')).toBeNull();
    expect(promoteTake(t, t.takes[0].id)).toBeNull(); // no-op guard
  });

  it('promote works after the live clip was timeline-deleted (archive)', () => {
    const k1 = takeAt(0);
    let t = landRecording(trackWith(), k1);
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    // User deletes the live clip from the timeline (pool entry survives).
    t = { ...t, clips: t.clips.filter((c) => c.id !== k2.id) };
    expect(activeTakeOf(t)).toBeNull();
    const out = promoteTake(t, k2.id)!;
    expect(clipIds(out)).toEqual([k2.id]);
  });
});

describe('deleteTake', () => {
  beforeEach(() => __resetSequencesForTests());

  it('deletes an INACTIVE take from the pool, timeline untouched', () => {
    let t = landRecording(trackWith(), takeAt(0));
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    const k1 = t.takes[0];
    const out = deleteTake(t, k1.id)!;
    expect(out.takes).toHaveLength(1);
    expect(clipIds(out)).toEqual([k2.id]); // live audio untouched
    expect(out.takes[0].id).toBe(k2.id);
  });

  it('deleting the ACTIVE take removes both pool entry and timeline clip', () => {
    let t = landRecording(trackWith(), takeAt(0));
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    const out = deleteTake(t, k2.id)!;
    expect(out.takes).toHaveLength(1);
    expect(clipIds(out)).toEqual([]); // nothing live anymore
    expect(activeTakeOf(out)).toBeNull();
  });

  it('returns null for unknown ids', () => {
    const t = landRecording(trackWith(), takeAt(0));
    expect(deleteTake(t, 'nope')).toBeNull();
  });
});

describe('evictTakeByClipId (split path)', () => {
  beforeEach(() => __resetSequencesForTests());

  it('removes the pool entry of the split take, keeps everything else', () => {
    let t = landRecording(trackWith(), takeAt(0));
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    const out = evictTakeByClipId(t, k2.id);
    expect(out.takes).toHaveLength(1);
    expect(clipIds(out)).toEqual([k2.id]); // split halves stay in clips
  });

  it('returns the SAME reference when the id is not pooled (cheap no-op)', () => {
    const t = landRecording(trackWith(), takeAt(0));
    expect(evictTakeByClipId(t, 'unrelated')).toBe(t);
  });
});

describe('reconcileTakes (pool tracks the live clip object)', () => {
  beforeEach(() => __resetSequencesForTests());

  const proj = (tracks: Track[]): Project => ({
    tempo: 120,
    snap: 'beat',
    click: false,
    countIn: false,
    loop: { enabled: false, start: 0, end: 0 },
    masterGain: 1,
    tracks,
  }) as unknown as Project;

  it('is a no-op with identical references when already consistent', () => {
    const t = landRecording(trackWith(), takeAt(0));
    const p = proj([t]);
    expect(reconcileTakes(p)).toBe(p);
  });

  it('syncs the pool entry to a REPLACED active clip (trim/gain edits)', () => {
    const k1 = takeAt(0);
    const t = landRecording(trackWith(), k1);
    const edited: Track = { ...t, clips: [{ ...t.clips[0], gain: 0.5 }] };
    const out = reconcileTakes(proj([edited]));
    const trackOut = out.tracks[0];
    expect(trackOut.takes[0]).toBe(trackOut.clips[0]); // same object, post-edit
    expect(trackOut.takes[0].gain).toBe(0.5);
  });

  it('re-promote after edits restores the EDITED audio (no silent loss)', () => {
    const k1 = takeAt(0);
    let t = landRecording(trackWith(), k1);
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    // User trims + gains the live take; reconcile runs inside mutateProject.
    const live = t.clips[0];
    const edited = { ...live, gain: 0.25, trimStart: 128 };
    t = reconcileTakes(proj([{ ...t, clips: [edited] }])).tracks[0];
    // Switch to T1 and back to T2 — the pool entry IS the edited clip.
    t = promoteTake(t, t.takes[0].id)!;
    expect(clipIds(t)).toEqual([t.takes[0].id]);
    t = promoteTake(t, edited.id)!;
    expect(t.clips[0]).toBe(edited);
    expect(t.clips[0].gain).toBe(0.25);
  });

  it('leaves a pool entry alone when its clip moved to ANOTHER track', () => {
    const k1 = takeAt(0);
    const a = landRecording(trackWith(), k1);
    const b = trackWith();
    const movedProj = reconcileTakes(
      proj([{ ...a, clips: [] }, { ...b, clips: [a.clips[0]] }]),
    );
    // Track A keeps its archived pool entry; track B gained a plain clip.
    expect(movedProj.tracks[0].takes).toHaveLength(1);
    expect(movedProj.tracks[0].clips).toHaveLength(0);
    expect(movedProj.tracks[1].takes).toHaveLength(0);
  });
});

describe('invariants + audio truth', () => {
  beforeEach(() => __resetSequencesForTests());

  it('at most one pooled clip sits in clips across arbitrary op sequences', () => {
    let t = trackWith(mkClip('import-1', 500_000, 1000, 'import'));
    const rng = (n: number) => Math.floor(Math.random() * n);
    for (let step = 0; step < 200; step++) {
      const roll = rng(4);
      if (roll === 0) {
        t = landRecording(t, takeAt(rng(3) * 20_000));
      } else if (roll === 1 && t.takes.length > 0) {
        t = promoteTake(t, t.takes[rng(t.takes.length)].id) ?? t;
      } else if (roll === 2 && t.takes.length > 1) {
        t = deleteTake(t, t.takes[rng(t.takes.length)].id) ?? t;
      } else if (t.clips.length > 0) {
        const live = t.clips[rng(t.clips.length)];
        t = evictTakeByClipId({ ...t, clips: [{ ...live, gain: 0.9 }] }, live.id);
      }
      const liveIds = new Set(clipIds(t));
      const pooledInClips = t.takes.filter((k) => liveIds.has(k.id));
      expect(pooledInClips.length).toBeLessThanOrEqual(1);
    }
  });

  it('inactive takes never reach the engine: engineClipsOf sees clips only', () => {
    let t = landRecording(trackWith(), takeAt(0));
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    const engineClips = engineClipsOf(t);
    expect(engineClips).toHaveLength(1); // only the ACTIVE take feeds audio
    expect(engineClips[0].start).toBe(k2.start);
  });

  it('takeLaneLabel is positional in the pool', () => {
    let t = landRecording(trackWith(), takeAt(0));
    const k2 = takeAt(100);
    t = landRecording(t, k2);
    expect(takeLaneLabel(t, t.takes[0].id)).toBe('T1');
    expect(takeLaneLabel(t, t.takes[1].id)).toBe('T2');
    expect(takeLaneLabel(t, 'nope')).toBe('T?'); // canary, never a wrong number
  });
});
