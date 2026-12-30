/**
 * Native-only updater affordance for the topbar: a quiet chip that appears
 * when a new version is published on GitHub Releases. Click = download +
 * install + relaunch. Never rendered in web builds (isNative gate).
 * confirmBeforeInstall: Studio's dirty-project gate — an update restarts the
 * app, so unsaved changes must be confirmed away first (P0 lifecycle).
 *
 * Failure honesty (P0 sweep): on Windows `downloadAndInstall` hands off to
 * the NSIS installer and the process EXITS inside that call — a rejected
 * promise here means download/signature/AV-lock failure on the CURRENT
 * install path. The chip must say so, visibly, and stay retryable: silent
 * failure would look like a dead button.
 */
import { useEffect, useState, type ReactElement } from 'react';
import { checkForUpdate, installUpdateAndRelaunch, isNative, type NativeUpdate } from './tauri.js';

/** Label + tooltip for the three chip states (pure — unit-tested). */
export function chipLabel(state: { busy: boolean; error: string | null; version?: string }): {
  text: string;
  title: string;
} {
  if (state.error) {
    return { text: 'Update failed — click to retry', title: `Update failed: ${state.error} — click to try again` };
  }
  if (state.busy) return { text: 'Updating…', title: 'Downloading and installing the update' };
  return {
    text: 'Update available — Restart to update',
    title: `OmniJam ${state.version ?? ''} is available — installs, then relaunches`,
  };
}

export function UpdaterChip(props: { confirmBeforeInstall?: () => Promise<boolean> }): ReactElement | null {
  const [update, setUpdate] = useState<NativeUpdate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!isNative) return;
    // Delayed boot check — quiet, never races first paint or audio boot.
    // Failures stay quiet HERE (offline is the normal case for a background
    // check); install-time failures surface on the chip (see onClick).
    const t = setTimeout(() => {
      void checkForUpdate().then(setUpdate);
    }, 3000);
    return () => clearTimeout(t);
  }, []);
  if (!isNative || !update) return null;
  const { text, title } = chipLabel({ busy, error, version: update.version });
  return (
    <button
      className={error ? 'oj-btn oj-update-chip oj-update-chip-error' : 'oj-btn oj-update-chip'}
      disabled={busy}
      title={title}
      onClick={() => {
        void (async (): Promise<void> => {
          try {
            if (props.confirmBeforeInstall && !(await props.confirmBeforeInstall())) return;
            setError(null);
            setBusy(true);
            await installUpdateAndRelaunch();
          } catch (e) {
            setError(String(e));
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      {text}
    </button>
  );
}
