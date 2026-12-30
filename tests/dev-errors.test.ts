/**
 * Dev-mode error surface (src/native/devErrors.ts): DEV-only window error +
 * unhandled-rejection handlers with a clean uninstaller. Fake window — no
 * DOM needed; this is the contract that keeps production untouched.
 */

import { describe, expect, it, vi } from 'vitest';
import { installDevErrorSurface } from '../src/native/devErrors.js';

type Handler = (e: never) => void;

function fakeWindow(): {
  listeners: Map<string, Handler[]>;
  win: {
    addEventListener(type: string, fn: (e: never) => void): void;
    removeEventListener(type: string, fn: (e: never) => void): void;
    dispatch(type: string, e: unknown): void;
  };
} {
  const listeners = new Map<string, Handler[]>();
  const win = {
    addEventListener(type: string, fn: (e: never) => void): void {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: never) => void): void {
      listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn));
    },
    dispatch(type: string, e: unknown): void {
      for (const f of listeners.get(type) ?? []) (f as (ev: unknown) => void)(e);
    },
  };
  return { listeners, win };
}

describe('installDevErrorSurface', () => {
  it('is a no-op outside dev (nothing subscribed, uninstaller inert)', () => {
    const { listeners, win } = fakeWindow();
    const off = installDevErrorSurface(win, false);
    expect(listeners.size).toBe(0);
    expect(() => off()).not.toThrow();
  });

  it('subscribes error + unhandledrejection in dev and logs loudly', () => {
    const { listeners, win } = fakeWindow();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const off = installDevErrorSurface(win, true);
    expect(listeners.get('error')?.length).toBe(1);
    expect(listeners.get('unhandledrejection')?.length).toBe(1);
    win.dispatch('error', { message: 'boom', error: new Error('boom'), filename: 'a.js', lineno: 7 });
    win.dispatch('unhandledrejection', { reason: 'late reject' });
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('uncaught error'), expect.any(Error));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('unhandled promise rejection'), 'late reject');
    off();
    expect(listeners.get('error')?.length).toBe(0);
    expect(listeners.get('unhandledrejection')?.length).toBe(0);
    errSpy.mockRestore();
  });

  it('uninstall removes exactly the installed handlers', () => {
    const { listeners, win } = fakeWindow();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    installDevErrorSurface(win, true)();
    win.dispatch('error', { message: 'after off' });
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
