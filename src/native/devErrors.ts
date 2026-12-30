/**
 * Dev-mode error surface (desktop shell): webview console errors and
 * unhandled promise rejections get a loud, structured console.error so
 * they are visible in devtools during development — the desktop analog of
 * what a browser tab shows by default. Production builds stay untouched
 * (import.meta.env.DEV gate) so the shipped app logs nothing extra.
 */

export type RemovableWindow = {
  addEventListener(type: string, fn: (e: never) => void): void;
  removeEventListener(type: string, fn: (e: never) => void): void;
};

/** Install in DEV only; returns the uninstaller. No-op outside dev. */
export function installDevErrorSurface(win: RemovableWindow, dev: boolean): () => void {
  if (!dev) return () => {};
  const onError = (e: { message?: unknown; error?: unknown; filename?: unknown; lineno?: unknown }): void => {
    const where = typeof e.filename === 'string' ? ` (${e.filename}:${String(e.lineno ?? '?')})` : '';
    console.error(`[omnijam] uncaught error${where}:`, e.error ?? e.message);
  };
  const onRejection = (e: { reason?: unknown }): void => {
    console.error('[omnijam] unhandled promise rejection:', e.reason);
  };
  win.addEventListener('error', onError as never);
  win.addEventListener('unhandledrejection', onRejection as never);
  return () => {
    win.removeEventListener('error', onError as never);
    win.removeEventListener('unhandledrejection', onRejection as never);
  };
}
