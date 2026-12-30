//! Native desktop audio host for the OmniJam engine (cpal, no wasm, no Web
//! Audio). This module drives the SAME mix path the browser uses:
//! `wasm_api::Engine::render_play_block` is called directly — identical math,
//! one code path, so a native render and a web render of the same project
//! state agree bit-for-bit at the project sample rate.
//!
//! Layout:
//! - `config`        — buffer-size clamps, ms<->samples, round-trip estimate.
//! - `stream_resampler` — streaming wrapper over the offline windowed-sinc
//!   kernel (`dsp::resampler`); bit-identical output for a device that forces
//!   a different rate (e.g. 44.1 kHz speakers on a 48 kHz project).
//! - `output`        — output device enumeration + `OutputCore`, the callback
//!   math (pull device blocks, render graph ticks, stream, auto-stop) plus the
//!   cpal stream wiring.
//! - `input`         — input device enumeration + `InputCore`, the capture
//!   chunk assembler with the recorder worklet's exact chunk semantics
//!   (4096-frame chunks, per-chunk min/max peaks, 1024-sample live envelope,
//!   disarm flush tail, (L+R)/2 mono landing).
//! - `latency`       — round-trip estimate + loopback lag finder (pure, tested
//!   offline) + a real-device measurement behind the `live-audio` feature.
//!
//! Hardware in CI: none. Every test here runs OFFLINE by feeding buffers
//! through the same methods the cpal callbacks call. Anything that opens a
//! REAL device lives behind `#[cfg(feature = "live-audio")]`.
//!
//! Threading: the cpal callbacks lock one `Mutex<OutputCore>` /
//! `Mutex<InputCore>` per invocation. Rendering happens IN the callback (pull
//! model) — no ring buffer thread, no locks beyond the one mutex. The core
//! types are `Send` (plain data), which is what cpal requires.

pub mod config;
pub mod input;
pub mod latency;
pub mod loopback;
pub mod monitor;
pub mod output;
pub mod stream_resampler;

pub use config::{ms_to_samples_rounded, round_trip_estimate_ms, samples_to_ms, BufferConfig};
pub use input::{
    open_input_stream, InputCore, NativeInputStream, TakeChunk, TakeLanding, CHUNK_FRAMES,
    PEAK_BUCKET,
};
pub use monitor::MonitorBus;
pub use loopback::{click_pulse, LoopbackProbe, LoopbackReading};
pub use output::{
    choose_input_config, list_input_devices, list_output_devices, open_output_stream,
    DeviceConfigInfo, DeviceInfo, InputPick, InputRangeSpec, NativeOutputStream, OutputCore,
};
pub use stream_resampler::StreamingResampler;

/// A native audio host error. Deliberately a small closed set — the shell
/// (Tauri sibling) maps these to honest user-facing messages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeAudioError {
    /// No audio backend on this platform/build.
    HostUnavailable(String),
    /// The named device does not exist (check `list_*_devices` for options).
    NoSuchDevice(String),
    /// The device cannot deliver stereo f32 at any usable rate.
    UnsupportedFormat(String),
    /// The stream failed at open or mid-flight.
    StreamFailed(String),
}

impl std::fmt::Display for NativeAudioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HostUnavailable(m) => write!(f, "no audio host available: {m}"),
            Self::NoSuchDevice(m) => write!(f, "audio device not found: {m}"),
            Self::UnsupportedFormat(m) => write!(f, "unsupported audio format: {m}"),
            Self::StreamFailed(m) => write!(f, "audio stream failure: {m}"),
        }
    }
}

impl std::error::Error for NativeAudioError {}
