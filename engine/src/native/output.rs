//! cpal output host: device enumeration, the playback callback math
//! (`OutputCore`), and the stream wiring.
//!
//! CALLBACK MODEL (pull, single-threaded): the cpal data callback calls
//! `OutputCore::render_device_block(out)`, which pulls exactly as many
//! project-rate frames as the request needs — rendering graph blocks into a
//! streaming resampler when the device forces a foreign rate — and fills the
//! slice. No ring buffer, no helper thread: the same math runs offline in
//! tests by calling `render_device_block` directly.
//!
//! POSITION CLOCK: derived from samples written. `device_frames_written`
//! counts frames handed to the device; `position_samples()` maps that through
//! the resampler to the project-rate source position (`floor(emitted*step)` —
//! exact equality when rates match). The engine's own clock stays ahead by at
//! most one graph block + the kernel window; the UI reads THIS position.
//!
//! AUTO-STOP parity with the web shell: when the engine clock crosses
//! `Engine::project_len()` the core pauses the engine (the device keeps
//! running, rendering the FX-tail silence exactly like the stopped web
//! transport does). Disable with `set_auto_stop(false)` for offline parity
//! rendering (`offline_render_to_vec` handles its own end).

use super::config::BufferConfig;
use super::stream_resampler::StreamingResampler;
use super::NativeAudioError;
use crate::wasm_api::Engine;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{BufferSize, SampleFormat, SampleRate, StreamConfig};
use std::sync::{Arc, Mutex};

/// The playback callback math, hardware-free. Tests feed device-sized
/// buffers straight into `render_device_block` — the exact method the cpal
/// callback calls.
pub struct OutputCore {
    engine: Engine,
    project_rate: u32,
    device_rate: u32,
    block: usize,
    scratch: Vec<f32>,
    resampler: StreamingResampler,
    device_frames_written: u64,
    underruns: u32,
    /// Graph blocks rendered since the last `flush_transport` — the shell's
    /// render-ahead subtraction (`lead = blocks*block - source_delta`).
    blocks_rendered: u64,
    auto_stop: bool,
    /// Offline mode (set by `end_of_stream`): stop rendering once
    /// `source_pushed` reaches `source_cap`, then flush the resampler.
    offline: bool,
    source_pushed: u64,
    source_cap: u64,
}

impl OutputCore {
    /// Wrap an engine for playback at `device_rate`. The engine keeps its own
    /// rate (the project rate — the graph renders there and the streaming
    /// resampler converts to the device clock when they differ).
    pub fn new(engine: Engine, device_rate: u32) -> Self {
        let project_rate = engine.sample_rate().max(1.0) as u32;
        let block = engine.block_size().max(1);
        let resampler = StreamingResampler::new(2, project_rate, device_rate.max(1));
        Self {
            engine,
            project_rate,
            device_rate: device_rate.max(1),
            block,
            scratch: vec![0.0; block * 2],
            resampler,
            device_frames_written: 0,
            underruns: 0,
            blocks_rendered: 0,
            auto_stop: true,
            offline: false,
            source_pushed: 0,
            source_cap: 0,
        }
    }

    /// Engine access for the shell: transport (`play_from`/`pause`), params,
    /// clips — everything the web `EngineHost` does before each render tick.
    pub fn engine_mut(&mut self) -> &mut Engine {
        &mut self.engine
    }

    pub fn engine(&self) -> &Engine {
        &self.engine
    }

    /// Toggle the transport auto-stop at project end (on by default).
    pub fn set_auto_stop(&mut self, on: bool) {
        self.auto_stop = on;
    }

    /// Switch to offline rendering: at most `source_frames` project-rate
    /// frames will be rendered (rounded up to whole graph blocks), then the
    /// resampler flushes with the same zero edge padding the offline kernel
    /// uses. Total device output is exactly
    /// `round(source_frames * device_rate / project_rate)` frames.
    pub fn end_of_stream(&mut self, source_frames: u64) {
        self.offline = true;
        let block = self.block as u64;
        self.source_cap = source_frames.div_ceil(block) * block;
    }

    /// Render one device-rate interleaved stereo block — THE callback math.
    /// Returns frames written (normally `out.len()/2`).
    pub fn render_device_block(&mut self, out: &mut [f32]) -> usize {
        let want = out.len() / 2;
        let mut got = 0usize;
        let mut guard = 0u32;
        while got < want {
            // `pull` returns FRAMES written.
            let frames = self.resampler.pull(&mut out[got * 2..]);
            got += frames;
            if got == want {
                break;
            }
            guard += 1;
            if guard > 4096 {
                // Starved despite fresh graph blocks — a broken loop, not a
                // hiccup: pad silence so the callback never blocks, and count.
                for s in &mut out[got * 2..want * 2] {
                    *s = 0.0;
                }
                self.underruns += 1;
                got = want;
                break;
            }
            if self.offline && self.source_pushed >= self.source_cap {
                self.resampler.end_of_stream();
                continue;
            }
            self.render_graph_block();
        }
        self.device_frames_written += got as u64;
        got
    }

    /// Render exactly one graph block at the project rate into the resampler.
    fn render_graph_block(&mut self) {
        self.engine.render_play_block(&mut self.scratch);
        self.source_pushed += self.block as u64;
        self.blocks_rendered += 1;
        if self.auto_stop
            && self.engine.is_playing()
            && self.engine.position() >= self.engine.project_len()
        {
            self.engine.pause();
        }
        self.resampler.push(&self.scratch);
    }

    /// Offline convenience: end the stream after `project_frames` of project
    /// audio and pull device blocks of `device_block_frames` until the exact
    /// converted length lands. Returns interleaved stereo at the DEVICE rate.
    pub fn offline_render_to_vec(
        &mut self,
        project_frames: u64,
        device_block_frames: usize,
    ) -> Vec<f32> {
        let block = self.block as u64;
        let source_frames = project_frames.div_ceil(block) * block;
        let expected = ((source_frames as f64) * (self.device_rate as f64)
            / (self.project_rate as f64))
            .round() as u64;
        self.end_of_stream(source_frames);
        let step_frames = device_block_frames.max(1);
        let mut buf = vec![0.0f32; step_frames * 2];
        let mut out = Vec::with_capacity(expected as usize * 2);
        while self.device_frames_written < expected {
            let remaining = (expected - self.device_frames_written) as usize;
            let n = remaining.min(step_frames);
            let got = self.render_device_block(&mut buf[..n * 2]);
            out.extend_from_slice(&buf[..got * 2]);
        }
        out
    }

    /// Project-rate transport position, derived from samples written.
    pub fn position_samples(&self) -> u64 {
        self.resampler.source_position()
    }

    /// Frames handed to the device (the clock the card names).
    pub fn device_frames_written(&self) -> u64 {
        self.device_frames_written
    }

    pub fn underruns(&self) -> u32 {
        self.underruns
    }

    /// Graph blocks rendered since the last `flush_transport()`. The shell
    /// computes the render-ahead lead as `blocks*block - (source - source@flush)`
    /// and subtracts it from the engine clock — the loop-safe audible position.
    pub fn blocks_rendered(&self) -> u64 {
        self.blocks_rendered
    }

    /// Drop all in-flight rendered audio (resampler kernel history and the
    /// block counter). The shell calls this right after `play_from`/seek
    /// transport changes (same thread it locked the core on), so no stale
    /// pre-seek frames reach the device and the lead anchor restarts at zero.
    /// Mirrors the web shell's `flushTransport` (ring clear).
    pub fn flush_transport(&mut self) {
        self.resampler.reset();
        self.blocks_rendered = 0;
    }

    pub fn project_rate(&self) -> u32 {
        self.project_rate
    }

    pub fn device_rate(&self) -> u32 {
        self.device_rate
    }

    pub fn is_playing(&self) -> bool {
        self.engine.is_playing()
    }
}

/// One supported configuration of a device (a `SupportedStreamConfigRange`
/// flattened into plain data — cheap to print, store, send to a UI).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceConfigInfo {
    pub sample_format: String,
    pub channels: u16,
    pub min_sample_rate: u32,
    pub max_sample_rate: u32,
    /// Buffer window when the host exposes one (`None` = host-controlled).
    pub min_buffer_frames: Option<u32>,
    pub max_buffer_frames: Option<u32>,
}

/// An enumerated device: name, default flag, supported configs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceInfo {
    pub name: String,
    pub is_default: bool,
    pub configs: Vec<DeviceConfigInfo>,
}

fn safe_default_host() -> Result<cpal::Host, NativeAudioError> {
    // `cpal::default_host()` panics when a platform backend cannot start
    // (e.g. ALSA init failure on a device-less box). Never panic from a
    // library call — map to a typed error the shell can show honestly.
    std::panic::catch_unwind(cpal::default_host)
        .ok()
        .ok_or_else(|| NativeAudioError::HostUnavailable("default host unavailable".into()))
}

fn buffer_window(range: &cpal::SupportedStreamConfigRange) -> Option<(u32, u32)> {
    let cfg = (*range).with_sample_rate(range.min_sample_rate());
    BufferConfig::from_supported(*cfg.buffer_size()).map(|w| (w.min_frames, w.max_frames))
}

fn enumerate(direction: Direction) -> Result<Vec<DeviceInfo>, NativeAudioError> {
    let host = safe_default_host()?;
    let default_name = match direction {
        Direction::Output => host.default_output_device(),
        Direction::Input => host.default_input_device(),
    }
    .and_then(|d| d.name().ok());
    let mut out = Vec::new();
    let devices = host
        .devices()
        .map_err(|e| NativeAudioError::HostUnavailable(e.to_string()))?;
    for device in devices {
        let name = device.name().unwrap_or_else(|_| String::from("(unnamed)"));
        // Each direction returns its own iterator type, but the ITEM type is
        // the same — materialize per-arm to one Vec.
        let ranges: Vec<cpal::SupportedStreamConfigRange> = match direction {
            Direction::Output => match device.supported_output_configs() {
                Ok(it) => it.collect(),
                Err(_) => continue, // device reports no configs in this direction
            },
            Direction::Input => match device.supported_input_configs() {
                Ok(it) => it.collect(),
                Err(_) => continue,
            },
        };
        let configs = ranges
            .into_iter()
            .map(|r| {
                let (min_b, max_b) =
                    buffer_window(&r).map_or((None, None), |(a, b)| (Some(a), Some(b)));
                DeviceConfigInfo {
                    sample_format: format!("{:?}", r.sample_format()),
                    channels: r.channels(),
                    min_sample_rate: r.min_sample_rate().0,
                    max_sample_rate: r.max_sample_rate().0,
                    min_buffer_frames: min_b,
                    max_buffer_frames: max_b,
                }
            })
            .collect();
        out.push(DeviceInfo {
            is_default: default_name.as_deref() == Some(name.as_str()),
            name,
            configs,
        });
    }
    Ok(out)
}

pub(crate) enum Direction {
    Output,
    Input,
}

/// List output devices with names, default flag, supported sample rates and
/// buffer sizes. Never opens a stream — safe to call on headless boxes.
pub fn list_output_devices() -> Result<Vec<DeviceInfo>, NativeAudioError> {
    enumerate(Direction::Output)
}

/// List input (capture) devices, same shape.
pub fn list_input_devices() -> Result<Vec<DeviceInfo>, NativeAudioError> {
    enumerate(Direction::Input)
}

/// A device + chosen stream config + its buffer window, as one type.
pub(crate) type PickedStream = (cpal::Device, StreamConfig, Option<(u32, u32)>);

/// Pick a device by exact name (`None` = default), then choose an f32 config
/// with one of `channels_ok`: honoring `requested_rate` when inside a range,
/// else the highest rate offered. Outputs require stereo 2ch (the engine mix
/// is interleaved stereo — no silent channel fold); inputs accept mono and
/// stereo (worklet parity). Any other shape is an error, not a surprise.
pub(crate) fn pick_device_and_config(
    direction: Direction,
    device_name: Option<&str>,
    requested_rate: Option<u32>,
    channels_ok: &[u16],
) -> Result<PickedStream, NativeAudioError> {
    let host = safe_default_host()?;
    let device = match device_name {
        Some(name) => {
            let devices = host
                .devices()
                .map_err(|e| NativeAudioError::HostUnavailable(e.to_string()))?;
            let mut found = None;
            for d in devices {
                if d.name().ok().as_deref() == Some(name) {
                    found = Some(d);
                    break;
                }
            }
            found.ok_or_else(|| NativeAudioError::NoSuchDevice(name.to_string()))?
        }
        None => match direction {
            Direction::Output => host.default_output_device(),
            Direction::Input => host.default_input_device(),
        }
        .ok_or_else(|| NativeAudioError::NoSuchDevice("no default device".to_string()))?,
    };

    let ranges: Vec<cpal::SupportedStreamConfigRange> = match direction {
        Direction::Output => device
            .supported_output_configs()
            .map_err(|e| NativeAudioError::UnsupportedFormat(e.to_string()))?
            .collect(),
        Direction::Input => device
            .supported_input_configs()
            .map_err(|e| NativeAudioError::UnsupportedFormat(e.to_string()))?
            .collect(),
    };

    let mut fallback_best: Option<(u32, cpal::SupportedStreamConfigRange)> = None;
    for range in ranges {
        if range.sample_format() != SampleFormat::F32 || !channels_ok.contains(&range.channels()) {
            continue;
        }
        if let Some(rate) = requested_rate {
            let rate = SampleRate(rate);
            if rate >= range.min_sample_rate() && rate <= range.max_sample_rate() {
                return Ok((
                    device,
                    range.with_sample_rate(rate).config(),
                    buffer_window(&range),
                ));
            }
        } else {
            let top = range.max_sample_rate().0;
            match &fallback_best {
                Some((best, _)) if *best >= top => {}
                _ => fallback_best = Some((top, range)),
            }
        }
    }
    if let Some((_, range)) = fallback_best {
        let rate = requested_rate
            .map(SampleRate)
            .unwrap_or_else(|| range.max_sample_rate());
        let rate = rate.clamp(range.min_sample_rate(), range.max_sample_rate());
        return Ok((
            device,
            range.with_sample_rate(rate).config(),
            buffer_window(&range),
        ));
    }
    Err(NativeAudioError::UnsupportedFormat(format!(
        "device offers no f32 {}-channel configuration",
        if channels_ok.len() == 1 {
            channels_ok[0].to_string()
        } else {
            format!(
                "{}..={}",
                channels_ok.iter().min().unwrap_or(&2),
                channels_ok.iter().max().unwrap_or(&2)
            )
        }
    )))
}

/// A live output stream. Dropping it stops and detaches the cpal stream.
pub struct NativeOutputStream {
    _stream: cpal::Stream,
    core: Arc<Mutex<OutputCore>>,
    pub device_name: String,
    pub device_rate: u32,
    pub buffer_frames: Option<u32>,
}

impl NativeOutputStream {
    /// Project-rate transport position (derived from samples written).
    pub fn position_samples(&self) -> u64 {
        self.core
            .lock()
            .expect("output core poisoned")
            .position_samples()
    }

    pub fn device_frames_written(&self) -> u64 {
        self.core
            .lock()
            .expect("output core poisoned")
            .device_frames_written()
    }

    pub fn underruns(&self) -> u32 {
        self.core.lock().expect("output core poisoned").underruns()
    }

    /// Shared core for the shell (transport + parameter control from the UI
    /// thread while the device thread renders).
    pub fn core(&self) -> Arc<Mutex<OutputCore>> {
        self.core.clone()
    }
}

/// Open a real output stream driving `engine`. `device_name = None` uses the
/// default output device; `requested_rate = None` uses the device's best f32
/// stereo rate; `requested_buffer` is clamped into the device's window.
#[allow(clippy::too_many_arguments)]
pub fn open_output_stream(
    device_name: Option<&str>,
    requested_rate: Option<u32>,
    requested_buffer: Option<u32>,
    engine: Engine,
) -> Result<NativeOutputStream, NativeAudioError> {
    let (device, config, window) =
        pick_device_and_config(Direction::Output, device_name, requested_rate, &[2])?;
    let mut stream_config = config.clone();
    let buffer_frames = match (requested_buffer, window) {
        (Some(req), Some((min, max))) => {
            let clamped = BufferConfig {
                min_frames: min,
                max_frames: max,
            }
            .clamp(req);
            stream_config.buffer_size = BufferSize::Fixed(clamped);
            Some(clamped)
        }
        (Some(req), None) => {
            stream_config.buffer_size = BufferSize::Fixed(req);
            Some(req)
        }
        (None, _) => None,
    };
    let name = device.name().unwrap_or_else(|_| String::from("(unnamed)"));
    let device_rate = stream_config.sample_rate.0;
    let core = Arc::new(Mutex::new(OutputCore::new(engine, device_rate)));
    let core_cb = Arc::clone(&core);
    let err_fn = move |e| eprintln!("omnijam output stream error: {e}");
    let stream = device
        .build_output_stream::<f32, _, _>(
            &stream_config,
            move |data: &mut [f32], _info| {
                let mut core = core_cb.lock().expect("output core poisoned");
                core.render_device_block(data);
            },
            err_fn,
            None,
        )
        .map_err(|e| NativeAudioError::StreamFailed(e.to_string()))?;
    stream
        .play()
        .map_err(|e| NativeAudioError::StreamFailed(e.to_string()))?;
    Ok(NativeOutputStream {
        _stream: stream,
        core,
        device_name: name,
        device_rate,
        buffer_frames,
    })
}
