/**
 * Unit tests for the IndexedDB storage wrapper (src/io/storage.ts).
 * Runs against a minimal in-memory fake IndexedDB (jsdom has none): enough
 * surface for open/upgrade/transaction/get/put/getAll/delete, with injectable
 * failures for the degradation paths.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOSAVE_SLOT,
  STORE_NAME,
  __resetStorageForTests,
  deleteSlot,
  initStorage,
  listSlots,
  loadProject,
  restoreProject,
  saveProject,
  setStorageNotifier,
  serializeProject,
} from '../src/io/storage.js';
import { makeInitialProject, makeTrack, type Project } from '../src/state/project.js';

/* ---------------------------------------------------------------- fake IDB */

type FailMode = 'none' | 'open' | 'write' | 'read';
let failMode: FailMode = 'none';

interface FakeRecord {
  slot: string;
  // Records are unstructured IDB values; the wrapper validates at read time.
  [key: string]: unknown;
}

let currentRows: Map<string, FakeRecord> | null = null;

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: ((ev: { target: FakeRequest<T> }) => void) | null = null;
  onerror: ((ev: { target: FakeRequest<T> }) => void) | null = null;
  onupgradeneeded: ((ev: { target: FakeRequest<T> }) => void) | null = null;
  onblocked: ((ev: { target: FakeRequest<T> }) => void) | null = null;

  constructor(run: () => T) {
    queueMicrotask(() => {
      try {
        this.result = run();
      } catch (e) {
        this.error = e as Error;
        this.onerror?.({ target: this });
        return;
      }
      this.onsuccess?.({ target: this });
    });
  }
}

class FakeObjectStore {
  constructor(private readonly rows: Map<string, FakeRecord>) {}

  get(key: string): FakeRequest<FakeRecord | undefined> {
    return new FakeRequest(() => {
      if (failMode === 'read') throw new Error('read failed');
      return this.rows.get(key);
    });
  }

  getAll(): FakeRequest<FakeRecord[]> {
    return new FakeRequest(() => {
      if (failMode === 'read') throw new Error('read failed');
      return Array.from(this.rows.values());
    });
  }

  put(value: FakeRecord): FakeRequest<string> {
    return new FakeRequest(() => {
      if (failMode === 'write') throw new Error('quota exceeded');
      this.rows.set(value.slot, value);
      return value.slot;
    });
  }

  delete(key: string): FakeRequest<undefined> {
    return new FakeRequest(() => {
      this.rows.delete(key);
      return undefined;
    });
  }
}

class FakeDB {
  readonly objectStoreNames = { contains: (n: string): boolean => n === STORE_NAME };
  private readonly rows = new Map<string, FakeRecord>();
  onclose: (() => void) | null = null;

  constructor() {
    currentRows = this.rows;
  }

  createObjectStore(name: string, opts: { keyPath: string }): void {
    if (name !== STORE_NAME || opts.keyPath !== 'slot') throw new Error('unexpected store config');
  }

  transaction(name: string, mode: IDBTransactionMode): { objectStore: () => FakeObjectStore } {
    if (name !== STORE_NAME) throw new Error(`unexpected store ${name}`);
    void mode; // the wrapper awaits per-request promises, not tx completion
    return { objectStore: () => new FakeObjectStore(this.rows) };
  }
}

function installFakeIdb(): void {
  (globalThis as { indexedDB?: unknown }).indexedDB = {
    open: (name: string, version: number): FakeRequest<FakeDB> => {
      if (name !== 'omnijam' || version !== 1) throw new Error('unexpected db name/version');
      const req = new FakeRequest<FakeDB>(() => {
        if (failMode === 'open') throw new Error('private mode');
        return new FakeDB();
      });
      // Upgrade fires before success, like a real first open (only on success).
      queueMicrotask(() => {
        if (!req.error) req.onupgradeneeded?.({ target: req });
      });
      return req;
    },
  };
}

/* ----------------------------------------------------------------- helpers */

function projectWithClips(): Project {
  const base = makeInitialProject();
  const pcm = new Float32Array([0, 0.25, -0.5, 1, -1, 0.125]);
  const track: typeof base.tracks[0] = {
    ...makeTrack('Guitar'),
    armed: true,
    clips: [{ id: 'clip-x', name: 'take-1.wav', start: 4800, pcm, gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 }],
  };
  return { ...base, tempo: 96, masterGain: 0.8, tracks: [track, { ...base.tracks[1]! }] };
}

/* ------------------------------------------------------------------ tests */

beforeEach(() => {
  __resetStorageForTests();
  failMode = 'none';
  installFakeIdb();
  setStorageNotifier(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

describe('saveProject / loadProject', () => {
  it('round-trips a project with native Float32Array PCM (no base64)', async () => {
    const src = projectWithClips();
    await expect(saveProject(AUTOSAVE_SLOT, src)).resolves.toBe(true);

    const loaded = await loadProject(AUTOSAVE_SLOT);
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe('Untitled');
    expect(loaded!.tempo).toBe(96);
    expect(loaded!.masterGain).toBe(0.8);
    expect(loaded!.snap).toBe(true);
    expect(loaded!.countIn).toBe(true);
    expect(loaded!.loop).toEqual({ enabled: false, start: 0, end: 0 });

    const track = loaded!.tracks[0]!;
    expect(track.name).toBe('Guitar');
    expect(track.armed).toBe(true);
    expect(track.gain).toBe(1);
    expect(track.solo).toBe(false);
    const clip = track.clips[0]!;
    expect(clip.id).toBe('clip-x');
    expect(clip.name).toBe('take-1.wav');
    expect(clip.start).toBe(4800);
    expect(clip.pcm).toBeInstanceOf(Float32Array);
    expect(Array.from(clip.pcm)).toEqual([0, 0.25, -0.5, 1, -1, 0.125]);
  });

  it('keeps createdAt and bumps updatedAt on overwrite', async () => {
    const src = projectWithClips();
    await saveProject(AUTOSAVE_SLOT, src);
    const first = await loadProject(AUTOSAVE_SLOT);

    await new Promise((r) => setTimeout(r, 5));
    await saveProject(AUTOSAVE_SLOT, { ...src, tempo: 140 }, 'Autosave');
    const second = await loadProject(AUTOSAVE_SLOT);

    expect(second!.createdAt).toBe(first!.createdAt);
    expect(second!.updatedAt).toBeGreaterThan(first!.updatedAt);
    expect(second!.tempo).toBe(140);
  });

  it('stores a custom slot name', async () => {
    await expect(saveProject('slot-2', projectWithClips(), 'My song')).resolves.toBe(true);
    const loaded = await loadProject('slot-2');
    expect(loaded!.name).toBe('My song');
  });
});

describe('listSlots / deleteSlot', () => {
  it('lists slots newest-first with clip counts', async () => {
    await saveProject('slot-1', makeInitialProject(), 'Empty');
    const withClips = projectWithClips();
    await new Promise((r) => setTimeout(r, 3)); // distinct updatedAt
    await saveProject('slot-2', withClips, 'Full');
    const slots = await listSlots();
    expect(slots).toHaveLength(2);
    const full = slots.find((s) => s.slot === 'slot-2')!;
    expect(full.name).toBe('Full');
    expect(full.clipCount).toBe(1);
    // Newest first: slot-2 written later.
    expect(slots[0]!.slot).toBe('slot-2');
  });

  it('deletes a slot; loading afterwards yields null', async () => {
    await saveProject(AUTOSAVE_SLOT, projectWithClips());
    await expect(deleteSlot(AUTOSAVE_SLOT)).resolves.toBe(true);
    expect(await loadProject(AUTOSAVE_SLOT)).toBeNull();
    expect(await listSlots()).toHaveLength(0);
  });

  it('deleting an absent slot still resolves true', async () => {
    await expect(deleteSlot('slot-3')).resolves.toBe(true);
  });

  it('loadProject on a missing slot resolves null silently', async () => {
    const spy = vi.fn();
    setStorageNotifier(spy);
    expect(await loadProject(AUTOSAVE_SLOT)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('restoreProject', () => {
  it('rebuilds the live Project shape with valid clips', async () => {
    await saveProject(AUTOSAVE_SLOT, projectWithClips(), 'Take back');
    const project = await restoreProject(AUTOSAVE_SLOT);
    expect(project).not.toBeNull();
    expect(project!.tempo).toBe(96);
    expect(project!.tracks).toHaveLength(2);
    expect(project!.tracks[0]!.clips[0]!.pcm).toBeInstanceOf(Float32Array);
    expect(project!.tracks[0]!.clips[0]!.pcm.length).toBe(6);
    expect(project!.tracks[0]!.clips[0]!.gain).toBe(1);
  });

  it('preserves and clamps per-clip gain through save → restore', async () => {
    const withGain = projectWithClips();
    withGain.tracks[0].clips[0].gain = 1.75;
    await saveProject(AUTOSAVE_SLOT, withGain);
    const restored = await restoreProject(AUTOSAVE_SLOT);
    expect(restored!.tracks[0]!.clips[0]!.gain).toBe(1.75);
    // A legacy record written before clip gain reads as unity.
    const rec = currentRows!.get(AUTOSAVE_SLOT) as unknown as { tracks: Array<{ clips: Array<{ gain?: number }> }> };
    delete rec.tracks[0]!.clips[0]!.gain;
    const legacy = await restoreProject(AUTOSAVE_SLOT);
    expect(legacy!.tracks[0]!.clips[0]!.gain).toBe(1);
  });

  it('fills defaults for malformed records and drops bad clips', async () => {
    await saveProject(AUTOSAVE_SLOT, projectWithClips());
    // Corrupt the stored record directly in the fake store.
    const rec = currentRows!.get(AUTOSAVE_SLOT) as unknown as {
      click?: boolean;
      loop?: unknown;
      masterGain?: number;
      tracks: Array<{ clips: unknown[] }>;
    };
    delete rec.click;
    delete rec.loop;
    rec.masterGain = Number.NaN;
    rec.tracks[0]!.clips.push({ id: 'clip-bad', name: 'bad', start: 0, pcm: 'not-pcm' });

    const project = await restoreProject(AUTOSAVE_SLOT);
    expect(project!.click).toBe(false);
    expect(project!.loop).toEqual({ enabled: false, start: 0, end: 0 });
    expect(project!.masterGain).toBe(1);
    // The non-Float32Array clip is dropped, the real one survives.
    expect(project!.tracks[0]!.clips).toHaveLength(1);
    expect(project!.tracks[0]!.clips[0]!.id).toBe('clip-x');
  });

  it('returns null for an absent slot', async () => {
    expect(await restoreProject('slot-1')).toBeNull();
  });
});

describe('serializeProject (pure)', () => {
  it('clones nested fx/loop state and keeps clip references', () => {
    const src = projectWithClips();
    const ser = serializeProject(src, 'Named');
    expect(ser.name).toBe('Named');
    expect(ser.loop).not.toBe(src.loop);
    expect(ser.tracks[0]!.clips[0]!.pcm).toBe(src.tracks[0]!.clips[0]!.pcm);
    expect(typeof ser.createdAt).toBe('number');
    expect(ser.updatedAt).toBeGreaterThanOrEqual(ser.createdAt);
  });
});

describe('degradation', () => {
  it('open failure: initStorage false + one notification, no throw', async () => {
    failMode = 'open';
    const spy = vi.fn();
    setStorageNotifier(spy);
    await expect(initStorage()).resolves.toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toContain('Autosave unavailable');
  });

  it('after open failure, storage ops fail soft forever without re-notifying', async () => {
    failMode = 'open';
    const spy = vi.fn();
    setStorageNotifier(spy);
    await initStorage();
    failMode = 'none';
    spy.mockClear();

    await expect(saveProject(AUTOSAVE_SLOT, projectWithClips())).resolves.toBe(false);
    await expect(loadProject(AUTOSAVE_SLOT)).resolves.toBeNull();
    expect(await listSlots()).toHaveLength(0);
    await expect(deleteSlot(AUTOSAVE_SLOT)).resolves.toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('put failure (quota): saveProject false + notification, existing data intact', async () => {
    await initStorage();
    await saveProject('slot-1', makeInitialProject(), 'Keep');
    failMode = 'write';
    const spy = vi.fn();
    setStorageNotifier(spy);
    await expect(saveProject('slot-2', projectWithClips())).resolves.toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    failMode = 'none';
    const kept = await loadProject('slot-1');
    expect(kept!.name).toBe('Keep');
  });

  it('getAll failure degrades listSlots to []', async () => {
    await initStorage();
    failMode = 'read';
    expect(await listSlots()).toHaveLength(0);
  });
});
