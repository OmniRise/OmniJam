//! wasm-bindgen API surface for the OmniJam engine (target: wasm32-unknown-unknown).
//!
//! P1 surface: construct a graph, set per-track parameters, render blocks.
//! P2/P3 surface: timeline playback (per-track timeline PCM + loop region +
//! metronome clicks, sample-accurate via `Clock`) and a deterministic offline
//! mixdown exported straight to WAV bytes — the engine renders offline itself.

use crate::clock::Clock;
use crate::graph::mix_graph::{FxParams, MixGraph, TrackInput, TrackInputs};
use crate::io::wav::{write_wav, WavBits};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Clone)]
pub struct Engine {
    graph: MixGraph,
    params: Vec<TrackParams>,
    /// Per-track mono PCM laid out on the project timeline (index = sample).
    pcm: Vec<Vec<f32>>,
    clock: Clock,
    /// Project length in samples (max over tracks; set from the UI).
    project_len: u64,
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
        let n = num_tracks.max(1);
        Engine {
            graph: MixGraph::new(sample_rate, n, block_size.max(1)),
            params: (0..n).map(|_| TrackParams::default()).collect(),
            pcm: (0..n).map(|_| Vec::new()).collect(),
            clock: Clock::new(sample_rate.max(1.0) as f64, 120.0),
            project_len: 0,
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

    // ----- track parameters -----

    pub fn set_track_params(&mut self, index: usize, gain: f32, pan: f32, mute: bool, solo: bool) {
        if let Some(p) = self.params.get_mut(index) {
            p.gain = gain;
            p.pan = pan;
            p.mute = mute;
            p.solo = solo;
        }
    }

    /// Master bus gain (pre-limiter, clamped 0..4 in the graph).
    pub fn set_master_gain(&mut self, gain: f32) {
        self.graph.set_master_gain(gain);
    }

    pub fn set_track_eq(
        &mut self,
        index: usize,
        low_db: f32,
        mid_db: f32,
        high_db: f32,
        enabled: bool,
    ) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.eq_enabled = enabled;
            p.fx.eq_low_db = low_db;
            p.fx.eq_mid_db = mid_db;
            p.fx.eq_high_db = high_db;
        }
    }

    pub fn set_track_comp(
        &mut self,
        index: usize,
        threshold_db: f32,
        ratio: f32,
        makeup_db: f32,
        enabled: bool,
    ) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.comp_enabled = enabled;
            p.fx.comp_threshold_db = threshold_db;
            p.fx.comp_ratio = ratio;
            p.fx.comp_makeup_db = makeup_db;
        }
    }

    pub fn set_track_delay(
        &mut self,
        index: usize,
        time_s: f32,
        feedback: f32,
        wet: f32,
        dry: f32,
        enabled: bool,
    ) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.delay_enabled = enabled;
            p.fx.delay_time_s = time_s;
            p.fx.delay_feedback = feedback;
            p.fx.delay_wet = wet;
            p.fx.delay_dry = dry;
        }
    }

    pub fn set_track_reverb(
        &mut self,
        index: usize,
        rt60_s: f32,
        wet: f32,
        dry: f32,
        enabled: bool,
    ) {
        if let Some(p) = self.params.get_mut(index) {
            p.fx.reverb_enabled = enabled;
            p.fx.reverb_rt60_s = rt60_s;
            p.fx.reverb_wet = wet;
            p.fx.reverb_dry = dry;
        }
    }

    // ----- timeline content -----

    /// Replace a track's timeline-resident mono PCM (clips mixed in by the UI).
    pub fn set_track_pcm(&mut self, index: usize, samples: &[f32]) {
        if let Some(slot) = self.pcm.get_mut(index) {
            slot.clear();
            slot.extend_from_slice(samples);
            let len = samples.len() as u64;
            if len > self.project_len {
                self.project_len = len;
            }
        }
    }

    /// Clear a track's timeline PCM before a clip-accumulation push (see
    /// `add_track_clip`). Project length is not shrunk here — the UI pushes
    /// it explicitly after composing.
    pub fn clear_track_pcm(&mut self, index: usize) {
        if let Some(slot) = self.pcm.get_mut(index) {
            slot.clear();
        }
    }

    /// Mix one clip into the track's timeline PCM with its own per-clip gain
    /// (linear, clamped 0..=2). Call `clear_track_pcm` first, then once per
    /// clip in timeline order (order irrelevant: overlapping clips sum).
    /// This is where the ENGINE applies clip gain — realtime playback and
    /// the offline export both read the timeline built here, so a clip gain
    /// edit is audible everywhere through one code path. Track gain is a
    /// separate factor applied later by the graph, so the two multiply.
    pub fn add_track_clip(&mut self, index: usize, start: u64, gain: f32, samples: &[f32]) {
        let Some(slot) = self.pcm.get_mut(index) else {
            return;
        };
        let g = gain.clamp(0.0, 2.0);
        // A clip always extends the timeline to its end — even at gain 0 —
        // so a muted-to-silence clip that holds the project end keeps the
        // transport running there, exactly like the TS trackEnd() length.
        let end = start.saturating_add(samples.len() as u64);
        if end > slot.len() as u64 {
            slot.resize(end as usize, 0.0);
        }
        if g > 0.0 {
            for (k, v) in samples.iter().enumerate() {
                slot[start as usize + k] += v * g;
            }
        }
        if end > self.project_len {
            self.project_len = end;
        }
    }

    pub fn set_project_len(&mut self, len: u64) {
        self.project_len = len;
    }

    pub fn project_len(&self) -> u64 {
        self.project_len
    }

    // ----- transport -----

    pub fn set_tempo(&mut self, bpm: f64) {
        self.clock.set_tempo(bpm);
    }

    pub fn tempo(&self) -> f64 {
        self.clock.tempo()
    }

    pub fn set_loop(&mut self, start: u64, end: u64) {
        self.clock.set_loop(start, end);
    }

    pub fn clear_loop(&mut self) {
        self.clock.clear_loop();
    }

    pub fn set_click(&mut self, enabled: bool, gain: f32) {
        self.clock.set_click(enabled, gain);
    }

    /// ----- hear choice ----- (wave 6) Bound the click to `[0, until)` —
    /// `None` (JS `null`) restores the unrestricted playback metronome.
    /// `until` is an absolute sample position (the record flow passes the
    /// capture downbeat so the count-in click stops exactly there).
    pub fn set_click_window(&mut self, until: Option<u64>) {
        self.clock.set_click_window(until);
    }

    pub fn play_from(&mut self, start_sample: u64) {
        self.clock.play(start_sample);
    }

    pub fn pause(&mut self) {
        self.clock.stop();
    }

    pub fn is_playing(&self) -> bool {
        self.clock.is_playing()
    }

    pub fn position(&self) -> u64 {
        self.clock.position()
    }

    // ----- rendering -----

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
        self.graph
            .render_block(out, &TrackInputs { tracks: &views });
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
        self.graph
            .render_block(out, &TrackInputs { tracks: &views });
    }

    /// Render one transport block at the current clock position: slices each
    /// track's timeline PCM (honouring a loop wrap mid-block), mixes through
    /// the graph, adds metronome clicks, then advances the clock. When the
    /// transport is stopped, track inputs are silence but the graph still
    /// renders (deterministically) so FX tails decay as in realtime.
    pub fn render_play_block(&mut self, out: &mut [f32]) {
        let n = self.graph.block_size();
        let playing = self.clock.is_playing();
        let pos = self.clock.position();
        let region = self.clock.loop_region();

        // Per-track block inputs. A block may straddle the loop point, so each
        // track's slice is filled in up to two segments (tail before the loop
        // end, head after wrapping to the loop start).
        let mut track_bufs: Vec<Vec<f32>> =
            (0..self.params.len()).map(|_| vec![0.0f32; n]).collect();
        if playing {
            let mut remaining = n as u64;
            let mut read = pos;
            let mut write = 0usize;
            while remaining > 0 {
                let mut source = read;
                let mut take = remaining;
                if let Some((ls, le)) = region {
                    if source >= le {
                        source = ls + ((source - le) % (le - ls).max(1));
                    }
                    take = take.min(le - source);
                }
                let start = source as usize;
                for (i, buf) in track_bufs.iter_mut().enumerate() {
                    let pcm = &self.pcm[i];
                    for k in 0..take as usize {
                        buf[write + k] = pcm.get(start + k).copied().unwrap_or(0.0);
                    }
                }
                write += take as usize;
                read += take;
                remaining -= take;
            }
        }

        // Mono PCM feeds both channels; gain/pan/FX are applied by the graph.
        let params = self.params.clone();
        let views: Vec<TrackInput> = params
            .iter()
            .enumerate()
            .map(|(i, p)| TrackInput {
                l: &track_bufs[i],
                r: &track_bufs[i],
                gain: p.gain,
                pan: p.pan,
                mute: p.mute,
                solo: p.solo,
                fx: p.fx.clone(),
            })
            .collect();
        self.graph
            .render_block(out, &TrackInputs { tracks: &views });

        if playing {
            let mut clicks = vec![0.0f32; n];
            self.clock.generate_clicks(pos, n, &mut clicks);
            for k in 0..n {
                out[2 * k] += clicks[k];
                out[2 * k + 1] += clicks[k];
            }
            self.clock.advance(n as u64);
        }
    }

    /// Deterministic offline mixdown of the whole project: a fresh graph clone
    /// renders from sample 0 with the same code path as realtime playback
    /// (`render_play_block`), so the export is bit-identical to what a render
    /// of the same state produces. Returns interleaved stereo f32.
    pub fn mixdown_timeline(&self) -> Vec<f32> {
        let n = self.graph.block_size();
        let sr = self.graph.sample_rate();
        let len = self.project_len.max(1) as usize;
        let num_blocks = len.div_ceil(n);
        let mut clone = self.clone();
        clone.graph.reset();
        clone.clock = Clock::new(sr as f64, self.clock.tempo());
        clone.clock.play(0);
        clone
            .clock
            .set_click(self.clock.click_enabled(), self.clock.click_gain());
        // ----- hear choice ----- the window is click STATE too — a clone that
        // forgets it would click past the boundary.
        clone.clock.set_click_window(self.clock.click_until());
        if let Some((ls, le)) = self.clock.loop_region() {
            clone.clock.set_loop(ls, le);
        }
        let cs = n * 2;
        let mut out = vec![0.0f32; num_blocks * cs];
        for slot in out.chunks_mut(cs) {
            clone.render_play_block(slot);
        }
        out
    }

    /// Render the offline mixdown and encode WAV bytes (bits: 16, 24 or 32f).
    pub fn export_wav(&self, bits: u32) -> Vec<u8> {
        let sr = self.graph.sample_rate() as u32;
        let mix = self.mixdown_timeline();
        let wav_bits = match bits {
            24 => WavBits::I24,
            32 => WavBits::F32,
            _ => WavBits::I16,
        };
        write_wav(&mix, sr, 2, wav_bits)
    }

    /// Like `export_wav`, but with a REAL sample-rate conversion to
    /// `target_rate` (windowed-sinc, alias-safe) when it differs from the
    /// graph rate. The WAV header carries the target rate and the frame
    /// count is exactly `round(project_frames * target / graph)`.
    /// `target_rate == 0` means "keep the graph rate".
    pub fn export_wav_resampled(&self, bits: u32, target_rate: u32) -> Vec<u8> {
        let sr = self.graph.sample_rate() as u32;
        let mix = self.mixdown_timeline();
        let wav_bits = match bits {
            24 => WavBits::I24,
            32 => WavBits::F32,
            _ => WavBits::I16,
        };
        if target_rate == 0 || target_rate == sr {
            return write_wav(&mix, sr, 2, wav_bits);
        }
        let converted = crate::dsp::resampler::resample_interleaved(&mix, 2, sr, target_rate);
        write_wav(&converted, target_rate, 2, wav_bits)
    }

    pub fn reset(&mut self) {
        self.graph.reset();
    }
}
