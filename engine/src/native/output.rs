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
    /// ----- record ux 1 ----- Self-monitor bus (native input monitoring).
    /// `None` until the shell attaches one; the device callback mixes queued
    /// mic frames into EVERY rendered block at the tail of
    /// `render_device_block`, so monitoring works with the transport rolling
    /// or parked (audibility is gated capture-side, not transport-side).
    /// Offline test paths never attach one — export math is untouched.
    monitor: Option<super::monitor::MonitorBus>,
    /// ----- rec depth ----- In-app loopback probe (wave 5): while a
    /// measurement runs, the click burst mixes into every rendered block —
    /// same tail, same offline-safety rule (tests never attach one).
    loopback: Option<super::loopback::LoopbackProbe>,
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
            monitor: None,
            loopback: None,
        }
    }

    /// ----- record ux 1 ----- Attach the shared self-monitor bus (the same
    /// Arc the input core feeds). Idempotent: a re-attach replaces the bus.
    pub fn attach_monitor(&mut self, bus: super::monitor::MonitorBus) {
        self.monitor = Some(bus);
    }

    /// ----- rec depth ----- Attach the in-app loopback probe (wave 5): the
    /// output side mixes the measurement click. Idempotent, same pattern.
    pub fn attach_loopback(&mut self, probe: super::loopback::LoopbackProbe) {
        self.loopback = Some(probe);
    }

    /// The attached monitor bus, if any (shell diagnostics).
    pub fn monitor_bus(&self) -> Option<&super::monitor::MonitorBus> {
        self.monitor.as_ref()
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
        // ----- record ux 1 ----- Self-monitor tail: queued mic frames mix
        // into the FULL requested block — silent (parked transport) blocks
        // included, because audibility is gated capture-side (Auto mapping),
        // not transport-side. Inactive/absent bus mixes nothing.
        if let Some(bus) = &self.monitor {
            bus.mix_into(&mut out[..want * 2]);
        }
        // ----- rec depth ----- Loopback click tail (wave 5): during a
        // measurement the burst mixes into the FULL requested block exactly
        // like the monitor tail — the input side then hears what this
        // callback actually produced. Inactive/absent probe mixes nothing.
        if let Some(pb) = &self.loopback {
            pb.mix_click(&mut out[..want * 2]);
        }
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

/// An enumerated device: name, default flag, supported configs, and (inputs
/// only) the host's native default config — the picker's rate/channels
/// annotation and the WASAPI input-endpoint proof.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceInfo {
    pub name: String,
    pub is_default: bool,
    pub configs: Vec<DeviceConfigInfo>,
    /// The host default config for THIS direction (`None` when the host
    /// cannot name one). Populated from `default_input_config()` for input
    /// enumeration; a `None` there on WASAPI means the endpoint is render-only
    /// and the device is skipped from the input list entirely.
    pub default_config: Option<DeviceConfigInfo>,
}

/// Plain-data cpal input range (unit-testable ladder input).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InputRangeSpec {
    pub format: cpal::SampleFormat,
    pub channels: u16,
    pub min_rate: u32,
    pub max_rate: u32,
    pub min_buffer: Option<u32>,
    pub max_buffer: Option<u32>,
}

/// The format ladder's outcome for one input device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InputPick {
    pub format: cpal::SampleFormat,
    pub channels: u16,
    pub rate: u32,
    /// True when the rate came from the device's native default config
    /// rather than from a requested-rate match.
    pub native_default: bool,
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
        let (ranges, default_config): (Vec<cpal::SupportedStreamConfigRange>, Option<DeviceConfigInfo>) =
            match direction {
                Direction::Output => {
                    // OUTPUT ENDPOINT PROOF (founder bug 3 — the mirror of
                    // the input proof below): WASAPI enumerates BOTH endpoint
                    // directions (`EnumAudioEndpoints(eAll)`), and cpal
                    // answers `supported_output_configs()` on a capture
                    // endpoint with an EMPTY Ok — not an error — so the old
                    // loop still pushed every name and `Microphone (…)`
                    // entered the Out picker with zero configs. Prove the
                    // direction with the host's OWN info first:
                    // `default_output_config()` fails unless the endpoint is
                    // a render endpoint, exactly the rule the input arm
                    // applies in reverse. Then require at least one real
                    // config range. Decision lives in the pure
                    // `is_render_endpoint` (unit-tested headless).
                    let renders = device.default_output_config().is_ok();
                    match device.supported_output_configs() {
                        Ok(it) => {
                            let ranges: Vec<_> = it.collect();
                            if !is_render_endpoint(&EndpointDirection {
                                renders,
                                has_output_configs: !ranges.is_empty(),
                            }) {
                                continue;
                            }
                            (ranges, None)
                        }
                        Err(_) => continue, // device reports no configs in this direction
                    }
                }
                Direction::Input => {
                    // INPUT ENDPOINT PROOF (founder bug 2): on WASAPI cpal's
                    // `devices()` yields BOTH endpoint directions and a
                    // render-only endpoint answers `supported_input_configs()`
                    // with an EMPTY Ok — so "Haut-parleurs" (Speakers) used to
                    // enter the mic picker with zero configs. A device is an
                    // input iff the host can name a default INPUT config for
                    // it (WASAPI: `default_input_config()` fails with
                    // StreamTypeNotSupported on render endpoints).
                    let default_input = device.default_input_config().ok();
                    if default_input.is_none() {
                        continue;
                    }
                    match device.supported_input_configs() {
                        Ok(it) => {
                            let ranges: Vec<_> = it.collect();
                            if ranges.is_empty() {
                                continue;
                            }
                            let dc = default_input.map(|c| DeviceConfigInfo {
                                sample_format: format!("{:?}", c.sample_format()),
                                channels: c.channels(),
                                min_sample_rate: c.sample_rate().0,
                                max_sample_rate: c.sample_rate().0,
                                min_buffer_frames: None,
                                max_buffer_frames: None,
                            });
                            (ranges, dc)
                        }
                        Err(_) => continue,
                    }
                }
            };
        let configs = ranges
            .iter()
            .map(|r| {
                let (min_b, max_b) =
                    buffer_window(r).map_or((None, None), |(a, b)| (Some(a), Some(b)));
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
            default_config,
        });
    }
    Ok(out)
}

pub(crate) enum Direction {
    Output,
    Input,
}

impl Copy for Direction {}

impl Clone for Direction {
    fn clone(&self) -> Self {
        *self
    }
}

/// Plain-data direction facts for one endpoint — the pure direction filter's
/// input, so the picker decision is unit-testable headless (founder bug 3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EndpointDirection {
    /// The host's OWN direction info says this endpoint renders. Proven with
    /// `default_output_config()`: on WASAPI it fails with
    /// StreamTypeNotSupported unless the endpoint is a render endpoint
    /// (`data_flow == eRender`) — the API's own answer, not a name heuristic.
    pub renders: bool,
    /// The endpoint advertises at least one output stream config. WASAPI
    /// render endpoints answer `supported_output_configs()` with real ranges;
    /// capture endpoints with an EMPTY Ok.
    pub has_output_configs: bool,
}

/// THE Out-picker direction filter (founder bug 3, headless-testable). Keep
/// an endpoint only when the host itself says it renders AND it offers a real
/// output config. A capture endpoint fails `renders`; a render endpoint with
/// zero ranges cannot open anyway; anything ambiguous at the API level fails
/// both probes — kept out of Out (a short list beats a wrong list).
pub fn is_render_endpoint(d: &EndpointDirection) -> bool {
    d.renders && d.has_output_configs
}

/// Filter a whole endpoint list to the render side, order preserved. Pure
/// harness over `is_render_endpoint` for synthetic-list tests.
pub fn filter_render_endpoints(probes: &[EndpointDirection]) -> Vec<EndpointDirection> {
    probes
        .iter()
        .copied()
        .filter(is_render_endpoint)
        .collect()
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
    let device = find_device(&host, direction, device_name)?;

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

/// Device lookup shared by the output and input pickers: exact name match
/// (`None` = the direction's default device).
fn find_device(
    host: &cpal::Host,
    direction: Direction,
    device_name: Option<&str>,
) -> Result<cpal::Device, NativeAudioError> {
    match device_name {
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
            found.ok_or_else(|| NativeAudioError::NoSuchDevice(name.to_string()))
        }
        None => match direction {
            Direction::Output => host.default_output_device(),
            Direction::Input => host.default_input_device(),
        }
        .ok_or_else(|| NativeAudioError::NoSuchDevice("no default device".to_string())),
    }
}

/// INPUT FORMAT LADDER (founder bug 1) — pure and hardware-free so the real
/// device matrix is unit-tested. Priority order, first match wins:
///
/// 1. f32 mono/stereo containing the requested rate — the web-parity case,
///    byte-identical to the pre-ladder behavior;
/// 2. f32 mono/stereo at any rate (requested clamped; highest max rate wins,
///    first on ties — same fallback rule as the output picker);
/// 3. the device's NATIVE DEFAULT config when it is f32 (any channel count —
///    channels beyond stereo fold to one mono bus);
/// 4. i16 mono/stereo containing the requested rate;
/// 5. i16 mono/stereo at any rate (same clamp rule);
/// 6. the native default config when it is i16;
/// 7. honest error listing what the device actually offers.
///
/// Every device that opened before the ladder keeps its exact config; real
/// headset mics (i16 mono, surround arrays) land on steps 4–6 instead of
/// failing. Returns the pick plus the buffer window of the chosen range
/// (`None` for native-default picks and when the host names no window).
pub fn choose_input_config(
    specs: &[InputRangeSpec],
    default_cfg: Option<(cpal::SampleFormat, u16, u32)>,
    requested_rate: Option<u32>,
) -> Result<(InputPick, Option<(u32, u32)>), String> {
    // Steps 1+2 / 4+5 share one scan per format: requested-rate fit first,
    // then the highest-max-rate range with the request clamped into it.
    let scan = |format: cpal::SampleFormat| -> Option<(InputPick, Option<(u32, u32)>)> {
        let window = |s: &InputRangeSpec| -> Option<(u32, u32)> {
            match (s.min_buffer, s.max_buffer) {
                (Some(a), Some(b)) => Some((a, b)),
                _ => None,
            }
        };
        let mut fallback: Option<(u32, usize)> = None;
        for (i, s) in specs.iter().enumerate() {
            if s.format != format || (s.channels != 1 && s.channels != 2) {
                continue;
            }
            if let Some(r) = requested_rate {
                if r >= s.min_rate && r <= s.max_rate {
                    return Some((
                        InputPick { format, channels: s.channels, rate: r, native_default: false },
                        window(s),
                    ));
                }
            }
            match fallback {
                Some((best, _)) if best >= s.max_rate => {}
                _ => fallback = Some((s.max_rate, i)),
            }
        }
        fallback.map(|(_, i)| {
            let s = &specs[i];
            let rate = requested_rate.unwrap_or(s.max_rate).clamp(s.min_rate, s.max_rate);
            (
                InputPick { format, channels: s.channels, rate, native_default: false },
                window(s),
            )
        })
    };

    if let Some(hit) = scan(cpal::SampleFormat::F32) {
        return Ok(hit);
    }
    if let Some((fmt, ch, rate)) = default_cfg {
        if fmt == cpal::SampleFormat::F32 {
            return Ok((
                InputPick { format: fmt, channels: ch, rate, native_default: true },
                None,
            ));
        }
    }
    if let Some(hit) = scan(cpal::SampleFormat::I16) {
        return Ok(hit);
    }
    if let Some((fmt, ch, rate)) = default_cfg {
        if fmt == cpal::SampleFormat::I16 {
            return Ok((
                InputPick { format: fmt, channels: ch, rate, native_default: true },
                None,
            ));
        }
    }
    let seen = specs
        .iter()
        .map(|s| format!("{:?} {}ch {}..={}Hz", s.format, s.channels, s.min_rate, s.max_rate))
        .collect::<Vec<_>>()
        .join(", ");
    Err(format!(
        "no usable input configuration: device offers only [{seen}] — this build accepts f32 or i16 in mono/stereo at any rate, or an f32/i16 native default config"
    ))
}

/// Resolve the capture device + config for `open_input_stream` through the
/// format ladder. Returns the device, the stream config, the buffer window
/// of the chosen range (when the host names one) and the sample format the
/// caller must build the stream with.
type PickedInputStream =
    (cpal::Device, cpal::StreamConfig, Option<(u32, u32)>, cpal::SampleFormat);

pub(crate) fn pick_input_stream(
    device_name: Option<&str>,
    requested_rate: Option<u32>,
) -> Result<PickedInputStream, NativeAudioError>
{
    use cpal::traits::DeviceTrait;

    let host = safe_default_host()?;
    let device = find_device(&host, Direction::Input, device_name)?;
    let specs: Vec<InputRangeSpec> = device
        .supported_input_configs()
        .map_err(|e| NativeAudioError::UnsupportedFormat(e.to_string()))?
        .map(|r| InputRangeSpec {
            format: r.sample_format(),
            channels: r.channels(),
            min_rate: r.min_sample_rate().0,
            max_rate: r.max_sample_rate().0,
            min_buffer: buffer_window(&r).map(|w| w.0),
            max_buffer: buffer_window(&r).map(|w| w.1),
        })
        .collect();
    let default_cfg = device
        .default_input_config()
        .ok()
        .map(|c| (c.sample_format(), c.channels(), c.sample_rate().0));
    let (pick, window) =
        choose_input_config(&specs, default_cfg, requested_rate).map_err(NativeAudioError::UnsupportedFormat)?;
    let config = cpal::StreamConfig {
        channels: pick.channels,
        sample_rate: cpal::SampleRate(pick.rate),
        buffer_size: cpal::BufferSize::Default,
    };
    Ok((device, config, window, pick.format))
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

#[cfg(test)]
mod monitor_tests {
    // ----- record ux 1 ----- the output-side monitor mix, hardware-free:
    // `render_device_block` is THE callback math, so feeding device-sized
    // buffers directly proves the exact behavior the cpal callback gets.
    use super::*;
    use crate::wasm_api::Engine;

    fn fresh_core() -> OutputCore {
        let engine = Engine::new(48_000.0, 2, 128);
        OutputCore::new(engine, 48_000)
    }

    #[test]
    fn queued_frames_mix_into_rendered_device_blocks() {
        let bus = super::super::monitor::MonitorBus::new();
        bus.set_active(true);
        bus.push_mono(0.25);
        bus.push_mono(-0.5);
        let mut c = fresh_core();
        c.attach_monitor(bus);
        // Paused engine renders silence; the only nonzero content is the
        // monitor mix (mic centered across both channels).
        let mut out = vec![0.0f32; 128 * 2];
        c.render_device_block(&mut out);
        assert!((out[0] - 0.25).abs() < 1e-6 && (out[1] - 0.25).abs() < 1e-6);
        assert!((out[2] + 0.5).abs() < 1e-6 && (out[3] + 0.5).abs() < 1e-6);
        // Queue drained by exactly the block's frame count: shortfall after
        // frame 2 zero-fills (stay silent, never block the callback).
        assert!(out[4..].iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn inactive_or_missing_bus_leaves_render_untouched() {
        // No bus attached (every offline/export path): baseline silence.
        let mut c = fresh_core();
        let mut out = vec![0.0f32; 128 * 2];
        c.render_device_block(&mut out);
        assert!(out.iter().all(|v| v.abs() < 1e-6));

        // Bus attached but never activated: queued pushes drop, mix is nil.
        let bus = super::super::monitor::MonitorBus::new();
        bus.push_mono(0.9);
        c.attach_monitor(bus);
        let mut out2 = vec![0.0f32; 128 * 2];
        c.render_device_block(&mut out2);
        assert!(out2.iter().all(|v| v.abs() < 1e-6));
    }

    #[test]
    fn loopback_click_mixes_only_when_measuring() {
        // ----- rec depth ----- the probe attached but inactive (no
        // measurement): the render stays untouched, export math included.
        let mut c = fresh_core();
        c.attach_loopback(super::super::loopback::LoopbackProbe::new(48_000));
        let mut out = vec![0.0f32; 128 * 2];
        c.render_device_block(&mut out);
        assert!(out.iter().all(|v| v.abs() < 1e-6));

        // Armed probe: after the 200 ms warmup (the core needs ~76 blocks
        // at 128 frames) the click burst rides the rendered block.
        let probe = super::super::loopback::LoopbackProbe::new(48_000);
        probe.arm();
        c.attach_loopback(probe.clone());
        let peak_before_warmup = {
            let mut peak = 0.0f32;
            // 75 × 128 = 9600 frames — the warmup completes exactly at this
            // boundary, so emission begins on the NEXT block and these stay
            // silent.
            for _ in 0..75 {
                let mut b = vec![0.0f32; 128 * 2];
                c.render_device_block(&mut b);
                peak = peak.max(b.iter().fold(0.0f32, |m, v| m.max(v.abs())));
            }
            peak
        };
        assert!(peak_before_warmup < 1e-6, "warmup stays silent");
        // Keep rendering until the burst has fully left the probe.
        let mut peak = 0.0f32;
        for _ in 0..8 {
            let mut b = vec![0.0f32; 128 * 2];
            c.render_device_block(&mut b);
            peak = peak.max(b.iter().fold(0.0f32, |m, v| m.max(v.abs())));
        }
        assert!(peak > 0.3, "click burst is audible through the callback path, peak {peak}");
        let reading = probe.finish();
        assert!(reading.measured_ms.is_some() || !reading.note.is_empty());
    }
}

#[cfg(test)]
mod direction_filter_tests {
    // THE Out-picker direction decision, headless. The founder's Windows
    // v0.2.6 endpoint matrix as synthetic probes: the names are labels, the
    // DECISION is only the two direction facts (`renders`,
    // `has_output_configs`) — what the host API itself reports, never a
    // friendly-name heuristic.
    use super::*;

    fn probe(renders: bool, configs: bool) -> EndpointDirection {
        EndpointDirection {
            renders,
            has_output_configs: configs,
        }
    }

    /// Founder matrix (v0.2.6 screenshot): every `Microphone (…)` entry is a
    /// capture endpoint — WASAPI reports no render direction (`renders =
    /// false`); the empty-vs-nonempty configs column covers both the strict
    /// WASAPI answer (empty Ok) and driver stacks that leak ranges onto a
    /// capture endpoint. Render endpoints keep their real ranges.
    #[test]
    fn founder_matrix_keeps_only_render_endpoints() {
        let matrix: [(&str, EndpointDirection); 9] = [
            ("Speakers (Realtek Audio)", probe(true, true)),
            (
                "Headphones (Realtek High Definition Audio)",
                probe(true, true),
            ),
            ("Digital Audio (HDMI)", probe(true, true)),
            ("Speakers (NVIDIA Broadcast)", probe(true, true)),
            // Capture endpoints — dropped however the host answers the
            // config probe:
            ("Microphone (Realtek Audio)", probe(false, false)),
            (
                "Microphone (Steam Streaming Microphone)",
                probe(false, true),
            ),
            ("Microphone (NVIDIA Broadcast)", probe(false, false)),
            ("Microphone (Camo)", probe(false, true)),
            // Unprovable at the API level: left out on purpose (short beats
            // wrong).
            ("(unnamed)", probe(false, true)),
        ];
        let kept = filter_render_endpoints(&matrix.iter().map(|(_, p)| *p).collect::<Vec<_>>());
        let expected_names: Vec<&str> = matrix
            .iter()
            .filter(|(_, p)| is_render_endpoint(p))
            .map(|(name, _)| *name)
            .collect();
        assert_eq!(
            expected_names,
            [
                "Speakers (Realtek Audio)",
                "Headphones (Realtek High Definition Audio)",
                "Digital Audio (HDMI)",
                "Speakers (NVIDIA Broadcast)",
            ],
            "exactly the four render endpoints survive, in order"
        );
        assert_eq!(
            kept.len(),
            4,
            "the filter keeps the same count the matrix proves"
        );
        assert!(
            matrix
                .iter()
                .filter(|(name, _)| name.contains("Microphone"))
                .all(|(_, p)| !is_render_endpoint(p)),
            "no Microphone entry survives, whatever the config answer"
        );
    }

    #[test]
    fn every_direction_fact_pair_is_decided() {
        // The complete decision table, asserted directly:
        assert!(
            is_render_endpoint(&probe(true, true)),
            "render + configs: in"
        );
        assert!(
            !is_render_endpoint(&probe(false, true)),
            "capture that leaks ranges: still out (direction beats configs)"
        );
        assert!(
            !is_render_endpoint(&probe(true, false)),
            "render endpoint with zero ranges: out (cannot open anyway)"
        );
        assert!(
            !is_render_endpoint(&probe(false, false)),
            "capture endpoint, the WASAPI norm: out"
        );
    }

    #[test]
    fn filter_preserves_order_and_is_pure() {
        let list = [
            probe(false, false),
            probe(true, true),
            probe(true, false),
            probe(true, true),
            probe(false, true),
        ];
        let kept = filter_render_endpoints(&list);
        assert_eq!(
            kept,
            vec![probe(true, true), probe(true, true)],
            "survivors in original order, nothing synthesized"
        );
        // Pure: the input slice is untouched.
        assert_eq!(list[1], probe(true, true));
        assert_eq!(list.len(), 5);
    }
}
