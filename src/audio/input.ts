/**
 * Audio input device selection + mic permission state, non-UI layer.
 *
 * Mirrors sink.ts: enumerate with label placeholders, persist the chosen id
 * in localStorage, degrade a stale id select-only. Unlike the output sink,
 * the input choice is applied lazily — getUserMedia reads the id at record
 * start, so there is no live-context apply step and no gesture retry.
 */

export interface InputDevice {
  deviceId: string;
  label: string;
}

/**
 * Enumerate audio input devices. Labels are only populated after a mic
 * permission grant; before that Chromium reports label === '' — synthesize
 * a stable "Microphone 1..n" from enumeration order. A "System default"
 * entry (deviceId '') is always first: the recording path sends no
 * deviceId constraint when '' is chosen, which is the OS default mic.
 */
export async function listAudioInputs(): Promise<InputDevice[]> {
  const enumerate = navigator.mediaDevices?.enumerateDevices?.bind(navigator.mediaDevices);
  if (!enumerate) {
    // No mediaDevices (silent-mode shells, odd sandboxes): default only.
    return [{ deviceId: '', label: 'System default' }];
  }
  const devices = await enumerate();
  let n = 0;
  return [
    { deviceId: '', label: 'System default' },
    ...devices
      .filter((d) => d.kind === 'audioinput')
      .map((d) => ({
        deviceId: d.deviceId,
        label: d.label !== '' ? d.label : `Microphone ${++n}`,
      })),
  ];
}

// ---------------------------------------------------------------------------
// Persistence (localStorage `omnijam-input-id`)
// ---------------------------------------------------------------------------

/** localStorage key for the persisted input choice. Never deleted: an
 * explicit '' (System default) is a meaningful stored value. */
export const INPUT_ID_KEY = 'omnijam-input-id';

type GetStorage = { getItem(key: string): string | null };
type SetStorage = { setItem(key: string, value: string): void };

/**
 * Read the persisted input id. Missing key → '' (System default, same as a
 * fresh profile). Unreadable storage (private mode, sandboxed frame) → ''
 * and no throw — a persistence failure must never block boot or recording.
 */
export function loadStoredInputId(storage: GetStorage = localStorage): string {
  try {
    const raw = storage.getItem(INPUT_ID_KEY);
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

/**
 * Persist the input id. '' is written explicitly (never a key delete) so a
 * deliberate System-default choice survives reloads too. Storage failures
 * are swallowed: the choice just stays session-only.
 */
export function saveInputId(deviceId: string, storage: SetStorage = localStorage): void {
  try {
    storage.setItem(INPUT_ID_KEY, deviceId);
  } catch {
    // Full or blocked storage — nothing to do; recording still works.
  }
}

/**
 * Validate a stored id against the enumerated device list. A stale id
 * (device unplugged, Chromium rotating ids) degrades to '' = System
 * default; a still-listed id is returned untouched. Callers must keep the
 * stored value in storage — only the SELECT degrades, the device may come
 * back (same rule as the output sink).
 */
export function resolveStoredInputId(stored: string, inputs: InputDevice[]): string {
  if (stored === '') return '';
  return inputs.some((d) => d.deviceId === stored) ? stored : '';
}

// ---------------------------------------------------------------------------
// Permission state
// ---------------------------------------------------------------------------

export type MicPermission = 'granted' | 'denied' | 'prompt';

/**
 * Query the mic permission state. Browsers without the Permissions API for
 * 'microphone' (Safari, older Firefox — query throws or the API is absent)
 * resolve to 'prompt': the honest default, because the record attempt will
 * trigger the real browser prompt either way.
 */
export async function queryMicPermission(): Promise<MicPermission> {
  try {
    const q = navigator.permissions?.query?.bind(navigator.permissions);
    if (!q) return 'prompt';
    const status = await q({ name: 'microphone' as PermissionName });
    return status.state === 'granted' || status.state === 'denied' ? status.state : 'prompt';
  } catch {
    return 'prompt';
  }
}

/**
 * Subscribe to mic permission changes. Returns a detach function; browsers
 * without the API get a no-op subscription that still reports the current
 * state once. Callback never throws into the caller's boot path.
 */
export function subscribeMicPermission(onChange: (state: MicPermission) => void): () => void {
  let detached = false;
  let status: PermissionStatus | null = null;
  const listener = (): void => {
    if (!detached && status) onChange(queryState(status));
  };
  try {
    const q = navigator.permissions?.query?.bind(navigator.permissions);
    if (q) {
      void q({ name: 'microphone' as PermissionName })
        .then((s) => {
          if (detached) return;
          status = s;
          s.addEventListener('change', listener);
          onChange(queryState(s));
        })
        .catch(() => onChange('prompt'));
      return () => {
        detached = true;
        status?.removeEventListener('change', listener);
      };
    }
  } catch {
    // Fall through to the no-op subscription below.
  }
  onChange('prompt');
  return () => {
    detached = true;
  };
}

function queryState(status: PermissionStatus): MicPermission {
  return status.state === 'granted' || status.state === 'denied' ? status.state : 'prompt';
}

/**
 * True for the rejections that mean "the user (or the OS) blocked the mic":
 * the record attempt must surface the allow-it-in-the-address-bar message,
 * not a generic Mic failed note. Never true for device-missing errors.
 */
export function isMicDeniedError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return name === 'NotAllowedError' || name === 'SecurityError';
}
