//! OmniJam engine — deterministic, block-based DSP mix graph.
//!
//! Core rules (see BUILD_SPEC_v0.1.md):
//! - `MixGraph::render_block` is pure and deterministic: same project + playhead
//!   produce a bit-identical mixdown.
//! - No allocation, no blocking, no logging inside `render_block`; every buffer
//!   is preallocated at graph-build time.
//! - All parameter changes are click-free (per-block coefficient recompute with
//!   at least a 64-sample de-zipper ramp).

pub mod clock;

pub mod dsp {
    pub mod biquad;
    pub mod compressor;
    pub mod delay;
    pub mod gain_pan;
    pub mod limiter;
    pub mod resampler;
    pub mod reverb;
}

pub mod graph {
    pub mod automation;
    pub mod midi;
    pub mod mix_graph;
}

pub mod io {
    pub mod smf;
    pub mod wav;
}

// ----- synth ----- The v0.3-M3 instrument engine: polyphonic subtractive
// voices, starter patches + drum kit, and the MIDI playback scheduler. It
// renders through `wasm_api::Engine::render_play_block` (one code path for
// web, native, and export).
pub mod synth;

// The wasm-bindgen API also compiles natively (the attribute degrades to a
// plain impl), so the playback/export surface is testable without a browser.
pub mod wasm_api;

// Native desktop audio host (cpal): device enumeration, playback + capture
// streams, buffer/latency math, offline render parity. Compiled only off-wasm
// and only with the `native` feature (default on; wasm builds never see it).
#[cfg(all(not(target_arch = "wasm32"), feature = "native"))]
pub mod native;

// ----- midi in ----- (W9b): MIDI hardware input — same native gating as
// `native` (wasm builds never see midir).
#[cfg(all(not(target_arch = "wasm32"), feature = "native"))]
pub mod midi_in;
