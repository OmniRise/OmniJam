/**
 * Close-guard lifecycle (P0): every close trigger funnels into ONE
 * CloseRequested handler. These tests pin every branch so the app can never
 * again trap the user in an unclosable window:
 * clean → default close; dirty+cancel → stays; dirty+discard → destroys;
 * dirty+save → destroys; watchdog timeout → destroys anyway; confirm throw →
 * destroys anyway; destroy failure → close() fallback; re-entrant closes
 * while terminating are swallowed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRequestedHandler, type CloseWinLike } from '../src/native/tauri.js';

function trackedWin(destroyErr?: Error): { win: CloseWinLike; destroyed: () => number; closed: () => number } {
  let destroyed = 0;
  let closed = 0;
  const win: CloseWinLike = {
    destroy: vi.fn(async () => {
      if (destroyErr) throw destroyErr;
      destroyed += 1;
    }),
    close: vi.fn(async () => {
      closed += 1;
    }),
  };
  return { win, destroyed: () => destroyed, closed: () => closed };
}

function makeEvent(): { preventDefault: () => void; prevented: () => boolean } {
  let prevented = false;
  return { preventDefault: (): void => { prevented = true; }, prevented: (): boolean => prevented };
}

describe('closeRequestedHandler lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clean project: no preventDefault, no dialog, default close proceeds', async () => {
    const { win, destroyed } = trackedWin();
    const confirm = vi.fn(async () => 'cancel' as const);
    const handler = closeRequestedHandler(win, () => false, confirm);
    const ev = makeEvent();
    await handler(ev);
    expect(ev.prevented()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(destroyed()).toBe(0);
  });

  it('dirty + cancel: stays open, nothing destroyed', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, async () => 'cancel');
    const ev = makeEvent();
    await handler(ev);
    expect(ev.prevented()).toBe(true);
    expect(destroyed()).toBe(0);
  });

  it('dirty + discard: destroys', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, async () => 'discard');
    await handler(makeEvent());
    expect(destroyed()).toBe(1);
  });

  it('dirty + save: destroys (the save already completed before resolving)', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, async () => 'save');
    await handler(makeEvent());
    expect(destroyed()).toBe(1);
  });

  it('watchdog: confirm that never settles still terminates (never trapped)', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, () => new Promise(() => {}), { watchdogMs: 5_000 });
    const ev = makeEvent();
    const run = handler(ev);
    expect(ev.prevented()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(destroyed()).toBe(1);
  });

  it('confirm that THROWS still terminates (the v0.2.0 swallow is impossible)', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, async () => {
      throw new Error('dialog plugin exploded');
    });
    await handler(makeEvent());
    expect(destroyed()).toBe(1);
  });

  it('destroy failure falls back to close()', async () => {
    const { win, destroyed, closed } = trackedWin(new Error('destroy refused'));
    const handler = closeRequestedHandler(win, () => true, async () => 'discard');
    await handler(makeEvent());
    expect(destroyed()).toBe(0);
    expect(closed()).toBe(1);
  });

  it('re-entrant close while terminating is swallowed (single destroy)', async () => {
    const { win, destroyed } = trackedWin();
    let resolveConfirm: (c: 'discard') => void = () => {};
    const handler = closeRequestedHandler(win, () => true, () => new Promise((r) => { resolveConfirm = r; }));
    const ev1 = makeEvent();
    const run1 = handler(ev1);
    const ev2 = makeEvent();
    const run2 = handler(ev2); // Alt-F4 spam while the dialog is up
    resolveConfirm('discard');
    await Promise.all([run1, run2]);
    expect(destroyed()).toBe(1);
  });

  it('events logged through onGuardEvent', async () => {
    const { win } = trackedWin();
    const events: string[] = [];
    const handler = closeRequestedHandler(win, () => true, async () => 'cancel', {
      onGuardEvent: (why) => events.push(why),
    });
    await handler(makeEvent());
    expect(events.some((e) => e.includes('dirty'))).toBe(true);
  });
});
