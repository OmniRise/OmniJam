/**
 * Native-only updater affordance for the topbar: a quiet chip that appears
 * when a new version is published on GitHub Releases. Click = download +
 * install + relaunch. Never rendered in web builds (isNative gate).
 */
import { useEffect, useState, type ReactElement } from 'react';
import { checkForUpdate, installUpdateAndRelaunch, isNative, type NativeUpdate } from './tauri.js';

export function UpdaterChip(): ReactElement | null {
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
        setBusy(true);
        void installUpdateAndRelaunch().finally(() => setBusy(false));
      }}
    >
      {busy ? 'Updating…' : 'Update available — Restart to update'}
    </button>
  );
}
