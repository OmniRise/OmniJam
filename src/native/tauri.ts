/**
 * Native (Tauri) bridge. EVERY import here runs only inside a Tauri webview:
 * `isNative` gates all call sites, and the @tauri-apps/* packages are
 * dynamic-imported at call time, so the web bundle never fetches them and
 * behaves byte-identically to the pre-shell build.
 *
 * Dialog-picked paths are added to the fs plugin scope automatically at
 * runtime (non-persistent) by the dialog plugin — no broad filesystem scope
 * is granted to arbitrary paths.
 */

/** True when running inside the Tauri (desktop) webview. */
export const isNative: boolean = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** Last path segment, for status lines and recent-file rows. */
export const pathBasename = (p: string): string => {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i === -1 ? p : p.slice(i + 1);
};

// ----- dialogs + disk IO -----

export type PickedText = { path: string; text: string };

/** Open dialog filtered to .omnijam → file text + path (null on cancel). */
export async function readProjectDialog(): Promise<PickedText | null> {
  const [{ open }, fs] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
    import('@tauri-apps/plugin-fs'),
  ]);
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [{ name: 'OmniJam project', extensions: ['omnijam'] }],
  });
  if (typeof picked !== 'string') return null;
  return { path: picked, text: await fs.readTextFile(picked) };
}

/** Save dialog for a .omnijam project (null on cancel). */
export async function saveProjectDialog(suggested: string): Promise<string | null> {
  const { save } = await import('@tauri-apps/plugin-dialog');
  const picked = await save({
    defaultPath: suggested.endsWith('.omnijam') ? suggested : `${suggested}.omnijam`,
    filters: [{ name: 'OmniJam project', extensions: ['omnijam'] }],
  });
  return picked ?? null;
}

/** Save dialog for one rendered export file, filtered to its extension. */
export async function saveExportDialog(suggested: string, ext: string): Promise<string | null> {
  const { save } = await import('@tauri-apps/plugin-dialog');
  const picked = await save({
    defaultPath: suggested,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  return picked ?? null;
}

/** Folder picker for multi-file (stems) exports (null on cancel). */
export async function pickExportDir(): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const picked = await open({ directory: true, multiple: false, title: 'Export stems to folder' });
  return typeof picked === 'string' ? picked : null;
}

export async function readTextFile(path: string): Promise<string> {
  const fs = await import('@tauri-apps/plugin-fs');
  return fs.readTextFile(path);
}

export async function writeText(path: string, text: string): Promise<void> {
  const fs = await import('@tauri-apps/plugin-fs');
  await fs.writeTextFile(path, text);
}

export async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
  const fs = await import('@tauri-apps/plugin-fs');
  await fs.writeFile(path, bytes);
}

// ----- recent projects (native only; lives in the webview profile) -----

export type RecentProject = { path: string; ts: number };

const RECENTS_KEY = 'omnijam-native-recents';
const RECENTS_MAX = 8;

/** Persisted recent .omnijam file paths, newest first ([] in web builds). */
export function loadRecents(): RecentProject[] {
  if (!isNative) return [];
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list.filter(
      (r): r is RecentProject =>
        typeof r === 'object' && r !== null && typeof (r as RecentProject).path === 'string',
    );
  } catch {
    return [];
  }
}

/** Add/refresh a path at the top of the recents list, return the new list. */
export function pushRecent(path: string): RecentProject[] {
  const list = [{ path, ts: Date.now() }, ...loadRecents().filter((r) => r.path !== path)].slice(0, RECENTS_MAX);
  try {
    localStorage.setItem(RECENTS_KEY, JSON.stringify(list));
  } catch {
    // Best-effort: quota refusal only loses the recents list.
  }
  return list;
}

// ----- export-to-disk (native) -----

export type ExportedFileLike = { name: string; bytes: Uint8Array };

/**
 * Write rendered export files natively. One file → save dialog filtered by
 * its extension; several (stems) → one folder pick, then every file written
 * into it. Returns the file/folder written, or null when the user cancelled.
 */
export async function writeExportFilesNative(files: ExportedFileLike[]): Promise<string | null> {
  if (files.length === 0) return null;
  if (files.length === 1) {
    const f = files[0];
    const dot = f.name.lastIndexOf('.');
    const ext = dot > -1 && dot < f.name.length - 1 ? f.name.slice(dot + 1).toLowerCase() : 'wav';
    const target = await saveExportDialog(f.name, ext);
    if (!target) return null;
    await writeBytes(target, f.bytes);
    return target;
  }
  const { join } = await import('@tauri-apps/api/path');
  const dir = await pickExportDir();
  if (!dir) return null;
  for (const f of files) await writeBytes(await join(dir, f.name), f.bytes);
  return dir;
}

// ----- updater + lifecycle -----

export type NativeUpdate = { version: string };

/** Release check against the endpoint in tauri.conf.json (null = current). */
export async function checkForUpdate(): Promise<NativeUpdate | null> {
  if (!isNative) return null;
  const { check } = await import('@tauri-apps/plugin-updater');
  try {
    const update = await check();
    return update ? { version: update.version } : null;
  } catch {
    return null; // offline or no published release yet — quiet by design
  }
}

/** Download + install the pending update, then relaunch the app. */
export async function installUpdateAndRelaunch(): Promise<void> {
  const { check } = await import('@tauri-apps/plugin-updater');
  const { relaunch } = await import('@tauri-apps/plugin-process');
  const pending = await check();
  if (!pending) return;
  await pending.downloadAndInstall();
  await relaunch();
}

/** The .omnijam path (file association / CLI) of THIS launch, if any. */
export async function getLaunchProjectPath(): Promise<string | null> {
  if (!isNative) return null;
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<string | null>('launch_project_path');
}

/** Subscribe to project-open requests forwarded from a second app instance. */
export async function onOpenPathEvent(cb: (path: string) => void): Promise<() => void> {
  if (!isNative) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const unlisten = await listen<string>('oj://open-path', (e) => cb(e.payload));
  return unlisten;
}

/**
 * Close-confirm guard. THE single choke point for every close trigger —
 * topbar X, OS titlebar X, Alt-F4, taskbar close, WM_CLOSE all funnel into
 * the window's CloseRequested event, so one listener covers them all.
 *
 * Lifecycle (P0 hardening after the v0.2.0 "unkillable window" regression):
 * 1. Clean project → return WITHOUT preventDefault: the default close
 *    proceeds immediately, no dialog, no plugin in the loop.
 * 2. Dirty project → preventDefault, then the caller's in-page confirm
 *    (Save / Discard / Cancel — see Studio). Every branch TERMINATES:
 *    'save'|'discard' → destroy; 'cancel' → explicit stay; timeout or a
 *    thrown/rejected confirm → destroy ANYWAY. An unkillable app is worse
 *    than a lost dialog (v0.2.0 swallowed closes forever when the native
 *    ask() never settled: preventDefault + a hanging promise = the handler
 *    died unhandled on every further close attempt).
 * 3. Re-entrant close requests while terminating → preventDefault + return,
 *    so destroy() is dispatched exactly once.
 */
export type CloseChoice = 'save' | 'discard' | 'cancel';

/** Structural types so the handler is unit-testable without Tauri. */
export interface CloseEventLike {
  preventDefault(): void;
}
export interface CloseWinLike {
  destroy(): Promise<void>;
  close(): Promise<void>;
}
export interface CloseGuardOpts {
  watchdogMs?: number;
  onGuardEvent?: (why: string) => void;
}

/**
 * The CloseRequested handler (pure logic, no Tauri imports — unit-tested in
 * tests/native-close-guard.test.ts). See installCloseGuard for the contract.
 */
export function closeRequestedHandler(
  win: CloseWinLike,
  isDirty: () => boolean,
  confirmDirty: () => Promise<CloseChoice>,
  opts?: CloseGuardOpts,
): (event: CloseEventLike) => Promise<void> {
  const watchdogMs = opts?.watchdogMs ?? 15_000;
  let terminating = false;
  let confirming = false;
  return async (event) => {
    if (terminating) {
      event.preventDefault(); // destroy already dispatched — nothing to decide
      opts?.onGuardEvent?.('close ignored: already terminating');
      return;
    }
    if (!isDirty()) return; // clean: default close, no dialog
    event.preventDefault();
    if (confirming) {
      // The confirm dialog owns the decision — extra X presses (Alt-F4 spam)
      // must not stack second dialogs on top of it.
      opts?.onGuardEvent?.('close ignored: confirm already open');
      return;
    }
    confirming = true;
    opts?.onGuardEvent?.('close held: dirty project');
    let choice: CloseChoice | 'timeout';
    try {
      choice = await Promise.race([
        confirmDirty(),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), watchdogMs)),
      ]);
    } catch (e) {
      opts?.onGuardEvent?.(`confirm failed (${String(e)}) — closing anyway`);
      choice = 'timeout'; // a dead confirm path must never trap the user
    }
    confirming = false;
    if (choice === 'cancel') return; // explicit stay — window remains open
    terminating = true;
    opts?.onGuardEvent?.(
      choice === 'timeout' ? 'watchdog fired — closing anyway' : `close confirmed (${choice})`,
    );
    try {
      await win.destroy(); // skips onCloseRequested: no re-entry, no guard loop
    } catch (e) {
      opts?.onGuardEvent?.(`destroy failed (${String(e)}) — falling back to close`);
      try {
        await win.close();
      } catch {
        opts?.onGuardEvent?.('close fallback also failed — window left to the OS');
      }
    }
  };
}

export async function installCloseGuard(
  isDirty: () => boolean,
  confirmDirty: () => Promise<CloseChoice>,
  opts?: CloseGuardOpts,
): Promise<void> {
  if (!isNative) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const win = getCurrentWindow();
  await win.onCloseRequested(closeRequestedHandler(win, isDirty, confirmDirty, opts));
}
