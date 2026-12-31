//! Native audio bridge: Tauri commands over `engine::native` (cpal).
//!
//! THREADING: cpal streams are `!Send` (raw device handles) and must be
//! opened and dropped on one thread. All streams live inside `AudioInner`,
//! owned by a dedicated audio control thread; every command is a `Job`
//! closure shipped over a channel, and the reply comes back over a bounded
//! sync channel. Tauri state is just the `SyncSender` (`Send + Sync`).
//!
//! IPC DISCIPLINE: the UI never ships realtime PCM — renders happen in the
//! Rust device callback. The frontend sends project METADATA per mutation
//! (the same pushes the web shell makes); clip PCM crosses once per NEW
//! clip source (id-registry dedupe); takes land Rust-side and are pulled
//! once at disarm.
//!
//! POSITION CLOCK: `audio_position` returns raw counters (resampler source
//! position = audible frames emitted, engine clock, blocks rendered since
//! flush). The JS shell subtracts the render-ahead lead itself —
//! `audible = engine_pos - (blocks*BLOCK - (src - src@flush))` — which
//! stays correct under loop wrap (the engine clock wraps; the counters do
//! not). Every transport change flushes (`OutputCore::flush_transport`),
//! dropping stale kernel history and restarting the lead anchor.
//!
//! FALLBACK: every command returns `Err(String)` with the honest
//! `NativeAudioError` text; the frontend degrades to the WebAudio (wasm)
//! path and says so in the status line.
//!
//! PCM REGISTRY: ids are frontend-assigned (`pcm-<n>` for imported blobs,
//! `take-<n>` for recordings). Blobs arrive only on first reference; the
//! registry prunes to ids referenced by the current snapshot plus the most
//! recent take (protected until its landing clip is pushed — undo can
//! reference it one push later).

use base64::Engine as _;
use engine::midi_in::MidiInCore;
use engine::native::{
    list_input_devices, list_output_devices, open_input_stream, open_output_stream,
    round_trip_estimate_ms, InputCore, LoopbackProbe, MonitorBus, NativeInputStream,
    NativeOutputStream, OutputCore,
};
use engine::wasm_api::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use tauri::Emitter;
use tauri::Manager;

/// IPC + event counters for the headless perf probe (env OJ_PERF=1). Always
/// allocated; touched only from Relaxed atomics — zero-cost when off.
pub static IPC_JOBS: AtomicU64 = AtomicU64::new(0);
pub static IPC_POSITION: AtomicU64 = AtomicU64::new(0);
pub static IPC_CAPTURE: AtomicU64 = AtomicU64::new(0);
pub static EMIT_POSITION: AtomicU64 = AtomicU64::new(0);
pub static EMIT_CAPTURE: AtomicU64 = AtomicU64::new(0);

fn perf_enabled() -> bool {
    std::env::var("OJ_PERF").ok().as_deref() == Some("1")
}

/// Mirrors `project.ts` MAX_TRACKS — the UI allows 8 tracks; the engine is
/// built with the same capacity in both shells.
const MAX_TRACKS: usize = 8;
/// Mirrors `project.ts` BLOCK_SIZE — the graph block both shells render.
const BLOCK_SIZE: usize = 128;
/// Driver-jitter safety margin in the round-trip estimate. The buffer terms
/// are exact; this term is the honest "the driver can add more" pad.
const ROUND_TRIP_SAFETY_MS: f64 = 10.0;

// ---------------------------------------------------------------------------
// Wire types (camelCase both directions — JS objects go in and out as-is)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FxMsg {
    pub eq_enabled: bool,
    pub eq_low_db: f32,
    pub eq_mid_db: f32,
    pub eq_high_db: f32,
    pub comp_enabled: bool,
    pub comp_threshold_db: f32,
    pub comp_ratio: f32,
    pub comp_attack_s: f32,
    pub comp_release_s: f32,
    pub comp_makeup_db: f32,
    pub delay_enabled: bool,
    pub delay_time_s: f32,
    pub delay_feedback: f32,
    pub delay_wet: f32,
    pub delay_dry: f32,
    pub reverb_enabled: bool,
    pub reverb_rt60_s: f32,
    pub reverb_wet: f32,
    pub reverb_dry: f32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClipRefMsg {
    pub start: u64,
    pub gain: f32,
    pub pcm_id: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackMsg {
    pub gain: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub fx: FxMsg,
    pub clips: Vec<ClipRefMsg>,
}

/// One PCM blob upload (base64 of little-endian Float32 mono samples) —
/// only for ids the Rust registry has not seen yet.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PcmBlobMsg {
    pub id: String,
    pub data: String,
}

/// The whole-project metadata state (mutated field-by-field by the
/// per-kind commands; `audio_open_output` rebuilds the engine from it).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub rate: u32,
    pub tempo: f64,
    pub master_gain: f32,
    pub click: bool,
    pub click_gain: f32,
    /// ----- hear choice ----- (wave 6) Click window end (exclusive) — the
    /// record flow bounds the count-in click to the capture downbeat.
    /// `None` = unrestricted playback metronome.
    #[serde(default)]
    pub click_until: Option<u64>,
    pub loop_on: bool,
    pub loop_start: u64,
    pub loop_end: u64,
    pub project_len: u64,
    pub tracks: Vec<TrackMsg>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceConfigJson {
    pub sample_format: String,
    pub channels: u16,
    pub min_sample_rate: u32,
    pub max_sample_rate: u32,
    pub min_buffer_frames: Option<u32>,
    pub max_buffer_frames: Option<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceJson {
    pub name: String,
    pub is_default: bool,
    pub configs: Vec<DeviceConfigJson>,
    /// The host's default config for this direction (inputs only — the
    /// picker's rate/channels annotation; `null` on outputs).
    pub default_config: Option<DeviceConfigJson>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EnumerateJson {
    pub outputs: Vec<DeviceJson>,
    pub inputs: Vec<DeviceJson>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OpenOutputJson {
    pub device: String,
    pub rate: u32,
    pub buffer_frames: Option<u32>,
    pub estimate_ms: f64,
    pub playing: bool,
    pub position: u64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PositionJson {
    /// Audible frames emitted at the project rate (resampler source position).
    pub src: u64,
    /// Engine transport clock (wraps inside a loop region).
    pub engine_pos: u64,
    /// Graph blocks rendered since the last flush (lead math numerator).
    pub blocks: u64,
    pub playing: bool,
    pub underruns: u32,
    /// Transport epoch (bumped on play/pause/seek/reopen) — the UI drops
    /// pushed events whose epoch predates its last transport command.
    pub epoch: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RoundTripJson {
    pub estimate_ms: f64,
    pub out_buffer_frames: Option<u32>,
    pub in_buffer_frames: Option<u32>,
    pub rate: u32,
    pub device: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ArmInputJson {
    pub device: String,
    pub rate: u32,
    pub buffer_frames: Option<u32>,
    /// Channels the device opened with (1 duplicated, 2 as-is, >2 folded).
    pub channels: u16,
    /// Sample format the input ladder picked ("F32" / "I16").
    pub format: String,
    /// Capture epoch after this arm (stale pushed deltas carry older ones).
    pub capture_epoch: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CaptureJson {
    pub captured: u64,
    pub buckets: usize,
    pub bucket_samples: usize,
    /// First NEW min/max pair index in `pairs` (peaks are appended, never
    /// revised — the UI merges this delta onto its local envelope copy).
    pub new_start: usize,
    pub pairs: Vec<f32>,
    pub armed: bool,
    /// Capture epoch (bumped on arm/disarm/close input).
    pub epoch: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DisarmJson {
    pub id: String,
    /// Frames captured at the device rate.
    pub frames_captured: u64,
    pub capture_rate: u32,
    pub project_rate: u32,
    /// Landed mono length at the PROJECT rate (rate-converted when needed).
    pub frames: u64,
    /// Full live envelope (min/max pairs, left channel).
    pub peaks: Vec<f32>,
    pub bucket_samples: usize,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StatusJson {
    pub output_open: bool,
    pub input_open: bool,
    pub out_device: Option<String>,
    pub out_rate: Option<u32>,
    pub out_buffer_frames: Option<u32>,
    pub in_device: Option<String>,
    pub in_rate: Option<u32>,
    pub project_rate: u32,
    pub underruns: u32,
    pub registered_pcm: usize,
}

// ---------------------------------------------------------------------------
// Audio thread: the single owner of every cpal stream + the engine
// ---------------------------------------------------------------------------

struct AudioInner {
    out: Option<NativeOutputStream>,
    inp: Option<NativeInputStream>,
    snap: Snapshot,
    pcm: HashMap<String, Vec<f32>>,
    take_counter: u64,
    /// Peaks pairs already handed to the UI (delta cursor for `audio_capture`).
    cap_cursor: usize,
    /// Device key the open input stream was opened for ('' = default) —
    /// a picker change to any other key reopens, same key reuses + arms.
    input_key: String,
    /// Transport position at the last explicit park (play/pause/seek/reopen).
    parked_pos: u64,
    /// Most recent take id, protected from registry pruning until its clip
    /// is pushed (undo can reference it one push later).
    recent_take: Option<String>,
    /// ----- record ux 1 ----- Self-monitor bus: the ONE Arc shared by the
    /// input core (producer) and the output core (consumer), re-attached on
    /// every stream (re)open so a device swap never orphans the wiring.
    monitor: MonitorBus,
    /// UI intent ("some armed track wants monitoring"). The BUS is active
    /// only when this AND a take is capturing AND the input/output device
    /// rates match — the Auto mapping plus a pitch-shift guard.
    monitor_wanted: bool,
    /// ----- rec depth ----- (wave 5) 'In' monitor mode (research doc §3,
    /// Ableton/Reaper shape): audible even while NO take captures. The rate
    /// gates still apply (a monitor that pitch-shifts is refused in any
    /// mode). One armed-or-unarmed 'In' track in the model flips this on.
    monitor_always: bool,
    /// ----- rec depth ----- (wave 5) the in-app loopback probe: owned
    /// here, cloned into both cores at every stream (re)open, armed only
    /// for the duration of a measurement command.
    loopback: LoopbackProbe,
    /// ----- midi in ----- (W9b) One global MIDI input: enumeration, the
    /// live capture connection and the SPSC ring. Lives on the CONTROL
    /// thread (drained by IPC jobs) — never on the render thread.
    midi: MidiInCore,
    /// Cores mirrored for the push-emitter thread (Bug 3: Rust pushes the
    /// position/meter picture at ~60 Hz so the UI stops polling). The
    /// control thread writes; the emitter reads; one short-lock mutex, never
    /// held across `emit()`.
    live: Arc<Mutex<LiveCores>>,
}

/// The stream cores + epochs the emitter thread reads. Arc<Mutex<…>> clones
/// of the cores inside `AudioInner`'s streams (the streams themselves are
/// `!Send` and stay on the control thread; the cores are plain data).
#[derive(Default)]
struct LiveCores {
    out: Option<Arc<Mutex<OutputCore>>>,
    inp: Option<Arc<Mutex<InputCore>>>,
    /// Capture-envelope delta cursor for pushed events (emitter-owned;
    /// independent of the poll path's `cap_cursor` — the UI merge is
    /// idempotent, so a mixed poll+push window only overlaps, never gaps).
    inp_cursor: usize,
    /// Bumped on every transport discontinuity (play/pause/seek/reopen).
    transport_epoch: u64,
    /// Bumped on every capture boundary (arm/disarm/close input).
    capture_epoch: u64,
}

impl AudioInner {
    fn new(live: Arc<Mutex<LiveCores>>) -> Self {
        Self {
            out: None,
            inp: None,
            snap: Snapshot {
                rate: 48_000,
                tempo: 120.0,
                master_gain: 1.0,
                click: false,
                click_gain: 0.6,
                click_until: None,
                loop_on: false,
                loop_start: 0,
                loop_end: 0,
                project_len: 0,
                tracks: Vec::new(),
            },
            pcm: HashMap::new(),
            take_counter: 0,
            cap_cursor: 0,
            input_key: String::new(),
            parked_pos: 0,
            recent_take: None,
            monitor: MonitorBus::new(),
            monitor_wanted: false,
            monitor_always: false,
            loopback: LoopbackProbe::new(48_000),
            midi: MidiInCore::new(),
            live,
        }
    }

    /// ----- record ux 1 ----- Recompute the monitor bus gate from live
    /// state: active = (wanted AND a take is capturing — the Auto mapping)
    /// OR the 'In' always-mode — AND the input/output device rates match
    /// (a mismatch would pitch-shift the monitor — the honest note says so
    /// instead). Deactivation CLEARS the buffer, so a disarm or toggle
    /// never replays stale audio as a burst.
    fn refresh_monitor(&mut self) -> (bool, String) {
        let capturing = self
            .inp
            .as_ref()
            .map(|s| {
                s.core()
                    .lock()
                    .expect("input core poisoned")
                    .is_armed()
            })
            .unwrap_or(false);
        let mismatch = match (&self.inp, &self.out) {
            (Some(i), Some(o)) if i.device_rate != o.device_rate => {
                Some(format!(
                    "input runs at {} Hz, output at {} Hz — a monitor would pitch-shift",
                    i.device_rate, o.device_rate
                ))
            }
            (Some(_), None) => Some("no output stream is open".to_string()),
            (None, _) => Some("no input stream is open".to_string()),
            _ => None,
        };
        match mismatch {
            Some(reason) => {
                self.monitor.set_active(false);
                (false, reason)
            }
            None => {
                // ----- rec depth ----- (wave 5) Auto (armed+capturing) and
                // 'In' (always) feed the same bus; the bus-active gate is
                // the ONLY arbiter the input callbacks read.
                let active = (self.monitor_wanted && capturing) || self.monitor_always;
                self.monitor.set_active(active);
                (active, String::new())
            }
        }
    }

    /// W6a close entry: pause the transport so sound stops and the ~60Hz
    /// push emitter falls quiet the moment a close is requested. Returns
    /// whether the transport WAS playing. No output stream = not playing.
    fn pause_for_close(&mut self) -> bool {
        let Some(out) = &self.out else {
            return false;
        };
        let core = out.core();
        let mut core = core.lock().expect("output core poisoned");
        let playing = core.engine().is_playing();
        if playing {
            core.engine_mut().pause();
            core.flush_transport();
        }
        playing
    }

    /// W6a terminate: full audio shutdown — park the playhead, drop the
    /// OUTPUT stream (device released NOW) and the INPUT stream (mic light
    /// off), with the same live-mirror bookkeeping as `audio_close_output`
    /// + `audio_close_input` so the emitter never targets a dead core.
    fn shutdown_for_close(&mut self) {
        if let Some(out) = &self.out {
            self.parked_pos = out.core().lock().expect("output core poisoned").engine().position();
        }
        self.out = None;
        self.inp = None;
        self.input_key.clear();
        self.cap_cursor = 0;
        {
            let mut l = self.live.lock().expect("live cores poisoned");
            l.out = None;
            l.inp = None;
            l.capture_epoch += 1;
            l.inp_cursor = 0;
            l.transport_epoch += 1;
        }
        // ----- record ux 1 ----- no streams: the monitor bus deactivates.
        self.refresh_monitor();
    }

    /// Bump the transport epoch (every play/pause/seek/reopen).
    fn bump_transport_epoch(&self) -> u64 {
        let mut l = self.live.lock().expect("live cores poisoned");
        l.transport_epoch += 1;
        l.transport_epoch
    }

    /// Bump the capture epoch and reset the emitter's delta cursor (every
    /// arm/disarm/close input).
    fn bump_capture_epoch(&self) -> u64 {
        let mut l = self.live.lock().expect("live cores poisoned");
        l.capture_epoch += 1;
        l.inp_cursor = 0;
        l.capture_epoch
    }

    /// Build a fresh engine from the snapshot + registry. Missing PCM ids
    /// are a bug report (stderr), never a panic — the clip is skipped.
    fn build_engine(&self) -> Engine {
        let mut e = Engine::new(self.snap.rate as f32, MAX_TRACKS, BLOCK_SIZE);
        apply_snapshot(&mut e, &self.snap, &self.pcm);
        e
    }

    /// Run `f` against the live engine (if an output stream is open).
    fn with_engine(&self, f: impl FnOnce(&mut Engine)) {
        if let Some(out) = &self.out {
            let core = out.core();
            let mut core = core.lock().expect("output core poisoned");
            f(core.engine_mut());
        }
    }

    /// Flush the transport after a discontinuity and re-anchor the parked
    /// position (mirrors the web shell's flushTransport).
    fn flush_after(&mut self, at: u64) {
        self.parked_pos = at;
        if let Some(out) = &self.out {
            out.core().lock().expect("output core poisoned").flush_transport();
        }
    }
}

fn apply_snapshot(e: &mut Engine, snap: &Snapshot, pcm: &HashMap<String, Vec<f32>>) {
    e.set_tempo(snap.tempo);
    e.set_master_gain(snap.master_gain);
    e.set_click(snap.click, snap.click_gain);
    e.set_click_window(snap.click_until);
    if snap.loop_on && snap.loop_end > snap.loop_start {
        e.set_loop(snap.loop_start, snap.loop_end);
    } else {
        e.clear_loop();
    }
    e.set_project_len(snap.project_len);
    for (i, t) in snap.tracks.iter().enumerate() {
        if i >= MAX_TRACKS {
            break;
        }
        e.set_track_params(i, t.gain, t.pan, t.mute, t.solo);
        apply_fx(e, i, &t.fx);
        e.clear_track_pcm(i);
        for c in &t.clips {
            match pcm.get(&c.pcm_id) {
                Some(samples) => e.add_track_clip(i, c.start, c.gain, samples),
                None => {
                    eprintln!("omnijam audio: pcm id `{}` missing at rebuild", c.pcm_id);
                }
            }
        }
    }
}

fn apply_fx(e: &mut Engine, idx: usize, fx: &FxMsg) {
    e.set_track_eq(idx, fx.eq_low_db, fx.eq_mid_db, fx.eq_high_db, fx.eq_enabled);
    e.set_track_comp(
        idx,
        fx.comp_threshold_db,
        fx.comp_ratio,
        fx.comp_makeup_db,
        fx.comp_enabled,
    );
    e.set_track_delay(
        idx,
        fx.delay_time_s,
        fx.delay_feedback,
        fx.delay_wet,
        fx.delay_dry,
        fx.delay_enabled,
    );
    e.set_track_reverb(
        idx,
        fx.reverb_rt60_s,
        fx.reverb_wet,
        fx.reverb_dry,
        fx.reverb_enabled,
    );
}

fn ensure_track(snap: &mut Snapshot, index: usize) {
    while snap.tracks.len() <= index {
        snap.tracks.push(TrackMsg {
            gain: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            fx: FxMsg {
                eq_enabled: false,
                eq_low_db: 0.0,
                eq_mid_db: 0.0,
                eq_high_db: 0.0,
                comp_enabled: false,
                comp_threshold_db: -24.0,
                comp_ratio: 3.0,
                comp_attack_s: 0.01,
                comp_release_s: 0.15,
                comp_makeup_db: 0.0,
                delay_enabled: false,
                delay_time_s: 0.25,
                delay_feedback: 0.35,
                delay_wet: 0.3,
                delay_dry: 1.0,
                reverb_enabled: false,
                reverb_rt60_s: 1.2,
                reverb_wet: 0.25,
                reverb_dry: 1.0,
            },
            clips: Vec::new(),
        });
    }
}

fn prune_registry(g: &mut AudioInner) {
    let mut live: HashSet<&str> = HashSet::new();
    for t in &g.snap.tracks {
        for c in &t.clips {
            live.insert(c.pcm_id.as_str());
        }
    }
    let recent = g.recent_take.clone();
    let protected = recent.as_deref();
    g.pcm.retain(|id, _| live.contains(id.as_str()) || protected == Some(id.as_str()));
    if let Some(r) = protected {
        if live.contains(r) {
            g.recent_take = None; // landed clip now references it — protection spent
        }
    }
}

// ---------------------------------------------------------------------------
// Tauri state = the job sender
// ---------------------------------------------------------------------------

type Job = Box<dyn FnOnce(&mut AudioInner) + Send>;

/// Ship `f` to the audio thread and wait for its reply. Every command is a
/// thin wrapper around this — the thread owns the streams; commands wait.
fn run<R: Send + 'static>(
    state: &AudioState,
    f: impl FnOnce(&mut AudioInner) -> Result<R, String> + Send + 'static,
) -> Result<R, String> {
    IPC_JOBS.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = sync_channel::<Result<R, String>>(1);
    state
        .jobs
        .send(Box::new(move |g: &mut AudioInner| {
            let _ = tx.send(f(g));
        }))
        .map_err(|_| "audio control thread is gone".to_string())?;
    match rx.recv() {
        Ok(reply) => reply,
        Err(_) => Err("audio control thread dropped the reply".to_string()),
    }
}

/// Longest any CLOSE-path audio job may block its caller. The audio thread
/// answers in microseconds normally; the bound exists for a wedged thread —
/// a close must never wait on audio to proceed (W6a founder report).
const CLOSE_JOB_TIMEOUT: Duration = Duration::from_millis(250);

/// Bounded variant of `run` for the close path: give up after `timeout` and
/// report `Ok(None)` ("did not confirm") instead of blocking the caller
/// forever. The queued job still runs eventually on the audio thread — the
/// None only means the close path stops WAITING for it.
fn run_bounded<R: Send + 'static>(
    jobs: &SyncSender<Job>,
    timeout: Duration,
    f: impl FnOnce(&mut AudioInner) -> Result<R, String> + Send + 'static,
) -> Result<Option<R>, String> {
    IPC_JOBS.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = sync_channel::<Result<R, String>>(1);
    jobs.send(Box::new(move |g: &mut AudioInner| {
        let _ = tx.send(f(g));
    }))
    .map_err(|_| "audio control thread is gone".to_string())?;
    match rx.recv_timeout(timeout) {
        Ok(reply) => reply.map(Some),
        Err(RecvTimeoutError::Timeout) => Ok(None),
        Err(RecvTimeoutError::Disconnected) => Err("audio control thread dropped the reply".to_string()),
    }
}

/// W6a CLOSE ENTRY — called Rust-side from the shell's CloseRequested
/// handler (main thread) for EVERY close route (topbar X, OS X, Alt-F4,
/// taskbar) BEFORE any webview round trip. Pauses the transport: sound
/// stops immediately, the ~60Hz push emitter falls quiet (a saturated
/// webview event loop is what made close-during-playback starve until an
/// Alt-Tab drained it), and the device is not held while the window dies.
/// Bounded: the close never waits on a wedged audio thread. Returns whether
/// the transport WAS playing (for the diag line; `false` also covers "could
/// not confirm").
pub fn audio_pause_for_close(handle: &tauri::AppHandle) -> bool {
    let Some(state) = handle.try_state::<AudioState>() else {
        return false;
    };
    run_bounded(&state.jobs, CLOSE_JOB_TIMEOUT, move |g| Ok(g.pause_for_close()))
        .ok()
        .flatten()
        .unwrap_or(false)
}

/// W6a TERMINATE — audio fully down before the window is destroyed: park,
/// drop the OUTPUT stream (device released NOW — no audio outliving the
/// window), drop the INPUT stream (mic light off). Same live-mirror
/// bookkeeping as `audio_close_output`/`audio_close_input` so the emitter
/// never pushes at a dead core. Bounded per the close law. Called from the
/// fast-close path's sibling `close_confirm_destroy` command; the plain
/// fast path (clean project) only pauses — the process exits right after.
pub fn audio_shutdown_for_close(handle: &tauri::AppHandle) {
    let Some(state) = handle.try_state::<AudioState>() else {
        return;
    };
    let _ = run_bounded(&state.jobs, CLOSE_JOB_TIMEOUT, move |g| {
        g.shutdown_for_close();
        Ok(())
    });
}

/// The managed Tauri state: just the job sender (the emitter thread holds
/// its own clone of the shared core mirror). `SyncSender<Job>` is
/// `Send + Sync` because the job payloads are `Send` — the streams never
/// leave the control thread.
pub struct AudioState {
    jobs: SyncSender<Job>,
}

impl AudioState {
    pub fn new(app: tauri::AppHandle) -> Self {
        let (tx, rx) = sync_channel::<Job>(256);
        let live: Arc<Mutex<LiveCores>> = Arc::new(Mutex::new(LiveCores::default()));
        {
            let live = Arc::clone(&live);
            std::thread::Builder::new()
                .name("omnijam-audio".into())
                .spawn(move || audio_thread(rx, live))
                .expect("spawn omnijam audio control thread");
        }
        {
            let live = Arc::clone(&live);
            std::thread::Builder::new()
                .name("omnijam-emit".into())
                .spawn(move || emitter_thread(app, live))
                .expect("spawn omnijam emit thread");
        }
        spawn_perf_printer();
        Self { jobs: tx }
    }
}

/// Once-per-second IPC/event rate printer for the headless perf probe
/// (OJ_PERF=1). Silent (and never spawned) in normal sessions.
fn spawn_perf_printer() {
    if !perf_enabled() {
        return;
    }
    std::thread::Builder::new()
        .name("omnijam-perf".into())
        .spawn(|| {
            let mut prev = (0u64, 0u64, 0u64, 0u64, 0u64);
            let t0 = std::time::Instant::now();
            loop {
                std::thread::sleep(std::time::Duration::from_secs(1));
                let now = (
                    IPC_JOBS.load(Ordering::Relaxed),
                    IPC_POSITION.load(Ordering::Relaxed),
                    IPC_CAPTURE.load(Ordering::Relaxed),
                    EMIT_POSITION.load(Ordering::Relaxed),
                    EMIT_CAPTURE.load(Ordering::Relaxed),
                );
                println!(
                    "oj-perf: t={}s jobs/s={} pos_ipc/s={} cap_ipc/s={} emit_pos/s={} emit_cap/s={} (total jobs={} pos={} cap={} emit_pos={} emit_cap={})",
                    t0.elapsed().as_secs(),
                    now.0 - prev.0,
                    now.1 - prev.1,
                    now.2 - prev.2,
                    now.3 - prev.3,
                    now.4 - prev.4,
                    now.0,
                    now.1,
                    now.2,
                    now.3,
                    now.4,
                );
                use std::io::Write as _;
                let _ = std::io::stdout().flush();
                prev = now;
            }
        })
        .expect("spawn omnijam perf printer");
}

/// The audio control thread loop. Owns `AudioInner` (streams + snapshot +
/// PCM registry) for the whole process; exits (and drops every stream on
/// THIS thread) when the state is gone. On exit it also clears the shared
/// mirror so the emitter stops pushing.
fn audio_thread(rx: Receiver<Job>, live: Arc<Mutex<LiveCores>>) {
    let mut g = AudioInner::new(Arc::clone(&live));
    for job in rx {
        job(&mut g);
    }
    if let Ok(mut l) = live.lock() {
        *l = LiveCores::default();
    }
}

/// The push-emitter thread (Bug 3): wakes ~60 Hz, copies counters out of the
/// cores under a short lock, and emits OUTSIDE every lock:
/// - `oj-position` while PLAYING, throttled to ~60 Hz; while parked, only on
///   change (auto-stop flip, underrun tick) — a parked transport pushes
///   nothing (that is the whole point: zero IPC on idle);
/// - `oj-capture` while ARMED, when the captured counter or envelope grew,
///   with the delta pairs since the emitter's own cursor.
/// Payloads carry the epochs, so the UI drops anything that predates its
/// last transport/capture command.
fn emitter_thread(app: tauri::AppHandle, live: Arc<Mutex<LiveCores>>) {
    use std::time::{Duration, Instant};
    let throttle = Duration::from_millis(16);
    let mut last_pos: Option<(u64, u64, u64, bool, u32)> = None;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut last_cap: Option<(u64, usize)> = None;
    loop {
        std::thread::sleep(Duration::from_millis(16));
        let mut emit_pos: Option<PositionJson> = None;
        let mut emit_cap: Option<CaptureJson> = None;
        {
            let mut l = match live.lock() {
                Ok(l) => l,
                Err(_) => return, // state gone — the app is shutting down
            };
            // Position: read-only against the mirror — safe to do inside the
            // `l` borrow (nothing on `l` is mutated here).
            if let Some(core) = &l.out {
                if let Ok(core) = core.lock() {
                    let cur = (
                        core.position_samples(),
                        core.engine().position(),
                        core.blocks_rendered(),
                        core.is_playing(),
                        core.underruns(),
                    );
                    let playing = cur.3;
                    let changed = last_pos != Some(cur);
                    let due = last_emit.elapsed() >= throttle;
                    if (playing && due) || (changed && !playing) {
                        emit_pos = Some(PositionJson {
                            src: cur.0,
                            engine_pos: cur.1,
                            blocks: cur.2,
                            playing,
                            underruns: cur.4,
                            epoch: l.transport_epoch,
                        });
                        last_pos = Some(cur);
                        last_emit = Instant::now();
                    }
                }
            } else {
                last_pos = None;
            }
            // Capture: clone the core Arc out first so the InputCore lock
            // never borrows through `l` while the cursor advances.
            let inp_core = l.inp.clone();
            let mut cap_done: Option<(u64, usize, usize, usize, Vec<f32>)> = None;
            if let Some(core) = inp_core {
                if let Ok(core) = core.lock() {
                    let (captured, peaks, buckets, bucket_samples) = core.capture_info();
                    if core.is_armed() {
                        let cur = (captured, buckets);
                        if last_cap != Some(cur) {
                            let start = l.inp_cursor.min(buckets);
                            cap_done =
                                Some((captured, buckets, bucket_samples, start, peaks[start * 2..buckets * 2].to_vec()));
                            last_cap = Some(cur);
                        }
                    } else {
                        last_cap = None;
                    }
                }
            } else {
                last_cap = None;
            }
            if let Some((captured, buckets, bucket_samples, start, pairs)) = cap_done {
                l.inp_cursor = buckets;
                emit_cap = Some(CaptureJson {
                    captured,
                    buckets,
                    bucket_samples,
                    new_start: start,
                    pairs,
                    armed: true,
                    epoch: l.capture_epoch,
                });
            }
        }
        if let Some(p) = emit_pos {
            EMIT_POSITION.fetch_add(1, Ordering::Relaxed);
            let _ = app.emit("oj-position", &p);
        }
        if let Some(c) = emit_cap {
            EMIT_CAPTURE.fetch_add(1, Ordering::Relaxed);
            let _ = app.emit("oj-capture", &c);
        }
    }
}

fn map_err(e: engine::native::NativeAudioError) -> String {
    e.to_string()
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn audio_enumerate() -> Result<EnumerateJson, String> {
    let outputs = device_json(list_output_devices())?;
    let inputs = device_json(list_input_devices())?;
    Ok(EnumerateJson { outputs, inputs })
}

fn device_json(
    devices: Result<Vec<engine::native::DeviceInfo>, engine::native::NativeAudioError>,
) -> Result<Vec<DeviceJson>, String> {
    let list = devices.map_err(map_err)?;
    Ok(list
        .into_iter()
        .map(|d| DeviceJson {
            name: d.name,
            is_default: d.is_default,
            default_config: d.default_config.map(|c| DeviceConfigJson {
                sample_format: c.sample_format,
                channels: c.channels,
                min_sample_rate: c.min_sample_rate,
                max_sample_rate: c.max_sample_rate,
                min_buffer_frames: c.min_buffer_frames,
                max_buffer_frames: c.max_buffer_frames,
            }),
            configs: d
                .configs
                .into_iter()
                .map(|c| DeviceConfigJson {
                    sample_format: c.sample_format,
                    channels: c.channels,
                    min_sample_rate: c.min_sample_rate,
                    max_sample_rate: c.max_sample_rate,
                    min_buffer_frames: c.min_buffer_frames,
                    max_buffer_frames: c.max_buffer_frames,
                })
                .collect(),
        })
        .collect())
}

fn decode_pcm_b64(data: &str) -> Result<Vec<f32>, String> {
    use base64::prelude::BASE64_STANDARD;
    let bytes = BASE64_STANDARD
        .decode(data)
        .map_err(|e| format!("pcm blob is not valid base64: {e}"))?;
    let chunks = bytes.chunks_exact(4);
    if !chunks.remainder().is_empty() {
        return Err(format!(
            "pcm blob length {} is not a f32 multiple",
            bytes.len()
        ));
    }
    Ok(chunks
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect())
}

fn encode_pcm_b64(samples: &[f32]) -> String {
    use base64::prelude::BASE64_STANDARD;
    let mut bytes = Vec::with_capacity(samples.len() * 4);
    for s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    BASE64_STANDARD.encode(bytes)
}

/// Close-first is ONLY for the same-device reopen (buffer preference): the
/// device we still hold can refuse a second claim, and dropping our stream is
/// the only way to release it. A DIFFERENT device's failure must never cost
/// the old stream — keep it playing and report the error, so the selector and
/// the audible output can never disagree.
fn close_first_allowed(requested: Option<&str>, held: &str) -> bool {
    requested == Some(held)
}

/// Open (or retarget) the output stream. Rebuilds the engine from the
/// snapshot so a device switch keeps every track/clip/param and parks the
/// playhead at its position; a running transport resumes.
#[tauri::command]
pub fn audio_open_output(
    state: tauri::State<'_, AudioState>,
    rate: u32,
    device: String,
    buffer: Option<u32>,
) -> Result<OpenOutputJson, String> {
    run(&state, move |g| {
        let was_playing = g
            .out
            .as_ref()
            .map(|o| o.core().lock().expect("output core poisoned").is_playing())
            .unwrap_or(false);
        // Park the playhead from the LIVE stream BEFORE anything is dropped:
        // the reopened stream resumes exactly here (audio_close_output parks
        // the same way; without this a device swap jumps the playhead back).
        if let Some(out) = &g.out {
            g.parked_pos = out.core().lock().expect("output core poisoned").engine().position();
        }
        g.snap.rate = rate.max(8000);
        let name = if device.is_empty() { None } else { Some(device.as_str()) };
        // Atomic switch attempt: open the NEW stream while the old one still
        // holds audio. A refused device then keeps the CURRENT output alive
        // (failed switch = status line, no silent window, no dead UI). The
        // one close-first fallback preserves the old contract for same-device
        // reopens (buffer preference), which can refuse a second claim.
        // Verified engine-side (engine/src/native/output.rs): find_device is
        // an exact-name match and NEVER substitutes the default device, so a
        // resolved open.device is always the requested device (or, for a ''
        // request, the OS default's concrete name). The JS select must
        // reflect open.device from this reply, never the requested id.
        let stream = match open_output_stream(name, Some(g.snap.rate), buffer, g.build_engine()) {
            Ok(s) => {
                // The new stream owns the device — only now drop the old one.
                drop(g.out.take());
                s
            }
            Err(e) => {
                let Some(old) = g.out.take() else {
                    // First open — no stream to protect; the error is final.
                    return Err(map_err(e));
                };
                if close_first_allowed(name, &old.device_name) {
                    // Same-device reopen (buffer preference): a second claim
                    // on the device we still hold can be refused, and the
                    // only way to release the claim is dropping our stream.
                    // If the reopen then fails the device is truly gone and
                    // the old audio cannot return: clear the emitter's core
                    // so pushes stop targeting a dead stream, and report the
                    // real error (the UI keeps the select here and says so).
                    drop(old);
                    match open_output_stream(name, Some(g.snap.rate), buffer, g.build_engine()) {
                        Ok(s) => s,
                        Err(e2) => {
                            g.live.lock().expect("live cores poisoned").out = None;
                            return Err(map_err(e2));
                        }
                    }
                } else {
                    // A DIFFERENT device refused: the old stream was never
                    // stopped — put it straight back so audio keeps playing
                    // while the UI reverts the selector and names the
                    // failure. Selection and sound stay in agreement.
                    g.out = Some(old);
                    return Err(map_err(e));
                }
            }
        };
        {
            let core = stream.core();
            let mut core = core.lock().expect("output core poisoned");
            // ----- record ux 1 ----- share the monitor bus with the NEW
            // output core (the consumer side of the input→output mix).
            core.attach_monitor(g.monitor.clone());
            // ----- rec depth ----- (wave 5) the loopback probe rides the
            // same (re)open discipline: the cores always hold the CURRENT
            // Arc, so a device swap never orphans a measurement.
            core.attach_loopback(g.loopback.clone());
            core.engine_mut().play_from(g.parked_pos);
            if !was_playing {
                core.engine_mut().pause();
            }
            core.flush_transport();
        }
        let info = OpenOutputJson {
            device: stream.device_name.clone(),
            rate: stream.device_rate,
            buffer_frames: stream.buffer_frames,
            estimate_ms: round_trip_estimate_ms(
                0,
                stream.buffer_frames.unwrap_or(512),
                ROUND_TRIP_SAFETY_MS,
                stream.device_rate,
            ),
            playing: was_playing,
            position: g.parked_pos,
        };
        g.out = Some(stream);
        // Register the core for the push emitter + restart the epoch: pushed
        // events from before the reopen must never land after this reply.
        {
            let mut l = g.live.lock().expect("live cores poisoned");
            l.out = Some(g.out.as_ref().expect("just opened").core());
            l.transport_epoch += 1;
        }
        // ----- record ux 1 ----- the new stream may run at a different rate:
        // re-evaluate the monitor gate against the new device pair.
        g.refresh_monitor();
        Ok(info)
    })
}

#[tauri::command]
pub fn audio_close_output(state: tauri::State<'_, AudioState>) -> Result<(), String> {
    run(&state, move |g| {
        if let Some(out) = &g.out {
            g.parked_pos = out.core().lock().expect("output core poisoned").engine().position();
        }
        g.out = None;
        g.live.lock().expect("live cores poisoned").out = None;
        Ok(())
    })
}

#[tauri::command]
pub fn audio_position(state: tauri::State<'_, AudioState>) -> Result<PositionJson, String> {
    IPC_POSITION.fetch_add(1, Ordering::Relaxed);
    run(&state, move |g| {
        let epoch = g.live.lock().expect("live cores poisoned").transport_epoch;
        Ok(match &g.out {
            Some(out) => {
                let core = out.core();
                let core = core.lock().expect("output core poisoned");
                PositionJson {
                    src: core.position_samples(),
                    engine_pos: core.engine().position(),
                    blocks: core.blocks_rendered(),
                    playing: core.is_playing(),
                    underruns: core.underruns(),
                    epoch,
                }
            }
            None => PositionJson {
                src: g.parked_pos,
                engine_pos: g.parked_pos,
                blocks: 0,
                playing: false,
                underruns: 0,
                epoch,
            },
        })
    })
}

/// Start the transport; the reply carries the new transport epoch so the UI
/// can drop pushed events that predate this command.
#[tauri::command]
pub fn audio_play(state: tauri::State<'_, AudioState>, from: u64) -> Result<u64, String> {
    run(&state, move |g| {
        g.with_engine(|e| e.play_from(from));
        g.flush_after(from);
        Ok(g.bump_transport_epoch())
    })
}

/// Pause the transport; the reply carries the audible position frozen at
/// the pause (the JS shell parks its anchor on it) + the new epoch.
#[tauri::command]
pub fn audio_pause(state: tauri::State<'_, AudioState>) -> Result<PositionJson, String> {
    run(&state, move |g| {
        let pos = match &g.out {
            Some(out) => {
                let core = out.core();
                let mut core = core.lock().expect("output core poisoned");
                core.engine_mut().pause();
                let pos = PositionJson {
                    src: core.position_samples(),
                    engine_pos: core.engine().position(),
                    blocks: core.blocks_rendered(),
                    playing: false,
                    underruns: core.underruns(),
                    epoch: 0, // stamped below, after the flush bump
                };
                core.flush_transport();
                pos
            }
            None => PositionJson {
                src: g.parked_pos,
                engine_pos: g.parked_pos,
                blocks: 0,
                playing: false,
                underruns: 0,
                epoch: 0,
            },
        };
        g.parked_pos = pos.engine_pos;
        let mut pos = pos;
        pos.epoch = g.bump_transport_epoch();
        Ok(pos)
    })
}

#[tauri::command]
pub fn audio_seek(state: tauri::State<'_, AudioState>, pos: u64) -> Result<u64, String> {
    run(&state, move |g| {
        if let Some(out) = &g.out {
            let core = out.core();
            let mut core = core.lock().expect("output core poisoned");
            let playing = core.engine().is_playing();
            if playing {
                core.engine_mut().play_from(pos);
            }
            core.flush_transport();
        }
        g.parked_pos = pos;
        Ok(g.bump_transport_epoch())
    })
}

/// Auto-stop at project length — ON in normal playback; a recording take
/// flips it OFF so the transport rolls past the end (web parity: the
/// EngineHost suppress flag).
#[tauri::command]
pub fn audio_set_auto_stop(state: tauri::State<'_, AudioState>, enabled: bool) -> Result<(), String> {
    run(&state, move |g| {
        if let Some(out) = &g.out {
            out.core().lock().expect("output core poisoned").set_auto_stop(enabled);
        }
        Ok(())
    })
}

// ----- per-mutation-kind project pushes (metadata only; blobs on first use) -----

#[tauri::command]
pub fn audio_set_tempo(state: tauri::State<'_, AudioState>, bpm: f64) -> Result<(), String> {
    run(&state, move |g| {
        g.snap.tempo = bpm;
        g.with_engine(|e| e.set_tempo(bpm));
        Ok(())
    })
}

#[tauri::command]
pub fn audio_set_master_gain(state: tauri::State<'_, AudioState>, gain: f32) -> Result<(), String> {
    run(&state, move |g| {
        g.snap.master_gain = gain;
        g.with_engine(|e| e.set_master_gain(gain));
        Ok(())
    })
}

#[tauri::command]
pub fn audio_set_click(
    state: tauri::State<'_, AudioState>,
    enabled: bool,
    gain: f32,
) -> Result<(), String> {
    run(&state, move |g| {
        g.snap.click = enabled;
        g.snap.click_gain = gain;
        g.with_engine(|e| e.set_click(enabled, gain));
        Ok(())
    })
}

#[tauri::command]
pub fn audio_set_click_window(
    state: tauri::State<'_, AudioState>,
    until: Option<u64>,
) -> Result<(), String> {
    run(&state, move |g| {
        g.snap.click_until = until;
        g.with_engine(|e| e.set_click_window(until));
        Ok(())
    })
}

#[tauri::command]
pub fn audio_set_loop(
    state: tauri::State<'_, AudioState>,
    enabled: bool,
    start: u64,
    end: u64,
) -> Result<(), String> {
    run(&state, move |g| {
        g.snap.loop_on = enabled && end > start;
        g.snap.loop_start = start;
        g.snap.loop_end = end;
        g.with_engine(|e| {
            if enabled && end > start {
                e.set_loop(start, end);
            } else {
                e.clear_loop();
            }
        });
        Ok(())
    })
}

#[tauri::command]
pub fn audio_set_project_len(state: tauri::State<'_, AudioState>, len: u64) -> Result<(), String> {
    run(&state, move |g| {
        g.snap.project_len = len;
        g.with_engine(|e| e.set_project_len(len));
        Ok(())
    })
}

#[tauri::command]
pub fn audio_set_track_params(
    state: tauri::State<'_, AudioState>,
    index: usize,
    gain: f32,
    pan: f32,
    mute: bool,
    solo: bool,
) -> Result<(), String> {
    run(&state, move |g| {
        ensure_track(&mut g.snap, index);
        let t = &mut g.snap.tracks[index];
        t.gain = gain;
        t.pan = pan;
        t.mute = mute;
        t.solo = solo;
        g.with_engine(|e| e.set_track_params(index, gain, pan, mute, solo));
        Ok(())
    })
}

#[tauri::command]
pub fn audio_set_track_fx(
    state: tauri::State<'_, AudioState>,
    index: usize,
    fx: FxMsg,
) -> Result<(), String> {
    run(&state, move |g| {
        ensure_track(&mut g.snap, index);
        g.snap.tracks[index].fx = fx.clone();
        g.with_engine(|e| apply_fx(e, index, &fx));
        Ok(())
    })
}

/// Replace one track's clips. `blobs` carries PCM only for ids the registry
/// has not seen; repeats ship references alone. The registry prunes to the
/// ids the snapshot still references (plus the protected recent take).
#[tauri::command]
pub fn audio_set_track_clips(
    state: tauri::State<'_, AudioState>,
    index: usize,
    clips: Vec<ClipRefMsg>,
    blobs: Vec<PcmBlobMsg>,
) -> Result<(), String> {
    // Blob decode happens on the command thread (CPU-bound, no streams).
    let mut decoded: Vec<(String, Vec<f32>)> = Vec::with_capacity(blobs.len());
    for blob in &blobs {
        decoded.push((blob.id.clone(), decode_pcm_b64(&blob.data)?));
    }
    run(&state, move |g| {
        if index >= MAX_TRACKS {
            return Err(format!(
                "track index {index} out of range (max {})",
                MAX_TRACKS - 1
            ));
        }
        for (id, samples) in decoded {
            g.pcm.insert(id, samples);
        }
        ensure_track(&mut g.snap, index);
        g.snap.tracks[index].clips = clips.clone();
        {
            let pcm = &g.pcm;
            g.with_engine(|e| {
                e.clear_track_pcm(index);
                for c in &clips {
                    match pcm.get(&c.pcm_id) {
                        Some(samples) => e.add_track_clip(index, c.start, c.gain, samples),
                        None => {
                            eprintln!("omnijam audio: pcm id `{}` missing at push", c.pcm_id)
                        }
                    }
                }
            });
        }
        prune_registry(g);
        Ok(())
    })
}

// ----- input (armed recording) -----

/// Open (or retarget) the capture device and arm a fresh take. `rate` is
/// the project rate — honored when the device offers it so takes stay in
/// the project domain (the resampling fallback keeps parity otherwise).
#[tauri::command]
pub fn audio_arm_input(
    state: tauri::State<'_, AudioState>,
    device: String,
    rate: u32,
) -> Result<ArmInputJson, String> {
    run(&state, move |g| {
        let reuse = g.inp.is_some() && g.input_key == device;
        if !reuse {
            g.inp = None;
            g.live.lock().expect("live cores poisoned").inp = None;
            let want_name = if device.is_empty() { None } else { Some(device.as_str()) };
            let stream =
                open_input_stream(want_name, Some(rate.max(8000)), None).map_err(map_err)?;
            // ----- record ux 1 ----- share the monitor bus with the NEW
            // input core (the producer side; the output core holds the same
            // Arc). Re-attached on every (re)open so a device swap never
            // leaves the bus pointing at a dropped core.
            stream.core().lock().expect("input core poisoned").attach_monitor(g.monitor.clone());
            // ----- rec depth ----- (wave 5) the loopback probe rides the
            // same (re)open discipline as the monitor bus.
            stream
                .core()
                .lock()
                .expect("input core poisoned")
                .attach_loopback(g.loopback.clone());
            g.input_key = device.clone();
            g.live.lock().expect("live cores poisoned").inp = Some(stream.core());
            g.inp = Some(stream);
        }
        let stream = g.inp.as_ref().expect("input stream open or reused");
        let (name, dev_rate, buf, ch, fmt) = {
            let core = stream.core();
            core.lock().expect("input core poisoned").arm();
            (
                stream.device_name.clone(),
                stream.device_rate,
                stream.buffer_frames,
                stream.device_channels,
                stream.device_format.clone(),
            )
        };
        g.cap_cursor = 0;
        let capture_epoch = g.bump_capture_epoch();
        // ----- record ux 1 ----- capture started: the gate re-reads wanted +
        // rate-match; with monitoring on the bus goes live from frame one.
        g.refresh_monitor();
        Ok(ArmInputJson {
            device: if device.is_empty() {
                format!("{name} (system default)")
            } else {
                name
            },
            rate: dev_rate,
            buffer_frames: buf,
            channels: ch,
            format: fmt,
            capture_epoch,
        })
    })
}

/// Delta poll for the live take envelope (~once per animation frame while
/// recording; empty `pairs` when nothing new flushed). Cheap by design:
/// only newly flushed 1024-frame buckets travel.
#[tauri::command]
pub fn audio_capture(state: tauri::State<'_, AudioState>) -> Result<CaptureJson, String> {
    IPC_CAPTURE.fetch_add(1, Ordering::Relaxed);
    run(&state, move |g| {
        let epoch = g.live.lock().expect("live cores poisoned").capture_epoch;
        Ok(match &g.inp {
            Some(stream) => {
                let core = stream.core();
                let core = core.lock().expect("input core poisoned");
                let (captured, peaks, buckets, bucket_samples) = core.capture_info();
                let start = g.cap_cursor.min(buckets);
                let pairs = peaks[start * 2..buckets * 2].to_vec();
                let armed = core.is_armed();
                drop(core);
                g.cap_cursor = buckets;
                CaptureJson {
                    captured,
                    buckets,
                    bucket_samples,
                    new_start: start,
                    pairs,
                    armed,
                    epoch,
                }
            }
            None => CaptureJson {
                captured: 0,
                buckets: 0,
                bucket_samples: 1024,
                new_start: 0,
                pairs: Vec::new(),
                armed: false,
                epoch,
            },
        })
    })
}

/// Disarm + assemble + register the take. The landed mono PCM (project
/// rate, rate-converted when the device forced a foreign rate) lives in
/// the registry under `take-<n>`; the UI pulls it once via `audio_take_pcm`
/// and references the id in later pushes — never re-uploading a take.
#[tauri::command]
pub fn audio_disarm_input(
    state: tauri::State<'_, AudioState>,
    project_rate: u32,
) -> Result<DisarmJson, String> {
    run(&state, move |g| {
        let stream = g
            .inp
            .as_ref()
            .ok_or_else(|| "no input stream is open".to_string())?;
        let core = stream.core();
        let landing = {
            let mut core = core.lock().expect("input core poisoned");
            core.disarm();
            core.landing(project_rate.max(8000))
        };
        g.take_counter += 1;
        let id = format!("take-{}", g.take_counter);
        let frames = landing.mono_project_rate.len() as u64;
        g.pcm.insert(id.clone(), landing.mono_project_rate);
        g.recent_take = Some(id.clone());
        g.cap_cursor = 0;
        g.bump_capture_epoch();
        // ----- record ux 1 ----- capture ended: the bus goes inert AND
        // clears, so the take's tail can never leak into the next arm.
        g.refresh_monitor();
        Ok(DisarmJson {
            id,
            frames_captured: landing.frames_captured,
            capture_rate: landing.capture_rate,
            project_rate: landing.project_rate,
            frames,
            peaks: landing.peaks,
            bucket_samples: landing.bucket_samples,
        })
    })
}

#[tauri::command]
pub fn audio_take_pcm(state: tauri::State<'_, AudioState>, id: String) -> Result<String, String> {
    run(&state, move |g| {
        let samples = g
            .pcm
            .get(&id)
            .ok_or_else(|| format!("no registered pcm under `{id}`"))?;
        Ok(encode_pcm_b64(samples))
    })
}

#[tauri::command]
pub fn audio_close_input(state: tauri::State<'_, AudioState>) -> Result<(), String> {
    run(&state, move |g| {
        g.inp = None;
        g.input_key.clear();
        g.cap_cursor = 0;
        {
            let mut l = g.live.lock().expect("live cores poisoned");
            l.inp = None;
            l.capture_epoch += 1;
            l.inp_cursor = 0;
        }
        // ----- record ux 1 ----- no input: the bus deactivates and clears.
        g.refresh_monitor();
        Ok(())
    })
}

/// ----- record ux 1 ----- Set the self-monitor WANTED flag. The reply
/// carries the REAL gate state plus an honest note when monitoring cannot
/// go live (rate mismatch / missing stream) — the UI surfaces it verbatim
/// instead of pretending. The Auto mapping (audible only while a take
/// captures) is enforced in `refresh_monitor`, not here.
///
/// ----- rec depth ----- (wave 5) `always` carries the 'In' mode: audible
/// even between takes. `None` leaves the current flag untouched.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MonitorJson {
    /// True when the bus is LIVE right now (wanted+capturing, or 'In' mode,
    /// and rates ok).
    pub active: bool,
    /// '' when live/off is exact; else the reason monitoring is unavailable.
    pub note: String,
}

#[tauri::command]
pub fn audio_set_monitor(
    state: tauri::State<'_, AudioState>,
    on: bool,
    always: Option<bool>,
) -> Result<MonitorJson, String> {
    run(&state, move |g| {
        g.monitor_wanted = on;
        if let Some(a) = always {
            g.monitor_always = a;
        }
        let (active, note) = g.refresh_monitor();
        Ok(MonitorJson { active, note })
    })
}

// ----- rec depth (wave 5): loopback latency measurement -----

/// The result of one in-app loopback test. `measured_ms` is `Some` only
/// when the correlation is trustworthy; `note` names the reason otherwise
/// (the UI renders it verbatim — hardware-dependent measurement, honest
/// failure beats a made-up number).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackJson {
    /// True when `measured_ms` carries a trustworthy number.
    pub ok: bool,
    /// Measured round trip in ms (output→speaker/mic→input), rounded by
    /// the UI to whole ms.
    pub measured_ms: Option<f64>,
    /// Normalized correlation score 0..1 of the found lag.
    pub confidence: f64,
    /// '' on success; else why the measurement could not be trusted.
    pub note: String,
}

/// ----- rec depth ----- Run the loopback test against the LIVE device pair
/// (wave 5): pause the monitor gate (a live 'In' monitor would turn the
/// room into a feedback loop and corrupt the correlation), arm the probe,
/// let the audio callbacks do the work for ~1.5 s on a blocking worker (the
/// control thread stays responsive), then correlate and restore the monitor
/// gate exactly as found.
///
/// The command is `async` on purpose: the measurement SLEEP must not block
/// the audio control thread or the IPC loop. `State` is only borrowed
/// inside the `run()` calls — never across the await (tauri requires the
/// future to stay Send).
#[tauri::command]
pub async fn audio_loopback_test(
    state: tauri::State<'_, AudioState>,
    duration_ms: Option<u64>,
) -> Result<LoopbackJson, String> {
    // 1) Gate + arm on the control thread. Returns the probe handle (the
    //    same Arc the cores hold) plus the monitor flags to restore.
    let (probe, monitor_wanted, monitor_always) = run(&state, move |g| {
        let rates = match (&g.inp, &g.out) {
            (Some(i), Some(o)) => (i.device_rate, o.device_rate),
            (Some(_), None) => {
                return Err("no output stream is open — the loopback needs an output".to_string())
            }
            (None, _) => {
                return Err("no input stream is open — the loopback needs an input".to_string())
            }
        };
        if rates.0 != rates.1 {
            return Err(format!(
                "input runs at {} Hz, output at {} Hz — the loopback needs equal rates",
                rates.0, rates.1
            ));
        }
        let capturing = g
            .inp
            .as_ref()
            .map(|s| s.core().lock().expect("input core poisoned").is_armed())
            .unwrap_or(false);
        if capturing {
            return Err("a take is capturing — stop it before a loopback test".to_string());
        }
        // Pause monitoring for the measurement window and CLEAR the bus: a
        // live monitor loop output→speaker→mic→input would dominate the
        // correlation and (with speakers) feed back audibly.
        let wanted = g.monitor_wanted;
        let always = g.monitor_always;
        g.monitor_wanted = false;
        g.monitor_always = false;
        g.refresh_monitor();
        // Arm the probe and re-attach to both cores (idempotent — covers a
        // stream (re)open since the last test).
        g.loopback.arm();
        if let Some(i) = &g.inp {
            i.core()
                .lock()
                .expect("input core poisoned")
                .attach_loopback(g.loopback.clone());
        }
        if let Some(o) = &g.out {
            o.core()
                .lock()
                .expect("output core poisoned")
                .attach_loopback(g.loopback.clone());
        }
        let _ = rates; // both rates already gated equal above
        Ok((g.loopback.clone(), wanted, always))
    })?;
    // 2) Measure on a blocking worker: sleep while the callbacks emit +
    //    capture, then correlate on the probe's own captured buffer.
    let dur = duration_ms.unwrap_or(1_500).clamp(300, 5_000);
    let reading = tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_millis(dur));
        probe.finish()
    })
    .await
    .map_err(|e| format!("loopback worker failed: {e}"))?;
    // 3) Restore the monitor gate exactly as the caller left it.
    run(&state, move |g| {
        g.monitor_wanted = monitor_wanted;
        g.monitor_always = monitor_always;
        g.refresh_monitor();
        Ok(())
    })?;
    Ok(LoopbackJson {
        ok: reading.measured_ms.is_some(),
        measured_ms: reading.measured_ms,
        confidence: reading.confidence,
        note: reading.note,
    })
}

// ----- latency + diagnostics -----

#[tauri::command]
pub fn audio_round_trip(state: tauri::State<'_, AudioState>) -> Result<RoundTripJson, String> {
    run(&state, move |g| {
        let (out_b, out_rate, device) = match &g.out {
            Some(s) => (s.buffer_frames, s.device_rate, s.device_name.clone()),
            None => (None, g.snap.rate, String::new()),
        };
        let in_b = g.inp.as_ref().and_then(|s| s.buffer_frames);
        Ok(RoundTripJson {
            estimate_ms: round_trip_estimate_ms(
                in_b.unwrap_or(0),
                out_b.unwrap_or(512),
                ROUND_TRIP_SAFETY_MS,
                out_rate,
            ),
            out_buffer_frames: out_b,
            in_buffer_frames: in_b,
            rate: out_rate,
            device,
        })
    })
}

#[tauri::command]
pub fn audio_status(state: tauri::State<'_, AudioState>) -> Result<StatusJson, String> {
    run(&state, move |g| {
        let (out_device, out_rate, out_buffer, underruns) = match &g.out {
            Some(s) => (
                Some(s.device_name.clone()),
                Some(s.device_rate),
                s.buffer_frames,
                s.underruns(),
            ),
            None => (None, None, None, 0),
        };
        let (in_device, in_rate) = match &g.inp {
            Some(s) => (Some(s.device_name.clone()), Some(s.device_rate)),
            None => (None, None),
        };
        Ok(StatusJson {
            output_open: g.out.is_some(),
            input_open: g.inp.is_some(),
            out_device,
            out_rate,
            out_buffer_frames: out_buffer,
            in_device,
            in_rate,
            project_rate: g.snap.rate,
            underruns,
            registered_pcm: g.pcm.len(),
        })
    })
}

// ---------------------------------------------------------------------------
// Headless perf probe (env OJ_PERF=1; Err when off so a normal session
// cannot be poked into exiting)
// ---------------------------------------------------------------------------

/// Probe configuration the frontend harness reads once at boot.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProbeConfigJson {
    pub perf: bool,
    pub autoplay: bool,
    pub seconds: u64,
    /// Close-lifecycle probe mode: "" = off, else "discard" | "clean" |
    /// "reentry" (env OJ_CLOSE_PROBE). Drives src/native/closeProbe.ts.
    pub close_probe: String,
}

/// The close-lifecycle probe mode ("", "discard", "clean" or "reentry").
fn close_probe_mode() -> String {
    if perf_enabled() {
        return String::new(); // perf run owns the process; close probe stays off
    }
    match std::env::var("OJ_CLOSE_PROBE").ok().as_deref() {
        Some("discard") => "discard".to_string(),
        Some("clean") => "clean".to_string(),
        Some("reentry") => "reentry".to_string(),
        _ => String::new(),
    }
}

#[tauri::command]
pub fn audio_probe_config() -> ProbeConfigJson {
    let perf = perf_enabled();
    ProbeConfigJson {
        perf,
        autoplay: perf && std::env::var("OJ_PERF_AUTOPLAY").ok().as_deref() == Some("1"),
        seconds: std::env::var("OJ_PERF_SECONDS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(12),
        close_probe: close_probe_mode(),
    }
}

/// Probe log sink: prints one line to stdout so a headless probe can narrate
/// its steps into the captured output (webview console is invisible there).
/// Enabled whenever ANY probe env is on; a normal session pays nothing (the
/// caller only invokes under probe env).
#[tauri::command]
pub fn audio_probe_log(payload: String) -> Result<(), String> {
    if !perf_enabled() && close_probe_mode().is_empty() {
        return Err("probe disabled".to_string());
    }
    println!("oj-probe-ui: {payload}");
    use std::io::Write as _;
    let _ = std::io::stdout().flush();
    Ok(())
}

/// One per-second UI-side report (frame stats) — printed to stdout next to
/// the Rust-side counters.
#[tauri::command]
pub fn audio_perf_report(payload: String) -> Result<(), String> {
    if !perf_enabled() {
        return Err("perf probe disabled".to_string());
    }
    println!("oj-perf-ui: {payload}");
    use std::io::Write as _;
    let _ = std::io::stdout().flush();
    Ok(())
}

/// Clean probe shutdown: the harness calls this after its final report.
#[tauri::command]
pub fn audio_probe_exit() -> Result<(), String> {
    if !perf_enabled() {
        return Err("perf probe disabled".to_string());
    }
    println!("oj-perf-done");
    use std::io::Write as _;
    let _ = std::io::stdout().flush();
    std::process::exit(0);
}

// ----- midi in ----------------------------------------------------------------
// Native MIDI hardware input (W9b). Poll surface, NO events (the poll-based
// native law): the UI drains `audio_midi_in_events` on its existing rAF tick.
// ONE global MIDI In feeds the single armed MIDI track — the documented W9b
// limit. Live notes go THROUGH the synth: `audio_midi_live_note` rides the
// same `with_engine` path as every other engine mutation; `false` means the
// synth refused it (no output stream open, bad track, full audition queue) —
// the UI reports that honestly, never silently.

/// One captured message: microsecond stamp (module epoch) + raw bytes.
#[derive(Serialize, Clone)]
pub struct MidiEventJson {
    pub us: u64,
    pub bytes: Vec<u8>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MidiInJson {
    pub open: bool,
    pub device: Option<String>,
    pub dropped: u64,
    pub now_us: u64,
    pub events: Vec<MidiEventJson>,
}

fn midi_state_json(m: &MidiInCore, events: Vec<MidiEventJson>) -> MidiInJson {
    MidiInJson {
        open: m.is_open(),
        device: m.device_name().map(str::to_string),
        dropped: m.dropped_total(),
        now_us: engine::midi_in::now_us(),
        events,
    }
}

#[tauri::command]
pub fn audio_midi_inputs() -> Vec<String> {
    engine::midi_in::MidiInCore::list_names()
}

#[tauri::command]
pub fn audio_midi_in_open(
    state: tauri::State<'_, AudioState>,
    name: String,
) -> Result<MidiInJson, String> {
    run(&state, move |g| {
        let _opened = g.midi.open(&name)?;
        let events = g
            .midi
            .drain()
            .into_iter()
            .map(|m| MidiEventJson {
                us: m.us,
                bytes: m.bytes[..m.len as usize].to_vec(),
            })
            .collect();
        Ok(midi_state_json(&g.midi, events))
    })
}

#[tauri::command]
pub fn audio_midi_in_close(state: tauri::State<'_, AudioState>) -> Result<MidiInJson, String> {
    run(&state, move |g| {
        g.midi.close();
        Ok(midi_state_json(&g.midi, Vec::new()))
    })
}

#[tauri::command]
pub fn audio_midi_in_events(state: tauri::State<'_, AudioState>) -> Result<MidiInJson, String> {
    run(&state, move |g| {
        let events = g
            .midi
            .drain()
            .into_iter()
            .map(|m| MidiEventJson {
                us: m.us,
                bytes: m.bytes[..m.len as usize].to_vec(),
            })
            .collect();
        Ok(midi_state_json(&g.midi, events))
    })
}

#[tauri::command]
pub fn audio_midi_live_note(
    state: tauri::State<'_, AudioState>,
    track: usize,
    note: u8,
    vel: u8,
    dur: u64,
) -> Result<bool, String> {
    run(&state, move |g| {
        let mut ok = false;
        g.with_engine(|e| {
            ok = e.note_audition(track, note as u32, u32::from(vel.min(127)), dur);
        });
        Ok(ok)
    })
}

// ---------------------------------------------------------------------------
// Tests (offline — registry, base64 round-trip, snapshot rebuild determinism)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use engine::native::OutputCore;

    fn fx_msg() -> FxMsg {
        FxMsg {
            eq_enabled: false,
            eq_low_db: 0.0,
            eq_mid_db: 0.0,
            eq_high_db: 0.0,
            comp_enabled: false,
            comp_threshold_db: -24.0,
            comp_ratio: 3.0,
            comp_attack_s: 0.01,
            comp_release_s: 0.15,
            comp_makeup_db: 0.0,
            delay_enabled: false,
            delay_time_s: 0.25,
            delay_feedback: 0.35,
            delay_wet: 0.3,
            delay_dry: 1.0,
            reverb_enabled: false,
            reverb_rt60_s: 1.2,
            reverb_wet: 0.25,
            reverb_dry: 1.0,
        }
    }

    #[test]
    fn pcm_base64_round_trip_is_exact() {
        let samples: Vec<f32> = [0.0, 0.25, -0.5, 0.75, -1.0, 1e-9, f32::MIN_POSITIVE].to_vec();
        let encoded = encode_pcm_b64(&samples);
        let decoded = decode_pcm_b64(&encoded).expect("decode");
        assert_eq!(decoded.len(), samples.len());
        for (a, b) in decoded.iter().zip(&samples) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
        // Wrong length is an error, not garbage.
        assert!(decode_pcm_b64("AAAAAAA=").is_err());
        assert!(decode_pcm_b64("not base64!!").is_err());
    }

    // ----- W6a: bounded close-path audio jobs -----

    #[test]
    fn run_bounded_errors_when_the_audio_thread_is_gone() {
        // Dead control thread: the job channel send fails. The close path
        // gets a clean Err, never a hang.
        let (tx, rx) = sync_channel::<Job>(4);
        drop(rx);
        let r = run_bounded(&tx, Duration::from_millis(50), |_g: &mut AudioInner| {
            Ok::<bool, String>(true)
        });
        assert!(r.is_err());
    }

    #[test]
    fn run_bounded_times_out_when_the_audio_thread_never_replies() {
        // Nobody consumes the job channel: the close path gives up after
        // its bound and proceeds ("did not confirm"), it never blocks.
        let (tx, rx) = sync_channel::<Job>(4);
        let started = std::time::Instant::now();
        let r = run_bounded(&tx, Duration::from_millis(50), |_g: &mut AudioInner| {
            Ok::<bool, String>(true)
        });
        assert_eq!(r, Ok(None));
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(tx);
        drop(rx);
    }

    #[test]
    fn pause_for_close_is_honest_with_no_output_stream() {
        let mut g = AudioInner::new(Arc::new(Mutex::new(LiveCores::default())));
        assert!(!g.pause_for_close()); // nothing open → "was not playing"
    }

    #[test]
    fn shutdown_for_close_clears_streams_state_and_mirror() {
        let mut g = AudioInner::new(Arc::new(Mutex::new(LiveCores::default())));
        g.input_key = "default".into();
        g.cap_cursor = 12;
        g.shutdown_for_close();
        assert!(g.out.is_none());
        assert!(g.inp.is_none());
        assert!(g.input_key.is_empty());
        assert_eq!(g.cap_cursor, 0);
        let l = g.live.lock().expect("live cores poisoned");
        assert!(l.out.is_none());
        assert!(l.inp.is_none());
    }

    /// THE SWAP CONTRACT (founder P0): a failed open of a DIFFERENT device
    /// must never drop the playing stream (close-first only for the
    /// same-device reopen, where a second claim can be refused). A '' request
    /// arrives here as None (audio_open_output maps it), pinned too.
    #[test]
    fn close_first_is_only_for_the_same_device_reopen() {
        assert!(close_first_allowed(Some("Speakers"), "Speakers"));
        // Different device refused → old stream keeps playing.
        assert!(!close_first_allowed(Some("Headphones"), "Speakers"));
        // No prefix/partial collisions: exact name equality only.
        assert!(!close_first_allowed(Some("Speakers 2"), "Speakers"));
        assert!(!close_first_allowed(Some("Speakers"), "Speakers (2)"));
        // System-default pick ('' → None) never close-firsts.
        assert!(!close_first_allowed(None, "Speakers"));
        assert!(!close_first_allowed(Some(""), "Speakers"));
    }

    #[test]
    fn snapshot_rebuild_is_deterministic_and_parameter_exact() {
        let mut g = AudioInner::new(Arc::new(Mutex::new(LiveCores::default())));
        g.snap.rate = 48_000;
        g.snap.tempo = 96.0;
        g.snap.master_gain = 0.8;
        g.snap.project_len = 240_003;
        g.pcm.insert("a".into(), vec![0.5f32; 480]);
        g.pcm.insert("b".into(), vec![-0.25f32; 240]);
        g.snap.tracks.push(TrackMsg {
            gain: 0.9,
            pan: -0.2,
            mute: false,
            solo: true,
            fx: fx_msg(),
            clips: vec![
                ClipRefMsg { start: 0, gain: 1.0, pcm_id: "a".into() },
                ClipRefMsg { start: 300, gain: 0.5, pcm_id: "b".into() },
            ],
        });
        // Two rebuilds of the same snapshot + registry render bit-identical
        // offline output (the reopen path must be audio-transparent).
        let mut core1 = OutputCore::new(g.build_engine(), 48_000);
        let mut core2 = OutputCore::new(g.build_engine(), 48_000);
        core1.engine_mut().play_from(0);
        core2.engine_mut().play_from(0);
        let out1 = core1.offline_render_to_vec(240_003, 128);
        let out2 = core2.offline_render_to_vec(240_003, 128);
        assert_eq!(out1.len(), out2.len());
        assert_eq!(out1, out2);
        assert!(!out1.is_empty());
        // Audio actually flowed (solo track clips at gain 0.9/0.5).
        let peak = out1.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(peak > 0.1, "rebuild rendered silence: peak {peak}");
        // Parameters land on the rebuilt engine.
        let e = g.build_engine();
        assert_eq!(e.sample_rate(), 48_000.0);
        assert_eq!(e.project_len(), 240_003);
        assert!((e.tempo() - 96.0).abs() < 1e-9);
    }

    #[test]
    fn registry_prune_keeps_live_ids_and_protected_take() {
        let mut g = AudioInner::new(Arc::new(Mutex::new(LiveCores::default())));
        g.pcm.insert("live".into(), vec![0.0]);
        g.pcm.insert("dead".into(), vec![0.0]);
        g.pcm.insert("take-1".into(), vec![0.0]);
        g.recent_take = Some("take-1".into());
        g.snap.tracks.push(TrackMsg {
            gain: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            fx: fx_msg(),
            clips: vec![ClipRefMsg { start: 0, gain: 1.0, pcm_id: "live".into() }],
        });
        prune_registry(&mut g);
        assert!(g.pcm.contains_key("live"));
        assert!(g.pcm.contains_key("take-1"), "recent take stays protected");
        assert!(!g.pcm.contains_key("dead"));
        // Once the take clip is pushed the protection is spent.
        g.snap.tracks[0]
            .clips
            .push(ClipRefMsg { start: 10, gain: 1.0, pcm_id: "take-1".into() });
        prune_registry(&mut g);
        assert!(g.pcm.contains_key("take-1"), "now snapshot-referenced");
        assert!(g.recent_take.is_none());
    }

    #[test]
    fn ensure_track_fills_defaults_and_preserves_existing() {
        let mut snap = Snapshot::default();
        ensure_track(&mut snap, 2);
        assert_eq!(snap.tracks.len(), 3);
        snap.tracks[1].gain = 0.5;
        ensure_track(&mut snap, 1);
        assert_eq!(snap.tracks[1].gain, 0.5, "existing tracks stay untouched");
        assert_eq!(snap.tracks[1].clips.len(), 0);
        assert!((snap.tracks[2].fx.comp_threshold_db - (-24.0)).abs() < 1e-6);
    }

    #[test]
    fn snapshot_json_round_trips_camel_case() {
        let mut snap = Snapshot::default();
        ensure_track(&mut snap, 0);
        snap.tracks[0].clips.push(ClipRefMsg {
            start: 42,
            gain: 0.5,
            pcm_id: "pcm-1".into(),
        });
        let json = serde_json::to_string(&snap).expect("serialize");
        assert!(json.contains("\"masterGain\""), "camelCase out: {json}");
        assert!(json.contains("\"pcmId\""), "camelCase out: {json}");
        let back: Snapshot = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.tracks[0].clips[0], snap.tracks[0].clips[0]);
    }
}
