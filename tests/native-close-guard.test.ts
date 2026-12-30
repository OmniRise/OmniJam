/**
 * Close-guard lifecycle (P0, hardened twice). Every close trigger funnels
 * into ONE CloseRequested handler. These tests pin every branch so the app
 * can never again trap the user in an unclosable window:
 * clean → default close; dirty+cancel → stays; dirty+discard/save → destroy;
 * watchdog timeout → destroy anyway; confirm throw → destroy anyway;
 * v0.2.1 FOUNDER REPRO: destroy fails → close() RE-ENTERS the handler (real
 * Windows fires CloseRequested again) → the retry passes through unswallowed
 * and the escalation ladder ends in Rust force_exit. A stuck flag can never
 * eat closes again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeDiagLine,
  closeRequestedHandler,
  installCloseGuard,
  startDirtyPush,
  type CloseEventLike,
  type CloseWinLike,
} from '../src/native/tauri.js';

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

/** Deterministic rung-0 failure for tests that model the DESTROY ladder
 * itself (the default closeConfirmDestroy hits the real IPC module — async
 * import timing is not stable under fake timers). */
const rung0Unavailable = async (): Promise<void> => {
  throw new Error('no shell headless');
};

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
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
  });

  it('dirty + save: destroys (the save already completed before resolving)', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, async () => 'save', {
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
  });

  it('watchdog: confirm that never settles still terminates (never trapped)', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, () => new Promise(() => {}), {
      watchdogMs: 5_000,
      confirmDestroy: rung0Unavailable,
    });
    const ev = makeEvent();
    const run = handler(ev);
    expect(ev.prevented()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
  });

  it('confirm that THROWS still terminates (the v0.2.0 swallow is impossible)', async () => {
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, async () => {
      throw new Error('dialog plugin exploded');
    }, { confirmDestroy: rung0Unavailable });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
  });

  it('destroy failure falls back to close(), then force-exits when still alive', async () => {
    const { win, destroyed, closed } = trackedWin(new Error('destroy refused'));
    const forceExit = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      forceExit,
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: run both destroy attempts
    expect(vi.mocked(win.destroy).mock.calls).toHaveLength(2); // one retry — the ladder tries destroy twice
    expect(destroyed()).toBe(0); // every attempt threw
    expect(closed()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500); // grace: still alive (mocked close no-ops)
    expect(forceExit).toHaveBeenCalledTimes(1);
  });

  it('re-entrant close while terminating is swallowed (single destroy)', async () => {
    const { win, destroyed } = trackedWin();
    let resolveConfirm: (c: 'discard') => void = () => {};
    const handler = closeRequestedHandler(win, () => true, () => new Promise((r) => { resolveConfirm = r; }), {
      confirmDestroy: rung0Unavailable,
    });
    const ev1 = makeEvent();
    const run1 = handler(ev1);
    const ev2 = makeEvent();
    const run2 = handler(ev2); // Alt-F4 spam while the dialog is up
    resolveConfirm('discard');
    await Promise.all([run1, run2]);
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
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

describe('v0.2.1 founder repro — destroy fails on Windows, close() re-enters the guard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('close() re-entry during the ladder is NEVER swallowed; force-exit backstops', async () => {
    const events: string[] = [];
    let closed = 0;
    let handlerRef: ((ev: CloseEventLike) => Promise<void>) | null = null;
    const win: CloseWinLike = {
      destroy: vi.fn(async () => {
        throw new Error('COM binding wedged');
      }),
      close: vi.fn(async () => {
        closed += 1;
        // REAL Windows behavior: close() fires CloseRequested again and the
        // SAME handler runs re-entrantly — the old guard swallowed it with
        // the stuck "already terminating" flag and the window was unkillable.
        if (handlerRef) await handlerRef(makeEvent());
      }),
    };
    const forceExit = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      destroyTimeoutMs: 100,
      onGuardEvent: (why) => events.push(why),
      forceExit,
      confirmDestroy: rung0Unavailable,
    });
    handlerRef = handler;
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(1_500); // ladder: retries → close → grace
    expect(vi.mocked(win.destroy).mock.calls).toHaveLength(2); // retried exactly once
    expect(closed).toBe(1);
    expect(forceExit).toHaveBeenCalledTimes(1); // still alive → last rung fired
    // The stuck-flag regression is impossible: no swallow after a failed destroy.
    expect(events.some((e) => e.includes('already terminating'))).toBe(false);
    expect(events.some((e) => e.includes('destroy-failed'))).toBe(true);
  });

  it('a user retry close while destroy-failed is NOT prevented (real close attempt)', async () => {
    const win: CloseWinLike = {
      destroy: vi.fn(async () => {
        throw new Error('wedged');
      }),
      close: vi.fn(async () => {}),
    };
    const forceExit = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      destroyTimeoutMs: 100,
      forceExit,
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // rung 0 failed → destroy rung 1 failed → destroyFailed latched
    const retry = makeEvent();
    await handler(retry); // the user hammers X again mid-ladder
    expect(retry.prevented()).toBe(false); // the default close machinery gets a real try
    await vi.advanceTimersByTimeAsync(5_000); // ladder runs to the end regardless
    expect(forceExit).toHaveBeenCalled();
  });

  it('destroy() HANG: every rung is time-boxed, the ladder still reaches force_exit', async () => {
    const win: CloseWinLike = {
      destroy: () => new Promise<void>(() => {}), // wedged IPC — never settles
      close: () => new Promise<void>(() => {}),
    };
    const forceExit = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      destroyTimeoutMs: 100,
      forceExit,
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(100); // destroy rung 1 deadline
    await vi.advanceTimersByTimeAsync(100); // destroy rung 2 deadline
    await vi.advanceTimersByTimeAsync(100); // close rung deadline
    await vi.advanceTimersByTimeAsync(0); // force_exit (no grace: close timed out)
    expect(forceExit).toHaveBeenCalledTimes(1);
  });

  it('force_exit itself failing reports honestly instead of vanishing', async () => {
    const events: string[] = [];
    const win: CloseWinLike = {
      destroy: vi.fn(async () => {
        throw new Error('wedged');
      }),
      close: vi.fn(async () => {
        throw new Error('wedged');
      }),
    };
    const forceExit = vi.fn(async () => {
      throw new Error('IPC dead');
    });
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      destroyTimeoutMs: 100,
      onGuardEvent: (why) => events.push(why),
      forceExit,
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(1_500);
    expect(events.some((e) => e.includes('force_exit failed'))).toBe(true);
    expect(events.some((e) => e.includes('task manager'))).toBe(true);
  });
});

describe('guard-alive pings (Rust close watchdog)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pings every 2s while the confirm is held; cancel clears them', async () => {
    const beat = vi.fn();
    const { win } = trackedWin();
    let resolveConfirm: (c: 'cancel') => void = () => {};
    const handler = closeRequestedHandler(
      win,
      () => true,
      () =>
        new Promise<'cancel'>((r) => {
          resolveConfirm = r;
        }),
      { beat, watchdogMs: 60_000 },
    );
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(4_100); // two ping ticks (t=2s, t=4s)
    const during = beat.mock.calls.length;
    expect(during).toBeGreaterThanOrEqual(2);
    resolveConfirm('cancel');
    await run;
    await vi.advanceTimersByTimeAsync(6_000); // long after cancel
    expect(beat.mock.calls.length).toBe(during); // interval cleared — silence restored
  });

  it('pings continue through the whole ladder and stop when it gives up', async () => {
    const beat = vi.fn();
    const win: CloseWinLike = {
      destroy: vi.fn(async () => {
        throw new Error('wedged');
      }),
      close: vi.fn(async () => {}),
    };
    let resolveForceExit: () => void = () => {};
    const forceExit = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveForceExit = r;
        }),
    );
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      destroyTimeoutMs: 100,
      beat,
      forceExit,
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(1_500); // ladder reaches force_exit, which now HANGS
    const beforeHang = beat.mock.calls.length;
    expect(forceExit).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_100); // forceExit pending (its own 2s IPC timeout not hit)
    expect(beat.mock.calls.length).toBeGreaterThan(beforeHang); // still pinging while alive
    resolveForceExit(); // the process "exits" — ladder completes, pings stop
    await vi.advanceTimersByTimeAsync(0);
    const afterExit = beat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(beat.mock.calls.length).toBe(afterExit);
  });
});

describe('closeRequestedHandler watchdog extend (save-in-flight, P0 sweep)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function captureExtend(opts: { watchdogMs: number }): {
    handler: ReturnType<typeof closeRequestedHandler>;
    extend: () => void;
    destroyed: () => number;
  } {
    let extend: (() => void) | undefined;
    const { win, destroyed } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, () => new Promise(() => {}), {
      watchdogMs: opts.watchdogMs,
      confirmDestroy: rung0Unavailable,
      registerExtend: (fn) => {
        extend = fn;
      },
    });
    return { handler, extend: (): void => extend?.(), destroyed };
  }

  it('extend re-arms the deadline — a slow save dialog/write never races destroy', async () => {
    const { handler, extend, destroyed } = captureExtend({ watchdogMs: 5_000 });
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(4_000);
    extend(); // user still typing a filename in the native save dialog
    await vi.advanceTimersByTimeAsync(4_000); // past the ORIGINAL deadline
    expect(destroyed()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000); // 5s past the re-arm: still terminates
    await run;
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
  });

  it('extend after the watchdog FIRED cannot undo or delay the close', async () => {
    const { handler, extend, destroyed } = captureExtend({ watchdogMs: 5_000 });
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
    extend(); // a straggler save finishing after the force-close
    expect(destroyed()).toBe(1);
  });

  it('a settled confirm clears the watchdog — cancel stays cancelled forever', async () => {
    const { win, destroyed } = trackedWin();
    let resolveConfirm: (c: 'cancel') => void = () => {};
    const handler = closeRequestedHandler(
      win,
      () => true,
      () =>
        new Promise<'cancel'>((r) => {
          resolveConfirm = r;
        }),
      { watchdogMs: 5_000 },
    );
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(1_000);
    resolveConfirm('cancel');
    await run;
    expect(destroyed()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000); // old deadline long past
    expect(destroyed()).toBe(0);
  });

  it('extend calls before any close request are harmless no-ops', async () => {
    const { handler, extend, destroyed } = captureExtend({ watchdogMs: 5_000 });
    extend();
    extend();
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(5_000); // unextended deadline holds
    await run;
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
  });
});

// ----- W1a: identical close behavior in every state + the diagnostic log -----

describe('W1a: cancel releases the hold (Rust close-watchdog disarm)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancel → releaseHold fires EXACTLY once, the window stays open, nothing destroys', async () => {
    // W1a founder repro, JS side: the watchdog latch was only cleared by
    // Destroyed, so a cancelled dirty close stayed latched Rust-side and the
    // app force-exited seconds after the user chose "stay open".
    const { win, destroyed } = trackedWin();
    const releaseHold = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'cancel', { releaseHold });
    const ev = makeEvent();
    await handler(ev);
    expect(ev.prevented()).toBe(true);
    expect(destroyed()).toBe(0);
    expect(releaseHold).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000); // no straggler closes, ever
    expect(destroyed()).toBe(0);
    expect(releaseHold).toHaveBeenCalledTimes(1);
  });

  it('re-entry while confirming does NOT release; the owning close does', async () => {
    const { win } = trackedWin();
    const releaseHold = vi.fn(async () => {});
    let resolveConfirm: (c: 'cancel') => void = () => {};
    const handler = closeRequestedHandler(
      win,
      () => true,
      () =>
        new Promise<'cancel'>((r) => {
          resolveConfirm = r;
        }),
      { releaseHold },
    );
    const run1 = handler(makeEvent());
    await handler(makeEvent()); // Alt-F4 spam while the dialog owns the decision
    expect(releaseHold).not.toHaveBeenCalled();
    resolveConfirm('cancel');
    await run1;
    expect(releaseHold).toHaveBeenCalledTimes(1);
  });

  it('save/discard paths never release (the ladder owns termination)', async () => {
    const { win, destroyed } = trackedWin();
    const releaseHold = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      releaseHold,
      confirmDestroy: rung0Unavailable,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(destroyed()).toBe(1);
    expect(releaseHold).not.toHaveBeenCalled();
  });
});

describe('W1a: watchdog beat failure → force exit (dialog-failed escalation)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a beat that THROWS never breaks the guard; the ladder still reaches force_exit', async () => {
    // Dead IPC: every close_guard_ping rejects/throws. The guard must keep
    // running (the Rust-side silence is the correct signal, not a JS crash)
    // and the dialog-failed escalation must still ALWAYS exit.
    const beat = vi.fn(() => {
      throw new Error('IPC dead');
    });
    const win: CloseWinLike = {
      destroy: vi.fn(async () => {
        throw new Error('wedged');
      }),
      close: vi.fn(async () => {
        throw new Error('wedged');
      }),
    };
    const forceExit = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, () => new Promise(() => {}), {
      beat,
      forceExit,
      watchdogMs: 5_000,
      destroyTimeoutMs: 100,
      confirmDestroy: rung0Unavailable,
    });
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(5_100); // watchdog fires (confirm never settles)
    await run;
    await vi.advanceTimersByTimeAsync(300); // destroy ×2 deadlines
    await vi.advanceTimersByTimeAsync(100); // close rung deadline (throws — no grace)
    await vi.advanceTimersByTimeAsync(0); // force_exit rung
    expect(forceExit).toHaveBeenCalledTimes(1);
    expect(beat.mock.calls.length).toBeGreaterThanOrEqual(2); // pings ran while held
  });
});

describe('W1a: close-path diagnostic log', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function captureConsole(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0]));
    });
    return { lines, restore: () => spy.mockRestore() };
  }

  it('dialog-failed escalation logs EVERY decision point with state, rung and held-time', async () => {
    const { lines, restore } = captureConsole();
    const win: CloseWinLike = {
      destroy: () => new Promise<void>(() => {}), // wedged IPC — never settles
      close: () => new Promise<void>(() => {}),
    };
    const forceExit = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, () => new Promise(() => {}), {
      watchdogMs: 5_000,
      destroyTimeoutMs: 100,
      forceExit,
      confirmDestroy: rung0Unavailable,
    });
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    await vi.advanceTimersByTimeAsync(100); // destroy rung 1
    await vi.advanceTimersByTimeAsync(100); // destroy rung 2
    await vi.advanceTimersByTimeAsync(100); // close rung
    await vi.advanceTimersByTimeAsync(0); // force_exit rung
    restore();
    const structured = lines.filter((l) => l.startsWith('oj-close-diag ts='));
    expect(structured.length).toBeGreaterThanOrEqual(8);
    const joined = lines.join('\n');
    expect(joined).toContain('ev=close_request');
    expect(joined).toContain('state=dirty');
    expect(joined).toContain('ev=watchdog_fired');
    expect(joined).toContain('ev=ladder_start');
    expect(joined).toContain('rung=confirm_destroy'); // W6a rung 0 (escalated here: no Tauri headless)
    expect(joined).toContain('rung=destroy-1');
    expect(joined).toContain('rung=destroy-2');
    expect(joined).toContain('rung=close');
    expect(joined).toContain('rung=force_exit');
    expect(joined).toContain('ev=ladder_done');
    expect(joined).toMatch(/held=\d+/); // timings are in every in-flight line
  });

  it('clean close logs state=clean with no rung; cancel logs close_released', async () => {
    const { lines, restore } = captureConsole();
    const { win } = trackedWin();
    const releaseHold = vi.fn(async () => {});
    const clean = closeRequestedHandler(win, () => false, async () => 'cancel');
    await clean(makeEvent());
    const dirty = closeRequestedHandler(win, () => true, async () => 'cancel', { releaseHold });
    await dirty(makeEvent());
    restore();
    const joined = lines.join('\n');
    expect(joined).toContain('state=clean');
    expect(joined).toContain('ev=close_released');
  });

  it('closeDiagLine stays one grep-able line; detail whitespace collapses', () => {
    const line = closeDiagLine({
      ev: 'ladder_rung',
      state: 'terminating',
      rung: 'destroy-1',
      heldMs: 123.6,
      detail: 'failed: Error COM\nbinding wedged',
    });
    expect(line.startsWith('oj-close-diag ts=')).toBe(true);
    expect(line).toContain('up=');
    expect(line).toContain('ev=ladder_rung');
    expect(line).toContain('state=terminating');
    expect(line).toContain('rung=destroy-1');
    expect(line).toContain('held=124');
    expect(line).toContain('detail=failed:_Error_COM_binding_wedged');
    expect(line).not.toContain('\n');
    const bare = closeDiagLine({ ev: 'close_request', state: 'clean' });
    expect(bare).not.toContain('rung=');
    expect(bare).not.toContain('held=');
    expect(bare).not.toContain('detail=');
  });

  it('installCloseGuard on web resolves to a no-op unlisten and never touches Tauri', async () => {
    const unlisten = await installCloseGuard(() => false, async () => 'cancel');
    expect(typeof unlisten).toBe('function');
    expect(() => unlisten()).not.toThrow();
  });

  it('W6a: a settled save logs rung=confirm_destroy ok — every terminate step is in the log', async () => {
    const { lines, restore } = captureConsole();
    const { win } = trackedWin();
    const handler = closeRequestedHandler(win, () => true, async () => 'save', {
      confirmDestroy: async () => {},
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    restore();
    const joined = lines.join('\n');
    expect(joined).toContain('ev=confirm_settled');
    expect(joined).toContain('ev=ladder_start');
    expect(joined).toContain('rung=confirm_destroy');
    expect(joined).toContain('detail=ok');
    expect(joined).toContain('ev=ladder_done');
  });
});

// ----- W6a: every close path instant (founder Windows report, v0.2.6) -----

describe('W6a: confirm_destroy rung 0 (Rust-side teardown, no webview round trip)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('save/discard settle → rung 0 runs INSTEAD of the in-window destroy ladder', async () => {
    const { win, destroyed, closed } = trackedWin();
    const confirmDestroy = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'save', { confirmDestroy });
    await handler(makeEvent());
    expect(confirmDestroy).toHaveBeenCalledTimes(1);
    expect(destroyed()).toBe(0); // ladder STOPPED: the shell destroys natively
    expect(closed()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000); // no straggler rungs behind it
    expect(destroyed()).toBe(0);
  });

  it('rung 0 rejection escalates to the destroy ladder (still always terminates)', async () => {
    const { win, destroyed } = trackedWin();
    const confirmDestroy = vi.fn(async () => {
      throw new Error('command unavailable');
    });
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', { confirmDestroy });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(confirmDestroy).toHaveBeenCalledTimes(1);
    expect(destroyed()).toBe(1);
  });

  it('rung 0 TIMEOUT is success — the webview tears down before the IPC can reply', async () => {
    const { win, destroyed } = trackedWin();
    const forceExit = vi.fn(async () => {});
    const confirmDestroy = vi.fn(() => new Promise<void>(() => {})); // never replies
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', {
      confirmDestroy,
      destroyTimeoutMs: 100,
      forceExit,
    });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(100); // rung 0 deadline
    expect(destroyed()).toBe(0); // NOT escalated: the destroy was issued Rust-side
    expect(forceExit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000); // and nothing fires later
    expect(forceExit).not.toHaveBeenCalled();
  });

  it('watchdog-fired terminate (confirm never settled) uses rung 0 too — audio still goes down', async () => {
    const { win, destroyed } = trackedWin();
    const confirmDestroy = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, () => new Promise(() => {}), {
      confirmDestroy,
      watchdogMs: 5_000,
    });
    const run = handler(makeEvent());
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(confirmDestroy).toHaveBeenCalledTimes(1);
    expect(destroyed()).toBe(0);
  });

  it('rung 0 stays first in rung order (destroy only AFTER it failed)', async () => {
    const order: string[] = [];
    const win: CloseWinLike = {
      destroy: vi.fn(async () => {
        order.push('destroy');
      }),
      close: vi.fn(async () => {}),
    };
    const confirmDestroy = vi.fn(async () => {
      throw new Error('down');
    });
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', { confirmDestroy });
    await handler(makeEvent());
    await vi.advanceTimersByTimeAsync(0); // flush: the ladder is fire-and-forget
    expect(order).toEqual(['destroy']); // rung 0 rejected → destroy followed, nothing else
    const calls = vi.mocked(confirmDestroy).mock.invocationCallOrder[0];
    const destroyCalls = vi.mocked(win.destroy).mock.invocationCallOrder[0];
    expect(calls).toBeLessThan(destroyCalls);
  });
});

describe('W6a: DirtyFlag push loop (startDirtyPush — the shell reads this at close entry)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pushes the baseline once at start, then only CHANGES', () => {
    let dirty = false;
    const push = vi.fn();
    const stop = startDirtyPush(() => dirty, push, 100);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(300); // unchanged → no pushes
    expect(push).toHaveBeenCalledTimes(1);
    dirty = true;
    vi.advanceTimersByTime(100);
    expect(push).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenLastCalledWith(true);
    dirty = true;
    vi.advanceTimersByTime(300);
    expect(push).toHaveBeenCalledTimes(2); // still true → silent
    stop();
  });

  it('stop() ends the loop — a StrictMode remount cannot leak a poller', () => {
    let dirty = false;
    const push = vi.fn();
    const stop = startDirtyPush(() => dirty, push, 100);
    stop();
    dirty = true;
    vi.advanceTimersByTime(1_000);
    expect(push).toHaveBeenCalledTimes(1); // baseline only
  });

  it('a throwing push never breaks the loop (advisory, like the beat)', () => {
    let dirty = false;
    const push = vi.fn(() => {
      throw new Error('IPC dead');
    });
    const stop = startDirtyPush(() => dirty, push, 100);
    expect(push).toHaveBeenCalledTimes(1); // swallowed, loop alive
    dirty = true;
    vi.advanceTimersByTime(100);
    expect(push).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe('W6a: close during playback (JS contract unchanged — the shell pauses audio at entry)', () => {
  it('playing + clean: no preventDefault, no dialog — the Rust fast path owns it', async () => {
    // Founder scenario 3, clean side: the transport pause and the instant
    // destroy are Rust-side (audio_pause_for_close + fast_close). The JS
    // handler must NOT change branch because audio is playing: a playing
    // flag in the UI must never make this guard hold the close.
    const { win, destroyed } = trackedWin();
    const confirm = vi.fn(async () => 'cancel' as const);
    const handler = closeRequestedHandler(win, () => false, confirm); // clean EVEN while playing
    const ev = makeEvent();
    await handler(ev);
    expect(ev.prevented()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(destroyed()).toBe(0);
  });

  it('playing + dirty: the confirm still owns the decision; termination is rung 0', async () => {
    // Founder scenario 3, dirty side: sound already stopped Rust-side at
    // close entry; the dialog opens once the un-jammed webview drains. The
    // terminate path must be rung 0 (audio down + destroy in one IPC) —
    // never dependent on this event loop again.
    const { win, destroyed } = trackedWin();
    const confirmDestroy = vi.fn(async () => {});
    const handler = closeRequestedHandler(win, () => true, async () => 'discard', { confirmDestroy });
    const ev = makeEvent();
    await handler(ev);
    expect(ev.prevented()).toBe(true);
    expect(confirmDestroy).toHaveBeenCalledTimes(1);
    expect(destroyed()).toBe(0);
  });
});
