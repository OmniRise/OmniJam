//! Per-voice synthesis: exponential ADSR, state-variable lowpass, the 2-
//! oscillator + glide + pitch-bend signal chain, and the drum one-shot
//! passthrough. Plus the pool bookkeeping helper (steal order).
//!
//! LAW: every stage advances per sample with plain float ops — no per-block
//! smoothing, no allocation — so the render is bit-identical no matter how
//! the transport partitions samples into blocks.

use super::instruments::{DrumVoice, Patch, PatchMode};
use super::wavetable::read_sample;

/// ADSR stage. `Panic` is the fast transport-sweep release (~8 ms).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EnvStage {
    Idle,
    Attack,
    Decay,
    Sustain,
    Release,
    Panic,
}

/// Envelope tuning constants (documented curve laws):
/// - attack: exponential approach to 1.0 — starts at max slope, eases off
///   (`1 - e^(-t/attack_s)` shape, 63 % at attack_s).
/// - decay: exponential approach to the sustain level, ~98 % settled at
///   decay_s.
/// - release: multiplicative exponential decay to -60 dB at release_s.
/// - panic: multiplicative decay to -60 dB in ~8 ms.
const ATTACK_K: f32 = 1.0;
const DECAY_K: f32 = 4.0;
const RELEASE_K: f32 = 6.9078;
const PANIC_S: f32 = 0.008;
const IDLE_EPS: f32 = 1e-3;
/// Hard clamp on envelope times (seconds) — keeps coefficients finite for
/// hostile UI values.
const MAX_STAGE_S: f32 = 12.0;

/// Exponential ADSR. `tick()` advances one sample and returns the level.
#[derive(Clone)]
pub struct Adsr {
    stage: EnvStage,
    value: f32,
    /// Samples spent in the current stage (attack/decay time gates).
    elapsed: u32,
    attack_s: f32,
    decay_s: f32,
    sustain: f32,
    release_s: f32,
}

impl Adsr {
    pub fn new() -> Self {
        Self {
            stage: EnvStage::Idle,
            value: 0.0,
            elapsed: 0,
            attack_s: 0.01,
            decay_s: 0.1,
            sustain: 0.8,
            release_s: 0.2,
        }
    }

    /// Re-time the envelope from a patch (clamped into sane domains).
    pub fn set_times(&mut self, a: f32, d: f32, s: f32, r: f32) {
        self.attack_s = a.clamp(0.0, MAX_STAGE_S);
        self.decay_s = d.clamp(0.001, MAX_STAGE_S);
        self.sustain = s.clamp(0.0, 1.0);
        self.release_s = r.clamp(0.005, MAX_STAGE_S);
    }

    pub fn stage(&self) -> EnvStage {
        self.stage
    }

    pub fn value(&self) -> f32 {
        self.value
    }

    pub fn is_idle(&self) -> bool {
        self.stage == EnvStage::Idle
    }

    /// Begin the attack stage (a re-trigger from idle starts from 0).
    pub fn note_on(&mut self) {
        self.stage = EnvStage::Attack;
        self.elapsed = 0;
        self.value = 0.0;
    }

    /// Park at a constant 1.0 (drum passthrough: the drum's own envelopes
    /// carry the shape; a panic release still sweeps this to zero).
    pub fn arm_passthrough(&mut self) {
        self.stage = EnvStage::Sustain;
        self.elapsed = 0;
        self.value = 1.0;
    }

    /// Enter release. `panic_release` forces the fast sweep.
    pub fn release(&mut self, panic_release: bool) {
        if self.stage == EnvStage::Idle {
            return;
        }
        self.stage = if panic_release { EnvStage::Panic } else { EnvStage::Release };
        self.elapsed = 0;
    }

    /// Advance one sample; returns the envelope level.
    #[inline]
    pub fn tick(&mut self, sample_rate: f32) -> f32 {
        match self.stage {
            EnvStage::Idle => 0.0,
            EnvStage::Attack => {
                // Exponential approach: v += (1 - v) * coef, 63 % at attack_s.
                let coef = 1.0 - (-ATTACK_K / (self.attack_s.max(1e-5) * sample_rate)).exp();
                self.value += (1.0 - self.value) * coef;
                self.elapsed += 1;
                if self.elapsed as f32 >= self.attack_s * sample_rate {
                    self.stage = EnvStage::Decay;
                    self.elapsed = 0;
                }
                self.value
            }
            EnvStage::Decay => {
                // Exponential approach to sustain: ~98 % settled at decay_s.
                let coef = 1.0 - (-DECAY_K / (self.decay_s * sample_rate)).exp();
                self.value += (self.sustain - self.value) * coef;
                self.elapsed += 1;
                if self.elapsed as f32 >= self.decay_s * sample_rate {
                    self.stage = EnvStage::Sustain;
                    self.elapsed = 0;
                }
                self.value
            }
            EnvStage::Sustain => self.sustain,
            EnvStage::Release | EnvStage::Panic => {
                // Multiplicative decay to -60 dB at the stage time.
                let secs = if self.stage == EnvStage::Panic { PANIC_S } else { self.release_s };
                let coef = (-RELEASE_K / (secs * sample_rate)).exp();
                self.value *= coef;
                if self.value < IDLE_EPS {
                    self.stage = EnvStage::Idle;
                    self.value = 0.0;
                }
                self.value
            }
        }
    }
}

impl Default for Adsr {
    fn default() -> Self {
        Self::new()
    }
}

/// State-variable lowpass (Andy Simper's TPT form): stable across the
/// audio range, resonance as Q. Coefficients recompute only when the target
/// cutoff or resonance changes beyond an epsilon — sweeps stay per-sample.
#[derive(Clone)]
pub struct SvFilter {
    g: f32,
    k: f32,
    a1: f32,
    a2: f32,
    a3: f32,
    ic1: f32,
    ic2: f32,
    last_fc: f32,
    last_q: f32,
}

/// Resonance 0..1 maps to SVF Q in [0.5, 16] (0 = no peaking).
fn resonance_to_q(resonance: f32) -> f32 {
    0.5 + resonance.clamp(0.0, 1.0) * 15.5
}

impl SvFilter {
    pub fn new() -> Self {
        Self {
            g: 0.0,
            k: 1.0,
            a1: 0.0,
            a2: 0.0,
            a3: 0.0,
            ic1: 0.0,
            ic2: 0.0,
            last_fc: -1.0,
            last_q: -1.0,
        }
    }

    /// Point coefficients at `fc`/`q` (called when the target moves; the
    /// cutoff is clamped safely inside Nyquist). Non-finite inputs fall
    /// back to sane defaults — hostile values never poison the state.
    pub fn set(&mut self, fc: f32, q: f32, sample_rate: f32) {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 { sample_rate } else { 48_000.0 };
        let fc = if fc.is_finite() { fc.clamp(20.0, sr * 0.45) } else { 1_000.0 };
        let q = if q.is_finite() { q } else { 0.0 };
        if (fc - self.last_fc).abs() < 0.5 && (q - self.last_q).abs() < 1e-4 {
            return;
        }
        self.last_fc = fc;
        self.last_q = q;
        self.g = (std::f32::consts::PI * fc / sr).tan();
        self.k = 1.0 / resonance_to_q(q);
        let gk = self.g + self.k;
        self.a1 = 1.0 / (1.0 + self.g * gk);
        self.a2 = self.g * self.a1;
        self.a3 = self.g * self.a2;
    }

    /// Reset state (voice reuse).
    pub fn reset(&mut self) {
        self.ic1 = 0.0;
        self.ic2 = 0.0;
    }

    /// Process one input sample, return the lowpass output.
    #[inline]
    pub fn low(&mut self, input: f32) -> f32 {
        let v3 = input - self.ic2;
        let v1 = self.a1 * self.ic1 + self.a2 * v3;
        let v2 = self.ic2 + self.a2 * self.ic1 + self.a3 * v3;
        self.ic1 = 2.0 * v1 - self.ic1;
        self.ic2 = 2.0 * v2 - self.ic2;
        // Denormal guard: flush tiny integrator states to zero.
        if self.ic1.abs() < 1e-15 {
            self.ic1 = 0.0;
        }
        if self.ic2.abs() < 1e-15 {
            self.ic2 = 0.0;
        }
        v2
    }
}

impl Default for SvFilter {
    fn default() -> Self {
        Self::new()
    }
}

/// Lifecycle of a pool voice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VoiceState {
    /// Free.
    Idle,
    /// Note is held (or sustaining under the pedal).
    Playing,
    /// Note released (or drum decaying), envelope tail draining.
    Released,
}

/// One polyphonic voice: 2 osc -> SVF lowpass -> amp ADSR (or a drum
/// one-shot). All state is plain data; the bus clones with the engine.
#[derive(Clone)]
pub struct Voice {
    pub state: VoiceState,
    pub channel: usize,
    pub note: u8,
    pub velocity: f32,
    /// Absolute sample the note started (steal-order timestamp).
    pub started_at: u64,
    /// Absolute sample the note was released (released-first stealing).
    pub released_at: Option<u64>,
    /// Sustaining under a held CC64: note-off defers until pedal up.
    pub sustaining: bool,
    /// Sample offset inside the CURRENT block where this voice was
    /// triggered (sample-accurate attack). The bus clears it to 0 after
    /// each block.
    pub block_offset: u32,
    /// Oscillator phase accumulators (cycles, f64 for long-note precision).
    phase1: f64,
    phase2: f64,
    /// Pitch: target frequency (Hz) and the gliding current frequency.
    freq_target: f32,
    freq_current: f32,
    /// Remaining glide samples (0 = locked on target).
    glide_left: u32,
    filter: SvFilter,
    env: Adsr,
    /// Active drum one-shot (drum mode replaces the osc chain).
    drum: Option<DrumVoice>,
}

impl Voice {
    pub fn new() -> Self {
        Self {
            state: VoiceState::Idle,
            channel: 0,
            note: 60,
            velocity: 1.0,
            started_at: 0,
            released_at: None,
            sustaining: false,
            block_offset: 0,
            phase1: 0.0,
            phase2: 0.0,
            freq_target: 440.0,
            freq_current: 440.0,
            glide_left: 0,
            filter: SvFilter::new(),
            env: Adsr::new(),
            drum: None,
        }
    }

    pub fn env_stage(&self) -> EnvStage {
        self.env.stage()
    }

    /// The sounding frequency in Hz (diagnostics/tests: glide proof).
    pub fn current_hz(&self) -> f32 {
        self.freq_current
    }

    /// Trigger a (re)start of this voice for a synth patch note.
    #[allow(clippy::too_many_arguments)]
    fn start_synth(
        &mut self,
        patch: &Patch,
        note: u8,
        velocity: f32,
        transpose_semitones: i32,
        bend: f32,
        glide_from_hz: Option<f32>,
        at_sample: u64,
        sample_rate: f32,
    ) {
        let semi = f64::from(note)
            + f64::from(transpose_semitones)
            + f64::from(bend) * f64::from(patch.bend_range_semitones);
        let freq = 440.0_f64 * ((semi - 69.0) / 12.0).exp2();
        let freq = freq.clamp(1.0, sample_rate as f64 * 0.45) as f32;
        self.state = VoiceState::Playing;
        self.note = note;
        self.velocity = velocity;
        self.started_at = at_sample;
        self.released_at = None;
        self.sustaining = false;
        self.drum = None;
        match glide_from_hz.filter(|from| *from > 0.0 && patch.glide_s > 0.0) {
            Some(from) => {
                // Glide: start from the previous pitch, exponential approach.
                self.freq_current = from.max(1.0);
                self.glide_left = ((patch.glide_s.max(1e-4) * sample_rate) as u32).max(1);
            }
            None => {
                self.freq_current = freq;
                self.glide_left = 0;
            }
        }
        self.freq_target = freq;
        self.phase1 = 0.0;
        self.phase2 = 0.0;
        self.filter.reset();
        self.env.set_times(patch.attack_s, patch.decay_s, patch.sustain, patch.release_s);
        self.env.note_on();
    }

    /// Trigger a drum one-shot on this voice (own envelopes; the amp env
    /// passes 1.0 through so a panic sweep can still fade it out).
    fn start_drum(
        &mut self,
        note: u8,
        velocity: f32,
        noise_seed: u32,
        at_sample: u64,
        sample_rate: f32,
    ) {
        // Build the drum FIRST: an unmapped note leaves the voice Idle —
        // never a phantom oscillator tone (the env would sustain forever).
        let Some(drum) = DrumVoice::new(note, noise_seed, sample_rate) else {
            self.state = VoiceState::Idle;
            self.sustaining = false;
            self.env = Adsr::new();
            self.drum = None;
            return;
        };
        self.state = VoiceState::Playing;
        self.note = note;
        // Drums compress the velocity range a little (one-shots clip hard).
        self.velocity = 0.6 + velocity * 0.4;
        self.started_at = at_sample;
        self.released_at = None;
        self.sustaining = false;
        self.glide_left = 0;
        self.freq_current = 0.0;
        self.freq_target = 0.0;
        self.filter.reset();
        self.env = Adsr::new();
        self.env.arm_passthrough();
        self.drum = Some(drum);
    }

    /// Full trigger: picks the synth or drum path from the patch mode.
    #[allow(clippy::too_many_arguments)]
    pub fn trigger(
        &mut self,
        patch: &Patch,
        note: u8,
        velocity: f32,
        transpose_semitones: i32,
        bend: f32,
        glide_from_hz: Option<f32>,
        noise_seed: u32,
        at_sample: u64,
        sample_rate: f32,
    ) {
        match patch.mode {
            PatchMode::Drums => {
                self.start_drum(note, velocity, noise_seed, at_sample, sample_rate)
            }
            PatchMode::Synth => self.start_synth(
                patch,
                note,
                velocity,
                transpose_semitones,
                bend,
                glide_from_hz,
                at_sample,
                sample_rate,
            ),
        }
    }

    /// Release the note (envelope tail). Drums ignore normal note-offs —
    /// they decay on their own — but a panic release sweeps everything.
    pub fn release_note(&mut self, panic_release: bool) {
        if self.state == VoiceState::Idle {
            return;
        }
        if self.drum.is_some() && !panic_release {
            return;
        }
        self.sustaining = false;
        self.state = VoiceState::Released;
        self.env.release(panic_release);
    }

    /// True while the voice occupies pool space (env may still drain).
    pub fn active(&self) -> bool {
        self.state != VoiceState::Idle
    }

    /// Render one stereo sample pair into `out_l`/`out_r` (ADDITIVE — the
    /// bus accumulates voices; `gain_l`/`gain_r` carry the voice's pan law
    /// and channel volume). Returns false when the voice went idle.
    #[inline]
    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &mut self,
        patch: &Patch,
        bend: f32,
        sample_rate: f32,
        gain_l: f32,
        gain_r: f32,
        out_l: &mut f32,
        out_r: &mut f32,
    ) -> bool {
        let mut amp = self.env.tick(sample_rate);
        if let Some(drum) = self.drum.as_mut() {
            // Drum one-shot: own envelopes, per-voice gains still apply. A
            // finished drum frees the voice; a panic-faded amp ends it.
            let Some(v) = drum.render(sample_rate) else {
                self.drum = None;
                self.state = VoiceState::Idle;
                return false;
            };
            if amp < IDLE_EPS {
                self.drum = None;
                self.state = VoiceState::Idle;
                return false;
            }
            let g = patch.volume * self.velocity;
            *out_l += v * g * gain_l;
            *out_r += v * g * gain_r;
            return true;
        }
        if self.env.is_idle() {
            self.state = VoiceState::Idle;
            return false;
        }
        // Glide: exponential approach to the target (~63 % at glide_s).
        if self.glide_left > 0 {
            let coef = 1.0 - (-2.2 / self.glide_left.max(1) as f32).exp();
            self.freq_current += (self.freq_target - self.freq_current) * coef;
            self.glide_left -= 1;
        }
        let freq = self.freq_current as f64;
        let bend_mul =
            ((f64::from(bend) * f64::from(patch.bend_range_semitones)) / 12.0).exp2();
        // Per-oscillator frequency (osc2 detune + shared bend).
        let f1 = (freq * bend_mul).max(1.0);
        let f2 =
            (freq * bend_mul * ((f64::from(patch.osc2_detune_semitones) / 12.0).exp2())).max(1.0);
        self.phase1 = (self.phase1 + f1 / sample_rate as f64).rem_euclid(1.0);
        self.phase2 = (self.phase2 + f2 / sample_rate as f64).rem_euclid(1.0);
        let mix = patch.osc_mix.clamp(0.0, 1.0);
        let o1 = read_sample(patch.osc1, f1, sample_rate as f64, self.phase1);
        let o2 = read_sample(patch.osc2, f2, sample_rate as f64, self.phase2);
        let dry = o1 * (1.0 - mix) + o2 * mix;
        // Filter: keytracked base + ADSR-driven octave lift.
        let keytrack_shift =
            (f64::from(self.note) - 60.0) / 12.0 * f64::from(patch.keytrack.clamp(0.0, 1.0));
        let env_octaves = f64::from(patch.filter_env_octaves) * f64::from(amp);
        let fc = f64::from(patch.cutoff_hz) * (keytrack_shift + env_octaves).exp2();
        self.filter.set(fc as f32, patch.resonance, sample_rate);
        let v = self.filter.low(dry);
        amp *= self.velocity * patch.volume;
        *out_l += v * amp * gain_l;
        *out_r += v * amp * gain_r;
        true
    }
}

impl Default for Voice {
    fn default() -> Self {
        Self::new()
    }
}

/// Pool-steal decision over a borrowed voice slice: pick the first idle
/// voice; otherwise the oldest RELEASED voice; otherwise the oldest playing
/// one. `limit` is the active polyphony cap (indices above it are skipped).
pub fn pick_voice(voices: &[Voice], limit: usize) -> Option<usize> {
    let limit = limit.min(voices.len()).max(1);
    let mut best_released: Option<(usize, u64)> = None;
    let mut best_playing: Option<(usize, u64)> = None;
    for (i, v) in voices.iter().enumerate().take(limit) {
        match v.state {
            VoiceState::Idle => return Some(i),
            VoiceState::Released => {
                let at = v.released_at.unwrap_or(v.started_at);
                if best_released.map(|(_, a)| at < a).unwrap_or(true) {
                    best_released = Some((i, at));
                }
            }
            VoiceState::Playing => {
                if best_playing.map(|(_, a)| v.started_at < a).unwrap_or(true) {
                    best_playing = Some((i, v.started_at));
                }
            }
        }
    }
    best_released.or(best_playing).map(|(i, _)| i)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::synth::instruments::{Patch, PIANO};

    fn piano() -> Patch {
        Patch::preset(PIANO).unwrap()
    }

    #[test]
    fn adsr_shapes_are_exponential_and_staged() {
        let sr = 48_000.0;
        let mut e = Adsr::new();
        e.set_times(0.01, 0.05, 0.5, 0.1);
        e.note_on();
        // Attack: rising, decreasing increments (concave exponential).
        let mut deltas = Vec::new();
        let mut last = 0.0f32;
        for _ in 0..(0.01 * sr) as usize {
            let v = e.tick(sr);
            deltas.push(v - last);
            last = v;
        }
        assert!(deltas[0] > deltas[deltas.len() / 2], "attack is concave");
        assert!((0.55..=0.72).contains(&last), "63 %-ish at attack end, got {last}");
        // Decay settles toward the sustain level.
        for _ in 0..(0.05 * sr) as usize {
            let v = e.tick(sr);
            assert!(v >= 0.45, "decay settles toward sustain, got {v}");
        }
        assert_eq!(e.stage(), EnvStage::Sustain);
        assert!((e.value() - 0.5).abs() < 0.1);
        // Release decays to -60 dB within the release time.
        e.release(false);
        let mut tail_min = 1.0f32;
        for _ in 0..(0.1 * sr) as usize {
            tail_min = e.tick(sr);
        }
        assert!(tail_min < 2e-3, "-60 dB by release end, got {tail_min}");
    }

    #[test]
    fn panic_release_is_fast() {
        let sr = 48_000.0;
        let mut e = Adsr::new();
        e.set_times(0.001, 0.05, 1.0, 2.0);
        e.note_on();
        for _ in 0..48 {
            e.tick(sr);
        }
        e.release(true);
        let mut after = 0.0f32;
        for _ in 0..(0.008 * sr) as usize {
            after = e.tick(sr);
        }
        assert!(after < 2e-3, "panic reaches -60 dB in ~8 ms, got {after}");
    }

    #[test]
    fn hostile_env_times_are_clamped_and_finite() {
        let sr = 48_000.0;
        let mut e = Adsr::new();
        e.set_times(-5.0, 0.0, 7.0, f32::NAN);
        e.note_on();
        for _ in 0..1000 {
            let v = e.tick(sr);
            assert!(v.is_finite());
        }
    }

    #[test]
    fn filter_lowpasses_a_saw() {
        let sr = 48_000.0;
        let rms_at = |fc: f32| -> f64 {
            let mut f = SvFilter::new();
            f.set(fc, 0.3, sr);
            let mut energy = 0.0f64;
            let mut phase = 0.0f64;
            for _ in 0..4800 {
                phase = (phase + 1000.0 / sr as f64).rem_euclid(1.0);
                let saw = 2.0 * phase as f32 - 1.0;
                let out = f.low(saw);
                energy += (out * out) as f64;
            }
            (energy / 4800.0).sqrt()
        };
        let dark = rms_at(200.0);
        let open = rms_at(16_000.0);
        assert!(dark < 0.35, "1 kHz attenuated by a 200 Hz lowpass, rms {dark}");
        assert!(open > dark * 3.0, "open filter passes far more (rms {open} vs {dark})");
    }

    #[test]
    fn filter_cutoffs_clamp_safely() {
        let sr = 48_000.0;
        let mut f = SvFilter::new();
        for fc in [0.0f32, 1e9, f32::NAN] {
            f.set(fc, 2.0, sr);
            assert!(f.low(0.5).is_finite());
        }
    }

    /// Rough output frequency (zero crossings/2 per second) of a held note.
    fn hz_of(patch: &Patch, note: u8, transpose: i32, bend: f32, sr: f32) -> f64 {
        let mut v = Voice::new();
        v.trigger(patch, note, 1.0, transpose, bend, None, 1, 0, sr);
        let mut crossings = 0usize;
        let mut last = 0.0f32;
        let n = (0.5 * sr) as usize;
        for _ in 0..n {
            let mut l = 0.0f32;
            let mut r = 0.0f32;
            v.render(patch, 0.0, sr, 1.0, 1.0, &mut l, &mut r);
            if last < 0.0 && l >= 0.0 {
                crossings += 1;
            }
            last = l;
        }
        (crossings as f64) * 2.0 / 0.5
    }

    #[test]
    fn voice_transpose_and_bend_shift_frequency() {
        let sr = 48_000.0;
        let patch = piano();
        let base = hz_of(&patch, 69, 0, 0.0, sr);
        let up = hz_of(&patch, 69, 12, 0.0, sr);
        assert!((up / base - 2.0).abs() < 0.15, "+12 semis doubles frequency ({up}/{base})");
        // Full bend up at range 2 = +2 semitones = 2^(2/12) ≈ 1.1225×.
        let bent = hz_of(&patch, 69, 0, 1.0, sr);
        let want = 2.0f64.powf(2.0 / 12.0);
        assert!(
            (bent / base - want).abs() < 0.05,
            "full bend is +2 semis: want ratio {want}, got {bent}/{base}"
        );
    }

    #[test]
    fn glide_slews_from_the_previous_pitch_to_the_target() {
        let sr = 48_000.0;
        let mut patch = piano();
        patch.glide_s = 0.08;
        let mut v = Voice::new();
        v.trigger(&patch, 57, 1.0, 0, 0.0, None, 1, 0, sr);
        // Legato retrigger glides from A3 (220) toward A4 (440).
        v.trigger(&patch, 69, 1.0, 0, 0.0, Some(220.0), 1, 48_000, sr);
        assert!(v.current_hz() < 300.0, "glide starts at the previous pitch");
        for _ in 0..(0.2 * sr) as usize {
            let mut l = 0.0f32;
            let mut r = 0.0f32;
            v.render(&patch, 0.0, sr, 1.0, 1.0, &mut l, &mut r);
        }
        assert_eq!(v.glide_left, 0, "glide window elapsed");
        assert!((v.current_hz() - 440.0).abs() < 1.0, "glide lands on target");
    }

    #[test]
    fn drum_voice_plays_and_ignores_note_off_but_not_panic() {
        let sr = 48_000.0;
        let patch = Patch::preset(crate::synth::instruments::DRUM_KIT).unwrap();
        let mut v = Voice::new();
        v.trigger(&patch, 36, 1.0, 0, 0.0, None, 1, 0, sr);
        let mut peak = 0.0f32;
        for _ in 0..(0.1 * sr) as usize {
            let mut l = 0.0f32;
            let mut r = 0.0f32;
            assert!(v.render(&patch, 0.0, sr, 1.0, 1.0, &mut l, &mut r), "kick still sounding");
            peak = peak.max(l.abs());
        }
        assert!(peak > 0.05, "kick is audible, peak {peak}");
        v.release_note(false); // drums ignore this
        assert!(v.render(&patch, 0.0, sr, 1.0, 1.0, &mut 0.0f32, &mut 0.0f32));
        v.release_note(true); // panic sweeps the drum
        let mut fades_out = false;
        for _ in 0..(0.05 * sr) as usize {
            let mut l = 0.0f32;
            let mut r = 0.0f32;
            if !v.render(&patch, 0.0, sr, 1.0, 1.0, &mut l, &mut r) {
                fades_out = true;
                break;
            }
        }
        assert!(fades_out, "panic release terminates the drum voice");
    }

    #[test]
    fn steal_order_prefers_idle_then_oldest_released_then_oldest_playing() {
        let mk = |state: VoiceState, started: u64, released: Option<u64>| Voice {
            state,
            started_at: started,
            released_at: released,
            ..Voice::new()
        };
        // All playing: oldest started wins.
        let pool = vec![mk(VoiceState::Playing, 100, None), mk(VoiceState::Playing, 50, None)];
        assert_eq!(pick_voice(&pool, 2), Some(1));
        // A released voice beats any playing one (oldest released first).
        let pool = vec![
            mk(VoiceState::Playing, 10, None),
            mk(VoiceState::Released, 90, Some(95)),
            mk(VoiceState::Released, 20, Some(40)),
        ];
        assert_eq!(pick_voice(&pool, 3), Some(2), "oldest released wins");
        // Idle always wins immediately (first idle in the capped range).
        let pool = vec![mk(VoiceState::Playing, 1, None), mk(VoiceState::Idle, 0, None)];
        assert_eq!(pick_voice(&pool, 2), Some(1));
        // The cap skips voices beyond the limit.
        let pool = vec![mk(VoiceState::Playing, 5, None), mk(VoiceState::Idle, 0, None)];
        assert_eq!(pick_voice(&pool, 1), Some(0), "voice 1 is beyond the cap");
    }
}
