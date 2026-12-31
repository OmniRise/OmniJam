import { useEffect, useRef, useState } from 'react';
import type { JSX, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import {
  activeTakeOf,
  anyArmedMonitor,
  clampFadeMs,
  clipOverlapsSpan,
  clampTrim,
  clipEnd,
  countInBarsFrom,
  countInBarsRemaining,
  countInTrim,
  deleteTake,
  duplicateClipAt,
  engineClipsOf,
  // ----- instruments ----- (v0.3-M3a) per-track synth voice + engine push.
  AUDITION_DUR_SAMPLES,
  DEFAULT_INSTRUMENT,
  INSTRUMENT_NAMES,
  instrumentFrom,
  midiClipPushArrays,
  trackInstrument,
  trackPatchId,
  type InstrumentName,
  evictTakeByClipId,
  formatCountIn,
  formatElapsed,
  formatPosition,
  hearChipLabel,
  hearChoiceFrom,
  hearWantsClick,
  hearWantsSelf,
  landRecording,
  makeTrack,
  makeInitialProject,
  getMidiLastInput,
  isMidiTrack,
  midiClipFromCapture,
  midiClipAddNote,
  midiClipDeleteNotes,
  midiClipDuplicateNotes,
  midiClipEditNotes,
  midiClipEnd,
  midiQuantizeFrom,
  type MidiCaptureEvent,
  newMidiNoteId,
  MAX_TRACKS,
  nextTakeName,
  projectLength,
  promoteTake,
  reconcileTakes,
  SAMPLE_RATE,
  sameClipList,
  setMidiLastInput,
  snapToGrid,
  splitClipAt,
  takeLaneLabel,
  takeLandedLength,
  takeStartSample,
  toggleSnapMode,
  anyMonitorAlways,
  PR_MAX_MIDI_EVENTS,
  type Clip,
  type HearChoice,
  type MidiClip,
  type MidiNoteEdit,
  type MonitorMode,
  type Project,
  type SnapMode,
  type Track,
} from '../state/project.js';
import { TimelineView, TRACK_HEIGHT, RULER_H, dropLaneAt, resolveDropLane } from '../canvas/timeline.js';
// ----- pianoroll ----- (v0.3-M2a) the bottom-drawer MIDI editor canvas +
// its scale tables (the one place scale math lives).
import { PianoRollView, PR_ROOT_NAMES, PR_SCALES, pitchName, type PrScale } from '../canvas/pianoroll.js';
import { Segmented } from '../ui/Segmented.js';
import { createStudioHost, type StudioHost } from '../audio/host-factory.js';
import {
  applySink,
  attachSinkGestureRetry,
  isGestureBlocked,
  isSinkSupported,
  listAudioOutputs,
  loadStoredSinkId,
  resolveStoredSinkId,
  saveSinkId,
  type OutputDevice,
} from '../audio/sink.js';
import {
  isMicDeniedError,
  listAudioInputs,
  loadStoredInputId,
  resolveStoredInputId,
  saveInputId,
  subscribeMicPermission,
  type InputDevice,
} from '../audio/input.js';
import { downmix, isAudioFile, isMidiFile, splitDroppedFiles, trackNameFromFile } from '../io/import.js';
// ----- midi ----- (v0.3-M1) SMF import + MIDI clip ids.
import { newMidiClipId, smfToProjectTracks, SMF_MAX_BYTES } from '../io/midi.js';
import { ExportDialog } from './ExportDialog.js';
import {
  canRedo,
  canUndo,
  futureLength,
  pastLength,
  pushHistory,
  redo as redoHistory,
  undo as undoHistory,
} from '../state/history.js';
import {
  AUTOSAVE_DEBOUNCE_MS,
  AUTOSAVE_SLOT,
  deleteSlot,
  formatAutosaveAge,
  initStorage,
  listSlots,
  loadProject,
  newestManualUpdated,
  restoreProject,
  saveProject,
  setStorageNotifier,
  type SlotInfo,
} from '../io/storage.js';
import { parseProjectFileText, readProjectFile, serializeProject, writeProjectFile } from '../io/project-file.js';
import { TEMPLATES, loadTemplate } from '../io/templates.js';
import { SlotMenu, slotDisplayName, type MenuMode } from './SlotMenu.js';
import { ClipInspector } from './ClipInspector.js';
import type { ChangeEvent } from 'react';
import type { FxParams } from '../engine-bridge/types.js';
import { SessionMenu, WindowButtons, dragRegion } from '../native/HeaderNative.js';
import { UpdaterChip } from '../native/UpdaterChip.js';
import {
  errText,
  getLaunchProjectPath,
  installCloseGuard,
  isNative,
  loadRecents,
  onOpenPathEvent,
  pathBasename,
  pushRecent,
  readProjectDialog,
  readProjectPath,
  saveProjectDialog,
  writeProjectPath,
  type CloseChoice,
  type RecentProject,
} from '../native/tauri.js';

/** The Autosaved note yields the status line to action feedback for this long. */
const AUTOSAVE_STATUS_YIELD_MS = 4500;

/** ----- input picker (In) ----- Denied-mic guidance: tooltip AND status line. */
const MIC_DENIED_MSG = 'Microphone blocked — allow mic for this site in the address-bar lock icon settings';

/**
 * Live input level meter: 4 teal segments driven by RMS from the host's
 * mic-source analyser. The component mounts only while a take is open and
 * unmounts on disarm — idle cost is zero (no rAF, no analyser work). A flat
 * bar while the take rolls IS the diagnostic: the device produces no
 * samples, so the mic path is dead. Levels write straight to the DOM
 * (data-level + aria-valuenow + segment classes) — no per-frame React
 * render.
 */
function InputMeter({ hostRef }: { hostRef: RefObject<StudioHost | null> }): JSX.Element {
  const meterRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let raf = 0;
    let buf: Float32Array<ArrayBuffer> | null = null;
    const tick = (): void => {
      const el = meterRef.current;
      const host = hostRef.current;
      const analyser = host?.inputAnalyser ?? null;
      // Two meter taps: WebAudio reads RMS off the mic analyser; the native
      // host approximates the level from the capture envelope's newest
      // min/max pair (no analyser exists in the cpal path).
      const db =
        host?.isNative && host.inputLevelDb
          ? host.inputLevelDb()
          : analyser
            ? (() => {
                if (buf === null || buf.length !== analyser.fftSize) {
                  buf = new Float32Array(analyser.fftSize);
                }
                analyser.getFloatTimeDomainData(buf);
                let sum = 0;
                for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
                return 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
              })()
            : null;
      if (el && db !== null) {
        // 4 segments at -60 / -36 / -24 / -12 dB RMS — speech sits in 2-3,
        // a hot take hits 4, silence (or a dead path) stays at 0.
        const level = db > -12 ? 4 : db > -24 ? 3 : db > -36 ? 2 : db > -60 ? 1 : 0;
        el.dataset.level = String(level);
        el.setAttribute('aria-valuenow', String(level));
        const segs = el.children;
        for (let i = 0; i < segs.length; i++) segs[i].classList.toggle('on', i < level);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [hostRef]);
  return (
    <div
      ref={meterRef}
      className="oj-meter"
      role="meter"
      aria-label="input level"
      aria-valuemin={0}
      aria-valuemax={4}
      aria-valuenow={0}
      data-level="0"
    >
      <i />
      <i />
      <i />
      <i />
    </div>
  );
}

/** OmniJam Studio — the DAW screen. Phase P2: playback, timeline, import, export, mixer, FX. */
export default function Studio() {
  const [project, setProject] = useState<Project>(() => makeInitialProject());
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selTrack, setSelTrack] = useState(0);
  const [fxOpen, setFxOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  // ----- record ux 1 ----- per-track self-monitor lives IN the project
  // (Track.monitor, Auto mapping: audible while armed+recording) — no
  // component-level flag. After every arm/monitor mutation the EFFECTIVE
  // state (any armed track wants it) is pushed to the host via pushMonitor.
  const [dragOver, setDragOver] = useState(false);
  const [dropHint, setDropHint] = useState<{ track: number; x: number; name: string } | null>(null);
  const [status, setStatus] = useState('Loading engine…');
  // Output device picker. Probed once the host is up: 'hidden' in silent
  // mode (no AudioContext exists to retarget), 'unsupported' when the
  // browser lacks setSinkId, 'supported' → the select drives applySink on
  // the live context. sinkValue is the device id ACTUALLY in effect (last
  // successful apply) — a failed apply must leave both it and the select
  // showing the previous device.
  const [sinkState, setSinkState] = useState<'supported' | 'unsupported' | 'hidden'>('hidden');
  const [outputs, setOutputs] = useState<OutputDevice[]>([{ deviceId: '', label: 'System default' }]);
  const [sinkValue, setSinkValue] = useState('');
  // ----- input picker (In) -----
  // Input device picker + mic permission truth. inputState: 'silent' = no
  // audio stack (select visible but disabled, honest tooltip), 'denied' =
  // permission blocked (tooltip + status note on the record attempt), 'ok'
  // covers granted AND prompt (the record attempt triggers the prompt).
  // inputValue is the id the NEXT take opens — applied lazily by
  // getUserMedia at record start, so unlike the Out picker there is no
  // live-apply step and a change can never fail mid-session.
  const [inputState, setInputState] = useState<'ok' | 'denied' | 'silent'>('ok');
  const [inputs, setInputs] = useState<InputDevice[]>([{ deviceId: '', label: 'System default' }]);
  const [inputValue, setInputValue] = useState('');
  /** Mirrors for the __oj probe hook (effect with [] deps must stay fresh). */
  const inputValueRef = useRef(inputValue);
  const inputStateRef = useRef(inputState);
  /** Boot-restore pending: the persisted id awaiting a gesture-gated retry.
   * The select keeps showing this value until the apply succeeds or is
   * abandoned; a manual picker change clears it and detaches the retry. */
  const sinkPendingRef = useRef<string | null>(null);
  /** Detach fn for the boot gesture retry; null once detached for good. */
  const sinkRetryDetachRef = useRef<(() => void) | null>(null);
  /** ----- input picker (In) ----- Detach fn for the mic permission listener. */
  const micPermissionDetachRef = useRef<(() => void) | null>(null);
  /** ----- input picker (In) ----- True once boot declares no audio stack: the
   * permission subscription must not then flip the state back to 'ok'. */
  const inputSilentRef = useRef(false);
  /** Mirrors for the __oj probe hook (effect with [] deps must stay fresh). */
  const sinkValueRef = useRef(sinkValue);
  const sinkStateRef = useRef(sinkState);
  /** Which topbar slot menu is open, if any. */
  /** Which header popover is open ('session' = the native Session menu). */
  type TopMenu = MenuMode | 'session';
  const [menu, setMenu] = useState<TopMenu | null>(null);
  /** Track index whose comping lane popover is open (null = none open). */
  const [takesOpenIdx, setTakesOpenIdx] = useState<number | null>(null);
  /** Slot summaries for the menus, refreshed on every open. */
  const [slots, setSlots] = useState<SlotInfo[]>([]);
  /** True while the boot-time "Autosave found" banner is on the status line. */
  const [autosaveFound, setAutosaveFound] = useState(false);
  // Recording latency compensation: 'auto' or a pinned 0-500 ms value.
  // Mirrored to localStorage `omnijam-latency-ms` — the engine reads it at
  // startRecording(), so a change applies to the NEXT take only.
  const [latencyMs, setLatencyMs] = useState<string>(() => {
    try {
      const raw = localStorage.getItem('omnijam-latency-ms');
      if (raw !== null && raw !== 'auto') {
        const ms = Number(raw);
        if (Number.isFinite(ms) && ms >= 0 && ms <= 500) return String(ms);
      }
    } catch {
      // No localStorage — keep the default.
    }
    return 'auto';
  });

  const hostRef = useRef<StudioHost | null>(null);
  // ----- instruments ----- probe counters (audible-path proof: pushed midi
  // clips, audition fires, auditions the host actually rendered).
  const instrProbeRef = useRef({ pushed: 0, auditions: 0, auditionRendered: 0 });
  /** Native audio round-trip estimate (ms) — feeds the latency 'auto' label. */
  const [nativeEstMs, setNativeEstMs] = useState<number | null>(null);
  // ----- rec depth ----- (wave 5) latency panel (native): open state +
  // loopback test progress/result. The panel surfaces the round-trip
  // estimate, a manual ±ms offset (same localStorage key as the web
  // select), and the loopback helper; it always says the offset applies to
  // the NEXT take (engine contract — the offset resolves at record start).
  const [latPanelOpen, setLatPanelOpen] = useState(false);
  /** Free-typing draft for the manual offset field (persisted when valid). */
  const [latDraft, setLatDraft] = useState<string>('');
  const [loopback, setLoopback] = useState<{
    running: boolean;
    ok?: boolean;
    ms?: number | null;
    confidence?: number;
    note?: string;
  }>({ running: false });
  // ----- rec depth ----- (wave 5) first-time headphones warning: a
  // dismissible chip when monitoring FIRST turns on (speaker feedback
  // risk). The dismissal persists (localStorage) — it is a first-contact
  // affordance, not a nag.
  const [monWarnOpen, setMonWarnOpen] = useState(false);
  const monWarnAcked = (): boolean => {
    try {
      return localStorage.getItem('omnijam-monitor-warn-acked') === '1';
    } catch {
      return false; // no storage: the chip still shows once per session
    }
  };
  /** Native output buffer preference in frames ('0' = host default). */
  const [bufferPref, setBufferPref] = useState<string>('0');
  /** Mirror for the Escape handler: the export dialog owns Escape while it
   * is open — the clip inspector must not also close on the same key. */
  const exportOpenRef = useRef(false);
  /** Result of the boot-time storage probe, so the Ready status can keep the
   * "IDB unavailable" message visible if the probe settles first. */
  const storageOkRef = useRef<boolean | null>(null);
  const timelineRef = useRef<TimelineView | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const posRef = useRef(0);
  const posLabelRef = useRef<HTMLSpanElement | null>(null);
  /** Record readout (`● 0:07.4`) — textContent-driven, no per-frame render. */
  const recReadoutRef = useRef<HTMLSpanElement | null>(null);
  // ----- hear choice ----- (wave 6) the transport "hearing:" chip — updated
  // per frame by the position sampler (direct DOM, no re-render).
  const hearChipRef = useRef<HTMLSpanElement | null>(null);
  // ----- hear choice ----- (wave 6) the click state the RECORD FLOW imposed
  // on the engine (the push effect never touches click while recRef is set,
  // so a mid-take metronome toggle must not change what the chip reports —
  // the engine really keeps the take-long state until stopRec restores).
  const hearFlowRef = useRef<{ clickEnabled: boolean; clickWindowed: boolean }>({
    clickEnabled: false,
    clickWindowed: false,
  });
  const playingRef = useRef(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const recInfoRef = useRef<{ idx: number; startPos: number; trim: number } | null>(null);
  /** Latest project/recording/selection for handlers that must not be stale. */
  const projectRef = useRef(project);
  const recRef = useRef(false);
  const selectedClipRef = useRef<string | null>(null);
  projectRef.current = project;
  recRef.current = recording;
  selectedClipRef.current = selectedClipId;
  exportOpenRef.current = exportOpen;
  sinkValueRef.current = sinkValue;
  sinkStateRef.current = sinkState;
  inputValueRef.current = inputValue;
  inputStateRef.current = inputState;

  // ----- midi in ----- (W9b) native-only MIDI In: the ONE global input
  // feeds the single armed MIDI track (the stated limit). Web: everything
  // here is inert — the picker is not rendered and the flows never branch.
  const [midiInputs, setMidiInputs] = useState<string[]>([]);
  const [midiOpen, setMidiOpen] = useState<string | null>(null);
  const midiOpenRef = useRef<string | null>(null);
  const midiDroppedRef = useRef(0);
  const midiCapRef = useRef<{ idx: number; clipStart: number; events: MidiCaptureEvent[] } | null>(null);
  midiOpenRef.current = midiOpen;

  const changeMidiIn = async (name: string): Promise<void> => {
    const h = hostRef.current;
    if (!h?.midiInOpen) return;
    try {
      if (name === '') {
        await h.midiInClose?.();
        setMidiOpen(null);
        setMidiLastInput('');
        setStatus('MIDI In: off');
        return;
      }
      const res = await h.midiInOpen(name);
      // Exact-name law: the reply's device is the truth, never the request.
      if (res?.open && res.device) {
        setMidiOpen(res.device);
        setMidiLastInput(res.device);
        setStatus(`MIDI In: ${res.device}`);
      } else {
        setStatus(`MIDI input ${name} could not open — keeping ${midiOpenRef.current ?? 'off'}`);
      }
    } catch (e) {
      setStatus(`MIDI input ${name} could not open (${String(e)}) — keeping ${midiOpenRef.current ?? 'off'}`);
    }
  };

  // ----- midi in ----- device discovery + last-device reconnect. Runs once;
  // hot-plug re-scan is a deferred edge case (the board lists it).
  useEffect(() => {
    const h = hostRef.current;
    const midiList = h?.midiInputs;
    if (!h?.isNative || !midiList) return;
    let dead = false;
    void (async () => {
      try {
        const list = await midiList();
        if (dead) return;
        const real = list.filter((n) => !n.startsWith('<'));
        setMidiInputs(real);
        const want = getMidiLastInput();
        if (want && real.includes(want)) {
          const res = await h.midiInOpen?.(want);
          if (!dead && res?.open && res.device) {
            setMidiOpen(res.device);
            setStatus(`MIDI In: ${res.device}`);
          }
        } else if (want && !real.includes(want)) {
          setStatus(`Saved MIDI input refused (${want} not present) — MIDI In off`);
        } else if (real.length === 0) {
          setStatus('No MIDI inputs found — plug in a keyboard and pick MIDI In');
        }
      } catch (e) {
        if (!dead) setStatus(`MIDI In unavailable: ${String(e)}`);
      }
    })();
    return () => {
      dead = true;
      void hostRef.current?.midiInClose?.();
    };
  }, []);

  // Boot the audio host once: createStudioHost picks the backend behind
  // `isNative && nativeAudio` — the Rust cpal host inside Tauri, the
  // unchanged WebAudio path everywhere else (fallback note included).
  useEffect(() => {
    let disposed = false;
    void createStudioHost()
      .then((picked) => {
        if (disposed) {
          picked.host.dispose();
          return null;
        }
        hostRef.current = picked.host;
        return picked.host.start().then(() => picked);
      })
      .then((picked) => {
        if (!picked || disposed) return;
        const host = picked.host;
        // ----- backend chip removal -----
        // backendLabel state deleted: the status line below is the single
        // honest backend surface. Every boot outcome reports there —
        // native ok ('Ready (native audio — device)'), fallback with the
        // verbatim reason, the omnijam-native-audio=off kill-switch note,
        // and plain web ('Ready'; WebAudio is the only backend).
        setReady(true);
        const mode = host.audioMode;
        const base =
          mode === 'silent'
            ? 'Ready — no audio device (silent playback; edit + export work)'
            : mode === 'chunk'
              ? 'Ready (compat audio)'
              : mode === 'native'
                ? `Ready (native audio — ${host.nativeDevice?.()?.name ?? 'device'})`
                : 'Ready';
        // Honest backend line: a fallback note lands verbatim.
        const baseLine = picked.note !== '' ? `${base} — ${picked.note}` : base;
        // Autosave-found banner: surface it, never auto-restore over a
        // session the user may have started — restoring is a manual Open.
        if (storageOkRef.current === false) {
          setStatus(`${baseLine} — autosave unavailable (IndexedDB blocked)`);
        } else {
          setStatus(baseLine);
          // ----- autosave ----- crash-recovery gap: when the autosave is
          // NEWER than the newest explicit save/load slot (or none exists),
          // the banner states the gap and both exits — Open (restore via
          // the Open menu) or Discard (delete the snapshot, same menu).
          // An autosave OLDER than the newest slot is stale work the user
          // already surpassed — the banner keeps the plain restore wording.
          void Promise.all([loadProject(AUTOSAVE_SLOT), listSlots()]).then(([rec, slotRows]) => {
            if (disposed || !rec) return;
            setAutosaveFound(true);
            const newestManual = newestManualUpdated(slotRows);
            if (newestManual === null || rec.updatedAt > newestManual) {
              setStatus(`Autosave from ${formatAutosaveAge(rec.updatedAt)} — Open or Discard`);
            } else {
              setStatus('Autosave found — click Open to restore');
            }
          });
        }
        if (host.isNative && host.listOutputs && host.listInputs) {
          // Native device pickers: enumeration comes from the Rust cpal
          // side (ids ARE device names), no permission prompt, no
          // setSinkId — a pick retargets the stream. Boot restore mirrors
          // the web staleness rule; a refused stored device degrades to
          // System default with a status note (no gesture retry exists).
          setSinkState('supported');
          setBufferPref(String(host.bufferPreference?.() ?? 0));
          setNativeEstMs(host.roundTripEstMs?.() ?? null);
          void host
            .listOutputs()
            .then((list) => {
              setOutputs(list);
              if (disposed) return;
              const stored = loadStoredSinkId();
              const target = resolveStoredSinkId(stored, list);
              setSinkValue(target);
              if (target !== '') {
                void host.applyOutput?.(target).then((res) => {
                  if (disposed) return;
                  if (!res.ok) {
                    setSinkValue('');
                    setStatus(`Saved output device refused (${res.error ?? 'error'}) — using System default`);
                  } else {
                    setNativeEstMs(host.roundTripEstMs?.() ?? null);
                  }
                });
              }
            })
            .catch(() => undefined);
          void host
            .listInputs()
            .then((list) => {
              if (disposed) return;
              setInputs(list);
              setInputValue(resolveStoredInputId(loadStoredInputId(), list));
            })
            .catch(() => undefined);
          return;
        }
          // Output picker capability probe. Silent mode has no context at
          // all — the picker stays hidden. With a context, setSinkId decides
          // supported vs disabled; enumeration fills the option list (labels
          // arrive only post-permission, the sink module placeholders the
          // rest).
          const ctx = host.audioContext;
          if (mode === 'silent' || !ctx) {
            setSinkState('hidden');
            // ----- input picker (In) -----
            // No audio stack: the In picker stays visible but disabled with
            // an honest tooltip (same committed behavior as the Out picker).
            inputSilentRef.current = true; // permission events must not un-silence this
            setInputState('silent');
          } else if (isSinkSupported(ctx)) {
            setSinkState('supported');
            // Enumeration must settle BEFORE the restore: the staleness
            // check compares the stored id against the real device list,
            // and the select needs its options before it can show a value.
            void listAudioOutputs()
              .catch(() => [{ deviceId: '', label: 'System default' }]) // default-only fallback
              .then((list) => {
                setOutputs(list);
                if (disposed) return;
                // Boot restore, strictly after the context exists. A stored
                // id the device list no longer knows degrades to System
                // default and only updates the select — the stored value is
                // never deleted (the device may come back).
                const stored = loadStoredSinkId();
                const target = resolveStoredSinkId(stored, list);
                sinkPendingRef.current = target;
                setSinkValue(target);
                const restoreFailed = (why: string): void => {
                  sinkRetryDetachRef.current?.(); // no-op if already detached
                  sinkRetryDetachRef.current = null;
                  sinkPendingRef.current = null;
                  setSinkValue(''); // default output, select follows
                  setStatus(`${why} — using System default`);
                };
                void applySink(ctx, target).then((res) => {
                  if (disposed) return;
                  if (res.status === 'ok') {
                    sinkPendingRef.current = null;
                  } else if (isGestureBlocked(res)) {
                    // Chromium refused a gesture-less setSinkId on the
                    // running context: retry on the next pointerdown. The
                    // select keeps showing the intended value while pending.
                    // A no-op apply (user picked another device meanwhile)
                    // reports ok so the listener detaches without reverting
                    // the user's newer choice.
                    sinkRetryDetachRef.current = attachSinkGestureRetry(
                      window,
                      () => (sinkPendingRef.current === target ? applySink(ctx, target) : Promise.resolve({ status: 'ok' })),
                      (r, rearmed) => {
                        if (disposed) return;
                        if (r.status === 'ok') {
                          if (sinkPendingRef.current === target) sinkPendingRef.current = null;
                        } else if (!rearmed) {
                          restoreFailed('Saved output device refused');
                        }
                      },
                      2, // two re-arms, then the blocked result is final (bounded retry chain)
                    );
                  } else {
                    restoreFailed('Saved output device unavailable');
                  }
                });
              });
          } else {
            setSinkState('unsupported');
          }
          // ----- input picker (In) -----
          // Enumerate inputs + subscribe to permission changes whenever an
          // audio stack exists — independent of the sink probe (the input
          // path needs no setSinkId). Enumeration settles BEFORE the
          // restore: the staleness check compares the stored id against
          // the real list, and the select needs its options first.
          const detachMicPermission = subscribeMicPermission((state) => {
            // No audio stack: permission is meaningless — keep the honest
            // 'silent' truth (select disabled) no matter what fires here.
            if (disposed || inputSilentRef.current) return;
            setInputState(state === 'denied' ? 'denied' : 'ok');
            if (state === 'granted') {
              // Labels unlock at grant: fill real names into the open select
              // (the browser rule — pre-grant enumeration hides them).
              void listAudioInputs()
                .then((list) => {
                  if (!disposed) setInputs(list);
                })
                .catch(() => undefined);
            }
          });
          void listAudioInputs()
            .catch(() => [{ deviceId: '', label: 'System default' }]) // default-only fallback
            .then((list) => {
              if (disposed) return;
              setInputs(list);
              // Boot restore, select-only: a stored id the list no longer
              // knows degrades the SELECT to System default; the stored
              // value is never deleted (the device may come back).
              // getUserMedia re-validates the id at record start, with the
              // one-shot fallback naming the degradation if it is dead.
              setInputValue(resolveStoredInputId(loadStoredInputId(), list));
            });
          micPermissionDetachRef.current = detachMicPermission;
      })
      .catch((e: unknown) => {
        setStatus(`Engine failed: ${String(e)}`);
        setSinkState('hidden'); // no working host → nothing to retarget
        setInputState('silent'); // no working host → no mic path either
      });
    return () => {
      disposed = true;
      micPermissionDetachRef.current?.(); // never leave the permission listener attached
      micPermissionDetachRef.current = null;
      sinkRetryDetachRef.current?.(); // never leave the pointerdown retry armed
      sinkRetryDetachRef.current = null;
      sinkPendingRef.current = null;
      hostRef.current?.dispose();
      hostRef.current = null;
    };
  }, []);

  // Playhead/playing-state sampler (no per-frame React re-render: direct DOM).
  // While a take captures, the same tick feeds the timeline's live region
  // and the record readout — recording visibility rides this existing loop,
  // never its own rAF.
  useEffect(() => {
    let raf = 0;
    const tick = (): void => {
      const host = hostRef.current;
      if (host?.ready) {
        const pos = host.position();
        const isPlaying = host.isPlaying();
        posRef.current = pos;
        if (isPlaying !== playingRef.current) {
          playingRef.current = isPlaying;
          setPlaying(isPlaying);
        }
        timelineRef.current?.setPosition(pos, isPlaying);
        prViewRef.current?.setPosition(pos, isPlaying); // ----- pianoroll ----- playhead rides the same sampler
        if (posLabelRef.current) {
          // ----- record ux 2 -----: during a count-in the transport reads
          // as a NEGATIVE bars·beats·sixteenths countdown toward the capture
          // downbeat (Ableton pattern). The engine clock cannot run negative
          // (position() is a non-negative sample counter, seeks clamp at 0),
          // so this is UI-computed over the SAME window the trim cuts —
          // formatCountIn returns '' once the capture starts, and the
          // regular m:ss.d position resumes.
          const cin =
            recRef.current && recInfoRef.current
              ? formatCountIn(pos, recInfoRef.current.startPos, recInfoRef.current.trim, project.tempo)
              : '';
          posLabelRef.current.textContent = cin !== '' ? cin : formatPosition(pos, project.tempo);
        }
        // Live take visibility: the region anchor is takeStartSample — the
        // SAME computation the landing uses — so the drawn region hands off
        // pixel-exact to the landed clip (latency offset included).
        const info = recInfoRef.current;
        if (recRef.current && info) {
          const cap = host.captureInfo();
          const landed = takeLandedLength(cap.samples, info.trim);
          timelineRef.current?.setLiveTake({
            track: info.idx,
            start: takeStartSample(info.startPos, info.trim, host.latencyOffsetSamples),
            length: landed,
            countIn: landed <= 0,
            peaks: cap.peakBuckets > 0 ? cap.peaks : null,
            bucketSamples: cap.bucketSamples,
            peakOffset: Math.floor(info.trim / cap.bucketSamples),
          });
          if (recReadoutRef.current) {
            // ----- record ux 2 -----: bars REMAINING during the count-in
            // (honest fallback alongside the negative transport readout —
            // the engine clock itself stays non-negative).
            recReadoutRef.current.textContent =
              landed > 0
                ? `● ${formatElapsed(landed)}`
                : info.trim > 0
                  ? `● count-in ${countInBarsRemaining(pos, info.startPos, info.trim, project.tempo)}`
                  : '● count-in';
          }
          // ----- hear choice ----- (wave 6) the "hearing:" chip — the live
          // mix, computed exactly like the audible paths: the click part is
          // this choice, windowed to the count-in unless the playback
          // metronome is on; the self part is the track Monitor control
          // (AUTO/IN feed the bus while the capture is armed; the mask keeps
          // 'click'/'nothing' honest). Reads projectRef — the sampler's deps
          // stay [project.tempo], no stale closure.
          if (hearChipRef.current) {
            const p = projectRef.current;
            const flow = hearFlowRef.current;
            hearChipRef.current.textContent = hearChipLabel(p.hearChoice, {
              inCountIn: info.trim > 0 && pos < info.startPos + info.trim,
              // The RECORD FLOW's click state — the engine keeps it until
              // stopRec restores, so a mid-take metronome toggle cannot make
              // the chip promise a click the window is not playing.
              clickOn: flow.clickEnabled && !flow.clickWindowed,
              selfLive: hearWantsSelf(p.hearChoice) && anyArmedMonitor(p.tracks),
            });
          }
        } else {
          timelineRef.current?.setLiveTake(null);
        }
      }
      // ----- midi in ----- (W9b) one drain per frame, riding this sampler
      // (no second loop). Each event is back-dated by its MIDI-thread age;
      // audible notes go THROUGH the armed MIDI track's instrument, gated by
      // the SAME monitor law as audio (off = silent play, auto = hear while
      // recording, in = always while armed). Capture stamps every drained
      // message while a MIDI take is armed — the count-in cut happens at
      // landing (rel < 0 dropped by midiClipFromCapture), never by silence.
      if (hostRef.current?.isNative) {
        void (async () => {
          try {
            const mh = hostRef.current;
            const res = await mh?.midiDrain?.();
            if (!res || res.events.length === 0) return;
            const nowPos = Math.max(0, Math.floor(posRef.current));
            const p = projectRef.current;
            const armed = p.tracks.findIndex((t) => t.armed && isMidiTrack(t));
            const mode = armed >= 0 ? p.tracks[armed].monitor : 'off';
            const audible = armed >= 0 && (mode === 'in' || (mode === 'auto' && recRef.current));
            const cap = midiCapRef.current;
            for (const ev of res.events) {
              const sampleAt = Math.max(0, Math.round(nowPos - ((res.nowUs - ev.us) / 1e6) * SAMPLE_RATE));
              const b = ev.bytes;
              if (audible && (b[0] ?? 0) >> 4 === 9 && (b[2] ?? 0) > 0) {
                void mh?.midiLiveNote?.(armed, b[1] ?? 0, b[2] ?? 0, AUDITION_DUR_SAMPLES);
              }
              if (cap && cap.idx === armed) {
                cap.events.push({ sampleAt, bytes: [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0] });
              }
            }
            if (res.dropped > midiDroppedRef.current) {
              midiDroppedRef.current = res.dropped;
              setStatus(`MIDI In dropped ${res.dropped} message(s) — the input is overloaded`);
            }
          } catch {
            /* this frame's drain failed — the next frame retries */
          }
        })();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [project.tempo]);

  // Push the whole project into the engine whenever it changes. While a take
  // is being recorded the transport state (count-in click) is owned by the
  // record flow — a mid-take push would override it.
  // Perf counters (read via __oj.perf()) measure this effect end-to-end.
  const pushPerfRef = useRef<{ ms: number; tracks: number; recomposed: number; skipped: number }>({
    ms: 0,
    tracks: 0,
    recomposed: 0,
    skipped: 0,
  });
  /**
   * Diff-memoization for the engine push. Per track we remember the clip
   * list identity and the composed length of the last push; when both are
   * unchanged the track's PCM in the engine is already correct, so the
   * recompose + transfer is skipped entirely. Clip edits are immutable
   * (sameClipList identity), so a hit is bit-identical to recomposing.
   * Reset whenever the engine host is (re)created so boot pushes fully.
   */
  const pushMemoRef = useRef<{ host: unknown; entries: Map<string, { clips: Clip[]; len: number; midi: MidiClip[] | undefined; patch: InstrumentName | undefined; tempo: number }> } | null>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host?.ready) return;
    if (recRef.current) return;
    const t0 = performance.now();
    if (pushMemoRef.current?.host !== host) {
      pushMemoRef.current = { host, entries: new Map() };
    }
    const entries = pushMemoRef.current.entries;
    const len = projectLength(project.tracks, project.tempo);
    host.setProjectLen(len);
    host.setTempo(project.tempo);
    host.setMasterGain(project.masterGain);
    host.setClick(project.click);
    host.setLoop(project.loop.enabled, project.loop.start, project.loop.end);
    let recomposed = 0;
    let skipped = 0;
    project.tracks.forEach((t, i) => {
      host.setTrackParams(i, t.gain, t.pan, t.mute, t.solo);
      host.setTrackFx(i, t.fx);
      const entry = entries.get(t.id);
      // ----- instruments ----- the memo also covers the synth surface:
      // instrument patch + midi clips + tempo (ticks → samples engine-side).
      if (
        entry &&
        entry.len === len &&
        entry.tempo === project.tempo &&
        entry.patch === t.instrument &&
        entry.midi === t.midiClips &&
        sameClipList(entry.clips, t.clips)
      ) {
        skipped += 1;
        return;
      }
      // Clip-wise push: fades/trim/crossfades are baked per clip by
      // engineClipsOf and the engine mixes each clip in with its own gain
      // (add_track_clip) — the one audio-truth path for playback AND export.
      // A trim/fade/gain edit replaces the clip object, so sameClipList
      // breaks and the track re-pushes (identity memo stays sound).
      host.setTrackClips(i, engineClipsOf(t));
      // ----- instruments ----- push the synth surface: patch select +
      // whole MIDI timeline (clear + one add per clip — the PCM law).
      host.setTrackInstrument?.(i, trackPatchId(t));
      if (isMidiTrack(t)) {
        host.setTrackMidi?.(i, (t.midiClips ?? []).map(midiClipPushArrays), project.tempo);
        instrProbeRef.current.pushed += (t.midiClips ?? []).length;
      }
      entries.set(t.id, { clips: t.clips, len, midi: t.midiClips, patch: t.instrument, tempo: project.tempo });
      recomposed += 1;
    });
    // Prune entries of removed tracks (bounded by the live track set).
    if (entries.size > project.tracks.length) {
      const live = new Set(project.tracks.map((t) => t.id));
      for (const id of Array.from(entries.keys())) {
        if (!live.has(id)) entries.delete(id);
      }
    }
    pushPerfRef.current = { ms: performance.now() - t0, tracks: project.tracks.length, recomposed, skipped };
  }, [project, ready]);

  // Timeline canvas lifecycle.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const view = new TimelineView(canvas, {
      onSeek: (sample) => hostRef.current?.seek(sample),
      onMoveClip: (fromIdx, clipId, newStart, toIdx) =>
        moveClip(clipId, fromIdx, toIdx, newStart),
      onTrimClip: (idx, clipId, trimStart, trimEnd) => trimClip(idx, clipId, trimStart, trimEnd),
      onFadeClip: (idx, clipId, fadeInMs, fadeOutMs) => fadeClip(idx, clipId, fadeInMs, fadeOutMs),
      onSelect: (clipId) => setSelectedClipId(clipId),
      onLoopRegion: (start, end) =>
        mutateProject((p) => ({ ...p, loop: { ...p.loop, enabled: true, start, end } }), 'loop'),
      // ----- record ux 2 -----: comping sub-lane rows (canvas) ride the
      // SAME take actions as the old popover — one promote/delete path.
      onPromoteTake: (idx, takeId) => promoteTakeAction(idx, takeId),
      onDeleteTake: (idx, takeId) => deleteTakeAction(idx, takeId),
    });
    timelineRef.current = view;
    return () => {
      view.dispose();
      timelineRef.current = null;
    };
  }, []);

  // Keep the timeline in sync with project state.
  useEffect(() => {
    timelineRef.current?.update(project.tracks, project.tempo, project.snap, project.loop);
  }, [project]);

  // Storage boot: route storage failures to the status line and probe the
  // database once. Both degrade to messages — boot never throws on IDB.
  useEffect(() => {
    setStorageNotifier((msg) => setStatus(msg));
    void initStorage().then((ok) => {
      storageOkRef.current = ok;
    });
  }, []);

  // Rolling autosave: 5s debounce after any project change. The initial
  // mount render is skipped (nothing changed yet).
  const firstProjectRender = useRef(true);
  // Native (Tauri) state: recent .omnijam files for the Open flow, the dirty
  // flag the close-confirm guard reads, and a fresh-closure handle for
  // open requests arriving outside React (launch argv, second instance).
  // All unused in web builds (isNative gate keeps them inert).
  const [recents, setRecents] = useState<RecentProject[]>(() => loadRecents());
  const dirtyRef = useRef(false);
  // Custom-topbar mirrors: the native chrome renders from state (refs don't
  // re-render). Both stay inert in web builds (isNative gate on the topbar).
  const [nativeDirty, setNativeDirty] = useState(false);
  const [nativeProjectName, setNativeProjectName] = useState('Untitled');
  const [nativeProjectPath, setNativeProjectPath] = useState('');
  // ----- backend chip removal -----
  // backendLabel state deleted — the status line carries backend info.
  // In-page close confirm (Save / Discard / Cancel). The v0.2.0 native ask()
  // could hang or reject and swallow closes forever (P0) — the in-page dialog
  // has no plugin in the loop, and the guard watchdog closes anyway.
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [closeConfirmBusy, setCloseConfirmBusy] = useState(false);
  const [updateConfirmOpen, setUpdateConfirmOpen] = useState(false);
  const closeConfirmResolveRef = useRef<((choice: CloseChoice) => void) | null>(null);
  /** Re-arms the close guard's watchdog (set by the guard via registerExtend).
   * Save-and-close calls it so a slow native save dialog or a slow write
   * never races the watchdog into a half-written .omnijam. */
  const closeWatchdogExtendRef = useRef<() => void>(() => {});
  const updateConfirmResolveRef = useRef<((install: boolean) => void) | null>(null);
  /** Dirty flag, once: the ref feeds the close guard, the state the topbar dot. */
  const setDirty = (v: boolean): void => {
    dirtyRef.current = v;
    setNativeDirty(v);
  };
  const nativeOpenRef = useRef<(path?: string) => void>(() => {});
  /** Fresh-closure handle for window-level .omnijam drops (outside the timeline). */
  const dropOpenRef = useRef<(file: File) => void>(() => {});
  // Status-line priority: action feedback (Imported/Exported/errors/…) owns
  // the line; the rolling 'Autosaved hh:mm:ss' note may only take over once
  // the last non-autosave status has had the line to itself for a while.
  const actionStatusAtRef = useRef(0);
  useEffect(() => {
    if (!/^Autosaved/.test(status)) actionStatusAtRef.current = Date.now();
  }, [status]);
  // ----- autosave -----
  // One write path for the rolling autosave (debounce fire + take-stop
  // flush share it). Writes NEVER run mid-recording: a take must not
  // stutter on a storage write, and a half-take project state must not
  // land in the recovery slot. The latch defers a due write to the stop
  // edge; the timer callback re-checks recRef as a belt-and-braces gate.
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autosaveDeferredRef = useRef(false);
  const runAutosave = (): void => {
    if (autosaveTimerRef.current !== null) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    void saveProject(AUTOSAVE_SLOT, projectRef.current, 'Autosave', { once: true }).then((ok) => {
      if (ok) {
        // A fresh autosave means this session now owns the autosave slot —
        // the boot banner no longer applies.
        setAutosaveFound(false);
        // Yield the status line to action feedback: never overwrite a
        // fresh Imported/Exported/error note with the rolling timestamp.
        if (Date.now() - actionStatusAtRef.current > AUTOSAVE_STATUS_YIELD_MS) {
          setStatus(`Autosaved ${new Date().toLocaleTimeString()}`);
        }
      }
      // A failure already surfaced once via the storage once-latch — the
      // status line keeps that note; silent retries must not spam it.
    });
  };
  useEffect(() => {
    if (firstProjectRender.current) {
      firstProjectRender.current = false;
      return;
    }
    if (autosaveTimerRef.current !== null) clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      if (recRef.current) {
        autosaveDeferredRef.current = true;
        return;
      }
      runAutosave();
    }, AUTOSAVE_DEBOUNCE_MS);
    return () => {
      if (autosaveTimerRef.current !== null) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
    };
    // eslint-safe: runAutosave reads refs + stable setters only.
  }, [project]);
  // The recording edge owns the gate: arming/recording cancels any pending
  // write (it becomes deferred); stopping flushes one write immediately so
  // the landed take is in the recovery slot seconds later, not 5 s later.
  useEffect(() => {
    if (recording) {
      if (autosaveTimerRef.current !== null) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
        autosaveDeferredRef.current = true;
      }
      return;
    }
    if (autosaveDeferredRef.current) {
      autosaveDeferredRef.current = false;
      runAutosave();
    }
  }, [recording]);
  // ----- autosave ----- warn before a close/reload loses dirty state (web
  // tab close + F5; native window close is owned by the close guard, the
  // listener rides along harmlessly there). dirtyRef = changed since the
  // last explicit save/load/new — the SAME flag the native guard reads.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Read-only debug handle for headless feature probes (and pasting into the
  // console when reporting bugs). Not a public API.
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__oj = {
      project: () => projectRef.current,
      host: () => hostRef.current,
      pos: () => posRef.current, // ----- kbd qol ----- read-only playhead sample
      posText: () => posLabelRef.current?.textContent ?? null,
      selected: () => selectedClipRef.current,
      recState: () => hostRef.current?.recorderState() ?? null,
      liveTake: () => timelineRef.current?.liveTakeInfo() ?? null,
      history: () => ({ pastLength: pastLength(), futureLength: futureLength() }),
      sink: () => ({ state: sinkStateRef.current, value: sinkValueRef.current, pending: sinkPendingRef.current }),
      input: () => ({ state: inputStateRef.current, value: inputValueRef.current }),
      storage: { list: () => listSlots(), load: (slot: string) => loadProject(slot), restore: (slot: string) => restoreProject(slot) },
      perf: () => ({
        push: { ...pushPerfRef.current },
        frames: timelineRef.current ? timelineRef.current.perf() : null,
      }),
      // ----- time ruler -----: read-only ruler snapshot (density picker
      // output + zoom) for the W2b headless probe.
      ruler: () => timelineRef.current?.rulerInfo() ?? null,
      // ----- record ux 2 -----: read-only comping sub-lane snapshot
      // (zone geometry + per-row name/active/delete-x) for the W3b probe.
      takeLane: () => timelineRef.current?.takeLaneInfo() ?? null,
      hitInfo: (x: number, y: number) => timelineRef.current?.hitInfo(x, y) ?? null,
      // ----- pianoroll ----- read-only editor snapshot (view state, note
      // rects in canvas px, selection) for the W8a headless probe.
      pianoroll: () => prViewRef.current?.info() ?? null,
      // ----- instruments ----- read-only synth wiring snapshot (patch state
      // + push/audition counters) for the W9a probe audible-path assertions.
      instruments: () => ({
        names: INSTRUMENT_NAMES,
        tracks: projectRef.current.tracks.map((t) => ({
          instrument: trackInstrument(t),
          patchId: trackPatchId(t),
          midiClips: (t.midiClips ?? []).length,
          events: (t.midiClips ?? []).reduce((a, c) => a + c.events.length, 0),
        })),
        ...instrProbeRef.current,
      }),
      inject: (p: Project) => {
        applyRestoredProject(p, 'probe');
      },
    };
  }, []);

  /**
   * The ONLY mutation path for project state in Studio. Snapshots the
   * current project into the undo history (pushHistory coalesces rapid
   * repeats of the same actionKey within 600ms into one step), then
   * applies `fn`. Snapshot + push run OUTSIDE the setProject updater:
   * StrictMode double-invokes updaters in dev, which would push twice.
   * Handlers read projectRef.current (kept fresh on every render), so
   * imports/record pushes land exactly once, at completion.
   *
   * reconcileTakes rides every mutation (takes comping): pool entries track
   * the active take's timeline edits (trim/fade/gain/move) by object
   * identity, so a re-promote restores exactly what was on the timeline.
   * It is a no-op returning identical references when already consistent —
   * the engine push memo and React identity stay quiet.
   */
  const mutateProject = (fn: (p: Project) => Project, actionKey?: string): void => {
    setDirty(true); // native close-confirm only; harmless in web
    pushHistory(projectRef.current, actionKey);
    setProject((p) => reconcileTakes(fn(p)));
  };

  /**
   * Restore the previous/next history snapshot. The history module owns the
   * stacks (undo pushes the current state onto `future`, redo moves it back
   * onto `past` WITHOUT clearing the rest of the future), so these just
   * apply the returned snapshot via plain setProject — deliberately NOT
   * mutateProject, which would pushHistory and corrupt the stacks.
   *
   * TRANSPORT SAFETY (stop-on-undo v1): an undo/redo while the transport is
   * PLAYING stops playback cleanly first (host.stop() pauses the engine
   * clock and flushes queued audio/voices) BEFORE the restored snapshot is
   * applied — the [project] effect then re-pushes the restored state into
   * the now-idle engine. v1 never hot-swaps project audio mid-playback, and
   * never force-stops an idle transport (only stops when isPlaying()).
   * Keep-playing from the wall-clock position is a FUTURE improvement — its
   * caveat: the restored snapshot may lack the audio of the clips that were
   * playing (they may have been deleted or moved), so v1 prefers a clean
   * stop over continuity. During an active recording take the transport is
   * owned by the record flow, so undo/redo is a no-op until the take lands.
   */
  const doUndo = (): void => {
    if (recRef.current || !canUndo()) return;
    if (hostRef.current?.isPlaying()) hostRef.current.stop();
    const restored = undoHistory(projectRef.current);
    if (restored) {
      setDirty(true);
      setProject(restored);
    }
  };

  const doRedo = (): void => {
    if (recRef.current || !canRedo()) return;
    if (hostRef.current?.isPlaying()) hostRef.current.stop();
    const restored = redoHistory(projectRef.current);
    if (restored) {
      setDirty(true);
      setProject(restored);
    }
  };

  const mutateTrack = (idx: number, fn: (t: Track) => Track, actionKey?: string): void => {
    mutateProject(
      (p) => ({
        ...p,
        tracks: p.tracks.map((t, i) => (i === idx ? fn({ ...t, clips: [...t.clips] }) : t)),
      }),
      actionKey,
    );
  };

  // ----- pianoroll ----- (v0.3-M2a) ==========================================
  /**
   * The bottom-drawer piano roll editor. LAWS:
   *  - Open/close (double-click a MIDI clip on the timeline, Esc / ×) never
   *    touches the host — playback continues untouched.
   *  - EVERY edit routes through mutateProject with a coalescing actionKey
   *    ('midi-note-add' / 'midi-note-move' / 'midi-note-resize' /
   *    'midi-note-vel' / 'midi-note-nudge' / 'midi-note-delete' /
   *    'midi-note-duplicate') — a continuous drag stays ONE undo step, the
   *    same law as every timeline drag. Drags mutate live (view == state).
   *  - Scroll/zoom/drum VIEW state persists per clip while the session is
   *    open (the view's module map + prDrumMap here); nothing new persists
   *    to disk (serializeMidiClip's whitelist is the save format).
   *  - Keyboard-first: while the editor is open its capture-phase key
   *    handler owns the note-level keys (below); Space/G/L/undo stay global.
   */
  const [pr, setPr] = useState<{ trackIdx: number; clipId: string } | null>(null);
  const prRef = useRef<{ trackIdx: number; clipId: string } | null>(null);
  const [prDrumOn, setPrDrumOn] = useState(false);
  const prDrumMapRef = useRef<Map<string, boolean>>(new Map());
  const [prScaleRoot, setPrScaleRoot] = useState(0);
  const [prScaleName, setPrScaleName] = useState<string>('off');
  const [prHeight, setPrHeight] = useState(300);
  const prCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const prViewRef = useRef<PianoRollView | null>(null);
  const prZRef = useRef(1.3); // zoom step — consistent with the timeline's 1.3

  prRef.current = pr;
  /** The open clip across renders (null after undo/delete while open). */
  const prClip: MidiClip | null = (() => {
    if (pr === null) return null;
    for (const t of project.tracks) {
      const m = (t.midiClips ?? []).find((c) => c.id === pr.clipId);
      if (m !== undefined) return m;
    }
    return null;
  })();

  /** One id-addressed mutation of ONE midi clip, wherever its track sits. */
  const prMutateClip = (clipId: string, fn: (c: MidiClip) => MidiClip | null, actionKey: string): void => {
    mutateProject((p) => {
      let hit = false;
      const tracks = p.tracks.map((t) => {
        if (!(t.midiClips ?? []).some((m) => m.id === clipId)) return t;
        hit = true;
        return {
          ...t,
          midiClips: (t.midiClips ?? []).map((m) => (m.id === clipId ? (fn(m) ?? m) : m)),
        };
      });
      return hit ? { ...p, tracks } : p;
    }, actionKey);
  };

  const prAddNote = (pitch: number, startTick: number, durTicks: number, velocity: number, id: string): void => {
    const clip = prClipRef(prRef.current);
    if (clip !== null && clip.events.length + 2 > PR_MAX_MIDI_EVENTS) {
      setStatus('Clip is full — 16384 events max per MIDI clip');
      return;
    }
    const clipId = prRef.current?.clipId ?? '';
    prMutateClip(clipId, (c) => midiClipAddNote(c, { pitch, startTick, durTicks, velocity, id }), 'midi-note-add');
  };

  const prEditNotes = (edits: MidiNoteEdit[], actionKey: string): void => {
    const cur = prRef.current;
    if (cur === null || edits.length === 0) return;
    prMutateClip(cur.clipId, (c) => midiClipEditNotes(c, edits), actionKey);
  };

  const prDeleteNotes = (ids: string[]): void => {
    const cur = prRef.current;
    if (cur === null || ids.length === 0) return;
    prMutateClip(cur.clipId, (c) => midiClipDeleteNotes(c, ids), 'midi-note-delete');
  };

  const prDuplicateNotes = (ids: string[], byTicks: number, newIds: string[]): void => {
    const cur = prRef.current;
    if (cur === null || ids.length === 0) return;
    prMutateClip(cur.clipId, (c) => midiClipDuplicateNotes(c, ids, byTicks, newIds).clip, 'midi-note-duplicate');
  };

  /** The clip the editor targets, read from the LIVE project (ref-safe). */
  function prClipRef(cur: { clipId: string } | null): MidiClip | null {
    if (cur === null) return null;
    for (const t of projectRef.current.tracks) {
      const m = (t.midiClips ?? []).find((c) => c.id === cur.clipId);
      if (m !== undefined) return m;
    }
    return null;
  }

  // ----- instruments ----- (v0.3-M3a) editor audition: keys, note place and
  // drag-pitch all sound through the TRACK'S instrument. The host renders
  // parked auditions immediately (bounded blocks); `ok` separates "fired"
  // from "actually heard" for the probe's audible-path assertion.
  const prAudition = (pitch: number, velocity: number): void => {
    const cur = prRef.current;
    if (cur === null) return;
    instrProbeRef.current.auditions += 1;
    const ok = hostRef.current?.auditionNote?.(cur.trackIdx, pitch, velocity, AUDITION_DUR_SAMPLES) ?? false;
    if (ok) instrProbeRef.current.auditionRendered += 1;
    const t = projectRef.current.tracks[cur.trackIdx];
    if (t !== undefined) setStatus(`${pitchName(pitch)} — ${trackInstrument(t)} (vel ${velocity})`);
  };

  // ----- instruments ----- per-track voice picker: the five W8b patches,
  // persisted migration-safe (optional field, absent = 'Grand Piano').
  // Undoable ('instrument' actionKey). Drum Kit auto-flips the OPEN editor
  // on this track into drum view (a manual per-clip toggle still wins for
  // later opens — the map is checked first).
  const setTrackInstrument = (idx: number, name: string): void => {
    const next = instrumentFrom(name) ?? DEFAULT_INSTRUMENT;
    mutateProject((p) => {
      let hit = false;
      const tracks = p.tracks.map((t, j) => {
        if (j !== idx || t.instrument === next) return t;
        hit = true;
        return { ...t, instrument: next };
      });
      return hit ? { ...p, tracks } : p;
    }, 'instrument');
    const cur = prRef.current;
    if (next === 'Drum Kit' && cur !== null && cur.trackIdx === idx && !prDrumOn) {
      prDrumMapRef.current.set(cur.clipId, true);
      setPrDrumOn(true);
      prViewRef.current?.toggleDrum();
    }
  };

  const openPianoRoll = (trackIdx: number, clipId: string): void => {
    // ----- instruments ----- Drum Kit tracks open straight into drum view
    // (a per-clip manual toggle still wins — it is checked first). Reads
    // projectRef — the []-deps dblclick listener holds the MOUNT closure,
    // so the render `project` here would be stale (probe-caught, W9a).
    const drumAuto = projectRef.current.tracks[trackIdx]?.instrument === 'Drum Kit';
    setPrDrumOn(prDrumMapRef.current.get(clipId) ?? drumAuto);
    setPr({ trackIdx, clipId });
  };
  const closePianoRoll = (): void => setPr(null);
  const togglePrDrum = (): void => {
    if (pr === null) return;
    const next = !prDrumOn;
    prDrumMapRef.current.set(pr.clipId, next);
    setPrDrumOn(next);
    prViewRef.current?.toggleDrum();
  };
  // Drawer height splitter (BandLab's draggable bottom drawer).
  const prSplitDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = prHeight;
    const move = (ev: PointerEvent): void => {
      setPrHeight(Math.round(Math.min(window.innerHeight * 0.6, Math.max(180, startH + (startY - ev.clientY)))));
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // Editor canvas lifecycle — one view per open drawer, disposed on close.
  useEffect(() => {
    const canvas = prCanvasRef.current;
    if (pr === null || canvas === null) return;
    const view = new PianoRollView(canvas, {
      onAddNote: (pitch, startTick, durTicks, velocity, id) => prAddNote(pitch, startTick, durTicks, velocity, id),
      onEditNotes: (_clipId, edits, actionKey) => prEditNotes(edits, actionKey),
      onDeleteNotes: (_clipId, ids) => prDeleteNotes(ids),
      onDuplicateNotes: (_clipId, ids, byTicks, newIds) => prDuplicateNotes(ids, byTicks, newIds),
      onKeyAudition: (pitch, _name, velocity = 100) => prAudition(pitch, velocity),
    });
    prViewRef.current = view;
    return () => {
      view.dispose();
      prViewRef.current = null;
    };
    // Callbacks read refs + stable setters only, so [pr] is the full dep set.
  }, [pr]);

  // ----- pianoroll ----- Keep the editor in sync with project state (clip
  // object, tempo, snap, loop, drum view, scale-lock) — the same refresh
  // shape as the timeline.
  useEffect(() => {
    const scale: PrScale | null = prScaleName === 'off' ? null : { root: prScaleRoot, intervals: PR_SCALES[prScaleName] ?? PR_SCALES.major };
    prViewRef.current?.update({
      clip: prClip,
      tempo: project.tempo,
      snap: project.snap,
      loop: project.loop,
      drum: prDrumOn,
      scale,
    });
  }, [project, pr, prClip, prDrumOn, prScaleName, prScaleRoot]);

  // ----- pianoroll ----- Keyboard-first routing: while the editor is open
  // its keys own the note-level commands. A CAPTURE-phase window listener
  // always runs before
  // the kbd-qol bubble handler below, so Delete / Ctrl+A / Ctrl+D / arrows /
  // H/+/-/Escape edit NOTES, not clips, and never fall through twice.
  // Unhandled keys (Space, G, L, undo…) are NOT stopped and stay global.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (prRef.current === null) return;
      const view = prViewRef.current;
      if (view === null) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
      const stop = (): void => {
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      if (e.key === 'Escape') {
        stop();
        setPr(null);
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const ids = view.selectedIds();
        if (ids.length > 0) {
          stop();
          prDeleteNotes(ids);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        stop();
        view.selectAll();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
        stop();
        const ids = view.selectedIds();
        if (ids.length > 0) {
          const newIds = ids.map(() => newMidiNoteId());
          prDuplicateNotes(ids, 480 * 4, newIds); // one bar right
          view.select(newIds);
        }
        return;
      }
      const arrow = e.key === 'ArrowLeft' ? 'L' : e.key === 'ArrowRight' ? 'R' : e.key === 'ArrowUp' ? 'U' : e.key === 'ArrowDown' ? 'D' : '';
      if (arrow !== '') {
        stop();
        const snapCur = projectRef.current.snap;
        const base = snapCur === 'bar' ? 480 * 4 : snapCur === 'beat' ? 480 : 120; // grid step
        const dtick = (arrow === 'L' ? -1 : arrow === 'R' ? 1 : 0) * (e.shiftKey ? Math.max(15, Math.round(base / 4)) : base);
        const dpitch = (arrow === 'U' ? 1 : arrow === 'D' ? -1 : 0) * (e.shiftKey ? 12 : 1); // Shift = octave
        view.nudgeSelection(dtick, dpitch);
        return;
      }
      if (e.key === 'h' || e.key === 'H') {
        stop();
        view.zoomH(e.shiftKey ? 1 / prZRef.current : prZRef.current);
        return;
      }
      if (e.key === '+' || e.key === '=') {
        stop();
        view.zoomH(prZRef.current);
        return;
      }
      if (e.key === '-' || e.key === '_') {
        stop();
        view.zoomH(1 / prZRef.current);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // ----- pianoroll ----- Open: double-click a MIDI clip on the timeline.
  // Pure READ of the timeline canvas geometry (pxPerSec + lane math) —
  // timeline.ts stays untouched; the pointer pipeline there never hits
  // midiClips.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const onDbl = (e: MouseEvent): void => {
      const view = timelineRef.current;
      if (view === null) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (y < RULER_H) return;
      const lane = Math.floor((y - RULER_H) / TRACK_HEIGHT);
      const t = projectRef.current.tracks[lane];
      if (t === undefined || !isMidiTrack(t)) return;
      const sample = (x / view.pixelsPerSecond) * SAMPLE_RATE;
      const clip = (t.midiClips ?? []).find((m) => sample >= m.start && sample < midiClipEnd(m, projectRef.current.tempo));
      if (clip === undefined) return;
      openPianoRoll(lane, clip.id);
    };
    canvas.addEventListener('dblclick', onDbl);
    return () => canvas.removeEventListener('dblclick', onDbl);
  }, []);

  // ----- record ux 1 ----- Push the EFFECTIVE monitor state (any armed
  // track wants monitoring) to the host. Native answers with the REAL gate
  // via the awaitable setMonitorState — a refusal (rate mismatch / no
  // stream) surfaces verbatim in the status line instead of pretending.
  // Web has no setMonitorState: host.setMonitor IS the live WebAudio chain.
  //
  // ----- rec depth ----- (wave 5) the effective state is TWO flags now:
  // `on` (any armed track in Auto/In) and `always` (any track in 'In' —
  // audible even while nothing is armed or capturing; NATIVE only, the web
  // chain exists mid-take and degrades 'In' to Auto). Turning monitoring on
  // for the first time ever opens the dismissible headphones chip.
  const pushedMonitorSig = useRef<string>('--');
  // ----- hear choice ----- (wave 6) ONE mask computation, shared by
  // pushMonitor and the drift effect: DURING a take, the 'click'/'nothing'
  // hear choices silence the SELF (monitor) feed for the whole flow —
  // count-in AND capture — no matter what the track Monitor control says;
  // 'self'/'both' leave it in charge. One choke point inside pushMonitor,
  // so no caller (arm handler, monitor buttons, undo/redo drift) can leak
  // sound past the mask. On stop the `recording` flip re-pushes the
  // unmasked state ('In' keeps auditioning between takes, as before).
  const monitorMasked = (): boolean => recRef.current && !hearWantsSelf(projectRef.current.hearChoice);
  const pushMonitor = (on: boolean, always = false): void => {
    const host = hostRef.current;
    if (!host) return;
    const effOn = !monitorMasked() && on;
    const effAlways = !monitorMasked() && always;
    pushedMonitorSig.current = `${effOn ? '1' : '0'}${effAlways ? '1' : '0'}`;
    if (effOn && !monWarnAcked()) setMonWarnOpen(true);
    if (host.setMonitorState) {
      void host
        .setMonitorState(effOn, effAlways)
        .then((res) => {
          if (res.note !== '') setStatus(`Monitoring ${effOn ? 'ON' : 'OFF'} — unavailable: ${res.note}`);
        })
        .catch((e: unknown) => console.warn(`omnijam monitor: ${String(e)}`));
    } else {
      host.setMonitor(effOn);
    }
  };
  // ----- rec depth ----- (wave 5) safety net for paths that change the
  // monitor model WITHOUT the explicit handlers running — undo/redo of a
  // monitor change, project restore, track delete. Re-push whenever the
  // effective signature drifts from the last pushed one (the explicit
  // handlers recorded it, so this stays one rpc per real change).
  // ----- hear choice ----- (wave 6) the signature is MASKED, and the effect
  // also re-runs on recording/hearChoice flips: take start applies the mask,
  // take stop restores the unmasked state, a mid-take choice change moves it.
  useEffect(() => {
    const masked = monitorMasked();
    const sig = `${(!masked && anyArmedMonitor(project.tracks) ? '1' : '0')}${(!masked && anyMonitorAlways(project.tracks) ? '1' : '0')}`;
    if (sig !== pushedMonitorSig.current) {
      pushMonitor(sig.charAt(0) === '1', sig.charAt(1) === '1');
    }
  }, [project.tracks, recording, project.hearChoice]);

  // ----- rec depth ----- (wave 5) latency panel helpers (native): offset
  // persistence rides the SAME omnijam-latency-ms key the web select uses;
  // the loopback test runs host-side and lands its result in the panel.
  const persistLatency = (v: string): void => {
    setLatencyMs(v);
    try {
      localStorage.setItem('omnijam-latency-ms', v);
    } catch {
      // no storage — the in-session value still applies
    }
  };
  const runLoopback = (): void => {
    const host = hostRef.current;
    if (!host?.loopbackTest || loopback.running) return;
    setLoopback({ running: true });
    setStatus('Loopback test running — you will hear one click; keep quiet…');
    host
      .loopbackTest()
      .then((res) => {
        setLoopback({
          running: false,
          ok: res.ok,
          ms: res.measuredMs,
          confidence: res.confidence,
          note: res.note,
        });
        setStatus(
          res.ok
            ? `Loopback measured ${Math.round(res.measuredMs ?? 0)} ms round trip (confidence ${(
                res.confidence * 100
              ).toFixed(0)}%) — Apply writes it as the offset`
            : `Loopback failed — ${res.note}`,
        );
      })
      .catch((e: unknown) => {
        setLoopback({ running: false, note: String(e) });
        setStatus(`Loopback failed — ${String(e)}`);
      });
  };
  const applyLoopbackMs = (ms: number): void => {
    persistLatency(String(ms));
    setStatus(`Latency offset ${ms} ms saved — applies to the NEXT take`);
  };

  const moveClip = (clipId: string, fromIdx: number, toIdx: number, newStart: number): void => {
    mutateProject((p) => {
      const clip = p.tracks[fromIdx]?.clips.find((c) => c.id === clipId);
      if (!clip) return p;
      const start = snapToGrid(newStart, p.tempo, p.snap);
      return {
        ...p,
        tracks: p.tracks.map((t, i) => {
          if (i === fromIdx && i === toIdx)
            return { ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, start } : c)) };
          if (i === fromIdx) return { ...t, clips: t.clips.filter((c) => c.id !== clipId) };
          if (i === toIdx) return { ...t, clips: [...t.clips, { ...clip, start }] };
          return t;
        }),
      };
    }, 'clip-move');
  };

  /**
   * Trim drag commit: move the clip's window edges over the SAME pcm —
   * offsets only, audio never cut, so undo/redo restores the full take.
   * Values arrive snapped from the timeline and are re-clamped here
   * (authoritative bound: window >= MIN_CLIP_SAMPLES inside the pcm).
   */
  const trimClip = (idx: number, clipId: string, trimStart: number, trimEnd: number): void => {
    mutateProject(
      (p) => ({
        ...p,
        tracks: p.tracks.map((t, i) =>
          i !== idx
            ? t
            : {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId ? { ...c, ...clampTrim(c.pcm.length, trimStart, trimEnd) } : c,
                ),
              },
        ),
      }),
      'clip-trim',
    );
  };

  /**
   * Fade drag commit: per-clip fade-in/out in ms (0–5000, window-clamped at
   * composition). Rapid same-key drags coalesce into one undo step.
   */
  const fadeClip = (idx: number, clipId: string, fadeInMs: number, fadeOutMs: number): void => {
    mutateProject(
      (p) => ({
        ...p,
        tracks: p.tracks.map((t, i) =>
          i !== idx
            ? t
            : {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clipId
                    ? { ...c, fadeInMs: clampFadeMs(fadeInMs), fadeOutMs: clampFadeMs(fadeOutMs) }
                    : c,
                ),
              },
        ),
      }),
      'clip-fade',
    );
  };

  // ----- midi ----- (v0.3-M1) add-track gains a kind: 'audio' (the original
  // affordance) or 'midi' (a MIDI track — clips render read-only; no sound
  // until the v0.3 instruments milestone).
  const addTrack = (kind: 'audio' | 'midi' = 'audio'): void => {
    mutateProject((p) => {
      if (p.tracks.length >= MAX_TRACKS) return p;
      const name = kind === 'midi' ? `MIDI ${p.tracks.length + 1}` : `Track ${p.tracks.length + 1}`;
      return { ...p, tracks: [...p.tracks, makeTrack(name, kind)] };
    }, 'add-track');
  };

  const removeTrack = (idx: number): void => {
    mutateProject((p) => {
      if (p.tracks.length <= 1) return p;
      return { ...p, tracks: p.tracks.filter((_, i) => i !== idx) };
    }, 'remove-track');
    setSelTrack(0);
  };

  const setTrackFx = (idx: number, fx: FxParams, actionKey?: string): void =>
    mutateTrack(idx, (t) => ({ ...t, fx }), actionKey);

  // ---- Save / Open slot menus -------------------------------------------

  const openMenu = (m: TopMenu): void => {
    setMenu((cur) => (cur === m ? null : m));
    void listSlots().then((rows) => setSlots(rows));
  };

  // Click outside any menu anchor closes the open menu (Escape handled in SlotMenu).
  useEffect(() => {
    if (!menu) return;
    const onDoc = (e: MouseEvent): void => {
      if (e.target instanceof Element && !e.target.closest('.oj-menu-anchor')) setMenu(null);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [menu]);

  // ----- record ux 2 -----: the takes badge toggles the comping sub-lane
  // zone rendered by the timeline canvas (research doc take lanes — show/
  // hide, names, active promoted, click-to-promote, per-row × delete).
  // Mirrored into the canvas on every change so the canvas owns zero state.
  // (The old DOM popover is gone — the lane IS the comping surface now.)
  useEffect(() => {
    timelineRef.current?.setTakesOpen(takesOpenIdx);
  }, [takesOpenIdx, project.tracks.length]);

  /** Replace the whole live project with a restored one (slot or file). */
  const applyRestoredProject = (p: Project, label: string): void => {
    const clips = p.tracks.reduce((n, t) => n + t.clips.length, 0);
    hostRef.current?.stop();
    pushHistory(projectRef.current);
    setProject(p);
    setDirty(false);
    setSelectedClipId(null);
    timelineRef.current?.selectClip(null);
    setAutosaveFound(false);
    setMenu(null);
    seekTo(0);
    setNativeProjectName(label);
    setStatus(`Restored ${label} — ${clips} clip${clips === 1 ? '' : 's'}, tempo ${p.tempo}`);
  };

  /**
   * New session (native topbar): fresh empty project. Deliberately
   * confirm-free AND undoable — Ctrl+Z restores the previous project
   * (founder bar: honest, undoable destructive actions).
   */
  const newSession = (): void => {
    hostRef.current?.stop();
    pushHistory(projectRef.current);
    setProject(makeInitialProject());
    setDirty(false);
    setSelectedClipId(null);
    timelineRef.current?.selectClip(null);
    setAutosaveFound(false);
    setMenu(null);
    seekTo(0);
    setNativeProjectName('Untitled');
    setNativeProjectPath('');
    setStatus('New session — empty project (Ctrl+Z restores the previous one)');
  };

  // ----- templates ----- (v0.3 W10) 'New from template': a new user hears
  // instruments in seconds. Same honest law as newSession — confirm-free,
  // one undo step restores the previous project. Template files carry no
  // instrument fields (the migration default is Grand Piano), so this
  // hookup applies patches[i] (engine patch order) per track, and the
  // engine's per-patch default reverb send comes alive with it.
  const applyTemplate = (id: string): void => {
    const t = loadTemplate(id);
    if (t === null) {
      setStatus('Template failed — unknown template id');
      setMenu(null);
      return;
    }
    if (!t.ok) {
      setStatus(`Template failed — ${t.error.message}`);
      setMenu(null);
      return;
    }
    const def = TEMPLATES.find((x) => x.id === id);
    const label = def?.label ?? id;
    const patches = def?.patches ?? [];
    hostRef.current?.stop();
    pushHistory(projectRef.current);
    setProject({
      ...t.project,
      tracks: t.project.tracks.map((tr, i) => ({
        ...tr,
        instrument: INSTRUMENT_NAMES[patches[i] ?? -1] ?? trackInstrument(tr),
      })),
    });
    setDirty(false);
    setSelectedClipId(null);
    timelineRef.current?.selectClip(null);
    setAutosaveFound(false);
    setMenu(null);
    seekTo(0);
    setNativeProjectName(label);
    setNativeProjectPath('');
    setStatus(`New from template — ${label}. Press Play to hear it (undo restores the previous project).`);
  };

  const onSaveSlot = (slot: string): void => {
    const label = slotDisplayName(slot);
    setMenu(null);
    void saveProject(slot, projectRef.current, label).then((ok) => {
      // Failure already reported by the storage notifier — don't overwrite it.
      if (ok) {
        setDirty(false);
        setStatus(`Saved to ${label} — ${new Date().toLocaleTimeString()}`);
      }
    });
  };

  // ----- autosave ----- Discard (boot banner's "Open or Discard"): delete
  // the recovery snapshot so the banner stops offering stale work. The slot
  // regenerates ~5 s after the session's next change; the menu stays open —
  // the row disappearing IS the feedback. Delete failure reports through
  // the storage notifier.
  const onDiscardAutosave = (): void => {
    void deleteSlot(AUTOSAVE_SLOT).then((ok) => {
      void listSlots().then((rows) => setSlots(rows));
      if (ok) {
        setAutosaveFound(false);
        setStatus('Autosave discarded — it rewrites about 5 s after your next change');
      }
    });
  };

  /** Save the live project as a portable .omnijam file (native: real file via dialog+fs; web: browser download). */
  const onSaveProjectFile = (): void => {
    setMenu(null);
    if (isNative) {
      void saveProjectFileNative();
      return;
    }
    writeProjectFile(projectRef.current, `omnijam-${new Date().toISOString().slice(0, 10)}`);
    setDirty(false);
    setStatus('Project downloaded as .omnijam — clips, audio, FX, loop, tempo included');
  };

  /** Native save: serialize + write through the app command. Returns the
   * REAL failure cause (the Rust io error string) or null on success —
   * callers surface it verbatim, never a blanket "could not write". */
  const writeProjectTo = async (target: string): Promise<string | null> => {
    try {
      await writeProjectPath(target, JSON.stringify(serializeProject(projectRef.current)));
      return null;
    } catch (e) {
      return errText(e);
    }
  };

  const saveProjectFileNative = async (): Promise<void> => {
    const suggested = `omnijam-${new Date().toISOString().slice(0, 10)}.omnijam`;
    let target: string | null = null;
    try {
      target = await saveProjectDialog(suggested);
    } catch (e) {
      setStatus(`Save-as dialog failed — ${String(e)} — nothing was lost, try again`);
      return;
    }
    if (!target) return;
    const failed = await writeProjectTo(target);
    if (failed) {
      setStatus(`Save failed — ${failed} — nothing was lost, the project stays open`);
      return;
    }
    setRecents(pushRecent(target));
    setDirty(false);
    setNativeProjectPath(target);
    setNativeProjectName(pathBasename(target));
    setStatus(`Saved ${pathBasename(target)} — clips, audio, FX, loop, tempo included`);
  };

  /**
   * Save for the close confirm: silent same-path write when the project has
   * a file, save-as dialog when it doesn't. Returns 'cancel' on any failure
   * so a close never loses data by accident — the project stays open.
   */
  const saveForClose = async (): Promise<CloseChoice> => {
    // The save dialog + the write happen under the guard's watchdog: re-arm
    // around the dialog and again around the write, so a slow user or slow
    // disk never sees destroy() fire mid-write (half-written .omnijam).
    closeWatchdogExtendRef.current();
    const picked = nativeProjectPath || (await saveProjectDialog(`omnijam-${new Date().toISOString().slice(0, 10)}.omnijam`));
    closeWatchdogExtendRef.current();
    if (!picked) return 'cancel';
    const failed = await writeProjectTo(picked);
    if (failed) {
      setStatus(`Save failed — ${failed} — nothing was lost, the project stays open`);
      return 'cancel';
    }
    setRecents(pushRecent(picked));
    setDirty(false);
    setNativeProjectPath(picked);
    setNativeProjectName(pathBasename(picked));
    setStatus(`Saved ${pathBasename(picked)} — safe to close`);
    return 'save';
  };

  // ----- in-page confirm dialogs (close + update-restart) -----

  const openCloseConfirm = (): Promise<CloseChoice> => {
    setCloseConfirmBusy(false);
    setCloseConfirmOpen(true);
    return new Promise<CloseChoice>((resolve) => {
      closeConfirmResolveRef.current?.('cancel'); // a stale dialog resolves first
      closeConfirmResolveRef.current = resolve;
    });
  };

  const resolveCloseConfirm = (choice: CloseChoice): void => {
    setCloseConfirmOpen(false);
    closeConfirmResolveRef.current?.(choice);
    closeConfirmResolveRef.current = null;
  };

  /** Save button: write first, THEN resolve — 'cancel' keeps the app open.
   * Any throw (dialog plugin failing = the v0.2.0 P0 class) resolves
   * 'cancel' too: the confirm ALWAYS settles, so the close guard never
   * hits the watchdog while the user watches a frozen Save spinner — the
   * project stays open and the failure is reported honestly. */
  const onCloseConfirmSave = async (): Promise<void> => {
    setCloseConfirmBusy(true);
    let result: CloseChoice = 'cancel';
    try {
      result = await saveForClose();
    } catch (e) {
      setStatus(`Save failed — ${String(e)} — nothing was lost, the project stays open`);
    }
    setCloseConfirmBusy(false);
    resolveCloseConfirm(result);
  };

  /** Update-restart confirm: true = install (discarding unsaved changes). */
  const confirmInstallWhileDirty = async (): Promise<boolean> => {
    if (!dirtyRef.current) return true;
    setUpdateConfirmOpen(true);
    return new Promise<boolean>((resolve) => {
      updateConfirmResolveRef.current?.(false);
      updateConfirmResolveRef.current = resolve;
    });
  };

  const resolveUpdateConfirm = (install: boolean): void => {
    setUpdateConfirmOpen(false);
    updateConfirmResolveRef.current?.(install);
    updateConfirmResolveRef.current = null;
  };

  // Escape cancels whichever confirm is open.
  useEffect(() => {
    if (!closeConfirmOpen && !updateConfirmOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (closeConfirmOpen) resolveCloseConfirm('cancel');
      if (updateConfirmOpen) resolveUpdateConfirm(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeConfirmOpen, updateConfirmOpen]);

  /**
   * Native open flow: file dialog when no path is given, else the direct
   * path (launch argv, second-instance forward, recent-files row). Reads
   * through the fs plugin and reuses the same parser as the web file input.
   */
  const openNativeProject = async (path?: string): Promise<void> => {
    setMenu(null);
    let picked: { path: string; text: string } | null = null;
    try {
      picked = path ? { path, text: await readProjectPath(path) } : await readProjectDialog();
    } catch (e) {
      // The REAL cause, verbatim from the Rust command ("Failed to read
      // '<path>': … (os error 2)") — never a blanket "missing or unreadable".
      setStatus(`Open failed — ${errText(e)}`);
      return;
    }
    if (!picked) return;
    const name = pathBasename(picked.path);
    const res = parseProjectFileText(picked.text, name);
    if (!res.ok) {
      setStatus(`Open failed — ${res.error.message}`);
      return;
    }
    applyRestoredProject(res.project, name);
    setRecents(pushRecent(picked.path));
    setNativeProjectPath(picked.path);
  };

  /** Open menu wiring for the native shell (undefined in web → menu unchanged). */
  const nativeOpenMenu = isNative
    ? {
        recents,
        onOpenFile: () => openNativeProject(),
        onOpenRecent: (p: string) => openNativeProject(p),
      }
    : undefined;

  // Keep the ref fresh: open requests arrive outside React (launch argv,
  // single-instance event) and must reach the latest closure.
  nativeOpenRef.current = (path?: string): void => {
    void openNativeProject(path);
  };

  useEffect(() => {
    if (!isNative) return;
    // EVERY boot-time native promise carries a catch (P0 sweep): a rejected
    // boot promise must never become an unhandled rejection — that is the
    // exact v0.2.0 class (a lifecycle promise nobody watched).
    // Dev-only surface: webview errors + unhandled rejections get a loud
    // console.error (devtools) — production ships untouched.
    void import('../native/devErrors.js')
      .then((m) => {
        m.installDevErrorSurface(window, import.meta.env.DEV);
      })
      .catch((e: unknown) => console.error('[omnijam] dev error surface failed:', e));
    // ----- close-guard -----
    // Close-confirm (P0 lifecycle): clean closes immediately; dirty opens the
    // in-page Save/Discard/Cancel dialog; watchdog closes even if it wedges.
    // A FAILED INSTALL is surfaced honestly: without the guard a dirty close
    // would skip the save prompt silently. W1a: the install returns the
    // CloseRequested unlisten — StrictMode's dev double-mount otherwise
    // leaves TWO guards armed (two diag lines per close, the stale-resolve
    // hack papering over it), so the unlisten is wired into the cleanup.
    let guardUnlisten: (() => void) | null = null;
    let guardCancelled = false;
    void installCloseGuard(() => dirtyRef.current, openCloseConfirm, {
      onGuardEvent: (why) => setStatus(why),
      registerExtend: (extend) => {
        closeWatchdogExtendRef.current = extend;
      },
    })
      .then((unlisten) => {
        if (guardCancelled) unlisten();
        else guardUnlisten = unlisten;
      })
      .catch(() => {
        const msg = 'Close guard failed to install — closing will NOT ask to save';
        setStatus(msg);
        console.error(`[omnijam] ${msg}`);
      });
    // Close-lifecycle probe (inert without OJ_CLOSE_PROBE on the shell):
    // gets the real dirty-setter so it can drive the founder's exact repro.
    void import('../native/closeProbe.js')
      .then((m) => {
        m.armCloseProbe(() => setDirty(true));
      })
      .catch((e: unknown) => console.error('[omnijam] close probe arm failed:', e));
    // Open-on-launch (.omnijam file association / CLI argument).
    void getLaunchProjectPath()
      .then((p) => {
        if (p) nativeOpenRef.current(p);
      })
      .catch((e: unknown) => console.error('[omnijam] launch-path open failed:', e));
    // Open requests forwarded from a second app instance.
    let unlisten: (() => void) | undefined;
    void onOpenPathEvent((p) => nativeOpenRef.current(p))
      .then((f) => {
        unlisten = f;
      })
      .catch((e: unknown) => console.error('[omnijam] open-path listener failed:', e));
    return () => {
      // ----- close-guard -----
      guardCancelled = true;
      guardUnlisten?.();
      if (unlisten) unlisten();
    };
    // Mount-only: handlers read refs/setters, so no deps are needed.
  }, []);

  const onRestoreSlot = (slot: string, label: string): void => {
    setMenu(null);
    setStatus(`Restoring ${label}…`);
    void restoreProject(slot).then((p) => {
      if (!p) {
        setStatus(`Restore failed — ${label} slot data is missing or damaged`);
        return;
      }
      applyRestoredProject(p, label);
    });
  };

  const onOpenProjectFile = (file: File): void => {
    setMenu(null);
    setStatus(`Opening ${file.name}…`);
    void readProjectFile(file).then((res) => {
      if (!res.ok) {
        setStatus(`Open failed — ${res.error.message}`);
        return;
      }
      applyRestoredProject(res.project, file.name);
    });
  };
  // Keep fresh: window drops arrive outside React (mount-only effect listener).
  dropOpenRef.current = onOpenProjectFile;

  /** Read a picked/dropped file with a fallback: some engines (WebKitGTK in
   * the desktop shell, locked or cloud-placeholder files) reject
   * Blob.arrayBuffer() but accept FileReader, and vice versa. */
  const readBytes = async (file: File): Promise<ArrayBuffer> => {
    try {
      return await file.arrayBuffer();
    } catch {
      return await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
        reader.readAsArrayBuffer(file);
      });
    }
  };

  /** Decode one audio file to mono PCM, ready for a timeline clip. */
  const decodeFile = async (file: File): Promise<{ name: string; pcm: Float32Array; duration: number }> => {
    const bytes = await readBytes(file);
    // Decode via a throwaway offline context; the engine host context stays untouched.
    const ctx = new OfflineAudioContext(1, 128, SAMPLE_RATE);
    const buffer = await ctx.decodeAudioData(bytes);
    return { name: file.name, pcm: downmix(buffer), duration: buffer.duration };
  };

  /** Import one file onto a track at `start` (snapped). Returns null on failure.
   * ----- timeline grid -----: ONE mutation creates + lands. The updater runs
   * against the FRESH project state (React updater queue order), so a drop on
   * the VIRTUAL new-track lane (empty space below the last lane, or a fully
   * empty canvas) appends the track — named from the file — and lands the clip
   * in the same atomic 'import' history step: no stale-ref race, one undo for
   * the whole gesture. The Import button on an empty project resolves the same
   * way (selTrack 0 === the virtual first lane). */
  const importAudioFile = async (file: File, start: number, trackOverride?: number): Promise<number | null> => {
    try {
      setStatus(`Decoding ${file.name}…`);
      const { name, pcm, duration } = await decodeFile(file);
      const startSample = snapToGrid(start, projectRef.current.tempo, projectRef.current.snap);
      const requested = trackOverride ?? selTrack;
      const len0 = projectRef.current.tracks.length;
      mutateProject((p) => {
        const target = resolveDropLane(requested, p.tracks.length);
        const tracks = target.create
          ? [...p.tracks, makeTrack(trackNameFromFile(name))]
          : p.tracks;
        return {
          ...p,
          tracks: tracks.map((t, i) =>
            i === target.idx ? { ...t, clips: [...t.clips, {
              id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              name,
              start: startSample,
              pcm,
              gain: 1,
              trimStart: 0,
              trimEnd: 0,
              fadeInMs: 0,
              fadeOutMs: 0,
            }] } : t,
          ),
        };
      }, 'import');
      // Label from the same resolution (projectRef is pre-commit here — the
      // created track's name comes from the file, not the stale ref).
      const target = resolveDropLane(requested, len0);
      const label = target.create
        ? trackNameFromFile(name)
        : (projectRef.current.tracks[target.idx]?.name ?? 'track');
      setStatus(`Imported ${name} (${duration.toFixed(1)}s) → ${label}`);
      return startSample + pcm.length;
    } catch (e: unknown) {
      const why = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB): ${String(e)}`;
      setStatus(`Import failed — ${why}`);
      return null;
    }
  };

  // ----- midi ----- (v0.3-M1) SMF import: one .mid → new MIDI track(s) in
  // ONE atomic 'import' mutation (one undo). Always fresh tracks: a MIDI
  // clip can never land on an audio track (a track is audio OR midi in M1),
  // so the selected lane never matters. HONEST ERRORS: size caps and every
  // parse failure name the real reason on the status line.
  const importMidiFile = async (file: File, start: number): Promise<number | null> => {
    try {
      if (file.size > SMF_MAX_BYTES) {
        setStatus(`Import failed — ${file.name}: ${(file.size / 1e6).toFixed(1)} MB is far beyond any real MIDI file`);
        return null;
      }
      setStatus(`Reading ${file.name}…`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = smfToProjectTracks(bytes, file.name, projectRef.current.tempo);
      if (!parsed.ok) {
        setStatus(`Import failed — ${file.name}: ${parsed.message}`);
        return null;
      }
      const startSample = snapToGrid(start, projectRef.current.tempo, projectRef.current.snap);
      const clipName = file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Imported';
      mutateProject((p) => {
        if (p.tracks.length + parsed.tracks.length > MAX_TRACKS) return p;
        const newTracks = parsed.tracks.map((t) => ({
          ...makeTrack(t.name, 'midi'),
          midiClips: [{ id: newMidiClipId(), name: clipName, start: startSample, events: t.events }],
        }));
        return { ...p, tracks: [...p.tracks, ...newTracks] };
      }, 'import');
      const added = Math.min(parsed.tracks.length, MAX_TRACKS - projectRef.current.tracks.length);
      if (added === 0) {
        setStatus(`Import failed — ${file.name}: all ${MAX_TRACKS} tracks are already in use`);
        return null;
      }
      setStatus(`Imported ${file.name} → ${added} MIDI track${added === 1 ? '' : 's'}, ${parsed.eventCount} events (read-only preview — no sound until v0.3 instruments)`);
      return startSample;
    } catch (e: unknown) {
      const why = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB): ${String(e)}`;
      setStatus(`Import failed — ${why}`);
      return null;
    }
  };

  const onImportFile = async (file: File): Promise<void> => {
    // ----- midi ----- (v0.3-M1): .mid/.midi route to the SMF importer (new
    // MIDI tracks); everything else stays the audio decode path.
    if (isMidiFile(file)) {
      await importMidiFile(file, posRef.current);
      return;
    }
    await importAudioFile(file, posRef.current);
  };

  /** Drop zone: import every dropped audio file onto the track under the cursor,
   * starting at the snapped bar/beat under the cursor. ----- timeline grid
   * -----: dropTrack may be the VIRTUAL new-track lane (empty space below the
   * last lane, or a fully empty canvas) — passed through raw;
   * importAudioFile resolves create + landing in ONE atomic step. */
  const onDropFiles = async (files: FileList, dropTrack: number, startSample: number): Promise<void> => {
    if (files.length === 0) {
      setStatus('Drop registered but no file reached the app — use the Import button');
      return;
    }
    const list = Array.from(files);
    const audio = list.filter((f) => !isMidiFile(f) && isAudioFile(f));
    // ----- midi ----- (v0.3-M1): .mid drops import as NEW MIDI tracks (the
    // drop lane is not consumed — a MIDI clip never lands on an audio lane).
    const midi = list.filter(isMidiFile);
    if (audio.length === 0 && midi.length === 0) {
      setStatus(`Not an audio file: ${list.map((f) => f.name).join(', ')}`);
      return;
    }
    for (const f of midi) {
      await importMidiFile(f, Math.max(0, startSample));
    }
    let cursor: number | null = Math.max(0, startSample);
    for (const f of audio) {
      if (cursor === null) break;
      cursor = await importAudioFile(f, cursor, dropTrack);
    }
  };

  /** Track index + snapped start sample under a drop point (scroll-aware).
   * ----- timeline grid -----: the ONE clamped helper, extended — y beyond
   * the last lane (any y with zero tracks) resolves to the VIRTUAL
   * new-track lane via dropLaneAt; the hint renders at that lane and the
   * drop creates the track + clip in one gesture. */
  const dropTargetAt = (wrap: HTMLElement, canvas: HTMLCanvasElement, clientX: number, clientY: number): { track: number; start: number; x: number } => {
    const rect = wrap.getBoundingClientRect();
    const y = clientY - rect.top + wrap.scrollTop;
    const track = dropLaneAt(y, projectRef.current.tracks.length);
    const raw = timelineRef.current?.sampleForX(clientX - canvas.getBoundingClientRect().left) ?? 0;
    const start = Math.max(0, snapToGrid(raw, projectRef.current.tempo, projectRef.current.snap));
    return { track, start, x: timelineRef.current?.xForSample(start) ?? 0 };
  };

  const onExport = async (): Promise<void> => {
    const host = hostRef.current;
    if (!host) return;
    host.stop();
    setExportOpen(true);
  };

  const deleteSelectedClip = (): void => {
    const clipId = selectedClipRef.current;
    if (!clipId) return;
    mutateProject(
      (p) => ({
        ...p,
        tracks: p.tracks.map((t) => ({ ...t, clips: t.clips.filter((c) => c.id !== clipId) })),
      }),
      'clip-delete',
    );
    timelineRef.current?.selectClip(null);
    setSelectedClipId(null);
  };

  // ---- takes comping: lane actions (each = ONE undo step) ----------------
  // Timeline-deleting the ACTIVE take's clip deliberately keeps the pool
  // entry (deleteSelectedClip above) — the lane is the archive; promote
  // brings the take back. Only the lane's × removes a take for real.

  const promoteTakeAction = (idx: number, takeId: string): void => {
    const t = projectRef.current.tracks[idx];
    if (!t || activeTakeOf(t)?.id === takeId) return; // already live — no step
    const label = takeLaneLabel(t, takeId);
    const name = t.takes.find((k) => k.id === takeId)?.name ?? 'take';
    mutateTrack(idx, (tr) => promoteTake(tr, takeId) ?? tr, 'take-promote');
    setStatus(`${label} (${name}) is live on ${t.name} — whole-take switch`);
  };

  const deleteTakeAction = (idx: number, takeId: string): void => {
    const t = projectRef.current.tracks[idx];
    if (!t) return;
    const label = takeLaneLabel(t, takeId);
    const name = t.takes.find((k) => k.id === takeId)?.name ?? 'take';
    mutateTrack(idx, (tr) => deleteTake(tr, takeId) ?? tr, 'take-delete');
    setStatus(`${label} (${name}) deleted — Ctrl+Z brings it back`);
  };

  // ----- output picker -----
  // Output device swap on the LIVE context. applySink never throws — every
  // rejection lands in the status line and the select reverts to the device
  // actually in effect. The transport is never stopped: setSinkId reroutes
  // audio mid-run on the existing context. LAW: selection follows sound —
  // the select may only ever show a device that is audibly playing.
  const deviceLabel = (id: string): string =>
    id === '' ? 'System default' : (outputs.find((o) => o.deviceId === id)?.label ?? id);

  const changeOutput = (e: ChangeEvent<HTMLSelectElement>): void => {
    const select = e.currentTarget;
    const deviceId = select.value;
    const host = hostRef.current;
    if (host?.isNative && host.applyOutput) {
      // Native swap: reopen the cpal stream on the picked device (transport
      // state preserved Rust-side). The REPLY is the truth — res.device is
      // open.device, the device Rust ACTUALLY opened, so the select can
      // never claim a device that is not audible. A '' pick stays '' (it
      // means "follow the OS default"); the resolved endpoint is named in
      // the status line instead of hijacking the selection.
      const effective = sinkValue;
      const keepLabel = sinkValue === '' ? 'System default' : sinkValue;
      void host.applyOutput(deviceId).then((res) => {
        if (res.ok) {
          const audible = deviceId === '' ? '' : (res.device ?? deviceId);
          setSinkValue(audible);
          saveSinkId(audible); // '' keeps the follow-the-OS-default intent
          // MUST call the method: a bare `host.roundTripEstMs` passed the
          // function itself into setState — React ran it as a lazy updater
          // with no `this` and the whole window whitescreened (v0.2.1 P0).
          setNativeEstMs(host.roundTripEstMs?.() ?? null);
          setStatus(
            audible === ''
              ? `Output: System default (${res.device ?? 'OS endpoint'}) — native stream reopened`
              : `Output: ${res.device ?? audible} — native stream reopened`,
          );
        } else {
          // Refused = never opened: the atomic swap kept the Rust stream on
          // the current device alive, so selection follows sound.
          setStatus(
            `Output device ${deviceId === '' ? 'System default' : deviceId} failed to open (${res.error ?? 'error'}) — keeping ${keepLabel}`,
          );
          select.value = effective; // revert the DOM now; audio keeps playing
        }
      });
      return;
    }
    const ctx = host?.audioContext;
    if (!ctx) return;
    const effective = sinkValue;
    void applySink(ctx, deviceId).then((res) => {
      if (res.status === 'ok') {
        // Persist only on success. A pending boot retry is now obsolete —
        // the user's choice wins, so detach it before it can fire late.
        sinkRetryDetachRef.current?.();
        sinkRetryDetachRef.current = null;
        sinkPendingRef.current = null;
        setSinkValue(deviceId);
        saveSinkId(deviceId); // '' for System default — explicit, never deleted
        setStatus(`Output: ${deviceLabel(deviceId)} — sink switched`);
      } else {
        const reason = 'message' in res ? res.message : res.status;
        setStatus(
          `Output device ${deviceLabel(deviceId)} failed to open (${reason}) — keeping ${deviceLabel(effective)}`,
        );
        select.value = effective; // revert the DOM now; audio keeps playing
        // React state never moved (setSinkValue runs on success only), so
        // the state and the reverted DOM agree — no disagreement window.
      }
    });
  };

  // ----- input picker (In) -----
  // No live apply (getUserMedia reads the id at record start), so the pick
  // cannot fail mid-session: persist immediately, '' written explicitly for
  // System default, stored value never deleted. The next take opens the
  // picked device; if it turns out dead, the record path names it.
  const changeInput = (e: ChangeEvent<HTMLSelectElement>): void => {
    setInputValue(e.target.value);
    saveInputId(e.target.value);
  };

  const splitSelectedClip = (): void => {
    const clipId = selectedClipRef.current;
    if (!clipId) {
      setStatus('Select a clip first, then split at the playhead');
      return;
    }
    // Split lands on the snap grid ('off' = exactly at the playhead, rounded
    // to whole samples). Seek itself is free; the split POINT is an edit.
    const at = snapToGrid(posRef.current, projectRef.current.tempo, projectRef.current.snap);
    const hostTrack = projectRef.current.tracks.find((t) => t.clips.some((c) => c.id === clipId));
    const clip = hostTrack?.clips.find((c) => c.id === clipId);
    const parts = clip ? splitClipAt(clip, at) : null;
    if (!hostTrack || !clip || !parts) {
      setStatus('Split needs the playhead inside the selected clip');
      return;
    }
    const trackId = hostTrack.id;
    // Splitting a pooled take GRADUATES it: the pool entry leaves so a later
    // re-promote can never resurrect the un-split take over its own halves.
    const wasTake = hostTrack.takes.some((k) => k.id === clip.id);
    mutateProject(
      (p) => ({
        ...p,
        tracks: p.tracks.map((t) =>
          t.id === trackId
            ? { ...evictTakeByClipId(t, clip.id), clips: [...t.clips.filter((c) => c.id !== clip.id), ...parts] }
            : t,
        ),
      }),
      'clip-split',
    );
    // The old clip id no longer exists — drop the stale selection.
    timelineRef.current?.selectClip(null);
    setSelectedClipId(null);
    setStatus(wasTake ? `Split ${clip.name} at playhead — it leaves the takes pool (halves are clips now)` : `Split ${clip.name} at playhead`);
  };

  // ----- kbd qol -----
  // Keyboard QoL keys (research doc §5 rows 5–8): G snap toggle, Ctrl+D
  // duplicate, H/Shift+H (+/−) zoom, L loop toggle. Every project mutation
  // below routes through mutateProject with a proper actionKey (undo law);
  // zoom is view-only (no history step) and rides the SAME setPixelsPerSecond
  // transform as the toolbar buttons — no forked zoom path.

  /** Zoom multiplier per keypress/button click — matches the existing +/− step. */
  const ZOOM_STEP = 1.3;

  /** Last non-off snap mode for the G toggle. Init = the fresh-project default. */
  const lastSnapRef = useRef<SnapMode>('beat');

  /** The ONE snap setter: selector picks and the G key both land here, so
   * the last-non-off memory tracks whatever the user chose last. */
  const changeSnap = (v: SnapMode): void => {
    if (v !== 'off') lastSnapRef.current = v;
    mutateProject((p) => ({ ...p, snap: v }), 'snap');
  };

  /** G key: flip the snap selector between 'off' and its last non-off value. */
  const toggleSnapKey = (): void => {
    const cur = projectRef.current.snap;
    const { next, remember } = toggleSnapMode(cur, lastSnapRef.current);
    lastSnapRef.current = remember;
    mutateProject((p) => ({ ...p, snap: next }), 'snap');
    setStatus(next === 'off' ? `Snap off — G restores ${cur}` : `Snap ${next}`);
  };

  /** Ctrl+D: duplicate the selected clip at its snapped right edge (new id,
   * same audio). Selection model is single-clip, so one clip per press; the
   * COPY becomes the selection so repeated presses chain rightward (FL law).
   * Duplicating a pooled take GRADUATES it (same law as split): the pool
   * entry leaves, so re-promote can never resurrect the whole take under
   * its own duplicate. */
  const duplicateSelectedClip = (): void => {
    const clipId = selectedClipRef.current;
    if (!clipId) {
      setStatus('Select a clip first, then Ctrl+D duplicates it at its right edge');
      return;
    }
    const hostTrack = projectRef.current.tracks.find((t) => t.clips.some((c) => c.id === clipId));
    const clip = hostTrack?.clips.find((c) => c.id === clipId);
    if (!hostTrack || !clip) return;
    const at = snapToGrid(clipEnd(clip), projectRef.current.tempo, projectRef.current.snap);
    const copy = duplicateClipAt(clip, at);
    const trackId = hostTrack.id;
    const wasTake = hostTrack.takes.some((k) => k.id === clip.id);
    mutateProject(
      (p) => ({
        ...p,
        tracks: p.tracks.map((t) =>
          t.id === trackId ? { ...evictTakeByClipId(t, clip.id), clips: [...t.clips, copy] } : t,
        ),
      }),
      'clip-duplicate',
    );
    timelineRef.current?.selectClip(copy.id);
    setSelectedClipId(copy.id);
    setStatus(
      `Duplicated ${clip.name} → ${(copy.start / SAMPLE_RATE).toFixed(2)}s` +
        (wasTake ? ' — it leaves the takes pool' : '') +
        ' (Ctrl+Z undoes)',
    );
  };

  /** Horizontal zoom (H in / Shift+H out, +/− keys, toolbar buttons — one
   * path). Anchored on the PLAYHEAD: its viewport x stays fixed while the
   * timeline rescales, so zooming never loses your place. setPixelsPerSecond
   * clamps 25..400; the re-scroll uses the ACTUAL post-clamp scale. */
  const zoomAtPlayhead = (factor: number): void => {
    const tl = timelineRef.current;
    const canvas = canvasRef.current;
    const wrap = canvas?.parentElement;
    if (!tl || !canvas || !wrap) return;
    const anchor = Math.max(0, posRef.current);
    const before = tl.pixelsPerSecond;
    const anchorViewportX = (anchor / SAMPLE_RATE) * before - wrap.scrollLeft;
    tl.setPixelsPerSecond(before * factor);
    const after = tl.pixelsPerSecond;
    wrap.scrollLeft = Math.max(0, (anchor / SAMPLE_RATE) * after - anchorViewportX);
    setStatus(after === before ? `Zoom limit — ${after} px/s` : `Zoom ${Math.round(after)} px/s`);
  };

  /** L key: loop on/off. The [project] effect pushes it to the host and the
   * transport checkbox reflects it (both derive from project.loop.enabled). */
  const toggleLoopKey = (): void => {
    const next = !projectRef.current.loop.enabled;
    mutateProject((p) => ({ ...p, loop: { ...p.loop, enabled: !p.loop.enabled } }), 'loop');
    setStatus(next ? 'Loop on' : 'Loop off');
  };

  // ----- kbd qol ----- selection validity: a mutation that removes the
  // selected clip (undo of a duplicate/split/delete, take promote, …) must
  // not leave a dangling selection — inspector + canvas highlight would
  // target an id that no longer exists. One guard, clears once.
  useEffect(() => {
    const id = selectedClipId;
    if (!id) return;
    if (project.tracks.some((t) => t.clips.some((c) => c.id === id))) return;
    setSelectedClipId(null);
    timelineRef.current?.selectClip(null);
  }, [project, selectedClipId]);

  const togglePlay = (): void => {
    if (recRef.current) return;
    const host = hostRef.current;
    if (!host?.ready) return;
    if (host.isPlaying()) host.stop(); // pause: playhead parks for resume
    else host.play(posRef.current);
  };

  const toggleRecord = async (): Promise<void> => {
    const host = hostRef.current;
    if (!host?.ready) return;
    if (recRef.current) {
      await stopRec();
      return;
    }
    // ----- timeline grid -----: no track to arm — say so instead of
    // recording into a void take (the landing would target index -1 and
    // silently drop the capture).
    if (projectRef.current.tracks.length === 0) {
      setStatus('Add a track first — recording needs an armed track');
      return;
    }
    let idx = projectRef.current.tracks.findIndex((t) => t.armed);
    if (idx < 0) {
      idx = Math.min(selTrack, projectRef.current.tracks.length - 1);
      mutateTrack(idx, (t) => ({ ...t, armed: true }), 'track-arm');
    }
    const startPos = Math.max(0, Math.floor(posRef.current));
    // ----- midi in ----- (W9b) MIDI takes take the MIDI flow: no mic, no
    // audio capture machinery; the count-in composes (the same click law,
    // re-applied in this marked block — the hear-choice block below stays
    // the AUDIO flow). Web never branches here: the arm guard refuses MIDI
    // tracks off-native, so this is unreachable on web (byte-identical).
    if (host.isNative && isMidiTrack(projectRef.current.tracks[idx])) {
      const mTrim = countInTrim(projectRef.current.countInBars, projectRef.current.tempo);
      const mChoice = projectRef.current.hearChoice;
      const mCountInNote =
        mTrim > 0
          ? ` (count-in: ${projectRef.current.countInBars} bar${projectRef.current.countInBars > 1 ? 's' : ''}${
              hearWantsClick(mChoice) ? ' of click' : ', silent'
            })`
          : '';
      midiCapRef.current = {
        idx,
        clipStart: takeStartSample(startPos, mTrim, 0), // no output-latency compensation: that offset is a mic/speaker round trip
        events: [],
      };
      recInfoRef.current = null; // no AUDIO live region for a MIDI take
      setRecording(true);
      recRef.current = true;
      setStatus(`Recording MIDI${mCountInNote}…`);
      host.setSuppressAutoStop(true);
      const clickGain = 0.7;
      if (!hearWantsClick(mChoice)) {
        host.setClick(false, clickGain);
        hearFlowRef.current = { clickEnabled: false, clickWindowed: false };
      } else if (projectRef.current.click) {
        host.setClick(true, clickGain);
        host.setClickWindow?.(null);
        hearFlowRef.current = { clickEnabled: true, clickWindowed: false };
      } else {
        host.setClick(true, clickGain);
        host.setClickWindow?.(startPos + mTrim);
        hearFlowRef.current = { clickEnabled: true, clickWindowed: true };
      }
      host.play(startPos);
      return;
    }
    // ----- record ux 2 -----: trim generalizes to the configured bar count
    // (countInTrim — the ONE trim source; was hardcoded to one bar).
    const trim = countInTrim(projectRef.current.countInBars, projectRef.current.tempo);
    // ----- hear choice ----- (wave 6) the transport click is owned by this
    // choice for the whole flow (see the block above host.play).
    const choice = projectRef.current.hearChoice;
    const countInNote =
      trim > 0
        ? ` (count-in: ${projectRef.current.countInBars} bar${projectRef.current.countInBars > 1 ? 's' : ''}${
            hearWantsClick(choice) ? ' of click' : ', silent'
          })`
        : '';
    recInfoRef.current = { idx, startPos, trim };
    setRecording(true);
    setStatus(`Recording${countInNote}…`);
    host.setSuppressAutoStop(true);
    // ----- input picker (In) -----
    // The picked device travels with the take. getUserMedia applies it
    // lazily (exact constraint), with ONE fallback to the default
    // constraints when the browser cannot open the request — the status
    // line then names the degradation instead of failing the take.
    const requestedId = inputValueRef.current;
    const requestedLabel = requestedId !== '' ? (inputs.find((d) => d.deviceId === requestedId)?.label ?? '') : '';
    try {
      // Arm the mic BEFORE the transport starts, so the permission prompt
      // (first take only) can never eat into the count-in.
      const { fellBack } = await host.startRecording(requestedId);
      if (fellBack) {
        // Honest select: this take (and the next) runs on the default.
        // The stored request stays in localStorage — the device may come
        // back, and the user's choice must survive reloads.
        setInputValue('');
      }
      // Permission settled: real labels are now enumerable — fill real
      // names into the option list in place (placeholders → labels).
      // Native path skips this: cpal names are exact from boot, no
      // permission unlock changes the list.
      if (!host.isNative) {
        void listAudioInputs()
          .then((list) => {
            if (list.length > 0) setInputs(list);
          })
          .catch(() => undefined);
      }
      // The engine resolved the offset at startRecording() — report it now
      // that it is applied. ms via the live SAMPLE_RATE binding (= ctx.sampleRate).
      const latMs = Math.round((host.latencyOffsetSamples / SAMPLE_RATE) * 1000);
      const latLabel = latencyMs === 'auto' ? `auto (${latMs}ms)` : `${latencyMs}ms`;
      const recStatus = `Recording${countInNote}…`;
      const fallbackNote = fellBack ? ' · Requested mic unavailable — using System default' : '';
      setStatus(`${recStatus}${fallbackNote} · latency offset: ${latLabel}`);
      // ----- record ux 1 ----- the native round-trip estimate refreshes at
      // arm (the input buffer now contributes) — keep the readout in step.
      if (host.isNative) setNativeEstMs(host.roundTripEstMs?.() ?? null);
    } catch (e: unknown) {
      host.setSuppressAutoStop(false);
      setRecording(false);
      if (isMicDeniedError(e)) {
        // The attempt is the truth: the browser refused the mic. Show the
        // fix (address-bar lock icon), in the status line and the tooltip.
        setInputState('denied');
        setStatus(MIC_DENIED_MSG);
      } else {
        // Name the step AND the device — "Mic failed" with no context is
        // exactly the report the founder could not act on.
        const device = requestedId !== '' && requestedLabel !== '' ? ` (${requestedLabel})` : '';
        setStatus(`Mic failed${device}: ${String(e)}`);
      }
      return;
    }
    // ----- hear choice ----- (wave 6) THE record flow obeys the hear choice
    // — the count-in click is NEVER forced (founder verdict on v0.2.6
    // hardware; the v0.2.5 always-on design is rejected):
    //  - 'click'/'both' sound the count-in. With the playback metronome OFF
    //    the engine click is WINDOWED to the capture downbeat (startPos +
    //    trim) — sample-accurate, so a stalled rAF in a background tab can
    //    never let the tik-tik run on into the take. With the metronome ON
    //    the clicks continue into the take exactly as playback always
    //    sounded them (the toggle stays as-is for playback).
    //  - 'self'/'nothing' get no click at all — even with the metronome on
    //    (the record flow owns the transport; the push effect never touches
    //    click while recRef is set).
    // stopRec restores BOTH the toggle and an unrestricted window.
    const clickGain = 0.7;
    if (!hearWantsClick(choice)) {
      host.setClick(false, clickGain);
      hearFlowRef.current = { clickEnabled: false, clickWindowed: false };
    } else if (projectRef.current.click) {
      host.setClick(true, clickGain);
      host.setClickWindow?.(null);
      hearFlowRef.current = { clickEnabled: true, clickWindowed: false };
    } else {
      host.setClick(true, clickGain);
      host.setClickWindow?.(startPos + trim);
      hearFlowRef.current = { clickEnabled: true, clickWindowed: true };
    }
    host.play(startPos);
  };

  const stopRec = async (): Promise<void> => {
    const host = hostRef.current;
    // ----- midi in ----- (W9b) land the captured MIDI take as a MidiClip:
    // ticks are project ticks from the clip start, quantize off by default
    // (project.midiQuantize when set), count-in already excluded (rel < 0).
    const midiCap = midiCapRef.current;
    if (midiCap) {
      midiCapRef.current = null;
      host?.stop();
      host?.setClick(projectRef.current.click);
      host?.setClickWindow?.(null);
      host?.setSuppressAutoStop(false);
      const tempo = projectRef.current.tempo;
      const quantize = midiQuantizeFrom(projectRef.current.midiQuantize);
      const track = projectRef.current.tracks[midiCap.idx];
      const clip = midiClipFromCapture(
        `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        `MIDI take ${(track?.midiClips?.length ?? 0) + 1}`,
        midiCap.clipStart,
        tempo,
        midiCap.events,
        quantize,
      );
      mutateTrack(midiCap.idx, (t) => ({ ...t, midiClips: [...(t.midiClips ?? []), clip] }), 'midi-record');
      recInfoRef.current = null;
      setRecording(false);
      const notes = clip.events.filter((e) => e.kind === 'note_on').length;
      setStatus(
        `MIDI take on ${track?.name ?? 'track'}: ${notes} notes` +
          (quantize !== 'off' ? ` (quantized to ${quantize})` : ''),
      );
      return;
    }
    const info = recInfoRef.current;
    if (!host || !info) return;
    host.stop();
    const pcm = await host.stopRecording();
    host.setClick(projectRef.current.click);
    // ----- hear choice ----- (wave 6) clear the count-in window with the
    // toggle restore — the playback metronome must stay unrestricted.
    host.setClickWindow?.(null);
    host.setSuppressAutoStop(false);
    // Output latency compensation: the take was captured while playback ran
    // behind the speakers, so shift it earlier by the resolved offset — but
    // never before the count-in start. With offset 0 this is bit-identical
    // to the old placement (startPos + trim). takeStartSample is THE one
    // start computation — the live region drew its anchor at this exact
    // sample, so the drawn region hands off pixel-exact to the landed clip.
    // ----- take landing ----- the finalize anchor (W6d: the growing wave
    // draws with the SAME computation — live draw == landed placement).
    const start = takeStartSample(info.startPos, info.trim, host.latencyOffsetSamples);
    const cut = Math.min(info.trim, pcm.length);
    const take = pcm.slice(cut);
    if (take.length < SAMPLE_RATE / 4) {
      recInfoRef.current = null;
      setRecording(false);
      timelineRef.current?.setLiveTake(null);
      setStatus(`Take too short (${(pcm.length / SAMPLE_RATE).toFixed(2)}s captured, ${(take.length / SAMPLE_RATE).toFixed(2)}s after count-in), discarded`);
      return;
    }
    // Landing rule (takes comping v1, pure helper in project.ts): the take
    // always joins the track's pool; when it overlaps a pooled take the
    // previous active is demoted and this take becomes the one that plays.
    // Latency/trim math above is untouched — P11 offset assertions hold.
    const prevTakes = projectRef.current.tracks[info.idx]?.takes ?? [];
    const willStack = prevTakes.some((k) => clipOverlapsSpan(k, start, start + take.length));
    const takeClip: Clip = {
      id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: nextTakeName(),
      start,
      pcm: take,
      gain: 1,
      trimStart: 0,
      trimEnd: 0,
      fadeInMs: 0,
      fadeOutMs: 0,
    };
    mutateTrack(info.idx, (t) => landRecording(t, takeClip), 'record-take');
    // Handoff: capture totals froze when the recorder disarmed, so the drawn
    // region already matches this clip's geometry. Clear it HERE — the real
    // take replaces it in the same React flush instead of one tick later.
    recInfoRef.current = null;
    setRecording(false);
    timelineRef.current?.setLiveTake(null);
    setStatus(
      `Take on ${projectRef.current.tracks[info.idx]?.name ?? 'track'}: ${(take.length / SAMPLE_RATE).toFixed(1)}s` +
        (willStack ? ` — take ${prevTakes.length + 1} stacked (pick it in the lane)` : ''),
    );
  };

  const seekTo = (sample: number): void => {
    hostRef.current?.seek(Math.max(0, sample));
    posRef.current = Math.max(0, sample);
  };

  // Keyboard: space = play/pause, s = split at playhead, Delete = remove clip,
  // Ctrl+D = duplicate clip, G = snap toggle, H/Shift+H and +/− = zoom,
  // L = loop toggle (all kbd-qol keys mutate through actionKey-ed helpers).
  // Handlers read refs, so an empty dep list stays correct. Escape closes the
  // clip inspector FIRST and deliberately ignores the input-target filter —
  // focus usually sits on the inspector's slider when the user hits Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && selectedClipRef.current && !exportOpenRef.current) {
        e.preventDefault();
        closeInspector();
        return;
      }
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'e' || e.key === 'E')) {
        e.preventDefault();
        if (!recRef.current) {
          hostRef.current?.stop();
          setExportOpen(true);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        doRedo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        doRedo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        doUndo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
        // ----- kbd qol ----- must run before the browser's bookmark default.
        e.preventDefault();
        duplicateSelectedClip();
      } else if (e.key === 'h' || e.key === 'H') {
        // ----- kbd qol ----- H zooms IN (Reaper convention); Shift+H out.
        e.preventDefault();
        zoomAtPlayhead(e.shiftKey ? 1 / ZOOM_STEP : ZOOM_STEP);
      } else if (e.key === '+' || e.key === '=') {
        // ----- kbd qol ----- research row 8: '+'/'-' zoom centered on the playhead.
        e.preventDefault();
        zoomAtPlayhead(ZOOM_STEP);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomAtPlayhead(1 / ZOOM_STEP);
      } else if (e.key === 'g' || e.key === 'G') {
        // ----- kbd qol ----- research row 5: G flips snap off/last-used.
        e.preventDefault();
        toggleSnapKey();
      } else if (e.key === 'l' || e.key === 'L') {
        // ----- kbd qol ----- research row 9: L toggles loop playback.
        e.preventDefault();
        toggleLoopKey();
      } else if (e.key === 's' || e.key === 'S') {
        splitSelectedClip();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        deleteSelectedClip();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Keep the browser from navigating away when a file is dropped outside the
  // timeline drop zone, and clear the hint if a drag ends elsewhere. The
  // native shell additionally opens a .omnijam dropped anywhere outside the
  // timeline (the timeline zone owns both flows and preventDefaults first,
  // so the defaultPrevented check never double-opens).
  useEffect(() => {
    const prevent = (e: DragEvent): void => e.preventDefault();
    const clear = (): void => {
      setDragOver(false);
      setDropHint(null);
    };
    const onWindowDrop = (e: DragEvent): void => {
      const handled = e.defaultPrevented; // timeline zone already owns this drop
      e.preventDefault();
      if (handled) return;
      const files = e.dataTransfer?.files;
      if (!isNative || !files || files.length === 0) return;
      const project = splitDroppedFiles(files).projects[0];
      if (project) dropOpenRef.current(project);
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', onWindowDrop);
    window.addEventListener('dragend', clear);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', onWindowDrop);
      window.removeEventListener('dragend', clear);
    };
  }, []);

  const projectLen = projectLength(project.tracks, project.tempo);
  const selTrackData = project.tracks[Math.min(selTrack, project.tracks.length - 1)];
  // ----- record ux 1 ----- any armed track: the transport record button
  // shows the hot (ready-to-record) state while true and not recording.
  const anyArmed = project.tracks.some((t) => t.armed);

  // ----- clip inspector (per-clip gain) -----
  // The selected clip resolved against the LIVE project (it may sit on any
  // track; undo/move can relocate it). Mutation rides mutateProject with the
  // 'clip-gain' actionKey, so a slider drag burst coalesces into ONE undo
  // step (600 ms window in pushHistory). The engine push memo breaks on the
  // new clip identity, so the audio retruths on every change.
  let inspectedClip: Clip | null = null;
  if (selectedClipId) {
    for (const t of project.tracks) {
      const c = t.clips.find((c) => c.id === selectedClipId);
      if (c) {
        inspectedClip = c;
        break;
      }
    }
  }
  const closeInspector = (): void => {
    setSelectedClipId(null);
    timelineRef.current?.selectClip(null);
  };
  const changeClipGain = (gain: number): void => {
    const clipId = selectedClipRef.current;
    if (!clipId) return;
    mutateProject(
      (p) => ({
        ...p,
        tracks: p.tracks.map((t) => ({
          ...t,
          clips: t.clips.map((c) =>
            c.id === clipId ? { ...c, gain: Math.max(0, Math.min(2, gain)) } : c,
          ),
        })),
      }),
      'clip-gain',
    );
  };

  return (
    <div className="oj-root">
      {isNative && closeConfirmOpen && (
        <div className="oj-modal-overlay" role="dialog" aria-modal="true" aria-label="Unsaved changes">
          <div className="oj-modal oj-close-confirm">
            <div className="oj-modal-head">
              <h2>Unsaved changes</h2>
            </div>
            <p className="oj-modal-text">
              The project has changes not saved to a file or slot. Saving keeps them on disk;
              discarding closes without writing.
            </p>
            <div className="oj-modal-foot">
              <button className="oj-btn" data-oj-confirm="cancel" onClick={() => resolveCloseConfirm('cancel')} title="Keep the app open (Escape)">
                Cancel
              </button>
              <button
                className="oj-btn"
                data-oj-confirm="discard"
                onClick={() => resolveCloseConfirm('discard')}
                title="Close without saving — changes are lost"
              >
                Discard changes
              </button>
              <button
                className="oj-btn oj-btn-accent"
                data-oj-confirm="save"
                disabled={closeConfirmBusy}
                onClick={() => void onCloseConfirmSave()}
                title={nativeProjectPath ? `Save to ${nativeProjectPath} and close` : 'Choose a file, save, then close'}
              >
                {closeConfirmBusy ? 'Saving…' : 'Save and close'}
              </button>
            </div>
          </div>
        </div>
      )}
      {isNative && updateConfirmOpen && (
        <div className="oj-modal-overlay" role="dialog" aria-modal="true" aria-label="Restart to update">
          <div className="oj-modal oj-close-confirm">
            <div className="oj-modal-head">
              <h2>Restart to update</h2>
            </div>
            <p className="oj-modal-text">
              Installing the update restarts OmniJam. The project has unsaved changes that would
              be lost — save first from the Session menu, or continue.
            </p>
            <div className="oj-modal-foot">
              <button className="oj-btn" onClick={() => resolveUpdateConfirm(false)} title="Stay on this version for now (Escape)">
                Stay
              </button>
              <button className="oj-btn oj-btn-accent" onClick={() => resolveUpdateConfirm(true)}>
                Install and restart
              </button>
            </div>
          </div>
        </div>
      )}
      <header className="oj-topbar" {...dragRegion(isNative)}>
        <div className="oj-logo" aria-label="OmniJam Studio" {...dragRegion(isNative)}>
          <svg width="26" height="26" viewBox="0 0 32 32" role="img" aria-hidden="true" {...dragRegion(isNative)}>
            <circle cx="16" cy="16" r="12" fill="none" stroke="#14b8a6" strokeWidth="3" strokeDasharray="58 18" strokeLinecap="round" />
            <polyline
              points="6,16 10,16 12,9 15,23 18,12 20,16 26,16"
              fill="none"
              stroke="#2dd4bf"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span {...dragRegion(isNative)}>OmniJam Studio</span>
        </div>
        {/* Native only: project state lives NEXT TO the header brand (ONE
            brandmark, no separate strip). Draggable — not interactive. */}
        {isNative && (
          <span className="oj-project-name" {...dragRegion(isNative)} title={nativeProjectPath || nativeProjectName}>
            {nativeProjectName}
            {nativeDirty && <span className="oj-project-dirty" aria-label="Unsaved changes" />}
          </span>
        )}
        <span className={`oj-status${autosaveFound ? ' oj-banner' : ''}`} {...dragRegion(isNative)}>{status}</span>
        <div className="oj-topbar-actions">
          {/* Native only: Session menu in the header's EXISTING menu row —
              same anchor + popover language as Save/Open below. */}
          {isNative && (
            <div className="oj-menu-anchor">
              <button
                className="oj-btn"
                onClick={() => openMenu('session')}
                aria-haspopup="menu"
                aria-expanded={menu === 'session'}
                title="New / open / save-as / recent projects"
              >
                Session ▾
              </button>
              {menu === 'session' && (
                <SessionMenu
                  recents={recents}
                  onNew={newSession}
                  templates={TEMPLATES.map((tpl) => ({ id: tpl.id, label: tpl.label, description: tpl.description }))}
                  onTemplate={applyTemplate}
                  onOpen={() => void openNativeProject()}
                  onOpenRecent={(p) => void openNativeProject(p)}
                  onSaveAs={onSaveProjectFile}
                  onClose={() => setMenu(null)}
                />
              )}
            </div>
          )}
          <div className="oj-menu-anchor">
            <button
              className="oj-btn"
              onClick={() => openMenu('save')}
              disabled={recording || !ready}
              title="Save to a slot — autosave runs automatically after changes"
            >
              Save
            </button>
            {menu === 'save' && (
              <SlotMenu
                mode="save"
                slots={slots}
                onClose={() => setMenu(null)}
                onSaveSlot={onSaveSlot}
                onRestoreSlot={onRestoreSlot}
                onOpenFile={onOpenProjectFile}
                onSaveFile={onSaveProjectFile}
                nativeOpen={nativeOpenMenu}
              />
            )}
          </div>
          <div className="oj-menu-anchor">
            <button
              className="oj-btn"
              onClick={() => openMenu('open')}
              disabled={recording || !ready}
              title="Restore a saved slot or open a .omnijam project file"
            >
              Open
            </button>
            {menu === 'open' && (
              <SlotMenu
                mode="open"
                slots={slots}
                onClose={() => setMenu(null)}
                onSaveSlot={onSaveSlot}
                onRestoreSlot={onRestoreSlot}
                onOpenFile={onOpenProjectFile}
                onSaveFile={onSaveProjectFile}
                nativeOpen={nativeOpenMenu}
                onDiscardAutosave={onDiscardAutosave}
              />
            )}
          </div>
          <button className="oj-btn" onClick={() => fileRef.current?.click()}>
            Import audio
          </button>
          {/* ----- midi ----- (v0.3-M1): the EXISTING import pipeline accepts
              .mid/.midi — same input, same a11y id; the handler routes MIDI
              files to the SMF importer instead of the audio decoder. */}
          <input
            ref={fileRef}
            id="oj-import-file"
            name="oj-import-file"
            type="file"
            accept="audio/*,.mid,.midi"
            aria-label="Import audio file"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = '';
            }}
          />
          {/* Disabled state reads the live history stacks; every mutation
              (and undo/redo itself) setProject()s, so this re-evaluates on
              every state change. */}
          <button
            className="oj-btn"
            onClick={doUndo}
            disabled={!canUndo()}
            title="Undo (Ctrl+Z)"
            aria-label="Undo"
          >
            ↶
          </button>
          <button
            className="oj-btn"
            onClick={doRedo}
            disabled={!canRedo()}
            title="Redo (Ctrl+Shift+Z or Ctrl+Y)"
            aria-label="Redo"
          >
            ↷
          </button>
          <button className="oj-btn oj-btn-accent" onClick={() => void onExport()} disabled={recording || !ready} title="Export mixdown or stems (Ctrl+E)">
            Export
          </button>
          {/* ----- backend chip removal -----
              Native only: updater chip and the window controls docked at
              the header's right edge (no separate strip above). The audio
              backend lives in the status line only. */}
          {isNative && (
            <>
              <UpdaterChip confirmBeforeInstall={confirmInstallWhileDirty} />
              <WindowButtons />
            </>
          )}
        </div>
      </header>

      {/* ----- rec depth ----- (wave 5) first-time headphones warning:
          feedback risk on the FIRST monitoring turn-on, dismissible with a
          persistent ack (a first-contact affordance, not a nag). */}
      {monWarnOpen && (
        <div className="oj-monwarn" role="alert">
          <span>
            Monitoring sends your input to the output live — wear headphones. Speakers will feed
            back.
          </span>
          <button
            className="oj-btn oj-monwarn-x"
            id="oj-monwarn-ack"
            name="oj-monwarn-ack"
            onClick={() => {
              try {
                localStorage.setItem('omnijam-monitor-warn-acked', '1');
              } catch {
                // no storage — dismiss for this session only
              }
              setMonWarnOpen(false);
            }}
            title="Dismiss — monitoring stays on"
          >
            Got it
          </button>
        </div>
      )}

      <div className="oj-body">
        <aside className={`oj-track-col${recording ? ' is-recording' : ''}`}>
          {/* ----- time ruler -----: the canvas lanes start below the ruler
              strip, so the head column gets the SAME offset — head-to-lane
              alignment is byte-identical to the pre-ruler layout. */}
          <div aria-hidden style={{ height: RULER_H, flex: 'none' }} />
          {project.tracks.map((t, i) => (
            <div key={t.id} className="oj-track-head-wrap">
              <div
                className={`oj-track-head${i === selTrack ? ' is-selected' : ''}${t.armed ? ' is-armed' : ''}${
                  recording && recInfoRef.current?.idx === i ? ' is-recording' : ''
                }`}
                style={{ height: TRACK_HEIGHT }}
                onClick={() => setSelTrack(i)}
              >
              <div className="oj-track-title">
                <span className="oj-track-name">{t.name}</span>
                <button className="oj-x" title="Remove track" onClick={(e) => { e.stopPropagation(); removeTrack(i); }}>
                  ×
                </button>
              </div>
              {/* ----- instruments ----- (v0.3-M3a) per-track synth voice for
                  MIDI tracks — the five W8b patches, persisted migration-safe. */}
              {isMidiTrack(t) && (
                <select
                  className="oj-instrument-select"
                  aria-label={`Instrument — ${t.name}`}
                  value={trackInstrument(t)}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setTrackInstrument(i, e.target.value)}
                >
                  {INSTRUMENT_NAMES.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              )}
              <label className="oj-slider">
                <span>gain</span>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={t.gain}
                  onChange={(e) => mutateTrack(i, (tr) => ({ ...tr, gain: Number(e.target.value) }), 'track-gain')}
                />
              </label>
              <label className="oj-slider">
                <span>pan</span>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.02}
                  value={t.pan}
                  onChange={(e) => mutateTrack(i, (tr) => ({ ...tr, pan: Number(e.target.value) }), 'track-pan')}
                />
              </label>
              <div className="oj-track-btns">
                <button
                  className={`oj-mini${t.mute ? ' is-on' : ''}`}
                  onClick={(e) => { e.stopPropagation(); mutateTrack(i, (tr) => ({ ...tr, mute: !tr.mute }), 'track-mute'); }}
                >
                  M
                </button>
                <button
                  className={`oj-mini${t.solo ? ' is-on' : ''}`}
                  onClick={(e) => { e.stopPropagation(); mutateTrack(i, (tr) => ({ ...tr, solo: !tr.solo }), 'track-solo'); }}
                >
                  S
                </button>
                {/* ----- record ux 1 ----- arm = the record-enable affordance
                    (research doc §3: armed head glows red, record button
                    unmistakable). Plain click = EXCLUSIVE arm (BandLab/
                    GarageBand single-focus); Ctrl/Cmd+click = ADDITIVE
                    (Ableton multi-arm — the flags model allows several armed
                    tracks; v1 capture lands in the first armed track). The
                    effective monitor want is recomputed after every change:
                    exclusive disarm of a monitored track silences the bus. */}
                <button
                  className={`oj-mini${t.armed ? ' is-armed' : ''}`}
                  title="Arm for recording — plain click arms only this track; Ctrl+click arms more"
                  onClick={(e) => {
                    e.stopPropagation();
                    // ----- midi ----- (v0.3-M1) a MIDI track cannot capture
                    // audio — refuse honestly instead of arming a dead lane.
                    // ----- midi in ----- (W9b) on NATIVE a MIDI track arms
                    // for MIDI-In recording (its Monitor modes gate live
                    // play); the web keeps the M1 refusal byte-identical.
                    if (isMidiTrack(t)) {
                      if (!hostRef.current?.isNative) {
                        setStatus("MIDI tracks don't record audio — arm an audio track");
                        return;
                      }
                    }
                    const additive = e.ctrlKey || e.metaKey;
                    const next = !t.armed;
                    // Effective monitor state AFTER this mutation, computed
                    // purely over the current flags (mutateProject is async).
                    const effective = anyArmedMonitor(
                      projectRef.current.tracks.map((tr, j) => {
                        if (j === i) return { ...tr, armed: next };
                        if (!additive && next && tr.armed) return { ...tr, armed: false };
                        return tr;
                      }),
                    );
                    // ----- rec depth ----- (wave 5) 'In' is armed-INDEPENDENT:
                    // exclusive disarm of an Auto track silences the bus, but
                    // an 'In' track keeps it live either way.
                    const effectiveAlways = anyMonitorAlways(
                      projectRef.current.tracks.map((tr, j) => {
                        if (j === i) return { ...tr, armed: next };
                        if (!additive && next && tr.armed) return { ...tr, armed: false };
                        return tr;
                      }),
                    );
                    mutateProject(
                      (p) => ({
                        ...p,
                        tracks: p.tracks.map((tr, j) => {
                          if (j === i) return { ...tr, armed: next };
                          if (!additive && next && tr.armed) return { ...tr, armed: false };
                          return tr;
                        }),
                      }),
                      'track-arm',
                    );
                    pushMonitor(effective, effectiveAlways);
                  }}
                >
                  R
                </button>
                {/* ----- rec depth ----- (wave 5) per-track self-monitor,
                    research-doc §3 three-way (Ableton/Reaper). Takes record
                    identically with monitoring on or off.
                    ----- hear choice ----- (wave 6) MONITORING VISIBILITY
                    (founder: the control was too subtle — monitoring must be
                    ENHANCED and VISIBLE, never a hidden affordance): the
                    armed head now shows a clearly labeled control —
                    headphones icon + explicit text state — that lights solid
                    teal when the feed is wanted (.oj-mini.is-on). NATIVE
                    cycles the real three-way OFF → AUTO → IN ('In' = audible
                    even between takes — the MonitorBus gate is
                    armed-independent). WEB keeps the W3a boolean path EXACTLY
                    (the WebAudio mic→destination chain exists mid-take only,
                    so 'In' is not offered — the audit pins this button's
                    title and the is-on class): OFF ↔ AUTO. */}
                {t.armed && !isNative && (
                  <button
                    className={`oj-mini${t.monitor !== 'off' ? ' is-on' : ''}`}
                    title="hear the armed input - headphones required, speakers will feedback"
                    onClick={(e) => {
                      e.stopPropagation();
                      const next: MonitorMode = t.monitor === 'off' ? 'auto' : 'off';
                      const tracks = projectRef.current.tracks.map((tr, j) =>
                        j === i ? { ...tr, monitor: next } : tr,
                      );
                      mutateTrack(i, (tr) => ({ ...tr, monitor: next }), 'track-monitor');
                      pushMonitor(anyArmedMonitor(tracks), anyMonitorAlways(tracks));
                      if (next !== 'off') setStatus('Monitoring ON — wear headphones; speakers will feed back');
                      else setStatus('Monitoring OFF');
                    }}
                  >
                    <span aria-hidden="true">🎧</span> {t.monitor === 'off' ? 'MON OFF' : 'MON AUTO'}
                  </button>
                )}
                {t.armed && isNative && (
                  <button
                    className={`oj-mini oj-mon-cycle${t.monitor !== 'off' ? ' is-on' : ''}`}
                    title={`Input monitoring: ${t.monitor === 'off' ? 'OFF — never hear this input' : t.monitor === 'auto' ? 'AUTO — hear it while it records' : 'IN — always hear it (headphones!)'}. Click cycles OFF → AUTO → IN.`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const next: MonitorMode = t.monitor === 'off' ? 'auto' : t.monitor === 'auto' ? 'in' : 'off';
                      const tracks = projectRef.current.tracks.map((tr, j) =>
                        j === i ? { ...tr, monitor: next } : tr,
                      );
                      mutateTrack(i, (tr) => ({ ...tr, monitor: next }), 'track-monitor');
                      pushMonitor(anyArmedMonitor(tracks), anyMonitorAlways(tracks));
                      setStatus(
                        next === 'off'
                          ? 'Monitoring OFF'
                          : `Monitoring ${next.toUpperCase()}${next === 'in' ? ' (always)' : ''} — wear headphones; speakers will feed back`,
                      );
                    }}
                  >
                    <span aria-hidden="true">🎧</span>{' '}
                    {t.monitor === 'off' ? 'MON OFF' : t.monitor === 'auto' ? 'MON AUTO' : 'MON IN'}
                  </button>
                )}
                <button
                  className={`oj-mini${i === selTrack && fxOpen ? ' is-on' : ''}`}
                  onClick={(e) => { e.stopPropagation(); setSelTrack(i); setFxOpen((v) => !v); }}
                >
                  FX
                </button>
                {t.takes.length > 0 && (
                  <button
                    className={`oj-mini oj-takes-badge${takesOpenIdx === i ? ' is-on' : ''}`}
                    title={`${t.takes.length} recorded take${t.takes.length === 1 ? '' : 's'} — open the comping lane`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setTakesOpenIdx((cur) => (cur === i ? null : i));
                    }}
                  >
                    T{t.takes.length}
                  </button>
                )}
              </div>
            </div>
              {/* ----- record ux 2 -----: the DOM takes popover is GONE —
                  stacked takes render as comping sub-lane rows on the canvas
                  (names, active promoted, click-to-promote, per-row × delete).
                  The badge above stays the show/hide affordance. */}
            </div>
          ))}
          <button className="oj-btn oj-add-track" onClick={() => addTrack('audio')} disabled={project.tracks.length >= MAX_TRACKS}>
            + Add track ({project.tracks.length}/{MAX_TRACKS})
          </button>
          {/* ----- midi ----- (v0.3-M1): the add-track affordance grows a MIDI
              option — read-only clips on the timeline, sound at v0.3-M2. */}
          <button
            className="oj-btn oj-add-track-midi"
            onClick={() => addTrack('midi')}
            disabled={project.tracks.length >= MAX_TRACKS}
            title="Add a MIDI track — .mid imports render read-only here; sound arrives with v0.3 instruments"
            aria-label="Add MIDI track"
          >
            + MIDI
          </button>
        </aside>

        {/* ----- pianoroll ----- (v0.3-M2a) arrange column: the timeline
            plus the bottom-drawer piano roll. The drawer takes real layout
            space below the grid (BandLab-style); the timeline keeps flex:1
            above it, so open/close never overlaps or hides the grid and
            playback is untouched. */}
        <div className="oj-arrange-col">
        <div
          className={`oj-timeline-wrap${dragOver ? ' is-dragover' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
            const canvas = canvasRef.current;
            if (!canvas) return;
            const t = dropTargetAt(e.currentTarget, canvas, e.clientX, e.clientY);
            setDropHint((h) => {
              if (h && h.track === t.track && h.x === t.x) return h;
              return {
                track: t.track,
                x: t.x,
                name: projectRef.current.tracks[t.track]?.name ?? `Track ${t.track + 1}`,
              };
            });
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragOver(false);
              setDropHint(null);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            setDropHint(null);
            const canvas = canvasRef.current;
            if (e.dataTransfer.files.length === 0) return;
            const { projects, audio } = splitDroppedFiles(e.dataTransfer.files);
            // Native shell: a .omnijam drop takes the OPEN path — the exact
            // parser + apply flow the Open menu uses. Audio keeps importing
            // exactly like the browser flow. Web keeps its pre-shell
            // behavior untouched (audio-only imports, same status messages).
            if (isNative && projects.length > 0) {
              onOpenProjectFile(projects[0]);
              if (audio.length === 0) return;
            }
            if (canvas && (audio.length > 0 || !isNative)) {
              const t = dropTargetAt(e.currentTarget, canvas, e.clientX, e.clientY);
              void onDropFiles(e.dataTransfer.files, t.track, t.start);
            }
          }}
          title="Drop audio files — they land on the track and bar under the cursor"
        >
          <canvas ref={canvasRef} className="oj-timeline" />
          {dropHint && (
            <div
              className="oj-drop-hint"
              // ----- time ruler -----: hint tracks the ruler-offset lanes.
              style={{ top: RULER_H + dropHint.track * TRACK_HEIGHT + 4, height: TRACK_HEIGHT - 8 }}
            >
              <div className="oj-drop-band" />
              <div className="oj-drop-line" style={{ left: dropHint.x }} />
              <span
                className="oj-drop-chip"
                style={{
                  left: Math.max(
                    4,
                    Math.min(dropHint.x + 8, (canvasRef.current?.clientWidth ?? 0) - 96),
                  ),
                }}
              >
                {dropHint.name}
              </span>
            </div>
          )}
          {/* ----- timeline grid -----: zero-track empty state — the grid is
              already under it (full-width full-height canvas); the prompt
              centers over it. Container passes pointer events through so
              canvas click-to-seek and OS drops keep working everywhere
              except the button itself. */}
          {project.tracks.length === 0 && (
            <div className="oj-empty-state">
              <button className="oj-btn oj-btn-accent oj-empty-add" onClick={() => addTrack('audio')}>
                + Add Track
              </button>
              <span className="oj-empty-hint">Drop an audio file anywhere on the grid — it becomes your first track.</span>
            </div>
          )}
        </div>
        {pr !== null && (
          <div className="oj-pr-drawer" id="oj-pr-drawer" style={{ height: prHeight }} aria-label="Piano roll editor">
            <div
              className="oj-pr-split"
              id="oj-pr-split"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Drag to resize the piano roll"
              title="Drag to resize — Esc or × closes"
              onPointerDown={prSplitDrag}
            />
            <div className="oj-pr-toolbar">
              <strong className="oj-pr-title" id="oj-pr-title">{prClip?.name ?? '(clip deleted)'}</strong>
              <button
                className={`oj-mini${prDrumOn ? ' is-on' : ''}`}
                id="oj-pr-drum"
                onClick={togglePrDrum}
                title="Drum view — one row per GM drum note (C1..A2) instead of the pitch grid"
                aria-pressed={prDrumOn}
              >
                Drum
              </button>
              <label className="oj-pr-field">
                Key
                <select className="oj-pr-select" id="oj-pr-scale-root" value={prScaleRoot} onChange={(e) => setPrScaleRoot(Number(e.target.value))} aria-label="Scale root note">
                  {PR_ROOT_NAMES.map((n, i) => (
                    <option key={n} value={i}>{n}</option>
                  ))}
                </select>
              </label>
              <label className="oj-pr-field">
                Scale
                <select className="oj-pr-select" id="oj-pr-scale" value={prScaleName} onChange={(e) => setPrScaleName(e.target.value)} aria-label="Scale lock (off-scale lanes dim, drags snap to the scale)">
                  <option value="off">off</option>
                  {Object.keys(PR_SCALES).map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </label>
              <span className="oj-pr-snap" id="oj-pr-snap" title="The editor follows the GLOBAL snap selector (G)">snap: {project.snap}</span>
              <button className="oj-x" id="oj-pr-close" onClick={closePianoRoll} title="Close the piano roll (Esc)">
                ×
              </button>
            </div>
            <div className="oj-pr-body">
              <canvas ref={prCanvasRef} className="oj-pr-canvas" id="oj-pr-canvas" role="application" aria-label="Piano roll grid — double-click adds a note" />
            </div>
            <div className="oj-pr-help" id="oj-pr-help">
              dbl-click = note · drag = move · edge = resize · Alt+drag = copy · right-click/Del = delete ·
              Ctrl+A all · Ctrl+D dupe bar · arrows nudge (Shift fine/octave) · drag empty = marquee ·
              Ctrl+wheel zoom · Ctrl+Shift+wheel rows · Shift+wheel scroll · H/+/- zoom · G snap · Esc close
            </div>
          </div>
        )}
        </div>
      </div>

      {inspectedClip && (
        <ClipInspector clip={inspectedClip} onGain={changeClipGain} onClose={closeInspector} />
      )}

      {fxOpen && selTrackData && (
        <aside className="oj-fx-panel">
          <div className="oj-fx-head">
            <strong>{selTrackData.name} FX</strong>
            <button className="oj-x" onClick={() => setFxOpen(false)}>×</button>
          </div>
          <FxSliders fx={selTrackData.fx} onChange={(fx, key) => setTrackFx(selTrack, fx, key)} />
        </aside>
      )}

      <footer className="oj-transport">
        {/* ----- record ux 1 ----- the record button is unmistakable in BOTH
            states: ARMED (a track is record-enabled — pressing lands a take)
            gets the solid red-tinted hot state; RECORDING keeps the blink. */}
        <button
          className={`oj-btn oj-record${recording ? ' is-recording' : ''}${
            !recording && anyArmed ? ' is-armed' : ''
          }`}
          onClick={() => void toggleRecord()}
          disabled={!ready}
          title={`Record on the armed track (R button). Count-in: ${
            project.countInBars === 0 ? 'off' : `${project.countInBars} bar${project.countInBars > 1 ? 's' : ''}`
          } before the take — set it next to the metronome. What you hear during the take is your 'hear while rec' choice — the count-in click obeys it too, it is never forced.`}
        >
          {recording ? '■ Stop rec' : '● Record'}
        </button>
        {/* Elapsed capture readout: ticks via recReadoutRef (direct DOM, the
            same mechanic as the position label) — `● count-in` during the
            count-in bar, `● m:ss.d` of LANDED capture while recording. */}
        {recording && (
          <span ref={recReadoutRef} className="oj-rec-readout" aria-live="off">
            ● count-in
          </span>
        )}
        {/* ----- hear choice ----- (wave 6) monitoring VISIBILITY at the
            transport: what is ACTUALLY audible during this take, per frame —
            the click part (this choice, windowed to the count-in unless the
            playback metronome is on) and/or the self part (the track Monitor
            control). 'hearing: nothing' is shown just as honestly. Same
            direct-DOM pattern as the readout — no per-frame re-render. */}
        {recording && (
          <span ref={hearChipRef} className="oj-rec-readout" aria-live="off">
            hearing: —
          </span>
        )}
        {/* ----- record ux 1 ----- native round-trip readout (research doc §3
            'Latency Compensation Display'): compact transport placement, fed
            by host.roundTripEstMs(). Native only — web has no estimate, so
            nothing renders there (behind isNative, never in the removed
            backend-chip spot). */}
        {isNative && nativeEstMs !== null && (
          <span
            className="oj-lat-readout"
            title="Native round-trip estimate — output + input buffers + safety margin. Refreshes on device/buffer changes and at each take."
          >
            latency ~{Math.round(nativeEstMs)} ms
          </span>
        )}
        <button className="oj-btn oj-play" onClick={togglePlay} disabled={!ready || recording} title="Play / pause (space)">
          {playing ? '⏸ Pause' : '▶ Play'}
        </button>
        <button className="oj-btn" onClick={() => seekTo(0)} disabled={recording} title="Return to start">
          ⏮
        </button>
        <button className="oj-btn" onClick={splitSelectedClip} disabled={!selectedClipId} title="Split clip at playhead (s)">
          Split
        </button>
        <button className="oj-btn" onClick={deleteSelectedClip} disabled={!selectedClipId} title="Delete selected clip (Del)">
          Delete
        </button>
        <span className="oj-pos" ref={posLabelRef}>0:00.0</span>
        <label className="oj-check" htmlFor="oj-click">
          <input
            id="oj-click"
            name="oj-click"
            type="checkbox"
            checked={project.click}
            onChange={(e) => mutateProject((p) => ({ ...p, click: e.target.checked }), 'click')}
          />
          click
        </label>
        {/* ----- record ux 2 -----: count-in length selector (Off/1/2 bars)
            replaces the old boolean checkbox. The count-in click ALWAYS
            sounds during the count-in, independent of the playback metronome
            toggle (BandLab pattern) — the selector only sizes the pre-roll. */}
        <div className="oj-check oj-countin">
          <span>count-in</span>
          <Segmented<'off' | '1' | '2'>
            ariaLabel="Count-in length in bars"
            className="oj-countin-seg"
            value={project.countInBars === 0 ? 'off' : (`${project.countInBars}` as '1' | '2')}
            onChange={(v) =>
              mutateProject((p) => ({ ...p, countInBars: countInBarsFrom(v === 'off' ? false : Number(v)) }), 'count-in')
            }
            options={[
              { value: 'off', label: 'OFF', hint: 'No count-in — the take captures from the first moment.' },
              { value: '1', label: '1 BAR', hint: 'One bar of click before the take (default).' },
              { value: '2', label: '2 BARS', hint: 'Two bars of click before the take.' },
            ]}
          />
        </div>
        {/* ----- hear choice ----- (wave 6) 'What you hear while recording' —
            the explicit user choice the founder demanded, visible next to the
            record controls and INDEPENDENT of the playback metronome toggle
            (that one stays as-is for playback). The count-in click obeys this
            too — NEVER forced: 'click'/'both' sound the count-in, 'self'/
            'nothing' keep it silent; after the capture downbeat the click
            returns only if the playback metronome is on. SELF audibility
            always composes with the armed track's Monitor control, and the
            transport chip reports the mix live during the take. */}
        <div className="oj-check oj-countin">
          <span>hear while rec</span>
          <Segmented<HearChoice>
            ariaLabel="What you hear while recording"
            className="oj-countin-seg"
            value={project.hearChoice}
            onChange={(v) =>
              mutateProject((p) => ({ ...p, hearChoice: hearChoiceFrom(v) }), 'hear-choice')
            }
            options={[
              {
                value: 'click',
                label: 'CLICK',
                hint: 'Count-in click only. After it, click only if the playback metronome is on; your monitor control still applies.',
              },
              {
                value: 'self',
                label: 'SELF',
                hint: 'Hear yourself per the track Monitor control — no click.',
              },
              {
                value: 'both',
                label: 'BOTH',
                hint: 'Count-in click and yourself; during the take, click only if the playback metronome is on.',
              },
              {
                value: 'nothing',
                label: 'NOTHING',
                hint: 'Silent count-in and silent take — the monitor feed is muted for the whole flow.',
              },
            ]}
          />
        </div>
        {!isNative && (
          /* WEB keeps the proven select (audit P11 drives this exact control). */
          <label className="oj-check oj-latency" htmlFor="oj-latency" title="Recording latency compensation — shifts the take earlier by the output round-trip. Applies to the NEXT take.">
            <span>Latency</span>
            <select
              id="oj-latency"
              name="oj-latency"
              value={latencyMs}
              onChange={(e) => {
                setLatencyMs(e.target.value);
                try {
                  localStorage.setItem('omnijam-latency-ms', e.target.value);
                } catch {
                  // No localStorage — the in-session value still applies.
                }
              }}
            >
              <option value="auto">{`auto${ready && hostRef.current?.isNative && nativeEstMs !== null ? ` (est ${Math.round(nativeEstMs)} ms)` : ''}`}</option>
              {[0, 50, 100, 150, 200, 250, 300, 350, 400, 450, 500].map((ms) => (
                <option key={ms} value={String(ms)}>
                  {ms} ms
                </option>
              ))}
            </select>
          </label>
        )}
        {isNative && (
          /* ----- rec depth ----- (wave 5) latency compensation panel
              (research doc §3 'Latency Compensation Display'): the measured
              round-trip estimate read-only, a manual ±ms offset persisted
              via the SAME omnijam-latency-ms key (the engine reads it at
              record start → applies to the NEXT take), and a loopback test
              helper: one click out the output, captured on the input,
              correlated — Apply writes the measured value as the manual
              offset. The measurement is hardware-dependent (a cable
              output→input, or the mic hearing the speakers); failures say
              so honestly instead of inventing a number. */
          <div className="oj-latwrap">
            <button
              className="oj-btn oj-lat-toggle"
              id="oj-latency"
              name="oj-latency"
              onClick={() => {
                setLatPanelOpen((v) => {
                  if (!v) setLatDraft(latencyMs === 'auto' ? '0' : latencyMs);
                  return !v;
                });
              }}
              title="Recording latency compensation — measured round trip, manual offset, loopback test. Applies to the NEXT take."
            >
              {`Latency: ${
                latencyMs === 'auto'
                  ? `auto${nativeEstMs !== null ? ` (est ${Math.round(nativeEstMs)} ms)` : ''}`
                  : `${latencyMs} ms`
              }`}
            </button>
            {latPanelOpen && (
              <>
                <div className="oj-backdrop" onClick={() => setLatPanelOpen(false)} />
                <div className="oj-latpanel" role="dialog" aria-label="Latency compensation">
                  <div className="oj-latpanel-row">
                    <span>Round trip (estimate)</span>
                    <strong>{nativeEstMs !== null ? `~${Math.round(nativeEstMs)} ms` : '—'}</strong>
                  </div>
                  <div className="oj-latpanel-row">
                    <span>Offset</span>
                    <Segmented<'auto' | 'manual'>
                      ariaLabel="Latency offset mode"
                      className="oj-latmode-seg"
                      value={latencyMs === 'auto' ? 'auto' : 'manual'}
                      onChange={(v) => {
                        if (v === 'auto') persistLatency('auto');
                        else {
                          const cur = latencyMs === 'auto' ? 0 : Number(latencyMs);
                          setLatDraft(String(cur));
                          persistLatency(String(cur));
                        }
                      }}
                      options={[
                        { value: 'auto', label: 'AUTO', hint: 'Use the measured round-trip estimate.' },
                        { value: 'manual', label: 'MANUAL', hint: 'Pin the offset in ms (−500…500).' },
                      ]}
                    />
                  </div>
                  {latencyMs !== 'auto' && (
                    <label className="oj-latpanel-row" htmlFor="oj-lat-offset">
                      <span>Offset ms (−500…500)</span>
                      <input
                        id="oj-lat-offset"
                        name="oj-lat-offset"
                        type="number"
                        min={-500}
                        max={500}
                        step={5}
                        value={latDraft}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setLatDraft(raw);
                          const n = Number(raw);
                          if (raw !== '' && Number.isFinite(n) && n >= -500 && n <= 500) {
                            persistLatency(String(Math.round(n)));
                          }
                        }}
                      />
                    </label>
                  )}
                  <div className="oj-latpanel-row">
                    <button
                      className="oj-btn"
                      id="oj-lat-loopback"
                      name="oj-lat-loopback"
                      onClick={runLoopback}
                      disabled={loopback.running}
                      title="Play one click out the output, record it on the input, measure the round trip. Needs a loopback: a cable output→input, or the mic hearing the speakers."
                    >
                      {loopback.running ? 'Measuring…' : 'Run loopback test'}
                    </button>
                    {loopback.ok && loopback.ms != null && (
                      <button
                        className="oj-btn oj-btn-accent"
                        id="oj-lat-apply"
                        name="oj-lat-apply"
                        onClick={() => applyLoopbackMs(Math.round(loopback.ms ?? 0))}
                        title="Save the measured round trip as the manual offset"
                      >
                        Apply {Math.round(loopback.ms)} ms
                      </button>
                    )}
                  </div>
                  {!loopback.running && loopback.ok && (
                    <div className="oj-latpanel-note">
                      measured {Math.round(loopback.ms ?? 0)} ms · confidence{' '}
                      {((loopback.confidence ?? 0) * 100).toFixed(0)}%
                    </div>
                  )}
                  {!loopback.running && loopback.note && (
                    <div className="oj-latpanel-note">{loopback.note}</div>
                  )}
                  <div className="oj-latpanel-note">
                    The offset applies to the NEXT take — a running take keeps its landing.
                  </div>
                </div>
              </>
            )}
          </div>
        )}
        {ready && hostRef.current?.isNative && hostRef.current.setBufferPreference && (
          /* Native-only buffer control: the cpal stream reopens with the
             picked buffer size (clamped into the device window Rust-side).
             '0' = host default — the honest fallback when the OS gives no
             window. The round-trip estimate refreshes on each reopen. */
          <label
            className="oj-check oj-buffer"
            htmlFor="oj-buffer"
            title="Native audio buffer size (frames). Smaller = lower latency, higher CPU. The device clamps out-of-range picks."
          >
            <span>Buffer</span>
            <select
              id="oj-buffer"
              name="oj-buffer"
              value={bufferPref}
              onChange={(e) => {
                const frames = Number(e.target.value);
                setBufferPref(e.target.value);
                void hostRef.current?.setBufferPreference?.(frames).then((res) => {
                  if (!res.ok) {
                    setStatus(`buffer change failed (${res.error ?? 'error'}) — keeping current buffer`);
                  } else {
                    setNativeEstMs(hostRef.current?.roundTripEstMs?.() ?? null);
                    setStatus(
                      frames > 0
                        ? `Buffer ${frames} frames — native stream reopened`
                        : 'Buffer: device default — native stream reopened',
                    );
                  }
                });
              }}
            >
              <option value="0">auto</option>
              {[64, 128, 256, 512, 1024, 2048].map((frames) => (
                <option key={frames} value={String(frames)}>
                  {frames}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="oj-check oj-snap">
          <span>snap</span>
          <Segmented<'off' | 'beat' | 'bar'>
            ariaLabel="Snap grid"
            className="oj-snap-seg"
            value={project.snap}
            onChange={changeSnap}
            options={[
              {
                value: 'off',
                label: 'OFF',
                hint: 'Free placement — drops, drags, trims and splits land exactly where you point.',
              },
              {
                value: 'beat',
                label: 'BEAT',
                hint: 'Snap drops, drags, trims and splits (S) to beats. Playhead seek is always free.',
              },
              {
                value: 'bar',
                label: 'BAR',
                hint: 'Snap drops, drags, trims and splits (S) to bars. Playhead seek is always free.',
              },
            ]}
          />
        </div>
        <label className="oj-check" htmlFor="oj-loop">
          <input
            id="oj-loop"
            name="oj-loop"
            type="checkbox"
            checked={project.loop.enabled}
            onChange={(e) => mutateProject((p) => ({ ...p, loop: { ...p.loop, enabled: e.target.checked } }), 'loop')}
          />
          loop
        </label>
        <label className="oj-slider oj-tempo" htmlFor="oj-bpm">
          <span>bpm</span>
          <input
            id="oj-bpm"
            name="oj-bpm"
            type="number"
            min={20}
            max={300}
            value={project.tempo}
            onChange={(e) =>
              mutateProject((p) => ({ ...p, tempo: Math.max(20, Math.min(300, Number(e.target.value) || 120)) }), 'tempo')
            }
          />
        </label>
        <label className="oj-slider" htmlFor="oj-master">
          <span>master</span>
          <input
            id="oj-master"
            name="oj-master"
            type="range"
            min={0}
            max={1.5}
            step={0.01}
            value={project.masterGain}
            onChange={(e) => mutateProject((p) => ({ ...p, masterGain: Number(e.target.value) }), 'master-gain')}
          />
        </label>
        {/* ----- input picker (In) ----- */}
        <label
          className="oj-slider oj-in"
          htmlFor="oj-input-device"
          title={
            inputState === 'silent'
              ? 'no audio device — input picker unavailable'
              : inputState === 'denied'
                ? MIC_DENIED_MSG
                : undefined
          }
        >
          <span>In</span>
          <select
            id="oj-input-device"
            name="oj-input-device"
            value={inputValue}
            disabled={inputState === 'silent'}
            onChange={changeInput}
          >
            {inputs.map((d) => (
              <option key={d.deviceId === '' ? 'system-default' : d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
          </select>
          {recording && <InputMeter hostRef={hostRef} />}
        </label>
        {/* ----- midi in ----- (W9b) native-only MIDI In picker. ONE global
            input feeds the single armed MIDI track — the honest stated limit.
            Web builds never render it (isNative gate, byte-identical). */}
        {hostRef.current?.isNative && (
          <label
            className="oj-slider oj-midi-in"
            htmlFor="oj-midi-in-device"
            title="One global MIDI In — it feeds the armed MIDI track"
          >
            <span>MIDI In</span>
            <select
              id="oj-midi-in-device"
              name="oj-midi-in-device"
              value={midiOpen ?? ''}
              onChange={(e) => void changeMidiIn(e.target.value)}
            >
              <option value="">Off</option>
              {midiInputs.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            {midiOpen !== null && (
              <span className="oj-midi-in-state">{midiInputs.length === 0 ? 'no devices — plug in a keyboard, then reopen' : ''}</span>
            )}
          </label>
        )}
        <label
          className="oj-slider oj-out"
          htmlFor="oj-output-device"
          title={
            sinkState === 'unsupported'
              ? 'not supported in this browser'
              : sinkState === 'hidden'
                ? 'no audio device — output picker unavailable'
                : undefined
          }
        >
          <span>Out</span>
          <select
            id="oj-output-device"
            name="oj-output-device"
            value={sinkValue}
            disabled={sinkState !== 'supported'}
            onChange={changeOutput}
          >
            {outputs.length > 0 ? (
              outputs.map((d) => (
                <option key={d.deviceId === '' ? 'system-default' : d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))
            ) : (
              <option value="">—</option>
            )}
          </select>
        </label>
        <div className="oj-zoom">
          {/* ----- kbd qol ----- buttons share zoomAtPlayhead (playhead-anchored,
               same setPixelsPerSecond path as the H / +/− keys). */}
          <button
            className="oj-mini"
            title="Zoom out (Shift+H or -)"
            onClick={() => zoomAtPlayhead(1 / ZOOM_STEP)}
          >
            −
          </button>
          <button
            className="oj-mini"
            title="Zoom in (H or +)"
            onClick={() => zoomAtPlayhead(ZOOM_STEP)}
          >
            +
          </button>
        </div>
        <span className="oj-len">{formatPosition(projectLen, project.tempo)}</span>
      </footer>
      <ExportDialog
        open={exportOpen}
        project={project}
        onClose={() => setExportOpen(false)}
        onDone={setStatus}
      />
    </div>
  );
}

function FxSliders({
  fx,
  onChange,
}: {
  fx: FxParams;
  onChange: (fx: FxParams, actionKey?: string) => void;
}): JSX.Element {
  // actionKey rides with every patch so each FX unit coalesces as its own
  // undo step (EQ drag ≠ reverb drag, even within the 600ms window).
  const set = (patch: Partial<FxParams>, actionKey?: string): void => onChange({ ...fx, ...patch }, actionKey);
  return (
    <div className="oj-fx-body">
      <FxGroup
        label="EQ"
        enabled={fx.eqEnabled}
        onEnabled={(v) => set({ eqEnabled: v }, 'fx-eq')}
        sliders={[
          { label: 'low', value: fx.eqLowDb, min: -15, max: 15, on: (v) => set({ eqLowDb: v }, 'fx-eq') },
          { label: 'mid', value: fx.eqMidDb, min: -15, max: 15, on: (v) => set({ eqMidDb: v }, 'fx-eq') },
          { label: 'high', value: fx.eqHighDb, min: -15, max: 15, on: (v) => set({ eqHighDb: v }, 'fx-eq') },
        ]}
      />
      <FxGroup
        label="Compressor"
        enabled={fx.compEnabled}
        onEnabled={(v) => set({ compEnabled: v }, 'fx-comp')}
        sliders={[
          { label: 'thresh', value: fx.compThresholdDb, min: -60, max: 0, on: (v) => set({ compThresholdDb: v }, 'fx-comp') },
          { label: 'ratio', value: fx.compRatio, min: 1, max: 20, step: 0.5, on: (v) => set({ compRatio: v }, 'fx-comp') },
          { label: 'makeup', value: fx.compMakeupDb, min: 0, max: 24, on: (v) => set({ compMakeupDb: v }, 'fx-comp') },
        ]}
      />
      <FxGroup
        label="Delay"
        enabled={fx.delayEnabled}
        onEnabled={(v) => set({ delayEnabled: v }, 'fx-delay')}
        sliders={[
          { label: 'time', value: fx.delayTimeS, min: 0.02, max: 2, step: 0.01, on: (v) => set({ delayTimeS: v }, 'fx-delay') },
          { label: 'fdbk', value: fx.delayFeedback, min: 0, max: 0.95, step: 0.01, on: (v) => set({ delayFeedback: v }, 'fx-delay') },
          { label: 'wet', value: fx.delayWet, min: 0, max: 1, step: 0.01, on: (v) => set({ delayWet: v }, 'fx-delay') },
        ]}
      />
      <FxGroup
        label="Reverb"
        enabled={fx.reverbEnabled}
        onEnabled={(v) => set({ reverbEnabled: v }, 'fx-reverb')}
        sliders={[
          { label: 'rt60', value: fx.reverbRt60S, min: 0.1, max: 1.8, step: 0.05, on: (v) => set({ reverbRt60S: v }, 'fx-reverb') },
          { label: 'wet', value: fx.reverbWet, min: 0, max: 1, step: 0.01, on: (v) => set({ reverbWet: v }, 'fx-reverb') },
          { label: 'dry', value: fx.reverbDry, min: 0, max: 1, step: 0.01, on: (v) => set({ reverbDry: v }, 'fx-reverb') },
        ]}
      />
    </div>
  );
}

interface FxSliderSpec {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  on: (v: number) => void;
}

function FxGroup({
  label,
  enabled,
  onEnabled,
  sliders,
}: {
  label: string;
  enabled: boolean;
  onEnabled: (v: boolean) => void;
  sliders: FxSliderSpec[];
}): JSX.Element {
  return (
    <section className={`oj-fx-group${enabled ? ' is-on' : ''}`}>
      <label className="oj-check">
        <input type="checkbox" checked={enabled} onChange={(e) => onEnabled(e.target.checked)} />
        <strong>{label}</strong>
      </label>
      {sliders.map((s) => (
        <label key={s.label} className="oj-slider">
          <span>{s.label}</span>
          <input
            type="range"
            min={s.min}
            max={s.max}
            step={s.step ?? 0.1}
            value={s.value}
            disabled={!enabled}
            onChange={(e) => s.on(Number(e.target.value))}
          />
        </label>
      ))}
    </section>
  );
}
