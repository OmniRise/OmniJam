//! wasm-bindgen API surface for the OmniJam engine (target: wasm32-unknown-unknown).
//! Minimal P1 surface: construct a graph, set per-track parameters, render
//! blocks deterministically.

use crate::graph::mix_graph::{FxParams, MixGraph, TrackInput, TrackInputs};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct Engine {
    graph: MixGraph,
    params: Vec<TrackParams>,
}

#[derive(Clone)]
struct TrackParams {
    gain: f32,
    pan: f32,
    mute: bool,
    solo: bool,
    fx: FxParams,
}

impl Default for TrackParams {
    fn default() -> Self {
        Self {
            gain: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            fx: FxParams::default(),
        }
    }
}

#[wasm_bindgen]
impl Engine {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: f32, num_tracks: usize, block_size: usize) -> Engine {
        let params = (0..num_tracks.max(1)).map(|_| TrackParams::default()).collect();
        Engine {
            graph: MixGraph::new(sample_rate, num_tracks.max(1), block_size.max(1)),
            params,
        }
    }

    pub fn num_tracks(&self) -> usize {
        self.graph.num_tracks()
    }

    pub fn block_size(&self) -> usize {
        self.graph.block_size()
    }

    pub fn sample_rate(&self) -> f32 {
        self.graph.sample_rate()
    }

    pub fn set_track_params(&mut self, index: usize, gain: f32, pan: f32, mute: bool, solo: bool) {
        if let Some(p) = self.params.get_mut(index) {
            p.gain = gain;
            p.pan = pan;
            p.mute = mute;
            p.solo = solo;
        }
    }

    pub fn set_track_eq(&mut self, index: usize, low_db: f32, mid_db: f32, high_db: f32, enabled: bool) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.eq_enabled = enabled;
            p.fx.eq_low_db = low_db;
            p.fx.eq_mid_db = mid_db;
            p.fx.eq_high_db = high_db;
        }
    }

    pub fn set_track_comp(&mut self, index: usize, threshold_db: f32, ratio: f32, makeup_db: f32, enabled: bool) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.comp_enabled = enabled;
            p.fx.comp_threshold_db = threshold_db;
            p.fx.comp_ratio = ratio;
            p.fx.comp_makeup_db = makeup_db;
        }
    }

    pub fn set_track_delay(&mut self, index: usize, time_s: f32, feedback: f32, wet: f32, dry: f32, enabled: bool) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.delay_enabled = enabled;
            p.fx.delay_time_s = time_s;
            p.fx.delay_feedback = feedback;
            p.fx.delay_wet = wet;
            p.fx.delay_dry = dry;
        }
    }

    pub fn set_track_reverb(&mut self, index: usize, rt60_s: f32, wet: f32, dry: f32, enabled: bool) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.reverb_enabled = enabled;
            p.fx.reverb_rt60_s = rt60_s;
            p.fx.reverb_wet = wet;
            p.fx.reverb_dry = dry;
        }
    }

    fn views(&self) -> Vec<TrackInput<'static>> {
        self.params
            .iter()
            .map(|p| TrackInput {
                l: &[] as &[f32],
                r: &[] as &[f32],
                gain: p.gain,
                pan: p.pan,
                mute: p.mute,
                solo: p.solo,
                fx: p.fx.clone(),
            })
            .collect()
    }

    /// Render one block (interleaved stereo) with silent track inputs.
    pub fn render_block(&mut self, out: &mut [f32]) {
        let views = self.views();
        self.graph.render_block(out, &TrackInputs { tracks: &views });
    }

    /// Render one block with a mono input fed to track 0 (both channels).
    pub fn render_block_mono(&mut self, out: &mut [f32], input: &[f32]) {
        let n = self.graph.block_size();
        let mut l = vec![0.0f32; n];
        let mut r = vec![0.0f32; n];
        for k in 0..n {
            let v = input.get(k).copied().unwrap_or(0.0);
            l[k] = v;
            r[k] = v;
        }
        // Clone the plain parameters so the borrowed views never alias self.
        let params = self.params.clone();
        let views: Vec<TrackInput> = params
            .iter()
            .enumerate()
            .map(|(i, p)| TrackInput {
                l: if i == 0 { &l } else { &[] as &[f32] },
                r: if i == 0 { &r } else { &[] as &[f32] },
                gain: p.gain,
                pan: p.pan,
                mute: p.mute,
                solo: p.solo,
                fx: p.fx.clone(),
            })
            .collect();
        self.graph.render_block(out, &TrackInputs { tracks: &views });
    }

    pub fn reset(&mut self) {
        self.graph.reset();
    }
}
