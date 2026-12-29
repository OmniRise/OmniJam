/**
 * Undo/redo snapshot engine: separate past/future stacks of whole-project
 * snapshots with a 50-entry cap, plus action-key coalescing: rapid repeats
 * of the same actionKey within 600ms replace the last snapshot instead of
 * pushing a new one, so a slider drag collapses into ONE undo step.
 * Clip PCM buffers (Float32Array) are shared
 * by reference between snapshots (copy-on-write) — only the plain-data
 * project tree is copied, so a snapshot costs a few hundred bytes instead of
 * the full audio payload.
 *
 * ============================================================================
 * PCM SAFETY AUDIT (verified 2026-12-29, all of src/)
 * ============================================================================
 * Sharing `pcm` by reference is only sound if no code path ever mutates an
 * existing clip's buffer in place. Verified: pcm mutation happens ONLY in
 * import/record/split paths, and every one of them creates a NEW Float32Array:
 *
 *  - Import   src/pages/Studio.tsx decodeFile → downmix (src/io/import.ts:32):
 *             always returns a fresh array (`new Float32Array` or
 *             `getChannelData(0).slice()` — the `.slice()` matters: it copies,
 *             so the AudioBuffer's own memory is not aliased).
 *  - Record   src/pages/Studio.tsx stopRec → `pcm.slice(cut)` on the recorder
 *             mono mixdown, which is itself a fresh `new Float32Array(total)`
 *             assembled in src/audio/playback.ts stopRecording (:361).
 *             The landed clip is shared between `clips` and the track's
 *             takes pool (state/project.ts landRecording) — both hold the
 *             SAME fresh array by reference; nothing mutates it in place.
 *  - Split    src/state/project.ts splitClipAt: both halves are `{...clip}`
 *             spreads that KEEP the SAME pcm array by reference (trim
 *             windows carve the halves) — source untouched, nothing copied,
 *             nothing written in place.
 *  - Takes    src/state/project.ts deleteTake drops the pool entry's
 *             REFERENCE (undo restores it from the snapshot); promoteTake /
 *             reconcileTakes only re-point references. landRecording shares
 *             the fresh recorded array between `clips` and the pool. No
 *             takes path writes pcm in place.
 *  - Grep for in-place writes against clip pcm (`pcm[i] =`, `.fill(`,
 *    `copyWithin`, `.set(`) across src/**: ZERO hits.
 *  - Read-only consumers (safe): timeline drawing via computePeaks,
 *    export via the worker's clip list (structured clone copies every
 *    buffer), engine upload via setTrackClips/add_track_clip (the wasm
 *    boundary copies; engine only reads, and the JS-side array stays
 *    owned by the clip).
 *
 * EXCEPTIONS / CAVEATS found (none break sharing, but keep them in mind):
 *  - In-place pcm writes ARE allowed going forward ONLY by creating a new
 *    Float32Array and replacing the clip's `pcm` reference (the established
 *    pattern). Editing that mutates a shared buffer in place would corrupt
 *    every history snapshot silently.
 *  - Playback scratch buffers (src/audio/playback.ts outBlock/pending* and
 *    per-chunk Float32Arrays) are engine-owned, never clip pcm.
 * ============================================================================
 */

import type { Clip, Project, Track } from './project.js';

/** Maximum snapshots retained. `past` is capped; `future` can only hold
 * entries popped off `past`, so past + future never exceeds this. */
const MAX_HISTORY = 50;

/** Rapid repeats of the same action key within this window replace the
 * last snapshot instead of pushing a new one (slider drags = one step). */
export const COALESCE_WINDOW_MS = 600;

/** Coalescing state: the last pushed action's key and wall-clock time. */
let lastActionKey: string | null = null;
let lastActionAt = 0;

/** Newest-last snapshot stack (each entry = project state BEFORE the next
 * mutation). Oldest is index 0. */
let past: Project[] = [];

/** Undone snapshots, newest-first (most recently undone is index 0). */
let future: Project[] = [];

/**
 * Clone a project for the history stacks: deep-copies the plain-data tree
 * (tracks, fx params, clips, takes pool, loop region) but SHARES every
 * clip's `pcm` Float32Array by reference. A raw `structuredClone(project)`
 * would copy the audio buffers too — do not replace this with one.
 * Safe per the PCM SAFETY AUDIT above.
 */
const cloneProject = (p: Project): Project => ({
  ...p,
  loop: { ...p.loop },
  tracks: p.tracks.map((t: Track) => ({
    ...t,
    fx: { ...t.fx },
    clips: t.clips.map((c: Clip) => ({ ...c, pcm: c.pcm })),
    takes: t.takes.map((c: Clip) => ({ ...c, pcm: c.pcm })),
  })),
});

/**
 * Record a snapshot of `project` as a new undo step. Clears the redo stack
 * (any new action invalidates the future). Drops the oldest snapshot once
 * the 50-entry cap is exceeded.
 *
 * With an `actionKey`, a rapid repeat of the SAME key within
 * COALESCE_WINDOW_MS (measured from the previous action) does NOT push:
 * the top of `past` already holds the snapshot from BEFORE the whole
 * rapid run, so undo still lands on the pre-drag state. Undo/redo/clear
 * break any open run.
 */
export function pushHistory(project: Project, actionKey?: string): void {
  const now = Date.now();
  const coalesce =
    actionKey !== undefined &&
    lastActionKey === actionKey &&
    now - lastActionAt < COALESCE_WINDOW_MS &&
    past.length > 0;
  if (!coalesce) {
    past.push(cloneProject(project));
    if (past.length > MAX_HISTORY) past.splice(0, past.length - MAX_HISTORY);
  }
  future = [];
  lastActionKey = actionKey ?? null;
  lastActionAt = now;
}

/**
 * Restore the previous state. The current `project` is pushed onto the redo
 * stack first; returns the restored snapshot (pcm shared by reference), or
 * null when there is nothing to undo.
 */
export function undo(project: Project): Project | null {
  const prev = past.pop();
  if (!prev) return null;
  lastActionKey = null; // a post-undo action must open a fresh history step
  future.unshift(cloneProject(project));
  return prev;
}

/**
 * Re-apply the most recently undone state. The current `project` returns to
 * the past stack; returns the restored snapshot, or null when there is
 * nothing to redo.
 */
export function redo(project: Project): Project | null {
  const next = future.shift();
  if (!next) return null;
  lastActionKey = null; // a post-redo action must open a fresh history step
  past.push(cloneProject(project));
  return next;
}

/** True when undo() has a snapshot to restore. */
export const canUndo = (): boolean => past.length > 0;

/** True when redo() has a snapshot to restore. */
export const canRedo = (): boolean => future.length > 0;

/** Number of undo steps available (for the debug hook / UI badges). */
export const pastLength = (): number => past.length;

/** Number of redo steps available. */
export const futureLength = (): number => future.length;

/** Drop all history (new project, save/load boundaries). */
export function clearHistory(): void {
  past = [];
  future = [];
  lastActionKey = null;
  lastActionAt = 0;
}
