//! Starter instruments (v0.3-M3): four subtractive patches over the voice
//! architecture plus a one-shot synthesized drum kit on the GM percussion
//! map.
//!
//! PATCHES ARE DOCUMENTED STARTING POINTS, tuned by reason against reference
//! envelope shapes (fast percussive attack for keys, slow swell for strings,
//! sub-weighted thump for bass). HONEST LIMITS:
//! - Grand Piano: subtractive approximation. No multi-velocity layers, no
//!   hammer noise, no soundboard/sympathetic resonance, no detuned unison
//!   stretch per key. Reads as a clean "digital piano-ish" pluck.
//! - Electric Piano: a sine + octave sine approximation of a tine EP. No
//!   tine bark, no key thump, no tremolo (no LFO in M3).
//! - Strings: two detuned saws with a slow attack. No bow noise, no
//!   section width beyond the fixed detune.
//! - Bass: square + sub saw. Punchy and present; no pick/slide character.
//! - Drum Kit: one-shot synthesized drums (kick = sine pitch sweep, snare =
//!   filtered noise + tone, hats/clap/crash/ride = metallic + noise
//!   generators, toms = pitched sweeps), mapped on the GM percussion notes
//!   (35..=81). The core kit rows the piano-roll drum view draws
//!   (C1..A2 region) are these GM pitches: 36 kick, 38 snare, 39 clap,
//!   41/43/45 floor toms, 42/44/46 closed/pedal/open hats, 47/48/50 mid
//!   toms, 49/57 crashes, 51/59 rides. Notes outside 35..=81 render silence
//!   on the Drum Kit; unmapped in-range notes fall back to the nearest
//!   family (tom by register, snare for 37/40).

use super::wavetable::Wave;

/// Patch ids exposed to the UI (stable order = the picker order).
pub const PIANO: u32 = 0;
pub const E_PIANO: u32 = 1;
pub const STRINGS: u32 = 2;
pub const BASS: u32 = 3;
pub const DRUM_KIT: u32 = 4;
/// Number of starter patches.
pub const PATCH_COUNT: usize = 5;

/// Display names, indexed by patch id (the UI renders these verbatim).
pub const PATCH_NAMES: [&str; PATCH_COUNT] =
    ["Grand Piano", "Electric Piano", "Strings", "Bass", "Drum Kit"];

/// Playback mode of a patch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PatchMode {
    /// Standard subtractive voice (2 osc + filter + ADSR).
    Synth,
    /// One-shot drum synthesis keyed by GM note (pitch = drum choice).
    Drums,
}

/// One instrument patch: the full parameter set a voice needs. Plain data —
/// clones freely with the engine (per-track channels own a copy, and UI
/// param setters mutate the channel's copy live).
#[derive(Clone, Debug, PartialEq)]
pub struct Patch {
    pub mode: PatchMode,
    pub osc1: Wave,
    pub osc2: Wave,
    /// Osc 2 detune in semitones relative to the note (e.g. +0.07 ≈ 7 cents,
    /// -12 = one octave down).
    pub osc2_detune_semitones: f32,
    /// Osc pair mix: 0.0 = osc1 only, 1.0 = osc2 only (equal-sum crossfade).
    pub osc_mix: f32,
    /// Lowpass cutoff in Hz (before keytrack and filter envelope).
    pub cutoff_hz: f32,
    /// Resonance 0..1 (maps to SVF Q ≈ 0.5..16).
    pub resonance: f32,
    /// Keytrack 0..1: how much the note pitch shifts the cutoff in octaves.
    pub keytrack: f32,
    /// Filter envelope depth in octaves above the base cutoff, driven by the
    /// amp ADSR (a pluck brightens on attack, darkens as it decays).
    pub filter_env_octaves: f32,
    /// ADSR in seconds / 0..1 sustain ratio (see `voice::Adsr` for the
    /// exponential curve laws).
    pub attack_s: f32,
    pub decay_s: f32,
    pub sustain: f32,
    pub release_s: f32,
    /// Glide/portamento seconds (0 = off). Legato retrigger slides from the
    /// channel's previous note.
    pub glide_s: f32,
    /// Pitch-bend range in semitones (full ±bend deflection).
    pub bend_range_semitones: f32,
    /// Patch output level (0..4, applied before the bus).
    pub volume: f32,
    /// Patch pan offset in [-1, 1] (added to per-channel/per-note pan).
    pub pan: f32,
}

impl Patch {
    /// The starter patch for `id`, or `None` for an unknown id.
    pub fn preset(id: u32) -> Option<Patch> {
        match id {
            PIANO => Some(Patch {
                mode: PatchMode::Synth,
                osc1: Wave::Saw,
                osc2: Wave::Sine,
                osc2_detune_semitones: -12.0,
                osc_mix: 0.35,
                cutoff_hz: 3_500.0,
                resonance: 0.15,
                keytrack: 0.9,
                filter_env_octaves: 3.0,
                attack_s: 0.002,
                decay_s: 1.6,
                sustain: 0.18,
                release_s: 0.35,
                glide_s: 0.0,
                bend_range_semitones: 2.0,
                volume: 0.8,
                pan: 0.0,
            }),
            E_PIANO => Some(Patch {
                mode: PatchMode::Synth,
                osc1: Wave::Sine,
                osc2: Wave::Sine,
                osc2_detune_semitones: 12.0,
                osc_mix: 0.25,
                cutoff_hz: 4_500.0,
                resonance: 0.1,
                keytrack: 0.5,
                filter_env_octaves: 1.5,
                attack_s: 0.003,
                decay_s: 2.2,
                sustain: 0.25,
                release_s: 0.5,
                glide_s: 0.0,
                bend_range_semitones: 2.0,
                volume: 0.85,
                pan: 0.0,
            }),
            STRINGS => Some(Patch {
                mode: PatchMode::Synth,
                osc1: Wave::Saw,
                osc2: Wave::Saw,
                osc2_detune_semitones: 0.08,
                osc_mix: 0.5,
                cutoff_hz: 2_600.0,
                resonance: 0.2,
                keytrack: 0.3,
                filter_env_octaves: 0.8,
                attack_s: 0.35,
                decay_s: 0.6,
                sustain: 0.85,
                release_s: 0.6,
                glide_s: 0.0,
                bend_range_semitones: 2.0,
                volume: 0.7,
                pan: 0.0,
            }),
            BASS => Some(Patch {
                mode: PatchMode::Synth,
                osc1: Wave::Square,
                osc2: Wave::Saw,
                osc2_detune_semitones: -12.0,
                osc_mix: 0.4,
                cutoff_hz: 900.0,
                resonance: 0.25,
                keytrack: 0.4,
                filter_env_octaves: 1.2,
                attack_s: 0.004,
                decay_s: 0.5,
                sustain: 0.6,
                release_s: 0.18,
                glide_s: 0.0,
                bend_range_semitones: 2.0,
                volume: 0.9,
                pan: 0.0,
            }),
            DRUM_KIT => Some(Patch {
                mode: PatchMode::Drums,
                osc1: Wave::Sine,
                osc2: Wave::Sine,
                osc2_detune_semitones: 0.0,
                osc_mix: 0.0,
                cutoff_hz: 12_000.0,
                resonance: 0.0,
                keytrack: 0.0,
                filter_env_octaves: 0.0,
                attack_s: 0.001,
                decay_s: 0.5,
                sustain: 0.0,
                release_s: 0.1,
                glide_s: 0.0,
                bend_range_semitones: 2.0,
                volume: 0.95,
                pan: 0.0,
            }),
            _ => None,
        }
    }
}

// ----- drum synthesis -----

/// The synthesized drum a GM note maps to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrumKind {
    Kick,
    Snare,
    Clap,
    ClosedHat,
    PedalHat,
    OpenHat,
    TomLow,
    TomMid,
    TomHigh,
    Crash,
    Ride,
}

/// Map a GM percussion note to its drum (None = silence: outside the kit
/// range or an unmapped in-range note with no family fallback).
pub fn drum_for_note(note: u8) -> Option<DrumKind> {
    match note {
        33..=36 => Some(DrumKind::Kick),
        37 | 40 => Some(DrumKind::Snare),
        38 => Some(DrumKind::Snare),
        39 => Some(DrumKind::Clap),
        41 | 43 => Some(DrumKind::TomLow),
        42 => Some(DrumKind::ClosedHat),
        44 => Some(DrumKind::PedalHat),
        45 => Some(DrumKind::TomMid),
        46 => Some(DrumKind::OpenHat),
        47 | 48 | 50 => Some(DrumKind::TomHigh),
        49 | 57 => Some(DrumKind::Crash),
        51 | 59 => Some(DrumKind::Ride),
        // In-range but unmapped: nearest family by register, else silence.
        52..=56 | 58 | 60..=64 => Some(DrumKind::TomHigh),
        65..=69 => Some(DrumKind::Ride),
        _ => None,
    }
}

/// One-shot drum voice state (owned by a pool voice while it sounds).
/// Deterministic: the only stateful noise source is a per-voice xorshift
/// PRNG seeded at note-on from an engine-wide monotonic counter, advanced
/// per sample in render order — block partitioning cannot change the output.
#[derive(Clone, Debug)]
pub struct DrumVoice {
    pub kind: DrumKind,
    /// Phase accumulators (sine sweep / metallic square banks).
    pub phase: f64,
    pub phase2: f64,
    pub phase3: f64,
    pub phase4: f64,
    pub phase5: f64,
    pub phase6: f64,
    /// Per-voice deterministic white noise state.
    pub prng: u32,
    /// Amplitude envelope value (multiplicative decay) and retrigger bump.
    pub env: f32,
    /// One-pole highpass state for noise (snare/hats brightness).
    pub hp_state: f32,
    /// Elapsed and total length in samples.
    pub elapsed: u32,
    pub length: u32,
    /// Pitch-sweep start/end frequencies (kick/toms).
    pub f_start: f32,
    pub f_end: f32,
    /// Number of remaining clap retrigger bumps.
    pub bumps_left: u32,
    /// Next clap bump position (samples since onset).
    pub next_bump_at: u32,
}

/// Decay coefficient so the envelope reaches -60 dB after `seconds`.
fn decay_coef(seconds: f32, sample_rate: f32) -> f32 {
    let s = seconds.max(1.0 / sample_rate);
    (-6.9078 / (s * sample_rate)).exp()
}

impl DrumVoice {
    /// Build the drum for `note` with a deterministic noise seed. Returns
    /// None for notes with no drum mapping (the voice idles immediately).
    pub fn new(note: u8, seed: u32, sample_rate: f32) -> Option<DrumVoice> {
        let kind = drum_for_note(note)?;
        let len_s = match kind {
            DrumKind::Kick => 0.35,
            DrumKind::Snare => 0.22,
            DrumKind::Clap => 0.28,
            DrumKind::ClosedHat => 0.06,
            DrumKind::PedalHat => 0.04,
            DrumKind::OpenHat => 0.35,
            DrumKind::TomLow => 0.45,
            DrumKind::TomMid => 0.4,
            DrumKind::TomHigh => 0.35,
            DrumKind::Crash => 1.4,
            DrumKind::Ride => 0.9,
        };
        let (f_start, f_end) = match kind {
            DrumKind::Kick => (130.0, 40.0),
            DrumKind::TomLow => (120.0, 75.0),
            DrumKind::TomMid => (170.0, 105.0),
            DrumKind::TomHigh => (240.0, 150.0),
            _ => (0.0, 0.0),
        };
        Some(DrumVoice {
            kind,
            phase: 0.0,
            phase2: 0.11,
            phase3: 0.23,
            phase4: 0.37,
            phase5: 0.52,
            phase6: 0.71,
            prng: seed | 1,
            env: 1.0,
            hp_state: 0.0,
            elapsed: 0,
            length: (len_s * sample_rate).max(16.0) as u32,
            f_start,
            f_end,
            bumps_left: if kind == DrumKind::Clap { 2 } else { 0 },
            next_bump_at: (0.01 * sample_rate) as u32,
        })
    }

    /// Advance the PRNG one step (xorshift32) and return white noise in
    /// [-1, 1).
    #[inline]
    fn noise(&mut self) -> f32 {
        let x = self.prng;
        let x2 = x ^ (x << 13);
        let x3 = x2 ^ (x2 >> 17);
        let x4 = x3 ^ (x3 << 5);
        self.prng = x4;
        (x4 as f32 / 2_147_483_648.0) - 1.0
    }

    /// Render one mono sample; returns false when the drum has finished
    /// (the owning voice idles and frees).
    pub fn render(&mut self, sample_rate: f32) -> Option<f32> {
        if self.elapsed >= self.length {
            return None;
        }
        self.elapsed += 1;
        let out = match self.kind {
            DrumKind::Kick => {
                // Pitched sine sweep + a 3 ms noise attack click.
                let sweep = (0.06 * sample_rate) as u32;
                let f = if self.elapsed < sweep {
                    let k = self.elapsed as f32 / sweep as f32;
                    self.f_start * (self.f_end / self.f_start).powf(k)
                } else {
                    self.f_end
                };
                self.phase += f as f64 / sample_rate as f64;
                let click = if self.elapsed < (0.003 * sample_rate) as u32 {
                    self.noise() * 0.3
                } else {
                    0.0
                };
                let body = (self.phase.rem_euclid(1.0) * std::f64::consts::TAU).sin() as f32;
                let amp = decay_coef_body(0.3, sample_rate, self.elapsed);
                body * amp * 1.1 + click * amp
            }
            DrumKind::Snare => {
                // Highpassed noise burst + a short 185 Hz tone.
                let x = self.noise();
                let hp = x - self.hp_state;
                self.hp_state = x - hp * 0.6;
                let tone_f = 185.0f64;
                self.phase += tone_f / sample_rate as f64;
                let tone = (self.phase.rem_euclid(1.0) * std::f64::consts::TAU).sin() as f32;
                let noise_amp = decay_coef_body(0.13, sample_rate, self.elapsed);
                let tone_amp = decay_coef_body(0.09, sample_rate, self.elapsed);
                hp * noise_amp * 0.9 + tone * tone_amp * 0.45
            }
            DrumKind::Clap => {
                // Three close noise bumps, then a ringing tail.
                if self.bumps_left > 0 && self.elapsed >= self.next_bump_at {
                    self.env = 1.0;
                    self.bumps_left -= 1;
                    self.next_bump_at += (0.01 * sample_rate) as u32;
                }
                let x = self.noise();
                let hp = x - self.hp_state;
                self.hp_state = x - hp * 0.5;
                self.env *= decay_coef(if self.bumps_left > 0 { 0.008 } else { 0.12 }, sample_rate);
                hp * self.env * 1.1
            }
            DrumKind::ClosedHat | DrumKind::PedalHat | DrumKind::OpenHat => {
                // 808-style metallic bank: six square oscillators at fixed
                // ratios of a 40 Hz fundamental, highpassed, short/long env.
                let out = self.metallic_bank(sample_rate);
                let decay_s = match self.kind {
                    DrumKind::ClosedHat => 0.05,
                    DrumKind::PedalHat => 0.035,
                    _ => 0.3,
                };
                out * decay_coef_body(decay_s, sample_rate, self.elapsed) * 0.8
            }
            DrumKind::TomLow | DrumKind::TomMid | DrumKind::TomHigh => {
                let sweep = (0.12 * sample_rate) as u32;
                let f = if self.elapsed < sweep {
                    let k = self.elapsed as f32 / sweep as f32;
                    self.f_start * (self.f_end / self.f_start).powf(k)
                } else {
                    self.f_end
                };
                self.phase += f as f64 / sample_rate as f64;
                let body = (self.phase.rem_euclid(1.0) * std::f64::consts::TAU).sin() as f32;
                let attack = if self.elapsed < (0.004 * sample_rate) as u32 {
                    self.noise() * 0.15
                } else {
                    0.0
                };
                body * decay_coef_body(0.4, sample_rate, self.elapsed) * 1.1 + attack
            }
            DrumKind::Crash | DrumKind::Ride => {
                // Long metallic shimmer: noise + the square bank, highpassed.
                let metal = self.metallic_bank(sample_rate);
                let x = self.noise();
                let hp = x - self.hp_state;
                self.hp_state = x - hp * 0.55;
                let decay_s = if self.kind == DrumKind::Crash { 1.2 } else { 0.8 };
                (hp * 0.7 + metal * 0.5) * decay_coef_body(decay_s, sample_rate, self.elapsed)
                    * (if self.kind == DrumKind::Crash { 0.7 } else { 0.45 })
            }
        };
        let v = if out.is_finite() { out.clamp(-8.0, 8.0) } else { 0.0 };
        Some(v)
    }

    /// The six-oscillator square bank shared by hats/crash/ride. Returns the
    /// highpassed sum in roughly [-1, 1].
    fn metallic_bank(&mut self, sample_rate: f32) -> f32 {
        const RATIOS: [f64; 6] = [2.0, 3.0, 4.16, 5.43, 6.79, 8.21];
        let base = 40.0f64;
        let mut sum = 0.0f64;
        for (i, r) in RATIOS.iter().enumerate() {
            let ph = match i {
                0 => &mut self.phase,
                1 => &mut self.phase2,
                2 => &mut self.phase3,
                3 => &mut self.phase4,
                4 => &mut self.phase5,
                _ => &mut self.phase6,
            };
            *ph += base * r / sample_rate as f64;
            // Square = sign of the cycle.
            sum += if (*ph).rem_euclid(1.0) < 0.5 { 1.0 } else { -1.0 };
        }
        let x = (sum / 6.0) as f32 + self.noise() * 0.35;
        let hp = x - self.hp_state;
        self.hp_state = x - hp * 0.35;
        hp
    }
}

/// Exponential body decay reached at `seconds` (-60 dB), evaluated from the
/// already-elapsed sample count (stateless per sample, deterministic).
#[inline]
fn decay_coef_body(seconds: f32, sample_rate: f32, elapsed: u32) -> f32 {
    let coef = decay_coef(seconds, sample_rate);
    coef.powi(elapsed as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_exist_and_are_clonable_plain_data() {
        for id in 0..PATCH_COUNT as u32 {
            let p = Patch::preset(id).expect("every starter id has a preset");
            assert_eq!(Patch::preset(id), Some(p.clone()), "presets are pure data");
            assert!(!PATCH_NAMES[id as usize].is_empty());
        }
        assert!(Patch::preset(99).is_none());
    }

    #[test]
    fn patch_params_are_in_sane_domains() {
        for id in 0..PATCH_COUNT as u32 {
            let p = Patch::preset(id).unwrap();
            assert!(p.cutoff_hz > 20.0 && p.cutoff_hz < 20_000.0);
            assert!((0.0..=1.0).contains(&p.resonance));
            assert!((0.0..=1.0).contains(&p.sustain));
            assert!(p.attack_s >= 0.0 && p.decay_s > 0.0 && p.release_s > 0.0);
            assert!((0.0..=1.0).contains(&p.osc_mix));
            assert!(p.volume > 0.0 && p.volume <= 1.0);
            assert!((-1.0..=1.0).contains(&p.pan));
        }
    }

    #[test]
    fn drum_map_covers_the_core_kit() {
        assert_eq!(drum_for_note(36), Some(DrumKind::Kick));
        assert_eq!(drum_for_note(38), Some(DrumKind::Snare));
        assert_eq!(drum_for_note(39), Some(DrumKind::Clap));
        assert_eq!(drum_for_note(42), Some(DrumKind::ClosedHat));
        assert_eq!(drum_for_note(44), Some(DrumKind::PedalHat));
        assert_eq!(drum_for_note(46), Some(DrumKind::OpenHat));
        assert_eq!(drum_for_note(41), Some(DrumKind::TomLow));
        assert_eq!(drum_for_note(45), Some(DrumKind::TomMid));
        assert_eq!(drum_for_note(48), Some(DrumKind::TomHigh));
        assert_eq!(drum_for_note(49), Some(DrumKind::Crash));
        assert_eq!(drum_for_note(51), Some(DrumKind::Ride));
        // In-range unmapped notes fall back to the nearest family.
        assert_eq!(drum_for_note(60), Some(DrumKind::TomHigh));
        assert_eq!(drum_for_note(37), Some(DrumKind::Snare));
        // Outside the GM kit range: silence.
        assert_eq!(drum_for_note(90), None);
        assert_eq!(drum_for_note(20), None);
        assert_eq!(drum_for_note(72), None);
    }

    #[test]
    fn drum_voices_render_finite_and_self_terminate() {
        let sr = 48_000.0;
        for note in [33u8, 36, 38, 39, 41, 42, 44, 45, 46, 47, 49, 51, 57, 59, 66] {
            let mut d = DrumVoice::new(note, 12345, sr).expect("kit note maps");
            let mut peak = 0.0f32;
            let mut n = 0usize;
            while let Some(v) = d.render(sr) {
                assert!(v.is_finite(), "drum {note} went non-finite");
                peak = peak.max(v.abs());
                n += 1;
            }
            assert!(n > 0, "drum {note} rendered samples");
            assert!(
                peak < 8.0,
                "drum {note} peak {peak} within the clamp bound"
            );
        }
    }

    #[test]
    fn drum_prng_is_deterministic_and_seed_sensitive() {
        let mut a = DrumVoice::new(38, 7, 48_000.0).unwrap();
        let mut b = DrumVoice::new(38, 7, 48_000.0).unwrap();
        let mut c = DrumVoice::new(38, 9, 48_000.0).unwrap();
        for _ in 0..1000 {
            assert_eq!(a.render(48_000.0), b.render(48_000.0), "same seed, same noise");
        }
        let x = a.noise();
        let y = c.noise();
        assert!(x != y, "different seeds diverge");
    }

    #[test]
    fn drum_voices_finish_within_their_length() {
        let sr = 48_000.0;
        let mut d = DrumVoice::new(42, 3, sr).unwrap();
        let len = d.length;
        let mut count = 0usize;
        while d.render(sr).is_some() {
            count += 1;
            assert!(count <= usize::try_from(len).unwrap() + 1, "closed hat terminates at length");
        }
        assert_eq!(count, usize::try_from(len).unwrap());
    }
}
