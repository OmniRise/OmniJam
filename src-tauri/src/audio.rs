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
use engine::native::{
    list_input_devices, list_output_devices, open_input_stream, open_output_stream,
    round_trip_estimate_ms, NativeInputStream, NativeOutputStream,
};
use engine::wasm_api::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};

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
    /// is pushed (undo may reference it one push later).
    recent_take: Option<String>,
}

impl AudioInner {
    fn new() -> Self {
        Self {
            out: None,
            inp: None,
            snap: Snapshot {
                rate: 48_000,
                tempo: 120.0,
                master_gain: 1.0,
                click: false,
                click_gain: 0.6,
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
        }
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
    let (tx, rx) = sync_channel::<Result<R, String>>(1);
    state
        .0
        .send(Box::new(move |g: &mut AudioInner| {
            let _ = tx.send(f(g));
        }))
        .map_err(|_| "audio control thread is gone".to_string())?;
    match rx.recv() {
        Ok(reply) => reply,
        Err(_) => Err("audio control thread dropped the reply".to_string()),
    }
}

/// The managed Tauri state. `SyncSender<Job>` is `Send + Sync` because the
/// job payloads are `Send` — the streams themselves never leave the thread.
pub struct AudioState(SyncSender<Job>);

impl AudioState {
    pub fn new() -> Self {
        let (tx, rx) = sync_channel::<Job>(256);
        std::thread::Builder::new()
            .name("omnijam-audio".into())
            .spawn(move || audio_thread(rx))
            .expect("spawn omnijam audio control thread");
        Self(tx)
    }
}

impl Default for AudioState {
    fn default() -> Self {
        Self::new()
    }
}

/// The audio control thread loop. Owns `AudioInner` (streams + snapshot +
/// PCM registry) for the whole process; exits (and drops every stream on
/// THIS thread) when the state is gone.
fn audio_thread(rx: Receiver<Job>) {
    let mut g = AudioInner::new();
    for job in rx {
        job(&mut g);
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
        g.out = None; // drop the old stream first: one device claim at a time
        g.snap.rate = rate.max(8000);
        let engine = g.build_engine();
        let name = if device.is_empty() { None } else { Some(device.as_str()) };
        let stream =
            open_output_stream(name, Some(g.snap.rate), buffer, engine).map_err(map_err)?;
        {
            let core = stream.core();
            let mut core = core.lock().expect("output core poisoned");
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
        Ok(())
    })
}

#[tauri::command]
pub fn audio_position(state: tauri::State<'_, AudioState>) -> Result<PositionJson, String> {
    run(&state, move |g| {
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
                }
            }
            None => PositionJson {
                src: g.parked_pos,
                engine_pos: g.parked_pos,
                blocks: 0,
                playing: false,
                underruns: 0,
            },
        })
    })
}

#[tauri::command]
pub fn audio_play(state: tauri::State<'_, AudioState>, from: u64) -> Result<(), String> {
    run(&state, move |g| {
        g.with_engine(|e| e.play_from(from));
        g.flush_after(from);
        Ok(())
    })
}

/// Pause the transport; the reply carries the audible position frozen at
/// the pause (the JS shell parks its anchor on it).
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
            },
        };
        g.parked_pos = pos.engine_pos;
        Ok(pos)
    })
}

#[tauri::command]
pub fn audio_seek(state: tauri::State<'_, AudioState>, pos: u64) -> Result<(), String> {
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
        Ok(())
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
            let want_name = if device.is_empty() { None } else { Some(device.as_str()) };
            let stream =
                open_input_stream(want_name, Some(rate.max(8000)), None).map_err(map_err)?;
            g.inp = Some(stream);
            g.input_key = device.clone();
        }
        let stream = g.inp.as_ref().expect("input stream open or reused");
        let (name, dev_rate, buf) = {
            let core = stream.core();
            core.lock().expect("input core poisoned").arm();
            (stream.device_name.clone(), stream.device_rate, stream.buffer_frames)
        };
        g.cap_cursor = 0;
        Ok(ArmInputJson {
            device: if device.is_empty() {
                format!("{name} (system default)")
            } else {
                name
            },
            rate: dev_rate,
            buffer_frames: buf,
        })
    })
}

/// Delta poll for the live take envelope (~once per animation frame while
/// recording; empty `pairs` when nothing new flushed). Cheap by design:
/// only newly flushed 1024-frame buckets travel.
#[tauri::command]
pub fn audio_capture(state: tauri::State<'_, AudioState>) -> Result<CaptureJson, String> {
    run(&state, move |g| {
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
                }
            }
            None => CaptureJson {
                captured: 0,
                buckets: 0,
                bucket_samples: 1024,
                new_start: 0,
                pairs: Vec::new(),
                armed: false,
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
        Ok(())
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

    #[test]
    fn snapshot_rebuild_is_deterministic_and_parameter_exact() {
        let mut g = AudioInner::new();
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
        let mut g = AudioInner::new();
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
