/**
 * Native-only updater affordance for the topbar: a quiet chip that appears
 * when a new version is published on GitHub Releases. Click = download +
 * install + relaunch. Never rendered in web builds (isNative gate).
 * confirmBeforeInstall: Studio's dirty-project gate — an update restarts the
 * app, so unsaved changes must be confirmed away first (P0 lifecycle).
 */
import { useEffect, useState, type ReactElement } from 'react';
import { checkForUpdate, installUpdateAndRelaunch, isNative, type NativeUpdate } from './tauri.js';

export function UpdaterChip(props: { confirmBeforeInstall?: () => Promise<boolean> }): ReactElement | null {
  const [update, setUpdate] = useState<NativeUpdate | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!isNative) return;
    // Delayed boot check — quiet, never races first paint or audio boot.
    const t = setTimeout(() => {
      void checkForUpdate().then(setUpdate);
    }, 3000);
    return () => clearTimeout(t);
  }, []);
  if (!isNative || !update) return null;
  return (
    <button
      className="oj-btn oj-update-chip"
      disabled={busy}
      title={`OmniJam ${update.version} is available — installs, then relaunches`}
      onClick={() => {
        void (async (): Promise<void> => {
          try {
            if (props.confirmBeforeInstall && !(await props.confirmBeforeInstall())) return;
            setBusy(true);
            await installUpdateAndRelaunch();
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      {busy ? 'Updating…' : 'Update available — Restart to update'}
    </button>
  );
}
