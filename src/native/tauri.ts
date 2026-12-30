/**
 * Native (Tauri) bridge. EVERY import here runs only inside a Tauri webview:
 * `isNative` gates all call sites, and the @tauri-apps/* packages are
 * dynamic-imported at call time, so the web bundle never fetches them and
 * behaves byte-identically to the pre-shell build.
 *
 * Project disk IO does NOT go through the fs plugin: its runtime scope only
 * holds paths picked during the CURRENT session and dies with the process,
 * so recent files opened after a restart failed its scope check (v0.2.1's
 * lying "missing or unreadable"). Project IO runs through the app's own
 * Rust commands (src-tauri/src/project_fs.rs) instead — any user-granted
 * path, atomic writes, and the REAL OS error surfaced on failure.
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
  const { open } = await import('@tauri-apps/plugin-dialog');
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [{ name: 'OmniJam project', extensions: ['omnijam'] }],
  });
  if (typeof picked !== 'string') return null;
  return { path: picked, text: await readProjectPath(picked) };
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

// ----- disk IO through the app's own Rust commands -----

/**
 * Base64 helpers: project payloads are UTF-8 JSON (any Unicode) and export
 * payloads are binary — both cross JSON IPC as base64, byte-exact.
 * (btoa/atob alone corrupt non-Latin1 text; the encoder path goes through
 * UTF-8 bytes first.)
 */
const UTF8 = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};

export const base64ToBytes = (b64: string): Uint8Array =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

export const utf8ToBase64 = (text: string): string => bytesToBase64(UTF8.encode(text));

export const base64ToUtf8 = (b64: string): string => UTF8_DECODER.decode(base64ToBytes(b64));

/** Best human-readable cause from a rejected invoke (Tauri rejects with the
 * command's string error verbatim; other hosts wrap it in an Error). */
export const errText = (e: unknown): string =>
  typeof e === 'string' ? e : e instanceof Error ? e.message : String(e);

async function invokeCommand<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

/**
 * Read a project file through `read_project_bytes` (std::fs in Rust). Works
 * on ANY path the user granted through the OS dialog — including recent
 * files re-opened after a restart, which the fs plugin's runtime scope
 * rejected. Rejects with the REAL cause ("Failed to read '<path>': …
 * (os error 2)") — callers surface it verbatim, never a blanket message.
 * (Named *Path to stay distinct from io/project-file's File-based helpers.)
 */
export async function readProjectPath(path: string): Promise<string> {
  return base64ToUtf8(await invokeCommand<string>('read_project_bytes', { path }));
}

/** Write project text through `write_project_bytes` (atomic in Rust: the
 * previous file survives any failed save). Rejects with the real cause. */
export async function writeProjectPath(path: string, text: string): Promise<void> {
  await invokeCommand('write_project_bytes', { path, bytesB64: utf8ToBase64(text) });
}

/** Write rendered export bytes (WAV/FLAC/…) through the same command —
 * export destinations live outside the fs plugin's runtime scope too. */
export async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
  await invokeCommand('write_project_bytes', { path, bytesB64: bytesToBase64(bytes) });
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

/** Heartbeat for the Rust-side close watchdog: "the JS guard is alive and
 * owns this held close". Best-effort — a failed ping must never become an
 * unhandled rejection. */
export async function closeGuardBeat(): Promise<void> {
  if (!isNative) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('close_guard_ping');
  } catch {
    // watchdog ping is advisory only
  }
}

/** Last rung of the close ladder: exit through the Rust shell, bypassing
 * the event loop and the window layer (std::process::exit(0) Rust-side). */
export async function forceExitApp(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('force_exit');
}

/**
 * Close-confirm guard. THE single choke point for every close trigger —
 * topbar X, OS titlebar X, Alt-F4, taskbar close, WM_CLOSE all funnel into
 * the window's CloseRequested event, so one listener covers them all.
 *
 * Lifecycle (hardened twice: v0.2.0 "unkillable window" and the v0.2.1
 * stuck-flag regression the founder hit on Windows):
 * 1. Clean project → return WITHOUT preventDefault: the default close
 *    proceeds immediately, no dialog, no plugin in the loop.
 * 2. Dirty project → preventDefault, then the caller's in-page confirm
 *    (Save / Discard / Cancel — see Studio). The 15s watchdog + a thrown or
 *    rejected confirm both fall through to termination.
 * 3. Termination is an ESCALATION LADDER, every rung time-boxed:
 *    destroy → destroy retry → close (re-entry passes through, see below)
 *    → 1.5s grace → Rust force_exit. A destroy() that hangs or rejects can
 *    NEVER wedge the guard again: while the ladder runs, a further close is
 *    let through UNPREVENTED (user retry = real close attempt, not a
 *    swallow), and once the ladder gives up the Rust-side watchdog — fed by
 *    closeGuardBeat pings — exits the process on guard silence.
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
  /** Per-attempt deadline for every destroy/close rung (default 3s). */
  destroyTimeoutMs?: number;
  onGuardEvent?: (why: string) => void;
  /** Hands the extend fn to the host once the guard is armed: calling it
   * re-arms the watchdog deadline. Studio calls it while a save is in
   * flight, so a slow native save dialog or a slow disk write never races
   * destroy() into a half-written .omnijam (the old file is already
   * truncated by then). Extend never resurrects a FIRED watchdog. */
  registerExtend?: (extend: () => void) => void;
  /** Guard-alive ping (tests inject a spy). Default: close_guard_ping IPC. */
  beat?: () => void;
  /** Last rung (tests inject a spy). Default: the Rust force_exit command. */
  forceExit?: () => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Resolve 'timeout' if `p` neither resolves nor rejects within `ms`. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return Promise.race([p, sleep(ms).then(() => 'timeout' as const)]);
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
  const destroyTimeoutMs = opts?.destroyTimeoutMs ?? 3_000;
  const beat = opts?.beat ?? closeGuardBeat;
  const forceExit = opts?.forceExit ?? forceExitApp;
  let confirming = false;
  let terminating = false;
  // Latches after the FIRST failed/hung destroy: from that moment a close
  // request is never swallowed again — it passes through unprevented (the
  // user's retry, or the ladder's own close rung, hitting the real default
  // close). Reset only by a successful destroy.
  let destroyFailed = false;
  // Watchdog state: one live timer while the confirm decision is pending.
  // `fired` latches — extends re-arm the deadline, never undo a close that
  // already started (every branch must terminate).
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fireTimeout: (() => void) | null = null;
  let fired = false;
  const arm = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      fired = true;
      fireTimeout?.();
    }, watchdogMs);
  };
  const extend = (): void => {
    if (fired || fireTimeout === null) return; // not waiting, or already closing
    arm();
    opts?.onGuardEvent?.('watchdog re-armed — save still in flight');
  };
  opts?.registerExtend?.(extend);

  /** The escalation ladder. Every rung is time-boxed; the rungs after the
   * destroy retries cannot be swallowed by this guard (destroyFailed makes
   * re-entries pass through, and the final force_exit bypasses the window
   * layer entirely). Never throws. */
  const terminate = async (): Promise<void> => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await withTimeout(win.destroy(), destroyTimeoutMs);
        if (r !== 'timeout') return; // resolved — the window is going away
        opts?.onGuardEvent?.(`destroy timed out (attempt ${attempt}) — escalating`);
      } catch (e) {
        opts?.onGuardEvent?.(`destroy failed (${String(e)}) — escalating`);
      }
      destroyFailed = true;
    }
    // Guarded close: its CloseRequested re-entry passes through unprevented
    // (destroyFailed), so this is not self-swallowing.
    try {
      const r = await withTimeout(win.close(), destroyTimeoutMs);
      if (r !== 'timeout') {
        await sleep(1_500); // still running JS = the close did not take effect
        opts?.onGuardEvent?.('close fallback ineffective — force exit');
      }
    } catch (e) {
      opts?.onGuardEvent?.(`close fallback failed (${String(e)}) — force exit`);
    }
    try {
      await withTimeout(forceExit(), 2_000);
      return; // the process is exiting right now
    } catch {
      opts?.onGuardEvent?.('force_exit failed — kill the app from the task manager');
    }
  };

  return async (event) => {
    if (terminating) {
      if (destroyFailed) {
        // A destroy already failed/hung: this close is the ladder's own
        // close rung or a USER RETRY — let the default close machinery try.
        // Never preventDefault, never swallow (the stuck-flag regression).
        opts?.onGuardEvent?.('close while destroy-failed — default close retried');
        return;
      }
      event.preventDefault(); // destroy in flight and healthy — nothing to decide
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
    // Guard-alive pings for the Rust watchdog: every 2s while this guard
    // owns a held close (confirm + ladder). Stopping the pings is exactly
    // what lets the Rust watchdog fire if this JS ever goes silent.
    const beatTimer = setInterval(() => beat(), 2_000);
    let choice: CloseChoice | 'timeout';
    try {
      choice = await Promise.race([
        confirmDirty(),
        new Promise<'timeout'>((resolve) => {
          fireTimeout = () => resolve('timeout');
          arm();
        }),
      ]);
    } catch (e) {
      opts?.onGuardEvent?.(`confirm failed (${String(e)}) — closing anyway`);
      choice = 'timeout'; // a dead confirm path must never trap the user
    }
    if (timer !== null) clearTimeout(timer); // settled — no stray close later
    timer = null;
    fireTimeout = null;
    confirming = false;
    if (choice === 'cancel') {
      clearInterval(beatTimer); // explicit stay — window remains open
      return;
    }
    terminating = true;
    opts?.onGuardEvent?.(
      choice === 'timeout' ? 'watchdog fired — closing anyway' : `close confirmed (${choice})`,
    );
    void terminate().finally(() => {
      clearInterval(beatTimer); // ladder done — silence now arms the Rust watchdog
    });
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
