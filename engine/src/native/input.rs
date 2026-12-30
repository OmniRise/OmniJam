//! cpal input capture with the recorder worklet's EXACT chunk semantics, plus
//! the take-landing path shape the web app feeds into `landRecording`.
//!
//! WORKLET PARITY (src/audio/worklet-processor.js, OmniJamRecorderProcessor):
//! - capture buffers into 4096-frame chunks; a full buffer flushes one chunk;
//! - disarm flushes the partial tail as a final chunk (`stopRecording` waits
//!   for exactly that 60 ms tail before assembling);
//! - mono inputs duplicate to L/R; the landed take mixes (L+R)/2
//!   (`stopRecording`'s assembly loop);
//! - the live recUI envelope is incremental min/max over the LEFT channel in
//!   1024-sample buckets (`mergeChunkPeaks`: chunks are multiples of 1024 so
//!   only the disarm tail can end a bucket early);
//! - per-chunk min/max peaks ride on each chunk for the live waveform outline.
//!
//! LATENCY PARITY: the web shell places the landed clip at
//! `clip.start += round-trip offset` (resolveLatencyOffset). The native core
//! reports the measured/estimated offset the same way — the Tauri shell
//! applies it at land time exactly like the web does (`latency.rs`).
//!
//! RATE PARITY: the browser captures at the AudioContext rate (== project
//! rate, 48 kHz). A desktop device may force 44.1 kHz — `landing(project_rate)`
//! converts the assembled mono PCM to the project rate with the SAME offline
//! windowed-sinc kernel the export path uses, so the landed clip is
//! timeline-native either way.

use super::config::PROJECT_SAMPLE_RATE;
use crate::dsp::resampler::resample_interleaved;
use std::sync::{Arc, Mutex};

/// Frames per recorder chunk (worklet `capacity`).
pub const CHUNK_FRAMES: usize = 4096;
/// Frames per live-envelope peak bucket (`EngineHost.LIVE_PEAK_BUCKET`).
pub const PEAK_BUCKET: usize = 1024;

/// One flushed capture chunk: 4096 frames during capture, the partial tail
/// after disarm. Min/max peaks cover the LEFT channel (the envelope's source).
#[derive(Clone, Debug, PartialEq)]
pub struct TakeChunk {
    pub frames: usize,
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub min: f32,
    pub max: f32,
}

/// The landed take: mono PCM at the PROJECT rate + the live envelope, ready
/// for the shell to wrap as a `Clip` and hand to `landRecording` (with the
/// latency offset applied to `clip.start`, exactly like the web caller).
#[derive(Clone, Debug, PartialEq)]
pub struct TakeLanding {
    /// Mono (L+R)/2 PCM, converted to the project rate when the capture rate
    /// differs.
    pub mono_project_rate: Vec<f32>,
    /// Capture device rate the chunks arrived at.
    pub capture_rate: u32,
    /// Rate `mono_project_rate` is laid out in.
    pub project_rate: u32,
    /// Frames CAPTURED at the device rate (before any conversion).
    pub frames_captured: u64,
    /// Live-envelope min/max pairs (len = buckets*2), left channel.
    pub peaks: Vec<f32>,
    /// Frames per peak bucket (in CAPTURE-rate frames — the live envelope
    /// rides the raw device stream, like the web's context-rate envelope).
    pub bucket_samples: usize,
}

/// Capture chunk assembler + live envelope. The cpal input callback calls
/// `push_interleaved`; the landing owner calls `disarm` then takes chunks.
/// Hardware-free: tests push synthetic device buffers directly.
pub struct InputCore {
    capture_rate: u32,
    armed: bool,
    /// Partial chunk assembly (worklet `left`/`right`/`filled`).
    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    /// Flushed chunks, oldest first.
    chunks: Vec<TakeChunk>,
    /// Total captured frames (worklet-side `recSamples`).
    captured: u64,
    /// Live envelope (main-thread `mergeChunkPeaks`): min/max pairs, LEFT.
    peaks: Vec<f32>,
    peak_buckets: usize,
    peak_grow_guard: usize,
    /// ----- record ux 1 ----- Self-monitor bus (native input monitoring).
    /// `None` until the shell attaches one.
    ///
    /// ----- rec depth ----- (wave 5) the feed moved to the BLOCK-ENTRY
    /// paths (`push_interleaved*` no longer return early before feeding):
    /// the bus now hears every device block and `set_active` — driven by
    /// audio.rs `refresh_monitor` at each arm/disarm boundary — is the
    /// single Auto/In/Off arbiter ('In' stays audible between takes).
    monitor: Option<super::monitor::MonitorBus>,
    /// ----- rec depth ----- In-app loopback probe (wave 5); feeds only
    /// while a measurement is active.
    loopback: Option<super::loopback::LoopbackProbe>,
}

impl InputCore {
    pub fn new(capture_rate: u32) -> Self {
        Self {
            capture_rate: capture_rate.max(1),
            armed: false,
            buf_l: Vec::with_capacity(CHUNK_FRAMES),
            buf_r: Vec::with_capacity(CHUNK_FRAMES),
            chunks: Vec::new(),
            captured: 0,
            peaks: vec![0.0; 512 * 2], // same initial capacity as the web
            peak_buckets: 0,
            peak_grow_guard: 0,
            monitor: None,
            loopback: None,
        }
    }

    /// ----- record ux 1 ----- Attach the shared self-monitor bus (the shell
    /// clones the same Arc into the output core, whose callback drains it).
    /// Idempotent: a re-attach replaces the previous bus.
    pub fn attach_monitor(&mut self, bus: super::monitor::MonitorBus) {
        self.monitor = Some(bus);
    }

    /// ----- rec depth ----- Attach the in-app loopback probe (wave 5):
    /// during a measurement the input side feeds the probe the same (L+R)/2
    /// mono downmix the take lands with. Idempotent like `attach_monitor`.
    pub fn attach_loopback(&mut self, probe: super::loopback::LoopbackProbe) {
        self.loopback = Some(probe);
    }

    /// The attached monitor bus, if any (shell diagnostics).
    pub fn monitor_bus(&self) -> Option<&super::monitor::MonitorBus> {
        self.monitor.as_ref()
    }

    pub fn capture_rate(&self) -> u32 {
        self.capture_rate
    }

    pub fn is_armed(&self) -> bool {
        self.armed
    }

    /// Arm a fresh take: drops stale audio and envelope (worklet 'arm'
    /// message: `this.filled = 0`; the web shell resets `recChunks` /
    /// `recSamples` / `recPeakBuckets`).
    pub fn arm(&mut self) {
        self.armed = true;
        self.buf_l.clear();
        self.buf_r.clear();
        self.chunks.clear();
        self.captured = 0;
        self.peak_buckets = 0;
        self.peaks.iter_mut().for_each(|v| *v = 0.0);
    }

    /// Feed one device callback (interleaved, `channels` interleaved
    /// channels — 1 duplicates to L and R, 2 is taken as-is,
    /// more than 2 fold to one mono bus: the mean of every channel,
    /// duplicated to L and R). Ignored while unarmed.
    pub fn push_interleaved(&mut self, data: &[f32], channels: usize) {
        let ch = channels.max(1);
        let frames = data.len() / ch;
        // ----- rec depth ----- Wave-5 feeds run on EVERY device block,
        // armed or not: the monitor bus (the Auto/In gate lives audio.rs-side
        // in refresh_monitor — bus-active is the ONLY arbiter, so 'In' mode
        // stays audible between takes) and the loopback probe (active only
        // during a measurement). Both no-op when inactive.
        if let Some(bus) = &self.monitor {
            if bus.is_active() {
                for f in 0..frames {
                    let (l, r) = f32_frame_l_r(data, f, ch);
                    bus.push_mono((l + r) * 0.5);
                }
            }
        }
        if let Some(pb) = &self.loopback {
            if pb.is_active() {
                for f in 0..frames {
                    let (l, r) = f32_frame_l_r(data, f, ch);
                    pb.feed_mono((l + r) * 0.5);
                }
            }
        }
        if !self.armed {
            return;
        }
        for f in 0..frames {
            let (l, r) = f32_frame_l_r(data, f, ch);
            self.push_frame(l, r);
        }
    }

    /// i16 device callback (format ladder step: real headset mics expose
    /// i16). Samples convert exactly (`v / 32768.0`), then follow the SAME
    /// per-frame rules as `push_interleaved` — chunk/envelope/landing
    /// semantics are byte-identical to an f32 stream of the same samples.
    pub fn push_interleaved_i16(&mut self, data: &[i16], channels: usize) {
        let ch = channels.max(1);
        let frames = data.len() / ch;
        // ----- rec depth ----- same block-entry feeds as the f32 path: the
        // i16 scaling below matches the capture conversion exactly, so the
        // monitor and the loopback hear what the take would land with.
        if let Some(bus) = &self.monitor {
            if bus.is_active() {
                for f in 0..frames {
                    let (l, r) = i16_frame_l_r(data, f, ch);
                    bus.push_mono((l + r) * 0.5);
                }
            }
        }
        if let Some(pb) = &self.loopback {
            if pb.is_active() {
                for f in 0..frames {
                    let (l, r) = i16_frame_l_r(data, f, ch);
                    pb.feed_mono((l + r) * 0.5);
                }
            }
        }
        if !self.armed {
            return;
        }
        for f in 0..frames {
            let (l, r) = i16_frame_l_r(data, f, ch);
            self.push_frame(l, r);
        }
    }

    /// One frame into the chunk assembler (4096-frame flush gate).
    #[inline]
    fn push_frame(&mut self, l: f32, r: f32) {
        // ----- rec depth ----- (wave 5) the monitor feed moved to the
        // block-entry paths above: armed or not, the bus decides audibility
        // (Auto/In/Off), and the loopback probe rides the same entry point.
        self.buf_l.push(l);
        self.buf_r.push(r);
        self.captured += 1;
        if self.buf_l.len() >= CHUNK_FRAMES {
            self.flush_chunk();
        }
    }

    /// Disarm + flush the partial tail chunk (worklet 'disarm' → `flush`).
    pub fn disarm(&mut self) {
        self.armed = false;
        self.flush_chunk();
    }

    fn flush_chunk(&mut self) {
        let frames = self.buf_l.len();
        if frames == 0 {
            return;
        }
        let mut min = f32::INFINITY;
        let mut max = f32::NEG_INFINITY;
        for v in &self.buf_l {
            if *v < min {
                min = *v;
            }
            if *v > max {
                max = *v;
            }
        }
        // Live envelope: 1024-sample buckets over the left channel; the last
        // bucket may be partial (disarm tail), matching mergeChunkPeaks.
        let mut start = 0usize;
        while start < frames {
            let end = (start + PEAK_BUCKET).min(frames);
            let mut bmin = f32::INFINITY;
            let mut bmax = f32::NEG_INFINITY;
            for v in &self.buf_l[start..end] {
                if *v < bmin {
                    bmin = *v;
                }
                if *v > bmax {
                    bmax = *v;
                }
            }
            if self.peak_buckets * 2 + 2 > self.peaks.len() {
                // Doubling growth, capped defensively (a hostile device
                // should not OOM the shell — 2^20 buckets ≈ 11 days).
                self.peak_grow_guard += 1;
                if self.peak_grow_guard <= 12 {
                    let grown = vec![0.0f32; self.peaks.len() * 2];
                    self.peaks = grown;
                }
            } else {
                self.peak_grow_guard = 0;
            }
            if self.peak_buckets * 2 + 2 <= self.peaks.len() {
                self.peaks[self.peak_buckets * 2] = bmin;
                self.peaks[self.peak_buckets * 2 + 1] = bmax;
                self.peak_buckets += 1;
            }
            start = end;
        }
        self.chunks.push(TakeChunk {
            frames,
            left: std::mem::take(&mut self.buf_l),
            right: std::mem::take(&mut self.buf_r),
            min,
            max,
        });
        self.buf_l = Vec::with_capacity(CHUNK_FRAMES);
        self.buf_r = Vec::with_capacity(CHUNK_FRAMES);
    }

    /// Total frames captured this take (== worklet-side `recSamples`).
    pub fn captured_frames(&self) -> u64 {
        self.captured
    }

    /// Live envelope readout for the recording-aware UI
    /// (== `captureInfo()`): samples, min/max pairs, bucket size.
    pub fn capture_info(&self) -> (u64, &[f32], usize, usize) {
        (
            self.captured,
            &self.peaks[..self.peak_buckets * 2],
            self.peak_buckets,
            PEAK_BUCKET,
        )
    }

    /// Drain the flushed chunks (the landing owner collects them; the core
    /// stays reusable for the next take after `arm`).
    pub fn take_chunks(&mut self) -> Vec<TakeChunk> {
        std::mem::take(&mut self.chunks)
    }

    /// Chunk count currently retained (diagnostics == `recorderState().chunks`).
    pub fn chunk_count(&self) -> usize {
        self.chunks.len()
    }

    /// Assemble the take the way `stopRecording` does — chunks in order,
    /// mono = (L+R)/2 per frame — and convert to the project rate when the
    /// capture rate differs (offline kernel, same as the export SRC path).
    pub fn landing(&self, project_rate: u32) -> TakeLanding {
        let project_rate = if project_rate == 0 {
            PROJECT_SAMPLE_RATE
        } else {
            project_rate
        };
        let mut mono = Vec::with_capacity(self.captured as usize);
        for chunk in &self.chunks {
            for i in 0..chunk.frames {
                mono.push((chunk.left[i] + chunk.right[i]) * 0.5);
            }
        }
        let mono_converted = if self.capture_rate != project_rate && !mono.is_empty() {
            resample_interleaved(&mono, 1, self.capture_rate, project_rate)
        } else {
            mono
        };
        TakeLanding {
            mono_project_rate: mono_converted,
            capture_rate: self.capture_rate,
            project_rate,
            frames_captured: self.captured,
            peaks: self.peaks[..self.peak_buckets * 2].to_vec(),
            bucket_samples: PEAK_BUCKET,
        }
    }
}

/// A live capture stream. Dropping it stops the cpal stream.
pub struct NativeInputStream {
    _stream: cpal::Stream,
    core: Arc<Mutex<InputCore>>,
    pub device_name: String,
    pub device_rate: u32,
    pub buffer_frames: Option<u32>,
    /// Channels the device was opened with (1 = duplicated, 2 = as-is,
    /// >2 = folded to mono).
    pub device_channels: u16,
    /// Sample format the ladder picked ("F32" or "I16").
    pub device_format: String,
}

impl NativeInputStream {
    /// Shared core for the shell (arm/disarm/landing from the UI thread).
    pub fn core(&self) -> Arc<Mutex<InputCore>> {
        self.core.clone()
    }

    pub fn captured_frames(&self) -> u64 {
        self.core
            .lock()
            .expect("input core poisoned")
            .captured_frames()
    }
}

/// Open a real input stream feeding a fresh armed-later `InputCore`.
/// `device_name = None` uses the default input device. The INPUT FORMAT
/// LADDER picks the config (f32 mono/stereo → f32 native default → i16
/// mono/stereo → i16 native default); i16 streams convert in the chunk
/// builder, channels beyond stereo fold to one mono bus.
pub fn open_input_stream(
    device_name: Option<&str>,
    requested_rate: Option<u32>,
    requested_buffer: Option<u32>,
) -> Result<NativeInputStream, super::NativeAudioError> {
    use cpal::traits::{DeviceTrait, StreamTrait};
    use cpal::SampleFormat;

    let (device, mut stream_config, window, format) =
        super::output::pick_input_stream(device_name, requested_rate)?;
    let buffer_frames = match (requested_buffer, window) {
        (Some(req), Some((min, max))) => {
            let clamped = super::config::BufferConfig {
                min_frames: min,
                max_frames: max,
            }
            .clamp(req);
            stream_config.buffer_size = cpal::BufferSize::Fixed(clamped);
            Some(clamped)
        }
        (Some(req), None) => {
            stream_config.buffer_size = cpal::BufferSize::Fixed(req);
            Some(req)
        }
        (None, _) => None,
    };
    let name = device.name().unwrap_or_else(|_| String::from("(unnamed)"));
    let device_rate = stream_config.sample_rate.0;
    let device_channels = stream_config.channels;
    let core = Arc::new(Mutex::new(InputCore::new(device_rate)));
    let core_cb = Arc::clone(&core);
    let err_fn = move |e| eprintln!("omnijam input stream error: {e}");
    let channels = device_channels as usize;
    let stream = match format {
        SampleFormat::F32 => device
            .build_input_stream::<f32, _, _>(
                &stream_config,
                move |data: &[f32], _info: &cpal::InputCallbackInfo| {
                    let mut core = core_cb.lock().expect("input core poisoned");
                    core.push_interleaved(data, channels);
                },
                err_fn,
                None,
            )
            .map_err(|e| super::NativeAudioError::StreamFailed(e.to_string()))?,
        SampleFormat::I16 => device
            .build_input_stream::<i16, _, _>(
                &stream_config,
                move |data: &[i16], _info: &cpal::InputCallbackInfo| {
                    let mut core = core_cb.lock().expect("input core poisoned");
                    core.push_interleaved_i16(data, channels);
                },
                err_fn,
                None,
            )
            .map_err(|e| super::NativeAudioError::StreamFailed(e.to_string()))?,
        other => {
            // The ladder only returns F32/I16; this is a bug guard, not a
            // reachable user-facing path.
            return Err(super::NativeAudioError::UnsupportedFormat(format!(
                "input ladder picked unsupported format {other:?}"
            )));
        }
    };
    stream
        .play()
        .map_err(|e| super::NativeAudioError::StreamFailed(e.to_string()))?;
    Ok(NativeInputStream {
        _stream: stream,
        core,
        device_name: name,
        device_rate,
        buffer_frames,
        device_channels,
        device_format: format!("{format}"),
    })
}

/// Per-frame L/R pair for an f32 device callback: 1 duplicates, 2 takes
/// both, >2 folds every channel to one mono bus (mean) duplicated to L/R.
#[inline]
fn f32_frame_l_r(data: &[f32], f: usize, ch: usize) -> (f32, f32) {
    match ch {
        1 => {
            let l = data[f];
            (l, l)
        }
        2 => (data[f * 2], data[f * 2 + 1]),
        _ => {
            let mut acc = 0.0f32;
            for c in 0..ch {
                acc += data[f * ch + c];
            }
            let m = acc / ch as f32;
            (m, m)
        }
    }
}

/// i16 twin of `f32_frame_l_r` (exact `v / 32768.0` conversion first).
#[inline]
fn i16_frame_l_r(data: &[i16], f: usize, ch: usize) -> (f32, f32) {
    const SCALE: f32 = 1.0 / 32_768.0;
    match ch {
        1 => {
            let l = data[f] as f32 * SCALE;
            (l, l)
        }
        2 => (data[f * 2] as f32 * SCALE, data[f * 2 + 1] as f32 * SCALE),
        _ => {
            let mut acc = 0.0f32;
            for c in 0..ch {
                acc += data[f * ch + c] as f32;
            }
            let m = acc * SCALE / ch as f32;
            (m, m)
        }
    }
}

#[cfg(test)]
mod monitor_tests {
    // ----- record ux 1 ----- the capture→monitor-bus wiring, hardware-free.
    use super::*;

    #[test]
    fn armed_capture_feeds_the_bus_with_the_landing_mix() {
        let bus = super::super::monitor::MonitorBus::new();
        bus.set_active(true);
        let mut core = InputCore::new(48_000);
        core.attach_monitor(bus.clone());
        core.arm();
        // 2 stereo frames: mono mix = 0.5 then 0.0.
        core.push_interleaved(&[0.25, 0.75, -1.0, 1.0], 2);
        assert_eq!(bus.queued(), 2);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!(out[2].abs() < 1e-6);
    }

    #[test]
    fn unarmed_capture_feeds_the_bus_when_active_in_mode() {
        // ----- rec depth ----- (wave 5) 'In' monitor mode: the bus is fed
        // on every block, armed or not. The AUTO mapping (hear only while
        // capturing) is enforced audio.rs-side — refresh_monitor keeps the
        // bus INACTIVE while no take captures, and an inactive bus drops
        // everything (the next test). Here the bus is active, which in the
        // real shell only happens in 'In' mode between takes.
        let bus = super::super::monitor::MonitorBus::new();
        bus.set_active(true); // 'In' mode: audible even while unarmed
        let mut core = InputCore::new(48_000);
        core.attach_monitor(bus.clone());
        core.push_interleaved(&[0.5, 0.5, 0.5, 0.5], 2);
        assert_eq!(bus.queued(), 2);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert!((out[0] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn loopback_probe_hears_the_downmix_armed_or_not() {
        // ----- rec depth ----- the probe feeds on every block too, so a
        // measurement works whether or not a take happens to be capturing.
        let probe = super::super::loopback::LoopbackProbe::new(48_000);
        probe.arm();
        let mut core = InputCore::new(48_000);
        core.attach_loopback(probe.clone());
        // UNARMED: the take path records nothing, the probe still hears.
        core.push_interleaved(&[0.25, 0.75, -1.0, 1.0], 2);
        assert_eq!(probe.captured_len(), 2);
        core.arm();
        core.push_interleaved_i16(&[16_384, -16_384], 2); // mono mix = 0
        assert_eq!(probe.captured_len(), 3);
        probe.finish();
        // Inactive probe: further blocks feed nothing.
        core.push_interleaved(&[0.5, 0.5], 2);
        assert_eq!(probe.captured_len(), 3);
    }

    #[test]
    fn inactive_bus_receives_but_keeps_no_frames() {
        let bus = super::super::monitor::MonitorBus::new();
        let mut core = InputCore::new(48_000);
        core.attach_monitor(bus.clone());
        core.arm();
        core.push_interleaved(&[0.5, 0.5, 0.5, 0.5], 2);
        // Bus inactive (monitor not wanted): frames dropped at the bus.
        assert_eq!(bus.queued(), 0);
        core.disarm();
    }

    #[test]
    fn i16_capture_feeds_the_same_bus_path() {
        let bus = super::super::monitor::MonitorBus::new();
        bus.set_active(true);
        let mut core = InputCore::new(48_000);
        core.attach_monitor(bus.clone());
        core.arm();
        core.push_interleaved_i16(&[16_384, -16_384], 2); // mono mix = 0
        core.push_interleaved_i16(&[32_767, 32_767], 2); // mono mix ≈ 1.0
        assert_eq!(bus.queued(), 2);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert!(out[0].abs() < 1e-6);
        assert!((out[2] - 32_767.0 / 32_768.0).abs() < 1e-3);
    }
}
