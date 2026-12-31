//! The OmniJam mix graph: N tracks, each with an FX chain
//! (EQ3 -> compressor -> delay -> reverb -> gain/pan), summed to a master bus
//! with gain and a brickwall limiter.
//!
//! `render_block` is pure and deterministic and never allocates: all buffers
//! are preallocated in `MixGraph::new`.

use crate::dsp::biquad::Biquad;
use crate::dsp::compressor::Compressor;
use crate::dsp::delay::Delay;
use crate::dsp::gain_pan::GainPan;
use crate::dsp::limiter::Limiter;
use crate::dsp::reverb::Reverb;
use crate::graph::automation::Automation;

/// EQ3 band corner frequencies (spec): low shelf / high shelf.
pub const EQ_LOW_HZ: f64 = 200.0;
pub const EQ_HIGH_HZ: f64 = 2000.0;
/// EQ3 mid band centre (geometric midpoint of the two corners).
pub const EQ_MID_HZ: f64 = 632.4555320336759;
const EQ_Q: f64 = std::f64::consts::FRAC_1_SQRT_2;

/// Per-track FX parameters (plain values; state lives in the graph).
#[derive(Clone, Debug, PartialEq)]
pub struct FxParams {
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

impl Default for FxParams {
    fn default() -> Self {
        Self {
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
}

/// Borrowed per-track block input (audio + parameters).
#[derive(Clone, Debug)]
pub struct TrackInput<'a> {
    pub l: &'a [f32],
    pub r: &'a [f32],
    pub gain: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub fx: FxParams,
}

impl<'a> Default for TrackInput<'a> {
    fn default() -> Self {
        Self {
            l: &[],
            r: &[],
            gain: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            fx: FxParams::default(),
        }
    }
}

/// The set of per-track inputs for one render block (interleaved output is
/// stereo: `out[2k] = L`, `out[2k+1] = R`).
#[derive(Clone, Debug)]
pub struct TrackInputs<'a> {
    pub tracks: &'a [TrackInput<'a>],
}

/// Owned track input for offline renders (audio reused for every block).
#[derive(Clone, Debug)]
pub struct TrackInputOwned {
    pub l: Vec<f32>,
    pub r: Vec<f32>,
    pub gain: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub fx: FxParams,
}

impl Default for TrackInputOwned {
    fn default() -> Self {
        Self {
            l: Vec::new(),
            r: Vec::new(),
            gain: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            fx: FxParams::default(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct TrackInputsOwned {
    pub tracks: Vec<TrackInputOwned>,
}

impl TrackInputsOwned {
    /// Fill `views` with borrowed views of the owned inputs. Call once before
    /// a block loop so no allocation happens per block.
    pub fn fill_views<'a>(tracks: &'a [TrackInputOwned], views: &mut Vec<TrackInput<'a>>) {
        views.clear();
        views.extend(tracks.iter().map(|t| TrackInput {
            l: &t.l,
            r: &t.r,
            gain: t.gain,
            pan: t.pan,
            mute: t.mute,
            solo: t.solo,
            fx: t.fx.clone(),
        }));
    }
}

/// Per-track FX chain state. Everything preallocated at construction.
#[derive(Clone)]
pub struct TrackChain {
    eq_low: Biquad,
    eq_mid: Biquad,
    eq_high: Biquad,
    comp: Compressor,
    delay_l: Delay,
    delay_r: Delay,
    reverb_l: Reverb,
    reverb_r: Reverb,
    gain_pan: GainPan,
    scratch_l: Vec<f32>,
    scratch_r: Vec<f32>,
}

impl TrackChain {
    pub fn new(sample_rate: f32, block_size: usize) -> Self {
        Self {
            eq_low: Biquad::new(),
            eq_mid: Biquad::new(),
            eq_high: Biquad::new(),
            comp: Compressor::new(sample_rate),
            delay_l: Delay::new(sample_rate, 2.0),
            delay_r: Delay::new(sample_rate, 2.0),
            reverb_l: Reverb::new(sample_rate),
            reverb_r: Reverb::new(sample_rate),
            gain_pan: GainPan::new(),
            scratch_l: vec![0.0; block_size],
            scratch_r: vec![0.0; block_size],
        }
    }

    pub fn reset(&mut self) {
        self.eq_low.reset();
        self.eq_mid.reset();
        self.eq_high.reset();
        self.comp.reset();
        self.delay_l.reset();
        self.delay_r.reset();
        self.reverb_l.reset();
        self.reverb_r.reset();
        self.gain_pan = GainPan::new();
    }

    #[allow(clippy::too_many_lines)]
    #[allow(clippy::too_many_arguments)] // per-track render carries graph state explicitly
    fn render(
        &mut self,
        n: usize,
        ti: &TrackInput,
        sample_rate: f32,
        pos_s: f64,
        auto_gain: Option<f32>,
        master_l: &mut [f32],
        master_r: &mut [f32],
    ) {
        let fx = &ti.fx;
        for k in 0..n {
            self.scratch_l[k] = ti.l.get(k).copied().unwrap_or(0.0);
            self.scratch_r[k] = ti.r.get(k).copied().unwrap_or(0.0);
        }
        if fx.eq_enabled {
            let sr = sample_rate as f64;
            self.eq_low
                .set_low_shelf(EQ_LOW_HZ, fx.eq_low_db as f64, EQ_Q, sr);
            self.eq_mid
                .set_peaking(EQ_MID_HZ, fx.eq_mid_db as f64, EQ_Q, sr);
            self.eq_high
                .set_high_shelf(EQ_HIGH_HZ, fx.eq_high_db as f64, EQ_Q, sr);
            for eq in [&mut self.eq_low, &mut self.eq_mid, &mut self.eq_high] {
                eq.begin_block();
                eq.process_block(&mut self.scratch_l);
                eq.begin_block();
                eq.process_block(&mut self.scratch_r);
            }
        }
        if fx.comp_enabled {
            self.comp.set(
                fx.comp_threshold_db,
                fx.comp_ratio,
                fx.comp_attack_s,
                fx.comp_release_s,
                fx.comp_makeup_db,
            );
            self.comp.process_block(&mut self.scratch_l);
            self.comp.process_block(&mut self.scratch_r);
        }
        if fx.delay_enabled {
            self.delay_l.set(
                fx.delay_time_s,
                fx.delay_feedback,
                fx.delay_wet,
                fx.delay_dry,
            );
            self.delay_r.set(
                fx.delay_time_s,
                fx.delay_feedback,
                fx.delay_wet,
                fx.delay_dry,
            );
            self.delay_l.process_block(&mut self.scratch_l);
            self.delay_r.process_block(&mut self.scratch_r);
        }
        if fx.reverb_enabled {
            self.reverb_l
                .set(fx.reverb_rt60_s, fx.reverb_wet, fx.reverb_dry);
            self.reverb_r
                .set(fx.reverb_rt60_s, fx.reverb_wet, fx.reverb_dry);
            self.reverb_l.process_block(&mut self.scratch_l);
            self.reverb_r.process_block(&mut self.scratch_r);
        }
        let _ = pos_s;
        let g = auto_gain.unwrap_or(ti.gain);
        self.gain_pan.set(g, ti.pan);
        self.gain_pan.begin_block();
        self.gain_pan
            .process(&mut self.scratch_l[..n], &mut self.scratch_r[..n]);
        for k in 0..n {
            master_l[k] += self.scratch_l[k];
            master_r[k] += self.scratch_r[k];
        }
    }
}

/// N tracks -> per-track FX chain -> master bus -> limiter.
#[derive(Clone)]
pub struct MixGraph {
    sample_rate: f32,
    block_size: usize,
    chains: Vec<TrackChain>,
    automation: Vec<Automation>,
    master_l: Vec<f32>,
    master_r: Vec<f32>,
    master_gain: f32,
    limiter: Limiter,
    position_samples: u64,
}

impl MixGraph {
    pub fn new(sample_rate: f32, num_tracks: usize, block_size: usize) -> Self {
        let sr = sample_rate.max(1.0);
        let n_tracks = num_tracks.max(1);
        let block = block_size.max(1);
        Self {
            sample_rate: sr,
            block_size: block,
            chains: (0..n_tracks).map(|_| TrackChain::new(sr, block)).collect(),
            automation: vec![Automation::default(); n_tracks],
            master_l: vec![0.0; block],
            master_r: vec![0.0; block],
            master_gain: 1.0,
            limiter: Limiter::new(sr, 0.005, 0.999),
            position_samples: 0,
        }
    }

    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    pub fn block_size(&self) -> usize {
        self.block_size
    }

    pub fn num_tracks(&self) -> usize {
        self.chains.len()
    }

    pub fn position_samples(&self) -> u64 {
        self.position_samples
    }

    pub fn set_master_gain(&mut self, gain: f32) {
        self.master_gain = gain.clamp(0.0, 4.0);
    }

    /// Set gain automation (v0.1: gain only) for one track.
    pub fn set_track_automation(&mut self, track: usize, points: Vec<(f64, f32)>) {
        if let Some(a) = self.automation.get_mut(track) {
            *a = Automation::new(points);
        }
    }

    pub fn reset(&mut self) {
        for c in &mut self.chains {
            c.reset();
        }
        self.limiter.reset();
        self.position_samples = 0;
    }

    /// Render one block into `out` (interleaved stereo, len = block_size * 2).
    /// Pure, deterministic, allocation-free.
    pub fn render_block(&mut self, out: &mut [f32], inputs: &TrackInputs) {
        let n = self.block_size;
        assert_eq!(
            out.len(),
            n * 2,
            "out must hold block_size * 2 interleaved samples"
        );
        assert_eq!(
            inputs.tracks.len(),
            self.chains.len(),
            "one TrackInput per graph track"
        );
        for v in self.master_l.iter_mut() {
            *v = 0.0;
        }
        for v in self.master_r.iter_mut() {
            *v = 0.0;
        }
        let any_solo = inputs.tracks.iter().any(|t| t.solo);
        let pos_s = self.position_samples as f64 / self.sample_rate as f64;
        for i in 0..self.chains.len() {
            let ti = &inputs.tracks[i];
            let audible = !(ti.mute || (any_solo && !ti.solo));
            if !audible {
                continue;
            }
            let auto_gain = self.automation[i].value_at(pos_s);
            self.chains[i].render(
                n,
                ti,
                self.sample_rate,
                pos_s,
                auto_gain,
                &mut self.master_l,
                &mut self.master_r,
            );
        }
        for k in 0..n {
            self.master_l[k] *= self.master_gain;
            self.master_r[k] *= self.master_gain;
        }
        self.limiter
            .process_block(&mut self.master_l[..n], &mut self.master_r[..n]);
        for k in 0..n {
            out[2 * k] = self.master_l[k];
            out[2 * k + 1] = self.master_r[k];
        }
        self.position_samples += n as u64;
    }

    /// ----- fx ----- (v0.3 W10) `render_block` plus an optional stereo
    /// FX-return summed into the master bus PRE master-gain and PRE-limiter
    /// at unity gain. `None` delegates to `render_block` — the legacy dry
    /// path stays bit-identical. ONE shared room for every send; the
    /// limiter remains the LAST stage, so the ceiling law is unchanged.
    pub fn render_block_with_aux(
        &mut self,
        out: &mut [f32],
        inputs: &TrackInputs,
        aux: Option<(&[f32], &[f32])>,
    ) {
        let Some((aux_l, aux_r)) = aux else {
            self.render_block(out, inputs);
            return;
        };
        let n = self.block_size;
        assert_eq!(
            out.len(),
            n * 2,
            "out must hold block_size * 2 interleaved samples"
        );
        assert_eq!(
            inputs.tracks.len(),
            self.chains.len(),
            "one TrackInput per graph track"
        );
        for v in self.master_l.iter_mut() {
            *v = 0.0;
        }
        for v in self.master_r.iter_mut() {
            *v = 0.0;
        }
        let any_solo = inputs.tracks.iter().any(|t| t.solo);
        let pos_s = self.position_samples as f64 / self.sample_rate as f64;
        for i in 0..self.chains.len() {
            let ti = &inputs.tracks[i];
            let audible = !(ti.mute || (any_solo && !ti.solo));
            if !audible {
                continue;
            }
            let auto_gain = self.automation[i].value_at(pos_s);
            self.chains[i].render(
                n,
                ti,
                self.sample_rate,
                pos_s,
                auto_gain,
                &mut self.master_l,
                &mut self.master_r,
            );
        }
        for k in 0..n {
            self.master_l[k] += aux_l.get(k).copied().unwrap_or(0.0);
            self.master_r[k] += aux_r.get(k).copied().unwrap_or(0.0);
        }
        for k in 0..n {
            self.master_l[k] *= self.master_gain;
            self.master_r[k] *= self.master_gain;
        }
        self.limiter
            .process_block(&mut self.master_l[..n], &mut self.master_r[..n]);
        for k in 0..n {
            out[2 * k] = self.master_l[k];
            out[2 * k + 1] = self.master_r[k];
        }
        self.position_samples += n as u64;
    }

    /// Deterministic offline render of `num_blocks` blocks from owned inputs
    /// (audio is constant across blocks). Returns interleaved stereo samples.
    pub fn render_offline(&mut self, inputs: &TrackInputsOwned, num_blocks: usize) -> Vec<f32> {
        let mut views: Vec<TrackInput> = Vec::with_capacity(inputs.tracks.len());
        TrackInputsOwned::fill_views(&inputs.tracks, &mut views);
        let cs = self.block_size * 2;
        let mut rendered = vec![0.0f32; num_blocks * cs];
        let mut chunk = vec![0.0f32; cs];
        self.reset();
        {
            let borrowed = TrackInputs { tracks: &views };
            for slot in rendered.chunks_mut(cs) {
                self.render_block(&mut chunk, &borrowed);
                slot.copy_from_slice(&chunk);
            }
        }
        rendered
    }

    /// `mixdown(&self) -> Vec<f32>` per spec: deterministic offline render of
    /// the whole project to interleaved stereo (a fresh clone renders so the
    /// graph itself is unchanged).
    pub fn mixdown(&self, inputs: &TrackInputsOwned, num_blocks: usize) -> Vec<f32> {
        let mut clone = self.clone();
        clone.render_offline(inputs, num_blocks)
    }
}
