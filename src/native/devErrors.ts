/**
 * Dev-mode error surface (desktop shell): webview console errors and
 * unhandled promise rejections get a loud, structured console.error so
 * they are visible in devtools during development — the desktop analog of
 * what a browser tab shows by default. Production builds stay untouched
 * (import.meta.env.DEV gate) so the shipped app logs nothing extra.
 */

/** Payload shapes the surface cares about (structurally satisfied by the
 * real DOM ErrorEvent/PromiseRejectionEvent and by the test's fake). */
export type DevErrorEvent = { message?: unknown; error?: unknown; filename?: unknown; lineno?: unknown };
export type DevRejectionEvent = { reason?: unknown };

/** Minimal subscribe/unsubscribe surface — real `window` satisfies it. */
export interface RemovableWindow {
  addEventListener(type: 'error', fn: (e: DevErrorEvent) => void): void;
  addEventListener(type: 'unhandledrejection', fn: (e: DevRejectionEvent) => void): void;
  removeEventListener(type: 'error', fn: (e: DevErrorEvent) => void): void;
  removeEventListener(type: 'unhandledrejection', fn: (e: DevRejectionEvent) => void): void;
}

/** Install in DEV only; returns the uninstaller. No-op outside dev. */
export function installDevErrorSurface(win: RemovableWindow, dev: boolean): () => void {
  if (!dev) return () => {};
  const onError = (e: DevErrorEvent): void => {
    const where = typeof e.filename === 'string' ? ` (${e.filename}:${String(e.lineno ?? '?')})` : '';
    console.error(`[omnijam] uncaught error${where}:`, e.error ?? e.message);
  };
  const onRejection = (e: DevRejectionEvent): void => {
    console.error('[omnijam] unhandled promise rejection:', e.reason);
  };
  win.addEventListener('error', onError);
  win.addEventListener('unhandledrejection', onRejection);
  return () => {
    win.removeEventListener('error', onError);
    win.removeEventListener('unhandledrejection', onRejection);
  };
}
