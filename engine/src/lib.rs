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
    pub mod reverb;
}

pub mod graph {
    pub mod automation;
    pub mod mix_graph;
}

pub mod io {
    pub mod wav;
}

#[cfg(target_arch = "wasm32")]
mod wasm_api;
