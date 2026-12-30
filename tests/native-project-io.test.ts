/**
 * Project disk IO through the app's OWN Rust commands (wave D open-bug fix).
 * The fs plugin's runtime scope only held dialog picks from the CURRENT
 * session — recent files after a restart failed its scope check and the UI
 * reported a lying "missing or unreadable". These tests mock the two Rust
 * commands (`read_project_bytes` / `write_project_bytes`) with the same
 * contract (base64 payload, Rust-style io error strings) and prove:
 * - byte/UTF-8 exact roundtrips on paths with spaces + non-ASCII chars,
 * - the REAL OS error propagates verbatim (never a blanket message),
 * - the open dialog + export writes route through the commands,
 * - recents persist and re-open with no scope (the restart scenario).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory fake of src-tauri/src/project_fs.rs: same command names, same
// base64 payload, same Rust-style error strings.
const store = new Map<string, Uint8Array>();
const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

const b64encode = (bytes: Uint8Array): string => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const b64decode = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    invokeCalls.push({ cmd, args });
    if (cmd === 'write_project_bytes') {
      const { path, bytesB64 } = args as { path: string; bytesB64: string };
      store.set(path, b64decode(bytesB64)); // atomic write lands in the fake disk
      return null;
    }
    if (cmd === 'read_project_bytes') {
      const { path } = args as { path: string };
      const hit = store.get(path);
      if (!hit) throw `Failed to read '${path}': No such file or directory (os error 2)`;
      return b64encode(hit);
    }
    throw `unmocked command: ${cmd}`;
  }),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(async () => 'C:\\Users\\manak\\Documents\\my jam æøå.omnijam'),
  save: vi.fn(async () => null),
}));

// Recents persist in the webview profile's localStorage; window carries
// __TAURI_INTERNALS__ so the module sees a native context (restart scenario).
const ls = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => ls.get(k) ?? null,
  setItem: (k: string, v: string) => void ls.set(k, v),
  removeItem: (k: string) => void ls.delete(k),
});
vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

const {
  readProjectDialog,
  readProjectPath,
  writeProjectPath,
  writeBytes,
  bytesToBase64,
  base64ToBytes,
  utf8ToBase64,
  base64ToUtf8,
  errText,
  pushRecent,
  loadRecents,
} = await import('../src/native/tauri.js');

beforeEach(() => {
  store.clear();
  invokeCalls.length = 0;
});

describe('base64 bridge helpers', () => {
  it('are UTF-8 exact for any project payload', () => {
    const text = 'sorting æøå 漢字 🎛️ {"tempo":120}';
    expect(base64ToUtf8(utf8ToBase64(text))).toBe(text);
  });

  it('are byte-exact for binary payloads', () => {
    const bytes = Uint8Array.from({ length: 512 }, (_, i) => (i * 7 + 13) % 256);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });
});

describe('project roundtrip via the Rust commands', () => {
  it('write → read is exact on a path with spaces + non-ASCII chars', async () => {
    const path = 'C:\\Users\\m\\My Jam Dir 3\\sorting æøå 漢字 session.omnijam';
    const text = '{"tempo":120,"name":"jam"}';
    await writeProjectPath(path, text);
    expect(store.has(path)).toBe(true); // landed in the (fake) disk
    expect(await readProjectPath(path)).toBe(text);
  });

  it('routes through read_project_bytes / write_project_bytes', async () => {
    await writeProjectPath('C:\\x.omnijam', '{}');
    await readProjectPath('C:\\x.omnijam');
    expect(invokeCalls.map((c) => c.cmd)).toEqual(['write_project_bytes', 'read_project_bytes']);
    const write = invokeCalls[0].args as { path: string; bytesB64: string };
    expect(write.path).toBe('C:\\x.omnijam');
    expect(base64ToUtf8(write.bytesB64)).toBe('{}');
  });

  it('a missing file rejects with the REAL os error, never the old lie', async () => {
    let msg = '';
    try {
      await readProjectPath('D:\\gone\\nope.omnijam');
    } catch (e) {
      msg = errText(e);
    }
    expect(msg).toContain('Failed to read');
    expect(msg).toContain('D:\\gone\\nope.omnijam');
    expect(msg).toContain('os error 2');
    expect(msg).not.toContain('missing or unreadable');
  });

  it('errText keeps string rejections verbatim and unwraps Errors', () => {
    expect(errText('plain cause')).toBe('plain cause');
    expect(errText(new Error('wrapped'))).toBe('wrapped');
    expect(errText(42)).toBe('42');
  });
});

describe('dialog + export routing', () => {
  it('the open dialog reads the picked file through the command', async () => {
    const picked = 'C:\\Users\\manak\\Documents\\my jam æøå.omnijam';
    const text = '{"v":1}';
    await writeProjectPath(picked, text); // the save that created it
    invokeCalls.length = 0;
    const res = await readProjectDialog();
    expect(res).toEqual({ path: picked, text });
    expect(invokeCalls.map((c) => c.cmd)).toEqual(['read_project_bytes']);
  });

  it('export bytes route through write_project_bytes byte-exactly', async () => {
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
    const path = 'C:\\out\\mix 1.wav';
    await writeBytes(path, bytes);
    expect(store.get(path)).toEqual(bytes);
  });
});

describe('recents across a restart', () => {
  it('persists the path and re-reads it with NO dialog and NO scope', async () => {
    const path = 'C:\\Users\\m\\Documents\\omnijam-2026-12-30.omnijam';
    const text = '{"saved":"yesterday"}';
    await writeProjectPath(path, text);
    pushRecent(path); // pre-restart: the save pushed the recents entry
    expect(loadRecents().map((r) => r.path)).toContain(path);
    // Post-restart: no dialog, no fs scope — the command just reads the path.
    invokeCalls.length = 0;
    expect(await readProjectPath(path)).toBe(text);
    expect(invokeCalls.map((c) => c.cmd)).toEqual(['read_project_bytes']);
  });
});
