/**
 * Pure tests for the output-sink module: capability detect, device
 * enumeration (filtering + label synthesis + System default) and the
 * applySink error-mapping branches. No real AudioContext anywhere.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SINK_ID_KEY,
  applySink,
  attachSinkGestureRetry,
  isGestureBlocked,
  isSinkSupported,
  listAudioOutputs,
  loadStoredSinkId,
  resolveStoredSinkId,
  saveSinkId,
  type SinkContext,
  type SinkResult,
} from '../src/audio/sink.js';

const asCtx = (impl: unknown): SinkContext => ({ setSinkId: impl } as unknown as SinkContext);

const stubDevices = (devices: Array<{ deviceId: string; kind: string; label: string }>) => {
  vi.stubGlobal('navigator', {
    mediaDevices: { enumerateDevices: vi.fn(async () => devices) },
  });
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isSinkSupported', () => {
  it('true when setSinkId is a function', () => {
    expect(isSinkSupported({ setSinkId: () => {} } as unknown as SinkContext)).toBe(true);
  });

  it('false when setSinkId is undefined', () => {
    expect(isSinkSupported({} as unknown as SinkContext)).toBe(false);
    expect(isSinkSupported({ setSinkId: undefined } as unknown as SinkContext)).toBe(false);
  });
});

describe('listAudioOutputs', () => {
  it('filters non-audiooutput kinds', async () => {
    stubDevices([
      { deviceId: 'out-1', kind: 'audiooutput', label: 'Speakers' },
      { deviceId: 'mic-1', kind: 'audioinput', label: 'Mic' },
      { deviceId: 'cam-1', kind: 'videoinput', label: 'Cam' },
      { deviceId: 'out-2', kind: 'audiooutput', label: 'Headphones' },
    ]);
    const list = await listAudioOutputs();
    expect(list.map((d) => d.deviceId)).toEqual(['', 'out-1', 'out-2']);
    expect(list.map((d) => d.label)).toEqual(['System default', 'Speakers', 'Headphones']);
  });

  it('synthesizes stable Device 1..n labels for empty labels, keeps real ones', async () => {
    stubDevices([
      { deviceId: 'a', kind: 'audiooutput', label: '' },
      { deviceId: 'b', kind: 'audiooutput', label: 'Real Device' },
      { deviceId: 'c', kind: 'audiooutput', label: '' },
    ]);
    const list = await listAudioOutputs();
    expect(list).toEqual([
      { deviceId: '', label: 'System default' },
      { deviceId: 'a', label: 'Device 1' },
      { deviceId: 'b', label: 'Real Device' },
      { deviceId: 'c', label: 'Device 2' },
    ]);
  });

  it('always prepends System default even with no devices', async () => {
    stubDevices([{ deviceId: 'x', kind: 'audioinput', label: 'Mic' }]);
    expect(await listAudioOutputs()).toEqual([{ deviceId: '', label: 'System default' }]);
  });

  it('returns default-only when mediaDevices is missing', async () => {
    vi.stubGlobal('navigator', {});
    expect(await listAudioOutputs()).toEqual([{ deviceId: '', label: 'System default' }]);
  });
});

describe('applySink', () => {
  it('ok when setSinkId resolves', async () => {
    const setSinkId = vi.fn(async () => {});
    const result = await applySink(asCtx(setSinkId), 'out-1');
    expect(setSinkId).toHaveBeenCalledWith('out-1');
    expect(result).toEqual({ status: 'ok' });
  });

  it('unsupported when setSinkId is undefined', async () => {
    const result = await applySink(asCtx(undefined), 'out-1');
    expect(result).toEqual({ status: 'unsupported' });
  });

  it('maps NotSupportedError without throwing', async () => {
    const setSinkId = vi.fn(async () => {
      throw new DOMException('sink not supported', 'NotSupportedError');
    });
    const result = await applySink(asCtx(setSinkId), 'bad');
    expect(result).toEqual({ status: 'notsupported-error', message: 'sink not supported' });
  });

  it('maps InvalidStateError without throwing', async () => {
    const setSinkId = vi.fn(async () => {
      throw new DOMException('context closed', 'InvalidStateError');
    });
    const result = await applySink(asCtx(setSinkId), 'bad');
    expect(result).toEqual({ status: 'invalidstate-error', message: 'context closed' });
  });

  it('maps unexpected errors to the generic status, never rejects', async () => {
    const setSinkId = vi.fn(async () => {
      throw new TypeError('boom');
    });
    const result = await applySink(asCtx(setSinkId), 'bad');
    expect(result).toEqual({ status: 'error', message: 'boom' });
  });
});

describe('sink persistence', () => {
  const storage = (item: string | null, throws = false) => ({
    getItem: vi.fn(() => {
      if (throws) throw new Error('blocked');
      return item;
    }),
    setItem: vi.fn(),
  });

  it('missing key reads as System default', () => {
    const s = storage(null);
    expect(loadStoredSinkId(s)).toBe('');
    expect(s.getItem).toHaveBeenCalledWith(SINK_ID_KEY);
    expect(SINK_ID_KEY).toBe('omnijam-sink-id');
  });

  it('returns the stored value verbatim, including explicit empty string', () => {
    expect(loadStoredSinkId(storage('out-9'))).toBe('out-9');
    expect(loadStoredSinkId(storage(''))).toBe('');
  });

  it('unreadable storage degrades to empty without throwing', () => {
    expect(loadStoredSinkId(storage(null, true))).toBe('');
  });

  it('saveSinkId writes the value explicitly — empty string stored, key never deleted', () => {
    const s = { setItem: vi.fn() };
    saveSinkId('out-1', s);
    saveSinkId('', s);
    expect(s.setItem).toHaveBeenNthCalledWith(1, 'omnijam-sink-id', 'out-1');
    expect(s.setItem).toHaveBeenNthCalledWith(2, 'omnijam-sink-id', '');
  });

  it('saveSinkId swallows storage failures', () => {
    expect(() => saveSinkId('out-1', { setItem: () => { throw new Error('full'); } })).not.toThrow();
  });

  it('resolveStoredSinkId keeps a listed id', () => {
    const outputs = [
      { deviceId: '', label: 'System default' },
      { deviceId: 'out-1', label: 'Speakers' },
    ];
    expect(resolveStoredSinkId('out-1', outputs)).toBe('out-1');
    expect(resolveStoredSinkId('', outputs)).toBe('');
  });

  it('stale/unknown stored id degrades to System default', () => {
    const outputs = [{ deviceId: '', label: 'System default' }];
    expect(resolveStoredSinkId('unplugged-device', outputs)).toBe('');
  });
});

describe('isGestureBlocked', () => {
  it('true exactly for NotSupportedError and InvalidStateError results', () => {
    const blocked: SinkResult[] = [
      { status: 'notsupported-error', message: 'x' },
      { status: 'invalidstate-error', message: 'x' },
    ];
    const allowed: SinkResult[] = [
      { status: 'ok' },
      { status: 'unsupported' },
      { status: 'error', message: 'x' },
    ];
    for (const r of blocked) expect(isGestureBlocked(r)).toBe(true);
    for (const r of allowed) expect(isGestureBlocked(r)).toBe(false);
  });
});

describe('attachSinkGestureRetry', () => {
  const fire = (target: EventTarget): void => {
    target.dispatchEvent(new Event('pointerdown'));
  };

  it('retries on the first pointerdown and detaches after success', async () => {
    const target = new EventTarget();
    const apply = vi.fn(async (): Promise<SinkResult> => ({ status: 'ok' }));
    const outcomes: Array<[SinkResult, boolean]> = [];
    const detach = attachSinkGestureRetry(target, apply, (r, rearmed) => outcomes.push([r, rearmed]));
    fire(target);
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(outcomes).toEqual([[{ status: 'ok' }, false]]);
    fire(target); // listener must be gone — no second apply
    await Promise.resolve();
    expect(apply).toHaveBeenCalledTimes(1);
    detach();
  });

  it('re-arms while gesture-blocked, succeeds on a later pointerdown', async () => {
    const target = new EventTarget();
    let attempt = 0;
    const apply = vi.fn(async (): Promise<SinkResult> => {
      attempt += 1;
      // Mapped results, exactly what applySink returns — the retry helper's
      // contract (a rejected promise maps to a FINAL error, not a re-arm).
      if (attempt === 1) return { status: 'invalidstate-error', message: 'no gesture' };
      if (attempt === 2) return { status: 'notsupported-error', message: 'no gesture' };
      return { status: 'ok' };
    });
    const outcomes: Array<[SinkResult, boolean]> = [];
    attachSinkGestureRetry(target, apply, (r, rearmed) => outcomes.push([r, rearmed]));
    fire(target);
    await vi.waitFor(() => expect(outcomes.length).toBe(1));
    expect(outcomes[0][1]).toBe(true); // rearmed, listener still armed
    fire(target);
    await vi.waitFor(() => expect(outcomes.length).toBe(2));
    fire(target);
    await vi.waitFor(() => expect(outcomes.length).toBe(3));
    expect(outcomes[2]).toEqual([{ status: 'ok' }, false]); // final success, detached
    fire(target);
    await Promise.resolve();
    expect(apply).toHaveBeenCalledTimes(3); // no further retries
  });

  it('stops re-arming once the re-arm budget is spent (final failure)', async () => {
    const target = new EventTarget();
    const apply = vi.fn(async (): Promise<SinkResult> => ({ status: 'invalidstate-error', message: 'still blocked' }));
    const outcomes: Array<[SinkResult, boolean]> = [];
    attachSinkGestureRetry(
      target,
      apply,
      (r, rearmed) => outcomes.push([r, rearmed]),
      2, // two re-arms max, like Studio
    );
    // click 1 -> attempt (re-arm 1), click 2 -> attempt (re-arm 2),
    // click 3 -> attempt, budget spent -> FINAL (rearmed=false)
    for (let i = 0; i < 3; i++) {
      target.dispatchEvent(new Event('pointerdown'));
      await vi.waitFor(() => expect(outcomes.length).toBe(i + 1));
    }
    expect(outcomes.map(([, rearmed]) => rearmed)).toEqual([true, true, false]);
    // budget spent — listener permanently detached, no further applies
    expect(apply).toHaveBeenCalledTimes(3);
    target.dispatchEvent(new Event('pointerdown'));
    await Promise.resolve();
    expect(apply).toHaveBeenCalledTimes(3);
  });

  it('a rejecting apply maps to a final failure, never an unhandled rejection', async () => {
    const target = new EventTarget();
    const apply = vi.fn(async (): Promise<SinkResult> => {
      throw new DOMException('boom', 'InvalidStateError');
    });
    const outcomes: Array<[SinkResult, boolean]> = [];
    attachSinkGestureRetry(target, apply, (r, rearmed) => outcomes.push([r, rearmed]));
    target.dispatchEvent(new Event('pointerdown'));
    await vi.waitFor(() => expect(outcomes.length).toBe(1));
    expect(outcomes[0][0]).toEqual({ status: 'error', message: 'boom' });
    expect(outcomes[0][1]).toBe(false); // rejection = final, listener detached
  });

  it('detaches definitively after a non-gesture failure', async () => {
    const target = new EventTarget();
    const apply = vi.fn(async (): Promise<SinkResult> => ({ status: 'error', message: 'NotFound' }));
    const outcomes: Array<[SinkResult, boolean]> = [];
    attachSinkGestureRetry(target, apply, (r, rearmed) => outcomes.push([r, rearmed]));
    fire(target);
    await vi.waitFor(() => expect(outcomes.length).toBe(1));
    expect(outcomes[0]).toEqual([{ status: 'error', message: 'NotFound' }, false]);
    fire(target);
    await Promise.resolve();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('returned detach removes the listener before it ever fires', () => {
    const target = new EventTarget();
    const apply = vi.fn(async (): Promise<SinkResult> => ({ status: 'ok' }));
    const detach = attachSinkGestureRetry(target, apply, () => {});
    detach();
    fire(target);
    return Promise.resolve().then(() => expect(apply).not.toHaveBeenCalled());
  });
});
