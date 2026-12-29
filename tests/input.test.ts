/**
 * Pure tests for the input-device module (mirror of sink.test.ts) and the
 * device-aware mic open in context.ts: enumeration with label placeholders,
 * persistence semantics (explicit '', never deleted), permission query
 * fallbacks, denied-error mapping, exact-constraint recording with ONE
 * default fallback, and device-swap release. No real AudioContext anywhere.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INPUT_ID_KEY,
  isMicDeniedError,
  listAudioInputs,
  loadStoredInputId,
  queryMicPermission,
  resolveStoredInputId,
  saveInputId,
  subscribeMicPermission,
  type MicPermission,
} from '../src/audio/input.js';
import { startMicInput, type EngineAudio } from '../src/audio/context.js';

const stubDevices = (devices: Array<{ deviceId: string; kind: string; label: string }>) => {
  vi.stubGlobal('navigator', {
    mediaDevices: { enumerateDevices: vi.fn(async () => devices) },
  });
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('listAudioInputs', () => {
  it('filters non-audioinput kinds', async () => {
    stubDevices([
      { deviceId: 'mic-1', kind: 'audioinput', label: 'USB Mic' },
      { deviceId: 'out-1', kind: 'audiooutput', label: 'Speakers' },
      { deviceId: 'cam-1', kind: 'videoinput', label: 'Cam' },
      { deviceId: 'mic-2', kind: 'audioinput', label: 'Webcam Mic' },
    ]);
    const list = await listAudioInputs();
    expect(list.map((d) => d.deviceId)).toEqual(['', 'mic-1', 'mic-2']);
    expect(list.map((d) => d.label)).toEqual(['System default', 'USB Mic', 'Webcam Mic']);
  });

  it('synthesizes stable Microphone 1..n labels for empty labels (pre-permission)', async () => {
    stubDevices([
      { deviceId: 'a', kind: 'audioinput', label: '' },
      { deviceId: 'b', kind: 'audioinput', label: 'Real Mic' },
      { deviceId: 'c', kind: 'audioinput', label: '' },
    ]);
    const list = await listAudioInputs();
    expect(list).toEqual([
      { deviceId: '', label: 'System default' },
      { deviceId: 'a', label: 'Microphone 1' },
      { deviceId: 'b', label: 'Real Mic' },
      { deviceId: 'c', label: 'Microphone 2' },
    ]);
  });

  it('always prepends System default even with no inputs', async () => {
    stubDevices([{ deviceId: 'x', kind: 'audiooutput', label: 'Speakers' }]);
    expect(await listAudioInputs()).toEqual([{ deviceId: '', label: 'System default' }]);
  });

  it('returns default-only when mediaDevices is missing', async () => {
    vi.stubGlobal('navigator', {});
    expect(await listAudioInputs()).toEqual([{ deviceId: '', label: 'System default' }]);
  });
});

describe('persistence', () => {
  it('INPUT_ID_KEY is omnijam-input-id', () => {
    expect(INPUT_ID_KEY).toBe('omnijam-input-id');
  });

  it('missing key loads as System default', () => {
    expect(loadStoredInputId({ getItem: () => null })).toBe('');
  });

  it('unreadable storage loads as System default without throwing', () => {
    expect(loadStoredInputId({ getItem: () => { throw new Error('blocked'); } })).toBe('');
  });

  it("saveInputId writes '' explicitly (key kept, never deleted)", () => {
    const backing = new Map<string, string>([['omnijam-input-id', 'mic-9']]);
    const storage = {
      setItem: (k: string, v: string) => backing.set(k, v),
    };
    saveInputId('', storage);
    expect(backing.get('omnijam-input-id')).toBe(''); // explicit '', key NOT deleted
    saveInputId('mic-3', storage);
    expect(backing.get('omnijam-input-id')).toBe('mic-3');
  });

  it('saveInputId swallows storage failures', () => {
    expect(() =>
      saveInputId('mic-3', {
        setItem: () => {
          throw new Error('full');
        },
      }),
    ).not.toThrow();
  });

  it('stale id degrades to System default select-only', () => {
    const inputs = [
      { deviceId: '', label: 'System default' },
      { deviceId: 'live-1', label: 'Mic' },
    ];
    expect(resolveStoredInputId('gone-device', inputs)).toBe('');
    expect(resolveStoredInputId('live-1', inputs)).toBe('live-1');
    expect(resolveStoredInputId('', inputs)).toBe('');
  });
});

describe('queryMicPermission', () => {
  const stubPermissions = (state: string, impl?: (d: { name: string }) => Promise<PermissionStatus>) => {
    vi.stubGlobal('navigator', {
      permissions: { query: impl ?? (async () => ({ state, onchange: null }) as unknown as PermissionStatus) },
    });
  };

  it('reports granted', async () => {
    stubPermissions('granted');
    expect(await queryMicPermission()).toBe<MicPermission>('granted');
  });

  it('reports denied', async () => {
    stubPermissions('denied');
    expect(await queryMicPermission()).toBe<MicPermission>('denied');
  });

  it('maps prompt (and odd states) to prompt', async () => {
    stubPermissions('prompt');
    expect(await queryMicPermission()).toBe<MicPermission>('prompt');
  });

  it('falls back to prompt when the query throws (no mic in Permissions API)', async () => {
    vi.stubGlobal('navigator', {
      permissions: {
        query: async () => {
          throw new TypeError('unsupported');
        },
      },
    });
    expect(await queryMicPermission()).toBe<MicPermission>('prompt');
  });

  it('falls back to prompt when the Permissions API is absent', async () => {
    vi.stubGlobal('navigator', {});
    expect(await queryMicPermission()).toBe<MicPermission>('prompt');
  });
});

describe('subscribeMicPermission', () => {
  it('reports the current state once and detaches cleanly', async () => {
    const listeners: Array<() => void> = [];
    const status = {
      state: 'denied',
      addEventListener: (_t: string, fn: () => void) => listeners.push(fn),
      removeEventListener: (_t: string, fn: () => void) => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      },
    } as unknown as PermissionStatus;
    vi.stubGlobal('navigator', { permissions: { query: async () => status } });
    const seen: MicPermission[] = [];
    const detach = subscribeMicPermission((s) => seen.push(s));
    await new Promise((r) => setTimeout(r, 0)); // let the query promise settle
    expect(seen).toEqual(['denied']);
    detach();
    expect(listeners).toHaveLength(0); // change listener removed
  });

  it('absent API reports prompt with a no-op detach', async () => {
    vi.stubGlobal('navigator', {});
    const seen: MicPermission[] = [];
    const detach = subscribeMicPermission((s) => seen.push(s));
    expect(seen).toEqual(['prompt']);
    expect(() => detach()).not.toThrow();
  });

  it('failing query reports prompt without throwing', async () => {
    vi.stubGlobal('navigator', {
      permissions: {
        query: async () => {
          throw new Error('boom');
        },
      },
    });
    const seen: MicPermission[] = [];
    subscribeMicPermission((s) => seen.push(s));
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual(['prompt']);
  });
});

describe('isMicDeniedError', () => {
  it('maps the block rejections, nothing else', () => {
    expect(isMicDeniedError(new DOMException('denied', 'NotAllowedError'))).toBe(true);
    expect(isMicDeniedError(new DOMException('sec', 'SecurityError'))).toBe(true);
    expect(isMicDeniedError(new DOMException('oc', 'OverconstrainedError'))).toBe(false);
    expect(isMicDeniedError(new DOMException('nf', 'NotFoundError'))).toBe(false);
    expect(isMicDeniedError(new Error('misc'))).toBe(false);
    expect(isMicDeniedError('string err')).toBe(false);
  });
});

// ----- device-aware mic open (context.ts) -----

type GumCall = { audio: MediaTrackConstraints };

const makeAudio = (): EngineAudio =>
  ({
    context: {
      createMediaStreamSource: () => ({ connect: () => undefined, disconnect: () => undefined }),
    },
    micStream: null,
    micSource: null,
    micDeviceId: '',
    recorder: {},
  }) as unknown as EngineAudio;

const makeStream = (tag: string): MediaStream =>
  ({ _tag: tag, getTracks: () => [{ stop: () => undefined }] }) as unknown as MediaStream;

const gumStub = (behavior: (n: number, c: GumCall) => Promise<MediaStream>) => {
  const calls: GumCall[] = [];
  const gUM = vi.fn((c: { audio: MediaTrackConstraints }) => {
    calls.push({ audio: c.audio });
    return behavior(calls.length, c);
  });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: gUM } });
  return calls;
};

describe('startMicInput device selection', () => {
  it('default pick sends no deviceId constraint', async () => {
    const calls = gumStub(async () => makeStream('s1'));
    const audio = makeAudio();
    const { stream, fellBack } = await startMicInput(audio, '');
    expect(fellBack).toBe(false);
    expect(stream).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0].audio.deviceId).toBeUndefined();
    expect(calls[0].audio.echoCancellation).toBe(false);
  });

  it('picked device pins an exact constraint', async () => {
    const calls = gumStub(async () => makeStream('s1'));
    const { fellBack } = await startMicInput(makeAudio(), 'mic-7');
    expect(fellBack).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].audio.deviceId).toEqual({ exact: 'mic-7' });
  });

  it('OverconstrainedError falls back ONCE to default constraints', async () => {
    const calls = gumStub(async (n) => {
      if (n === 1) throw new DOMException('deviceId', 'OverconstrainedError');
      return makeStream('s2');
    });
    const { fellBack } = await startMicInput(makeAudio(), 'dead-mic');
    expect(fellBack).toBe(true);
    expect(calls).toHaveLength(2); // exact attempt + ONE fallback
    expect(calls[0].audio.deviceId).toEqual({ exact: 'dead-mic' });
    expect(calls[1].audio.deviceId).toBeUndefined();
  });

  it('NotFoundError falls back once too', async () => {
    const calls = gumStub(async (n) => {
      if (n === 1) throw new DOMException('gone', 'NotFoundError');
      return makeStream('s2');
    });
    const { fellBack } = await startMicInput(makeAudio(), 'unplugged');
    expect(fellBack).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('a second failure on the fallback surfaces (no infinite retry)', async () => {
    const calls = gumStub(async () => {
      throw new DOMException('nope', 'NotFoundError');
    });
    const audio = makeAudio();
    await expect(startMicInput(audio, 'dead-mic')).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(calls).toHaveLength(2);
  });

  it('denied mic propagates without a fallback attempt', async () => {
    const calls = gumStub(async () => {
      throw new DOMException('denied', 'NotAllowedError');
    });
    const audio = makeAudio();
    await expect(startMicInput(audio, 'mic-1')).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(calls).toHaveLength(1); // never retried on permission errors
  });

  it('caches the stream per device: same id reuses, no extra getUserMedia', async () => {
    const calls = gumStub(async () => makeStream('s1'));
    const audio = makeAudio();
    await startMicInput(audio, 'mic-1');
    await startMicInput(audio, 'mic-1');
    expect(calls).toHaveLength(1);
    expect(audio.micDeviceId).toBe('mic-1');
  });

  it('a picker change releases the old stream and opens the new device', async () => {
    const stopped: string[] = [];
    const makeStoppableStream = (tag: string): MediaStream =>
      ({ _tag: tag, getTracks: () => [{ stop: () => stopped.push(tag) }] }) as unknown as MediaStream;
    const calls = gumStub(async (n) => makeStoppableStream(`s${n}`));
    const audio = makeAudio();
    await startMicInput(audio, 'mic-1');
    expect(audio.micDeviceId).toBe('mic-1');
    await startMicInput(audio, 'mic-2');
    expect(stopped).toEqual(['s1']); // old mic released — OS busy-mic bug avoided
    expect(calls).toHaveLength(2);
    expect(calls[1].audio.deviceId).toEqual({ exact: 'mic-2' });
    expect(audio.micDeviceId).toBe('mic-2');
  });

  it('fallback records the effective device as System default', async () => {
    const calls = gumStub(async (n) => {
      if (n === 1) throw new DOMException('deviceId', 'OverconstrainedError');
      return makeStream('s2');
    });
    const audio = makeAudio();
    const { fellBack } = await startMicInput(audio, 'dead-mic');
    expect(fellBack).toBe(true);
    expect(audio.micDeviceId).toBe(''); // '' is what actually opened
    // Next take with the same stored request re-attempts (the cache must
    // not pin the dead id).
    calls.length = 0;
    const again = gumStub(async (n) => {
      if (n === 1) throw new DOMException('deviceId', 'OverconstrainedError');
      return makeStream('s9');
    });
    const second = await startMicInput(audio, 'dead-mic');
    expect(second.fellBack).toBe(true);
    expect(again).toHaveLength(2);
  });
});
