/**
 * Audio output device selection (setSinkId), non-UI layer.
 *
 * setSinkId is LIVE on a running AudioContext: swapping the sink id does not
 * stop the transport and never requires recreating the context. Callers must
 * NOT stop/restart the engine or rebuild the audio graph to change device —
 * applySink() on the existing context is the whole swap.
 */

export interface OutputDevice {
  deviceId: string;
  label: string;
}

/**
 * Structural type for a sink-capable context. TS's lib.dom here predates
 * setSinkId, so we carry our own declaration instead of reaching for it.
 */
export type SinkContext = AudioContext & { setSinkId?: (sinkId: string) => Promise<void> };

/** True only when the context supports setSinkId (Chromium 110+). */
export function isSinkSupported(ctx: SinkContext): boolean {
  return typeof ctx.setSinkId === 'function';
}

/**
 * Enumerate audio output devices. Labels are only populated after a mic or
 * camera permission grant; before that Chromium reports label === '' —
 * synthesize a stable "Device 1..n" from enumeration order. A "System
 * default" entry (deviceId '') is always first: the app creates its
 * AudioContext with no explicit device, so '' means the OS default, and
 * setSinkId('') returns to it.
 */
export async function listAudioOutputs(): Promise<OutputDevice[]> {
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
      .filter((d) => d.kind === 'audiooutput')
      .map((d) => ({
        deviceId: d.deviceId,
        label: d.label !== '' ? d.label : `Device ${++n}`,
      })),
  ];
}

export type SinkResult =
  | { status: 'ok' }
  | { status: 'unsupported' }
  | { status: 'notsupported-error'; message: string }
  | { status: 'invalidstate-error'; message: string }
  /** Unexpected failure (a bug): message goes to the status line, never unhandled. */
  | { status: 'error'; message: string };

/**
 * Swap the output device on a LIVE context. No transport stop, no context
 * recreation — setSinkId reroutes playback mid-run. Returns a discriminated
 * result instead of throwing so the UI can put failures in the status line.
 *
 * RESOLUTION IS NECESSARY, NOT SUFFICIENT (Chromium gap): a resolved
 * setSinkId does not prove the endpoint produces sound — Chromium can
 * resolve for a device that then fails to open (unplugged, driver reset),
 * leaving the graph silent while the picker shows the new device. There is
 * no in-page API to probe the audible endpoint (the resolution carries no
 * handle), so callers treat resolution as the best available signal:
 * success = the picker follows the resolution, failure = revert + status.
 * True audio-truth probing only exists on the native host (Rust reports
 * open.device for the stream it actually opened).
 */
export async function applySink(ctx: SinkContext, deviceId: string): Promise<SinkResult> {
  const setSinkId = ctx.setSinkId;
  if (typeof setSinkId !== 'function') return { status: 'unsupported' };
  try {
    await setSinkId.call(ctx, deviceId);
    return { status: 'ok' };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const message = err instanceof Error ? err.message : String(err);
    if (name === 'NotSupportedError') {
      return { status: 'notsupported-error', message };
    }
    if (name === 'InvalidStateError') {
      return { status: 'invalidstate-error', message };
    }
    // Anything else is a bug — surface it in the status line, never as an
    // unhandled page error.
    return { status: 'error', message };
  }
}

// ---------------------------------------------------------------------------
// Persistence (localStorage `omnijam-sink-id`)
// ---------------------------------------------------------------------------

/** localStorage key for the persisted output choice. Never deleted: an
 * explicit '' (System default) is a meaningful stored value. */
export const SINK_ID_KEY = 'omnijam-sink-id';

type GetStorage = { getItem(key: string): string | null };
type SetStorage = { setItem(key: string, value: string): void };

/**
 * Read the persisted sink id. Missing key → '' (System default, same as a
 * fresh profile). Unreadable storage (private mode, sandboxed frame) → ''
 * and no throw — a persistence failure must never block boot or audio.
 */
export function loadStoredSinkId(storage: GetStorage = localStorage): string {
  try {
    const raw = storage.getItem(SINK_ID_KEY);
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

/**
 * Persist the sink id. '' is written explicitly (never a key delete) so a
 * deliberate System-default choice survives reloads too. Storage failures
 * are swallowed: the choice just stays session-only.
 */
export function saveSinkId(deviceId: string, storage: SetStorage = localStorage): void {
  try {
    storage.setItem(SINK_ID_KEY, deviceId);
  } catch {
    // Full or blocked storage — nothing to do; audio keeps playing.
  }
}

/**
 * Validate a stored id against the enumerated device list. A stale id
 * (device unplugged, Chromium rotating ids) degrades to '' = System
 * default; a still-listed id is returned untouched.
 */
export function resolveStoredSinkId(stored: string, outputs: OutputDevice[]): string {
  if (stored === '') return '';
  return outputs.some((d) => d.deviceId === stored) ? stored : '';
}

// ---------------------------------------------------------------------------
// Boot-time gesture retry (Chromium requires a user gesture for setSinkId on
// a running context)
// ---------------------------------------------------------------------------

/** The two rejections Chromium raises for a gesture-less setSinkId on a
 * running context. Both mean "try again after a pointerdown", not "give up". */
export function isGestureBlocked(result: SinkResult): boolean {
  return result.status === 'notsupported-error' || result.status === 'invalidstate-error';
}

/**
 * Register a one-shot capture `pointerdown` retry. `apply` runs on the first
 * pointerdown; if it comes back gesture-blocked the listener re-arms (so a
 * gesture consumed by another surface doesn't burn the retry) up to
 * `maxRearms` times — past that the still-blocked result is delivered with
 * `rearmed: false` as a FINAL failure so the caller can write its status
 * note and give up. Any other outcome — or success — leaves the listener
 * detached. Returns the detach function; callers must run it on unmount and
 * whenever the intended sink becomes obsolete, so the retry can never fire
 * late.
 */
export function attachSinkGestureRetry(
  target: EventTarget,
  apply: () => Promise<SinkResult>,
  onOutcome: (result: SinkResult, rearmed: boolean) => void,
  maxRearms = Infinity,
): () => void {
  let rearms = 0;
  const handler = (): void => {
    detach();
    void apply().then(
      (res) => {
        if (isGestureBlocked(res) && rearms < maxRearms) {
          rearms += 1;
          attach(); // still gesture-gated — re-arm for the next pointerdown
          onOutcome(res, true);
        } else {
          onOutcome(res, false); // success, non-gesture failure, or re-arm budget spent: stay detached
        }
      },
      (err: unknown) => {
        // apply() should return a mapped SinkResult, never reject — but a
        // rejection here must never become an unhandled page error.
        const message = err instanceof Error ? err.message : String(err);
        onOutcome({ status: 'error', message }, false);
      },
    );
  };
  const attach = (): void => {
    // Options object, not the boolean capture overload: identical semantics
    // in browsers, and the only form Node's EventTarget removes correctly.
    target.addEventListener('pointerdown', handler, { capture: true });
  };
  const detach = (): void => {
    target.removeEventListener('pointerdown', handler, { capture: true });
  };
  attach();
  return detach;
}
