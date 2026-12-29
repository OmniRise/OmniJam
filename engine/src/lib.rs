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
    pub mod mix_graph;
}

pub mod io {
    pub mod wav;
}

// The wasm-bindgen API also compiles natively (the attribute degrades to a
// plain impl), so the playback/export surface is testable without a browser.
pub mod wasm_api;
