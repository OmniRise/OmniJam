//! wasm-bindgen API surface for the OmniJam engine (target: wasm32-unknown-unknown).
//!
//! P1 surface: construct a graph, set per-track parameters, render blocks.
//! P2/P3 surface: timeline playback (per-track timeline PCM + loop region +
//! metronome clicks, sample-accurate via `Clock`) and a deterministic offline
//! mixdown exported straight to WAV bytes — the engine renders offline itself.

use crate::clock::Clock;
use crate::graph::mix_graph::{FxParams, MixGraph, TrackInput, TrackInputs};
use crate::io::wav::{write_wav, WavBits};
use crate::synth::bus::{midi_events_from_flat, SynthBus, PATCH_ID_COUNT};
use crate::synth::instruments;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Clone)]
pub struct Engine {
    graph: MixGraph,
    params: Vec<TrackParams>,
    /// Per-track mono PCM laid out on the project timeline (index = sample).
    pcm: Vec<Vec<f32>>,
    clock: Clock,
    /// ----- synth ----- The instrument bus: voices + per-track channels +
    /// MIDI timelines. Renders into per-track stereo scratch that the mix
    /// graph reads as `TrackInput` L/R for MIDI tracks (same gain/pan/FX/
    /// mute/solo chain as audio clips).
    synth: SynthBus,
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
        let block = block_size.max(1);
        let sr = sample_rate.max(1.0);
        Engine {
            graph: MixGraph::new(sr, n, block),
            params: (0..n).map(|_| TrackParams::default()).collect(),
            pcm: (0..n).map(|_| Vec::new()).collect(),
            clock: Clock::new(sr as f64, 120.0),
            // ----- synth -----
            synth: SynthBus::new(sr, n, block),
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

        // ----- synth ----- Render MIDI voices into the per-track stereo
        // scratch BEFORE the graph mixes. Transport continuity (sweeps,
        // cursor seeks, loop-wrap segment math) mirrors the clock exactly
        // inside the bus; `playing`/`pos`/`region` are the copies taken at
        // the top of this function.
        self.synth.render_into(playing, pos, n, region);

        // Mono PCM feeds both channels; gain/pan/FX are applied by the
        // graph. MIDI tracks read the synth's stereo scratch instead.
        let params = self.params.clone();
        let views: Vec<TrackInput> = params
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let (l, r): (&[f32], &[f32]) = if self.synth.has_track(i) {
                    (self.synth.bus_l(i), self.synth.bus_r(i))
                } else {
                    (&track_bufs[i], &track_bufs[i])
                };
                TrackInput {
                    l,
                    r,
                    gain: p.gain,
                    pan: p.pan,
                    mute: p.mute,
                    solo: p.solo,
                    fx: p.fx.clone(),
                }
            })
            .collect();
        // ----- fx ----- Sum the synth's shared reverb return into the
        // master PRE-limiter (unity gain). `None` while the bus is disabled
        // keeps the legacy dry path bit-identical. This is the ONE render
        // path, so realtime AND the offline export mixdown both get the
        // room with zero extra wiring.
        let aux = if self.synth.synth_enabled() {
            Some((self.synth.wet_l(), self.synth.wet_r()))
        } else {
            None
        };
        self.graph
            .render_block_with_aux(out, &TrackInputs { tracks: &views }, aux);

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
        // ----- synth ----- The export clone must start from the SAME
        // synth state the realtime path starts from after `Engine::reset`
        // (swept voices, cursors at 0) — that keeps the export
        // bit-identical to a native render of the same project state.
        clone.synth.reset_for_render();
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
        // ----- synth ----- A reset is a fresh render: sweep voices, zero
        // the scheduler cursors. Patches and channel state persist (project
        // state, not transport state).
        self.synth.reset_for_render();
    }

    // ----- synth api -----

    /// Kill switch for the whole synth bus (default ON). When off, MIDI
    /// tracks render silence and auditions are dropped; audio clips and the
    /// graph are untouched. Enabling re-arms the scheduler at the current
    /// transport position (no stale events fire).
    pub fn set_synth_enabled(&mut self, on: bool) {
        self.synth.set_synth_enabled(on);
    }

    /// Whether the synth bus is enabled (default true).
    pub fn synth_enabled(&self) -> bool {
        self.synth.synth_enabled()
    }

    /// Select a track's instrument patch (0=Grand Piano, 1=Electric Piano,
    /// 2=Strings, 3=Bass, 4=Drum Kit). Unknown ids are ignored.
    pub fn set_instrument(&mut self, track: usize, patch_id: u32) {
        self.synth.set_instrument(track, patch_id);
    }

    /// The starter patch count (UI picker bounds).
    pub fn instrument_count(&self) -> u32 {
        PATCH_ID_COUNT as u32
    }

    /// The starter patch names, flattened NUL-separated (UI picker labels).
    pub fn instrument_names(&self) -> String {
        instruments::PATCH_NAMES.join("\u{0}")
    }

    /// Live filter knobs for the track's patch (Hz + 0..1 resonance).
    pub fn set_instrument_filter(&mut self, track: usize, cutoff_hz: f32, resonance: f32) {
        self.synth.set_instrument_filter(track, cutoff_hz, resonance);
    }

    /// Live ADSR knobs for the track's patch (seconds; sustain 0..1).
    pub fn set_instrument_adsr(&mut self, track: usize, a: f32, d: f32, s: f32, r: f32) {
        self.synth.set_instrument_adsr(track, a, d, s, r);
    }

    /// Semitone transpose for the track (-48..48; ignored on the Drum Kit).
    pub fn set_instrument_transpose(&mut self, track: usize, semitones: i32) {
        self.synth.set_instrument_transpose(track, semitones);
    }

    /// Glide/portamento seconds for the track's patch (0 = off).
    pub fn set_instrument_glide(&mut self, track: usize, glide_s: f32) {
        self.synth.set_instrument_glide(track, glide_s);
    }

    /// Pitch-bend range in semitones for the track's patch.
    pub fn set_instrument_bend_range(&mut self, track: usize, semitones: f32) {
        self.synth.set_instrument_bend_range(track, semitones);
    }

    /// Patch output level (0..1).
    pub fn set_instrument_volume(&mut self, track: usize, volume: f32) {
        self.synth.set_instrument_volume(track, volume);
    }

    /// ----- fx ----- Per-track reverb send into the ONE shared room
    /// (0.0 dry .. 1.0 fully sent; clamped engine-side). A patch pick arms
    /// a per-patch default; this is the explicit override (params-popover
    /// knob surface, v0.4 candidate).
    pub fn set_track_fx_send(&mut self, track: usize, amt: f32) {
        self.synth.set_track_fx_send(track, amt);
    }

    /// Live pitch bend in [-1, 1] for the track (hardware/live input; M1
    /// clips carry no bend events).
    pub fn set_track_bend(&mut self, track: usize, bend: f32) {
        self.synth.set_track_bend(track, bend);
    }

    /// Polyphony limit (1..64, default 32; the pool is preallocated at 64).
    pub fn set_synth_max_voices(&mut self, n: usize) {
        self.synth.set_synth_max_voices(n);
    }

    /// Active voice count (diagnostics).
    pub fn synth_active_voices(&self) -> u32 {
        self.synth.active_voices() as u32
    }

    /// Replace a track's scheduled MIDI timeline: `clear_track_midi` first,
    /// then ONE call per clip. Events are flat parallel arrays of M1-model
    /// channel events in PPQ ticks relative to the clip start (kinds:
    /// 0=NoteOn 1=NoteOff 2=Cc 3=Program; length mismatches truncate
    /// honestly). Ticks convert to absolute samples HERE under `tempo_bpm`
    /// — re-push after a tempo change (the timeline is sample-based, like
    /// the PCM one).
    #[allow(clippy::too_many_arguments)]
    pub fn add_track_midi_clip(
        &mut self,
        track: usize,
        start_sample: u64,
        len_ticks: u32,
        tempo_bpm: f64,
        ticks: &[u32],
        kinds: &[u8],
        channels: &[u8],
        byte1: &[u8],
        byte2: &[u8],
    ) {
        let events = midi_events_from_flat(ticks, kinds, channels, byte1, byte2);
        self.synth.add_track_midi_clip(track, start_sample, len_ticks, tempo_bpm, &events);
    }

    /// Drop a track's scheduled MIDI timeline.
    pub fn clear_track_midi(&mut self, track: usize) {
        self.synth.clear_track_midi(track);
    }

    /// Audition one note on a track NOW (fires at the next rendered block,
    /// auto-releases after `dur_samples`, works while parked or playing).
    /// Returns false when the request was refused (bad track/note, zero
    /// duration, or the audition queue is full) — never hangs.
    pub fn note_audition(
        &mut self,
        track: usize,
        midi_note: u32,
        velocity: u32,
        dur_samples: u64,
    ) -> bool {
        self.synth.note_audition(track, midi_note, velocity, dur_samples)
    }
}
