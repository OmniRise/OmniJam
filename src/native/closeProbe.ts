/**
 * Close-lifecycle probe (probe-only; inert without OJ_CLOSE_PROBE on the
 * shell). Drives the REAL close path end-to-end inside the desktop webview
 * — the same trigger the topbar X, OS titlebar X, Alt-F4 and taskbar close
 * all funnel into (window.close() → CloseRequested → the installCloseGuard
 * handler) — and proves the founder's v0.2.0 repro is FIXED:
 *
 *   OJ_CLOSE_PROBE=discard  dirty project → X → in-page dialog → Discard →
 *                           process exits (code 0). THE founder repro.
 *   OJ_CLOSE_PROBE=reentry  dirty → X → X again (second request swallowed
 *                           by the confirming flag) → Discard → exit.
 *   OJ_CLOSE_PROBE=clean    clean project → X → immediate close, no dialog.
 *
 * JS-synthesized DOM events work headless (only OS-level XTest input is
 * dead under xvfb), so this runs under xvfb-run. Every step narrates
 * through `audio_probe_log` (stdout — the webview console is invisible
 * headless); the process EXIT is the final assertion. The probe runner
 * fails the run on any "STILL-ALIVE" / "FAILED" marker or a timeout kill.
 *
 * Not a public API; never runs on the web (rides bootPerfHarness's config
 * invoke, which is probe-only itself).
 */

export type CloseProbeMode = 'discard' | 'clean' | 'reentry';

/** Studio arms the probe with the real dirty-setter (ref + topbar dot). */
let markDirtyFn: (() => void) | null = null;

export function armCloseProbe(markDirty: () => void): void {
  markDirtyFn = markDirty;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Narrate one step into the captured stdout (fails soft: probe must run).
 * Argument order matches every call site: the invoke fn FIRST. */
async function log(invoke?: (cmd: string, args: never) => Promise<unknown>, msg?: string): Promise<void> {
  try {
    await invoke?.('audio_probe_log', { payload: msg } as never);
  } catch {
    // probe env off / shell gone — keep driving, the runner judges by exit
  }
}

/** Count open in-page close-confirm dialogs. */
export function closeConfirmCount(doc: Document = document): number {
  return doc.querySelectorAll('.oj-close-confirm').length;
}

/**
 * Run the probe sequence for `mode`. Resolves only if the window did NOT
 * close (a working app closes the process mid-run — anything after the
 * final click is logged as STILL-ALIVE for the runner to fail on).
 */
export async function runCloseProbe(mode: string): Promise<void> {
  if (mode !== 'discard' && mode !== 'clean' && mode !== 'reentry') return;
  const { invoke } = await import('@tauri-apps/api/core');
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const win = getCurrentWindow();

  await sleep(4_000); // boot settle: audio host up, Studio guard installed
  await log(invoke, `close-probe mode=${mode} guard should be installed`);

  if (mode !== 'clean') {
    markDirtyFn?.();
    await sleep(200);
    await log(invoke, `close-probe dirty-marked=${String(markDirtyFn !== null)}`);
  }

  // THE close trigger (identical to every OS close path).
  await win.close();
  await log(invoke, 'close-probe close-requested');

  if (mode === 'clean') {
    // Guard must NOT open a dialog; the window should close immediately.
    await sleep(2_500);
    const n = closeConfirmCount();
    if (n > 0) {
      await log(invoke, `close-probe FAILED clean-close opened a dialog (${n})`);
      return;
    }
    await log(invoke, 'close-probe STILL-ALIVE after clean close');
    return;
  }

  // Dirty: the in-page confirm must appear (preventDefault held the close).
  const t0 = Date.now();
  let dialogs = 0;
  while (Date.now() - t0 < 8_000) {
    dialogs = closeConfirmCount();
    if (dialogs > 0) break;
    await sleep(100);
  }
  if (dialogs === 0) {
    await log(invoke, 'close-probe FAILED dialog-never-opened');
    return;
  }
  await log(invoke, 'close-probe dialog-open (close held, not swallowed)');

  if (mode === 'reentry') {
    await win.close(); // second X while the confirm owns the decision
    await sleep(400);
    await log(invoke, `close-probe reentry dialogs=${String(closeConfirmCount())} (must stay 1)`);
  }

  const discard = document.querySelector<HTMLButtonElement>('[data-oj-confirm="discard"]');
  if (!discard) {
    await log(invoke, 'close-probe FAILED discard-button-missing');
    return;
  }
  await log(invoke, 'close-probe discard-clicked — every branch must terminate');
  discard.click();

  await sleep(3_000);
  await log(invoke, 'close-probe STILL-ALIVE after discard');
}
