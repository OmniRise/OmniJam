/**
 * Autosave hardening (W4b research row 2): the once-latch for autosave
 * write failures, the recovery-gap helpers behind the boot banner, the
 * Discard backend, and the Studio gates that keep storage writes off the
 * recording path. Studio.tsx is asserted on the source per the established
 * source-contract pattern (record-ux.test.ts) — the storage behaviors run
 * against the same minimal fake IndexedDB as storage.test.ts.
 */

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOSAVE_SLOT,
  STORE_NAME,
  __resetStorageForTests,
  deleteSlot,
  formatAutosaveAge,
  listSlots,
  newestManualUpdated,
  saveProject,
  setStorageNotifier,
  type SlotInfo,
} from '../src/io/storage.js';
import { makeInitialProject } from '../src/state/project.js';

/* ---------------------------------------------------------------- fake IDB */

type FailMode = 'none' | 'open' | 'write' | 'read';
let failMode: FailMode = 'none';

interface FakeRecord {
  slot: string;
  [key: string]: unknown;
}

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: ((ev: { target: FakeRequest<T> }) => void) | null = null;
  onerror: ((ev: { target: FakeRequest<T> }) => void) | null = null;
  onupgradeneeded: ((ev: { target: FakeRequest<T> }) => void) | null = null;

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

  createObjectStore(name: string, opts: { keyPath: string }): void {
    if (name !== STORE_NAME || opts.keyPath !== 'slot') throw new Error('unexpected store config');
  }

  transaction(name: string, mode: IDBTransactionMode): { objectStore: () => FakeObjectStore } {
    void mode; // the wrapper awaits per-request promises, not tx completion
    if (name !== STORE_NAME) throw new Error(`unexpected store ${name}`);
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
      queueMicrotask(() => {
        if (!req.error) req.onupgradeneeded?.({ target: req });
      });
      return req;
    },
  };
}

/* ------------------------------------------------------- write-failure latch */

describe('autosave write-failure once-latch', () => {
  beforeEach(() => {
    __resetStorageForTests();
    failMode = 'none';
    installFakeIdb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  });

  it('surfaces a failing autosave ONCE; silent retries; success re-arms the latch', async () => {
    const notes: string[] = [];
    setStorageNotifier((m) => notes.push(m));
    const p = makeInitialProject();

    failMode = 'write';
    await expect(saveProject(AUTOSAVE_SLOT, p, 'Autosave', { once: true })).resolves.toBe(false);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('Autosave failed');

    // Two more 5s-debounce retries while the failure persists: silent.
    await expect(saveProject(AUTOSAVE_SLOT, p, 'Autosave', { once: true })).resolves.toBe(false);
    await expect(saveProject(AUTOSAVE_SLOT, p, 'Autosave', { once: true })).resolves.toBe(false);
    expect(notes).toHaveLength(1);

    // Storage recovers: any successful write clears the latch...
    failMode = 'none';
    await expect(saveProject(AUTOSAVE_SLOT, p, 'Autosave', { once: true })).resolves.toBe(true);

    // ...so the NEXT failure reports again (fresh trouble is never swallowed).
    failMode = 'write';
    await expect(saveProject(AUTOSAVE_SLOT, p, 'Autosave', { once: true })).resolves.toBe(false);
    expect(notes).toHaveLength(2);
  });

  it('manual slot saves always notify — the once flag is autosave-only', async () => {
    const notes: string[] = [];
    setStorageNotifier((m) => notes.push(m));
    failMode = 'write';
    await expect(saveProject('song-a', makeInitialProject(), 'Song A')).resolves.toBe(false);
    await expect(saveProject('song-a', makeInitialProject(), 'Song A')).resolves.toBe(false);
    expect(notes).toHaveLength(2);
  });

  it('a manual success also re-arms the autosave latch', async () => {
    const notes: string[] = [];
    setStorageNotifier((m) => notes.push(m));
    const p = makeInitialProject();

    failMode = 'write';
    await saveProject(AUTOSAVE_SLOT, p, 'Autosave', { once: true });
    expect(notes).toHaveLength(1);

    failMode = 'none';
    await expect(saveProject('song-a', p, 'Song A')).resolves.toBe(true); // manual, clears latch

    failMode = 'write';
    await saveProject(AUTOSAVE_SLOT, p, 'Autosave', { once: true });
    expect(notes).toHaveLength(2);
  });

  it('__resetStorageForTests clears the latch (suite isolation)', async () => {
    const notes: string[] = [];
    setStorageNotifier((m) => notes.push(m));
    failMode = 'write';
    await saveProject(AUTOSAVE_SLOT, makeInitialProject(), 'Autosave', { once: true });
    expect(notes).toHaveLength(1);
    __resetStorageForTests();
    setStorageNotifier((m) => notes.push(m));
    await saveProject(AUTOSAVE_SLOT, makeInitialProject(), 'Autosave', { once: true });
    expect(notes).toHaveLength(2);
  });
});

/* --------------------------------------------------- recovery-gap helpers */

describe('formatAutosaveAge', () => {
  const now = 1_800_000_000_000;
  const at = (msBefore: number): number => now - msBefore;

  it('formats sec → min → h → d, rounding down-friendly', () => {
    expect(formatAutosaveAge(at(0), now)).toBe('0 sec ago');
    expect(formatAutosaveAge(at(45_000), now)).toBe('45 sec ago'); // the debounce window
    expect(formatAutosaveAge(at(59_000), now)).toBe('59 sec ago');
    expect(formatAutosaveAge(at(60_000), now)).toBe('1 min ago');
    expect(formatAutosaveAge(at(125_000), now)).toBe('2 min ago');
    expect(formatAutosaveAge(at(3 * 60_000), now)).toBe('3 min ago'); // the card's example
    expect(formatAutosaveAge(at(90 * 60_000), now)).toBe('2 h ago');
    expect(formatAutosaveAge(at(47 * 3_600_000), now)).toBe('47 h ago');
    expect(formatAutosaveAge(at(48 * 3_600_000), now)).toBe('2 d ago');
  });
});

describe('newestManualUpdated', () => {
  const row = (slot: string, updatedAt: number): SlotInfo => ({ slot, name: slot, updatedAt, clipCount: 2 });

  it('ignores the autosave slot and returns the newest manual updatedAt', () => {
    const rows: SlotInfo[] = [row('autosave', 9000), row('slot-a', 1000), row('slot-b', 3000)];
    expect(newestManualUpdated(rows)).toBe(3000);
  });

  it('returns null when only the autosave exists, or nothing exists', () => {
    expect(newestManualUpdated([row('autosave', 9000)])).toBeNull();
    expect(newestManualUpdated([])).toBeNull();
  });

  it('an autosave newer than the newest manual slot is the recovery gap case', () => {
    const rows: SlotInfo[] = [row('slot-a', 1000), row('autosave', 5000)];
    const newestManual = newestManualUpdated(rows);
    expect(newestManual).toBe(1000);
    expect(5000 > (newestManual ?? -Infinity)).toBe(true); // banner must state the gap
  });
});

/* -------------------------------------------------------- Discard backend */

describe('deleteSlot (the boot banner Discard)', () => {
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

  it('deletes the autosave slot; manual slots survive', async () => {
    const p = makeInitialProject();
    await expect(saveProject(AUTOSAVE_SLOT, p, 'Autosave')).resolves.toBe(true);
    await expect(saveProject('song-a', p, 'Song A')).resolves.toBe(true);
    expect((await listSlots()).map((s) => s.slot)).toContain('autosave');

    await expect(deleteSlot(AUTOSAVE_SLOT)).resolves.toBe(true);

    const left = (await listSlots()).map((s) => s.slot);
    expect(left).not.toContain('autosave');
    expect(left).toContain('song-a');
  });

  it('deleting a missing slot still resolves (idempotent)', async () => {
    await expect(deleteSlot(AUTOSAVE_SLOT)).resolves.toBe(true);
  });
});

/* ------------------------------------------- Studio gates (source contract) */

describe('Studio autosave gates (source contract)', () => {
  const studioSrc = readFileSync(new URL('../src/pages/Studio.tsx', import.meta.url), 'utf8');
  const slotMenuSrc = readFileSync(new URL('../src/pages/SlotMenu.tsx', import.meta.url), 'utf8');

  it('the debounce timer refuses to write mid-recording and defers instead', () => {
    expect(studioSrc).toContain('if (recRef.current) {');
    expect(studioSrc).toContain('autosaveDeferredRef.current = true;');
    expect(studioSrc).toContain('runAutosave();');
  });

  it('the recording edge cancels a pending write; the stop edge flushes one', () => {
    expect(studioSrc).toContain('}, [recording]);');
    expect(studioSrc).toContain('if (autosaveDeferredRef.current) {');
    expect(studioSrc.indexOf('if (recRef.current) {')).toBeGreaterThan(-1);
    // The stop-edge flush must run through the same single write path.
    expect(studioSrc).toContain('const runAutosave = (): void => {');
  });

  it('the autosave write rides the once-latch, manual saves do not', () => {
    expect(studioSrc).toContain("{ once: true }");
  });

  it('beforeunload warns only when dirty state exists (web + native shell)', () => {
    expect(studioSrc).toContain("window.addEventListener('beforeunload', onBeforeUnload)");
    expect(studioSrc).toContain('if (!dirtyRef.current) return;');
    expect(studioSrc).toContain('e.preventDefault();');
    expect(studioSrc).toContain("e.returnValue = '';");
  });

  it('the boot banner states the recovery gap when the autosave is newest', () => {
    expect(studioSrc).toContain('newestManualUpdated(slotRows)');
    expect(studioSrc).toContain('formatAutosaveAge(rec.updatedAt)');
    expect(studioSrc).toContain('— Open or Discard');
    // Stale autosave (user already surpassed it) keeps the plain wording.
    expect(studioSrc).toContain("setStatus('Autosave found — click Open to restore')");
  });

  it('Discard deletes the recovery snapshot through the Open menu', () => {
    expect(studioSrc).toContain('deleteSlot(AUTOSAVE_SLOT)');
    expect(slotMenuSrc).toContain('onDiscardAutosave?: () => void');
    expect(slotMenuSrc).toContain("s.slot === 'autosave' && props.onDiscardAutosave");
    expect(slotMenuSrc).toContain('oj-slot-discard');
    // Manual slots never get a confirm-free delete.
    expect(slotMenuSrc).toContain('Restore\n            </button>');
  });
});
