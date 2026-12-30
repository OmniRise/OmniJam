/**
 * Undo/redo history engine: push/undo/redo, 50-entry cap, future-clears-on-
 * push, and pcm reference sharing.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  canRedo,
  canUndo,
  clearHistory,
  futureLength,
  pastLength,
  pushHistory,
  redo,
  undo,
} from '../src/state/history.js';
import { makeInitialProject, makeTrack, type Project } from '../src/state/project.js';

const snap = (masterGain: number): Project => {
  const p = makeInitialProject();
  p.masterGain = masterGain;
  // ----- timeline grid -----: boot is ZERO-track now (empty-state canvas);
  // this fixture carries one track so deep-copy/leak assertions can mutate it.
  p.tracks = [makeTrack('t')];
  return p;
};

describe('history engine', () => {
  it('starts empty', () => {
    clearHistory();
    expect(canUndo()).toBe(false);
    expect(canRedo()).toBe(false);
    expect(pastLength()).toBe(0);
    expect(futureLength()).toBe(0);
    expect(undo(makeInitialProject())).toBeNull();
    expect(redo(makeInitialProject())).toBeNull();
  });

  it('push/undo returns the previous snapshot', () => {
    clearHistory();
    const a = snap(1);
    const b = snap(0.5);
    pushHistory(a);
    pushHistory(b);
    expect(canUndo()).toBe(true);
    const restored = undo(snap(0.25));
    expect(restored).not.toBeNull();
    expect(restored?.masterGain).toBe(0.5);
    expect(canRedo()).toBe(true);
    const redone = redo(snap(0.25));
    expect(redone?.masterGain).toBe(0.25);
    expect(canRedo()).toBe(false);
  });

  it('push clears the future stack', () => {
    clearHistory();
    pushHistory(snap(1));
    pushHistory(snap(0.9));
    undo(snap(0.8));
    expect(canRedo()).toBe(true);
    pushHistory(snap(0.7));
    expect(canRedo()).toBe(false);
    expect(futureLength()).toBe(0);
    expect(canUndo()).toBe(true);
  });

  it('caps history at exactly 50 entries (newest kept)', () => {
    clearHistory();
    for (let i = 1; i <= 60; i++) pushHistory(snap(i));
    expect(pastLength()).toBe(50);
    // Newest 50 kept: the oldest 10 (gains 1..10) are gone. Undo through all
    // of them and the oldest surviving snapshot must be gain 11.
    let last: Project | null = null;
    while (canUndo()) last = undo(snap(61)) ?? last;
    expect(last?.masterGain).toBe(11);
    expect(pastLength()).toBe(0);
    expect(canUndo()).toBe(false);
  });

  it('shares clip pcm by reference across snapshots (copy-on-write)', () => {
    clearHistory();
    const pcm = new Float32Array([0.1, 0.2, 0.3]);
    const versioned = (name: string): Project => {
      const p = makeInitialProject();
      p.tracks = [makeTrack('t')];
      p.tracks[0].clips = [{ id: 'c1', name, start: 0, pcm, gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 }];
      return p;
    };
    const v1 = versioned('one');
    pushHistory(v1); // record state BEFORE the edit
    const v2 = versioned('two'); // same pcm array, new metadata
    const restored = undo(v2);
    expect(restored).not.toBeNull();
    expect(restored?.tracks[0].clips[0].name).toBe('one');
    // Snapshot holds the SAME array object — no buffer copy was made.
    expect(restored?.tracks[0].clips[0].pcm).toBe(pcm);
    // And redo returns to the post-edit version, still sharing pcm.
    const redone = redo(v2);
    expect(redone?.tracks[0].clips[0].name).toBe('two');
    expect(redone?.tracks[0].clips[0].pcm).toBe(pcm);
  });

  it('deep-copies the plain-data tree (edits to a snapshot do not leak)', () => {
    clearHistory();
    const v1 = snap(1);
    pushHistory(v1);
    const restored = undo(snap(2))!;
    expect(restored.masterGain).toBe(1);
    restored.masterGain = 99;
    restored.tracks[0].gain = 42;
    expect(v1.masterGain).toBe(1);
    expect(v1.tracks[0].gain).not.toBe(42);
  });

  it('undo/redo round-trips interleaved edits', () => {
    clearHistory();
    let cur = makeInitialProject();
    for (const g of [0.9, 0.8, 0.7]) {
      pushHistory(cur);
      cur = snap(g);
    }
    cur = undo(cur)!;
    expect(cur.masterGain).toBe(0.8);
    cur = undo(cur)!;
    expect(cur.masterGain).toBe(0.9);
    cur = redo(cur)!;
    expect(cur.masterGain).toBe(0.8);
    cur = redo(cur)!;
    expect(cur.masterGain).toBe(0.7);
    expect(canRedo()).toBe(false);
  });

  it('coalesces rapid repeats of the same actionKey into ONE step', () => {
    clearHistory();
    // A slider drag: many pushes with the same key within the window.
    pushHistory(snap(1.0), 'track-gain');
    pushHistory(snap(0.9), 'track-gain');
    pushHistory(snap(0.8), 'track-gain');
    pushHistory(snap(0.7), 'track-gain');
    expect(pastLength()).toBe(1);
    // Undo returns to BEFORE the whole drag, not to an intermediate value.
    const restored = undo(snap(0.7));
    expect(restored?.masterGain).toBe(1.0);
    expect(pastLength()).toBe(0);
    expect(canRedo()).toBe(true);
  });

  it('distinct action keys never coalesce (each is its own step)', () => {
    clearHistory();
    pushHistory(snap(1.0), 'track-gain');
    pushHistory(snap(0.9), 'track-pan');
    pushHistory(snap(0.8), 'tempo');
    expect(pastLength()).toBe(3);
  });

  it('a keyed push after a keyless push (and vice versa) pushes fresh', () => {
    clearHistory();
    pushHistory(snap(1.0)); // no key
    pushHistory(snap(0.9), 'track-gain'); // different (null) last key
    pushHistory(snap(0.8)); // keyless again
    expect(pastLength()).toBe(3);
  });

  it('repeats of the same key OUTSIDE the window push a new step', () => {
    clearHistory();
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      // Window is measured from the PREVIOUS action (sliding): two pushes
      // 100ms apart coalesce; a 700ms gap opens a new step.
      nowSpy.mockReturnValue(1_000_000);
      pushHistory(snap(1.0), 'tempo');
      nowSpy.mockReturnValue(1_000_000 + 100);
      pushHistory(snap(0.9), 'tempo');
      expect(pastLength()).toBe(1);
      nowSpy.mockReturnValue(1_000_000 + 800); // >600ms since the last action
      pushHistory(snap(0.8), 'tempo');
      expect(pastLength()).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('undo/redo break an open coalescing run', () => {
    clearHistory();
    pushHistory(snap(1.0), 'track-gain');
    pushHistory(snap(0.9), 'track-gain'); // coalesced, still ONE step
    expect(pastLength()).toBe(1);
    undo(snap(0.9)); // breaks the run, past empty again
    pushHistory(snap(0.8), 'track-gain'); // must NOT coalesce against nothing
    expect(pastLength()).toBe(1);
    expect(canRedo()).toBe(false); // push cleared the future
    // redo() must break the run too: after undo+redo, a same-key push
    // lands as a NEW step instead of silently merging into the restored one.
    pushHistory(snap(1.5), 'tempo');
    pushHistory(snap(1.6), 'tempo'); // coalesced with the above
    expect(pastLength()).toBe(2);
    undo(snap(1.6));
    redo(snap(1.6));
    expect(pastLength()).toBe(2);
    pushHistory(snap(1.7), 'tempo');
    expect(pastLength()).toBe(3); // fresh step, run was broken by redo
  });
});
