/**
 * IndexedDB project storage: dependency-free wrapper around the `omnijam`
 * database (`projects` store). PCM is stored as native Float32Arrays —
 * structured clone handles typed arrays, no base64 anywhere.
 *
 * Slots: a rolling `autosave` slot (written by the debounced autosave in the
 * Studio) plus three reserved manual slots. Every public call degrades to a
 * status-line message through the notifier instead of rejecting, so a blocked
 * or full database can never break boot or a user gesture.
 */

import type { FxParams } from '../engine-bridge/types.js';
import { CLIP_GAIN_MAX, CLIP_GAIN_MIN, sanitizeClipTiming, snapModeFrom, countInBarsFrom, type Clip, type LoopRegion, type Project, type SnapMode } from '../state/project.js';

export const DB_NAME = 'omnijam';
export const STORE_NAME = 'projects';
export const DB_VERSION = 1;

/** Rolling autosave slot (overwritten on every debounced save). */
export const AUTOSAVE_SLOT = 'autosave';
/** Reserved manual slot names (for the follow-up save/restore UI). */
export const MANUAL_SLOTS = ['slot-1', 'slot-2', 'slot-3'] as const;
/** Debounce delay for the rolling autosave. */
export const AUTOSAVE_DEBOUNCE_MS = 5000;

/** Serialized clip: same shape as the app Clip (typed array kept native).
 * `gain` is optional so records written before clip gain still load. */
export interface SerializedClip {
  id: string;
  name: string;
  /** Timeline start position in samples. */
  start: number;
  pcm: Float32Array;
  gain?: number;
  /** Trim window (samples off head/tail); absent on legacy records — untrimmed. */
  trimStart?: number;
  trimEnd?: number;
  /** Per-clip fades in ms (0–5000); absent on legacy records — none. */
  fadeInMs?: number;
  fadeOutMs?: number;
}

/** Serialized track: mix parameters + FX + clips + takes pool.
 * `takes` is optional so records written before comping still load. */
export interface SerializedTrack {
  id: string;
  name: string;
  gain: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  armed: boolean;
  /** ----- record ux 1 ----- self-monitor flag; absent on old slots = OFF. */
  monitor?: boolean;
  fx: FxParams;
  clips: SerializedClip[];
  takes?: SerializedClip[];
}

/** The persisted project record (before the internal `slot` key is added). */
export interface SerializedProject {
  name: string;
  tempo: number;
  /** New slots write a SnapMode; old slots carry a boolean — accepted on read. */
  snap: SnapMode | boolean;
  click: boolean;
  /** Legacy boolean count-in (true = 1 bar); new slots also write
   * countInBars. Readers accept either field. */
  countIn?: boolean;
  /** Count-in length in bars, 0|1|2 (record ux 2); absent on old slots. */
  countInBars?: number;
  loop: LoopRegion;
  masterGain: number;
  tracks: SerializedTrack[];
  createdAt: number;
  updatedAt: number;
}

/** Summary row for slot listings/menus. */
export interface SlotInfo {
  slot: string;
  name: string;
  updatedAt: number;
  clipCount: number;
}

type Notifier = (message: string) => void;

let notifier: Notifier = () => {};
/** Set by initStorage's caller (the Studio routes this to the status line). */
export function setStorageNotifier(fn: Notifier): void {
  notifier = fn;
}

/** Open-failure latch: once the DB proves unreachable, stop retrying and
 * stop spamming the status line on every autosave tick. */
let unusable = false;
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'slot' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked by another tab'));
  });
  return dbPromise;
}

function reqAsPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

/** Run `fn` inside a transaction; resolves with the transaction result.
 * Public-API only: callers wrap this and degrade errors. */
async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await openDb();
  const tx = db.transaction(STORE_NAME, mode);
  return fn(tx.objectStore(STORE_NAME));
}

/** Probe the database once at boot. Resolves false (with a status-line
 * notification) when IndexedDB is unavailable; never rejects or throws. */
export async function initStorage(): Promise<boolean> {
  if (unusable) return false;
  try {
    const db = await openDb();
    db.onclose = () => {
      unusable = true;
      dbPromise = null;
      notifier('Autosave unavailable — database closed');
    };
    return true;
  } catch (e: unknown) {
    unusable = true;
    dbPromise = null;
    notifier(`Autosave unavailable — IndexedDB blocked (${String(e)})`);
    return false;
  }
}

/** Serialize an app project into the persisted shape (pure, testable). */
export function serializeProject(p: Project, name = 'Untitled'): SerializedProject {
  const now = Date.now();
  const serializeClip = (c: Clip): SerializedClip => ({
    id: c.id,
    name: c.name,
    start: c.start,
    pcm: c.pcm,
    gain: c.gain,
    trimStart: c.trimStart,
    trimEnd: c.trimEnd,
    fadeInMs: c.fadeInMs,
    fadeOutMs: c.fadeOutMs,
  });
  return {
    name,
    tempo: p.tempo,
    snap: p.snap,
    click: p.click,
    // record ux 2: both fields — legacy boolean + bar count (see project-file).
    countIn: p.countInBars > 0,
    countInBars: p.countInBars,
    loop: { ...p.loop },
    masterGain: p.masterGain,
    tracks: p.tracks.map((t) => ({
      id: t.id,
      name: t.name,
      gain: t.gain,
      pan: t.pan,
      mute: t.mute,
      solo: t.solo,
      armed: t.armed,
      // ----- record ux 1 ----- self-monitor flag (additive, default OFF).
      monitor: t.monitor === true,
      fx: { ...t.fx },
      clips: t.clips.map(serializeClip),
      takes: t.takes.map(serializeClip),
    })),
    createdAt: now,
    updatedAt: now,
  };
}

/** Save (upsert) a project into `slot`. Keeps the original createdAt when
 * the slot already exists. Resolves false instead of rejecting on failure. */
export async function saveProject(slot: string, project: Project, name?: string): Promise<boolean> {
  if (unusable) return false;
  const record = { slot, ...serializeProject(project, name) };
  try {
    await withStore('readwrite', async (store) => {
      const existing = await reqAsPromise(store.get(slot));
      if (existing && typeof existing.createdAt === 'number') record.createdAt = existing.createdAt;
      record.updatedAt = Date.now();
      await reqAsPromise(store.put(record));
    });
    return true;
  } catch (e: unknown) {
    notifier(`Autosave failed — storage write rejected (${String(e)})`);
    return false;
  }
}

/** Load a serialized project. Missing slot → null (normal, silent);
 * real failures → notified + null. */
export async function loadProject(slot: string): Promise<SerializedProject | null> {
  if (unusable) return null;
  try {
    const rec = await withStore('readonly', (store) => reqAsPromise(store.get(slot)));
    return rec ?? null; // IDB get() yields undefined for absent keys
  } catch (e: unknown) {
    notifier(`Storage read failed (${String(e)})`);
    return null;
  }
}

/** List all stored slots, newest first. */
export async function listSlots(): Promise<SlotInfo[]> {
  if (unusable) return [];
  try {
    return await withStore('readonly', async (store) => {
      const records = await reqAsPromise(store.getAll());
      return records
        .map((r) => ({
          slot: r.slot as string,
          name: (r.name as string) ?? 'Untitled',
          updatedAt: (r.updatedAt as number) ?? 0,
          clipCount: Array.isArray(r.tracks)
            ? (r.tracks as SerializedTrack[]).reduce(
                (n, t) =>
                  n +
                  (Array.isArray(t.clips) ? t.clips.length : 0) +
                  (Array.isArray(t.takes) ? t.takes.length : 0),
                0,
              )
            : 0,
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    });
  } catch (e: unknown) {
    notifier(`Storage list failed (${String(e)})`);
    return [];
  }
}

/** Delete a slot. Deleting an absent slot still resolves true. */
export async function deleteSlot(slot: string): Promise<boolean> {
  if (unusable) return false;
  try {
    await withStore('readwrite', (store) => reqAsPromise(store.delete(slot)));
    return true;
  } catch (e: unknown) {
    notifier(`Storage delete failed (${String(e)})`);
    return false;
  }
}

/**
 * Restore a project from `slot` back into the live app shape. Fills any
 * fields a malformed/legacy record may miss with boot defaults. Exposed for
 * the follow-up save/restore UI; missing slot or malformed record → null.
 */
export async function restoreProject(slot: string): Promise<Project | null> {
  const rec = await loadProject(slot);
  if (!rec || !Array.isArray(rec.tracks)) return null;
  return {
    tempo: clampNum(rec.tempo, 120, 20, 300),
    // Boolean (legacy slots) → mode migration: true→'beat', false→'off'.
    snap: snapModeFrom(rec.snap),
    click: typeof rec.click === 'boolean' ? rec.click : false,
    // record ux 2: bar count wins; legacy boolean (true = 1 bar) migrates
    // through the same ONE migration point as .omnijam files.
    countInBars: countInBarsFrom(rec.countInBars ?? rec.countIn),
    loop: {
      enabled: rec.loop?.enabled === true,
      start: clampNum(rec.loop?.start, 0, 0, Number.MAX_SAFE_INTEGER),
      end: clampNum(rec.loop?.end, 0, 0, Number.MAX_SAFE_INTEGER),
    },
    masterGain: clampNum(rec.masterGain, 1, 0, 4),
    tracks: rec.tracks
      .filter((t) => t && typeof t === 'object' && Array.isArray(t.clips))
      .map((t) => {
        const restoreClip = (c: SerializedClip): Clip => ({
          id: typeof c.id === 'string' ? c.id : `clip-restored-${Math.random().toString(36).slice(2, 8)}`,
          name: typeof c.name === 'string' ? c.name : 'Clip',
          start: clampNum(c.start, 0, 0, Number.MAX_SAFE_INTEGER),
          pcm: c.pcm,
          gain: clampNum(c.gain, 1, CLIP_GAIN_MIN, CLIP_GAIN_MAX),
          // Trim clamps into the stored PCM (min window); fades clamp to 0–5000 ms.
          ...sanitizeClipTiming(c, c.pcm.length),
        });
        return {
          id: typeof t.id === 'string' ? t.id : `track-restored-${Math.random().toString(36).slice(2, 8)}`,
          name: typeof t.name === 'string' ? t.name : 'Track',
          gain: clampNum(t.gain, 1, 0, 4),
          pan: clampNum(t.pan, 0, -1, 1),
          mute: t.mute === true,
          solo: t.solo === true,
          armed: t.armed === true,
          // ----- record ux 1 ----- additive: legacy records read as OFF.
          monitor: t.monitor === true,
          fx: { ...t.fx },
          clips: t.clips.filter((c) => c && typeof c === 'object' && c.pcm instanceof Float32Array).map(restoreClip),
          // Takes pool: additive — legacy records have none. Entries missing
          // their PCM are dropped (a take without audio cannot play or export).
          takes: (Array.isArray(t.takes) ? t.takes : [])
            .filter((c) => c && typeof c === 'object' && c.pcm instanceof Float32Array)
            .map(restoreClip),
        };
      }),
  };
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** Test-only: reset the module-level connection/latch state. */
export function __resetStorageForTests(): void {
  unusable = false;
  dbPromise = null;
  setStorageNotifier(() => {});
}
