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
import { CLIP_GAIN_MAX, CLIP_GAIN_MIN, sanitizeClipTiming, snapModeFrom, countInBarsFrom, hearChoiceFrom, instrumentFrom, isMidiTrack, trackKindFrom, monitorFrom, type Clip, type InstrumentName, type LoopRegion, type MidiClip, type Project, type SnapMode } from '../state/project.js';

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
  /** ----- record ux 1 ----- self-monitor flag; absent on old slots = OFF.
   * ----- rec depth ----- (wave 5) LEGACY boolean, always written so pre-W5
   * builds keep reading our slots; `monitorMode` carries the mode and wins. */
  monitor?: boolean;
  /** ----- rec depth ----- (wave 5) 'auto' | 'in' | 'off'; junk reads OFF. */
  monitorMode?: string;
  fx: FxParams;
  clips: SerializedClip[];
  takes?: SerializedClip[];
  /**
   * ----- midi ----- (v0.3-M1) Track content kind + MIDI clips. Additive:
   * absent on old slots — kind reads 'audio' (trackKindFrom tolerates unknown
   * future values), midiClips read none. Structured clone carries the plain
   * event objects with zero conversion.
   */
  kind?: string;
  midiClips?: MidiClip[];
  /** ----- instruments ----- (v0.3-M3a) additive; absent reads as default. */
  instrument?: InstrumentName;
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
  /** ----- hear choice ----- (wave 6) What to hear while a take runs;
   * absent on pre-W6c slots — hearChoiceFrom migrates (default 'click'). */
  hearChoice?: string;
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

// ----- autosave -----
/** Autosave write failures (quota exceeded, private mode) must surface ONCE,
 * not on every 5s retry: the first failed autosave notifies and latches;
 * later failures stay silent while the latch holds. ANY successful write
 * clears the latch, so a recovered database reports a NEW failure again.
 * Manual slot saves never pass the once flag — they always notify. */
let writeFailLatched = false;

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
    // ----- hear choice ----- (wave 6): the record flow's audible choice.
    hearChoice: p.hearChoice,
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
      // ----- rec depth ----- (wave 5) dual-write: legacy boolean + mode.
      monitor: t.monitor !== 'off',
      monitorMode: t.monitor,
      // ----- midi ----- (v0.3-M1): additive kind + midi clips (plain
      // objects — structured clone handles them with zero conversion).
      kind: trackKindFrom(t.kind),
      fx: { ...t.fx },
      clips: t.clips.map(serializeClip),
      takes: t.takes.map(serializeClip),
      ...(isMidiTrack(t) ? { midiClips: (t.midiClips ?? []).map((m) => ({ ...m, events: m.events.map((e) => ({ ...e })) })) } : {}),
      // ----- instruments ----- (v0.3-M3a): additive; structured clone
      // carries the plain string. Written when set only.
      ...(t.instrument !== undefined ? { instrument: t.instrument } : {}),
    })),
    createdAt: now,
    updatedAt: now,
  };
}

/** Save (upsert) a project into `slot`. Keeps the original createdAt when
 * the slot already exists. Resolves false instead of rejecting on failure.
 * `opts.once` (the autosave) reports a failure ONLY when no failure is
 * already latched; a success anywhere resets that latch. */
export async function saveProject(
  slot: string,
  project: Project,
  name?: string,
  opts?: { once?: boolean },
): Promise<boolean> {
  if (unusable) return false;
  const record = { slot, ...serializeProject(project, name) };
  try {
    await withStore('readwrite', async (store) => {
      const existing = await reqAsPromise(store.get(slot));
      if (existing && typeof existing.createdAt === 'number') record.createdAt = existing.createdAt;
      record.updatedAt = Date.now();
      await reqAsPromise(store.put(record));
    });
    writeFailLatched = false;
    return true;
  } catch (e: unknown) {
    // ----- autosave ----- once-latch: repeated 5s autosave failures stay
    // silent after the first notification (the status line keeps showing
    // it; the note re-arms after any successful write).
    if (!(opts?.once === true && writeFailLatched)) {
      notifier(`Autosave failed — storage write rejected (${String(e)})`);
    }
    writeFailLatched = true;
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
    // ----- hear choice ----- (wave 6): ONE migration point; absent/garbage
    // slots read the boot default 'click'.
    hearChoice: hearChoiceFrom(rec.hearChoice),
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
          // ----- rec depth ----- (wave 5) monitorMode wins; legacy
          // boolean migrates through monitorFrom (true → 'auto').
          monitor: monitorFrom(t.monitorMode ?? t.monitor),
          fx: { ...t.fx },
          clips: t.clips.filter((c) => c && typeof c === 'object' && c.pcm instanceof Float32Array).map(restoreClip),
          // Takes pool: additive — legacy records have none. Entries missing
          // their PCM are dropped (a take without audio cannot play or export).
          takes: (Array.isArray(t.takes) ? t.takes : [])
            .filter((c) => c && typeof c === 'object' && c.pcm instanceof Float32Array)
            .map(restoreClip),
          // ----- midi ----- (v0.3-M1): midiClips additive — malformed entries
          // are dropped, valid ones pass with a clamped start. Shape wins over
          // a junk kind field (same law as .omnijam files).
          ...midiRestore(t),
          // ----- instruments ----- (v0.3-M3a): additive; absent/garbage
          // reads as none → the track default. Unknown names never fail.
          ...(instrumentFrom(t.instrument) !== undefined
            ? { instrument: instrumentFrom(t.instrument) }
            : {}),
        };
      }),
  };
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

// ----- midi ----- (v0.3-M1)
/** Restore a track's midi fields from a stored record (hostile-shape
 * tolerant): malformed MIDI clips drop whole, valid ones pass with a clamped
 * start; a junk kind migrates through trackKindFrom. Returns the additive
 * `{ kind?, midiClips? }` fragment — empty when the track is plain audio. */
function midiRestore(t: SerializedTrack): { kind?: 'midi'; midiClips?: MidiClip[] } {
  const raw = Array.isArray(t.midiClips) ? t.midiClips : [];
  const clips: MidiClip[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object' || !Array.isArray(m.events)) continue;
    const events = m.events.filter(
      (e) =>
        e && typeof e === 'object' &&
        (e.kind === 'note_on' || e.kind === 'note_off' || e.kind === 'cc' || e.kind === 'program') &&
        typeof e.tick === 'number' && Number.isFinite(e.tick) &&
        typeof e.channel === 'number' && Number.isFinite(e.channel) &&
        typeof e.byte1 === 'number' && Number.isFinite(e.byte1) &&
        typeof e.byte2 === 'number' && Number.isFinite(e.byte2),
    );
    // A partially corrupt event list drops the whole clip (same law as a
    // take without PCM: never resurrect half of something).
    if (events.length !== m.events.length) continue;
    clips.push({
      id: typeof m.id === 'string' ? m.id : `clip-restored-${Math.random().toString(36).slice(2, 8)}`,
      name: typeof m.name === 'string' ? m.name : 'Clip',
      start: clampNum(m.start, 0, 0, Number.MAX_SAFE_INTEGER),
      events: events.map((e) => ({ ...e })),
    });
  }
  if (clips.length === 0 && trackKindFrom(t.kind) !== 'midi') return {};
  return { kind: 'midi', midiClips: clips };
}

// ----- autosave ----- recovery-gap helpers (pure, unit-tested).
/** Human age for the boot banner: 'Autosave from 3 min ago — Open or
 * Discard'. Rounds down-friendly: <60s in sec, <60min in min, <48h in h,
 * else days. */
export function formatAutosaveAge(updatedAt: number, now: number = Date.now()): string {
  const sec = Math.max(0, Math.round((now - updatedAt) / 1000));
  if (sec < 60) return `${sec} sec ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** updatedAt of the NEWEST explicit slot (autosave excluded), or null when
 * nothing was ever saved to a manual slot. The boot banner compares the
 * autosave against this to decide whether it states a recovery gap. */
export function newestManualUpdated(slots: SlotInfo[]): number | null {
  const newest = slots
    .filter((s) => s.slot !== AUTOSAVE_SLOT)
    .reduce<number | null>((acc, s) => (acc === null || s.updatedAt > acc ? s.updatedAt : acc), null);
  return newest;
}

/** Test-only: reset the module-level connection/latch state. */
export function __resetStorageForTests(): void {
  unusable = false;
  writeFailLatched = false;
  dbPromise = null;
  setStorageNotifier(() => {});
}
