//! Mipmapped single-cycle wavetables for the synth oscillators.
//!
//! Four waveforms (saw / square / triangle / sine) as 2048-sample
//! single-cycle tables, each with a ladder of mip levels: level 0 holds the
//! full harmonic series (1024 harmonics), each next level halves the highest
//! retained harmonic. At note-on the voice picks the deepest table whose
//! highest harmonic still sits under ~0.45 × Nyquist for that note's
//! frequency — the classic band-limiting mip trick. This reduces aliasing;
//! it does not eliminate it (linear interpolation, fixed tables).
//!
//! Tables are generated ONCE per process (deterministic additive synthesis
//! with an exact complex-rotation recurrence — no accumulation drift that
//! matters at f32 output) behind a `OnceLock`, so every engine clone shares
//! them and the audio callback only ever reads. Generation cost (~0.1 s) is
//! paid at the first `Engine::new` that constructs a synth bus, never in
//! the render loop.

/// Table length per waveform per level (power of two — wrap with a mask).
pub const TABLE_LEN: usize = 2048;
/// Number of mip levels per waveform (level 0 = brightest).
pub const MIP_LEVELS: usize = 10;

/// Oscillator waveform choice for one patch oscillator slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wave {
    Saw,
    Square,
    Triangle,
    Sine,
}

impl Wave {
    /// Waveform index into the shared table store (0..=3).
    fn index(self) -> usize {
        match self {
            Wave::Saw => 0,
            Wave::Square => 1,
            Wave::Triangle => 2,
            Wave::Sine => 3,
        }
    }

    /// Highest harmonic INDEX retained by `level` for this waveform.
    /// Sine has a single table (its only harmonic is 1 at every level).
    fn harmonics_at(self, level: usize) -> usize {
        if self == Wave::Sine {
            return 1;
        }
        let full = TABLE_LEN / 2; // 1024: the table's own Nyquist
        let l = level.min(MIP_LEVELS - 1);
        (full >> l).max(2)
    }
}

/// The generated tables, flattened: `[wave][level][TABLE_LEN]`.
struct Tables {
    data: Vec<f32>,
}

impl Tables {
    fn table(&self, wave: Wave, level: usize) -> &[f32] {
        let start = (wave.index() * MIP_LEVELS + level.min(MIP_LEVELS - 1)) * TABLE_LEN;
        &self.data[start..start + TABLE_LEN]
    }
}

static TABLES: std::sync::OnceLock<Tables> = std::sync::OnceLock::new();

/// Generate one table by additive synthesis: sum harmonics 1..=max_h with
/// the waveform's amplitude law, each sampled by an exact complex rotation
/// (one multiply pair per output sample — no per-sample `sin`).
fn generate_table(wave: Wave, level: usize) -> Vec<f32> {
    let max_h = wave.harmonics_at(level);
    let n = TABLE_LEN as f64;
    let mut out = vec![0.0f64; TABLE_LEN];
    // Harmonic membership: saw = all k; square = odd k; triangle = odd k
    // with 1/k² and alternating sign; sine = k = 1 only.
    let k_max = match wave {
        Wave::Sine => 1,
        Wave::Square | Wave::Triangle => {
            // largest ODD k <= max_h
            if max_h.is_multiple_of(2) { max_h - 1 } else { max_h }
        }
        Wave::Saw => max_h,
    };
    let mut k = 1usize;
    while k <= k_max {
        let include = match wave {
            Wave::Saw => true,
            Wave::Sine => true,
            Wave::Square | Wave::Triangle => k % 2 == 1,
        };
        if include {
            let amp = match wave {
                Wave::Saw => 1.0 / k as f64,
                Wave::Square => 1.0 / k as f64,
                Wave::Triangle => 1.0 / (k * k) as f64,
                Wave::Sine => 1.0,
            };
            let sign = if wave == Wave::Triangle && (k / 2) % 2 == 1 { -1.0 } else { 1.0 };
            // Exact rotation constants for harmonic k over one table cycle.
            let theta = std::f64::consts::TAU * k as f64 / n;
            let (c, s) = (theta.cos(), theta.sin());
            let (mut re, mut im) = (1.0f64, 0.0f64);
            for slot in out.iter_mut() {
                *slot += amp * sign * re;
                let next_re = re * c - im * s;
                let next_im = re * s + im * c;
                re = next_re;
                im = next_im;
            }
        }
        k += 1;
    }
    // Normalize so peak ≈ 1 (saw/square sum ~π/2-ish; exact normalization
    // keeps patch levels comparable across waveforms).
    let peak = out.iter().fold(0.0f64, |m, v| m.max(v.abs()));
    let norm = if peak > 1e-9 { 1.0 / peak } else { 0.0 };
    out.into_iter().map(|v| (v * norm) as f32).collect()
}

fn tables() -> &'static Tables {
    TABLES.get_or_init(|| {
        let mut data = Vec::with_capacity(4 * MIP_LEVELS * TABLE_LEN);
        for wave in [Wave::Saw, Wave::Square, Wave::Triangle, Wave::Sine] {
            for level in 0..MIP_LEVELS {
                // Sine: identical (single-harmonic) table at every level.
                let level = if wave == Wave::Sine { 0 } else { level };
                data.extend(generate_table(wave, level));
            }
        }
        Tables { data }
    })
}

/// Deepest (least-harmonics) level whose highest retained harmonic still
/// fits under ~0.45 × Nyquist for `freq` at `sample_rate`. Non-positive or
/// non-finite frequencies get the safest (dullest) table.
pub fn select_level(wave: Wave, freq: f64, sample_rate: f64) -> usize {
    if !freq.is_finite() || freq <= 0.0 || !sample_rate.is_finite() || sample_rate <= 0.0 {
        return MIP_LEVELS - 1;
    }
    let budget = (sample_rate * 0.45) / freq; // highest harmonic we may keep
    let mut level = MIP_LEVELS - 1;
    for l in 0..MIP_LEVELS {
        if (wave.harmonics_at(l) as f64) <= budget {
            level = l;
            break;
        }
    }
    level
}

/// Read one sample from the waveform table chosen for `freq` at fractional
/// `phase` in [0, 1) (linear interpolation). Called per sample per voice —
/// allocation-free and branch-light.
#[inline]
pub fn read_sample(wave: Wave, freq: f64, sample_rate: f64, phase: f64) -> f32 {
    let t = tables().table(wave, select_level(wave, freq, sample_rate));
    let pos = phase.rem_euclid(1.0) * TABLE_LEN as f64;
    let i = pos as usize & (TABLE_LEN - 1);
    let next = (i + 1) & (TABLE_LEN - 1);
    let frac = (pos - (pos as usize) as f64) as f32;
    let a = t[i];
    a + (t[next] - a) * frac
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_generate_deterministically_and_normalized() {
        let a = generate_table(Wave::Saw, 0);
        let b = generate_table(Wave::Saw, 0);
        assert_eq!(a, b, "generation is deterministic");
        let peak = a.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!((peak - 1.0).abs() < 1e-3, "peak normalized, got {peak}");
        for wave in [Wave::Saw, Wave::Square, Wave::Triangle, Wave::Sine] {
            for level in 0..MIP_LEVELS {
                let t = tables().table(wave, level);
                assert_eq!(t.len(), TABLE_LEN);
                assert!(t.iter().all(|v| v.is_finite()));
                assert!(t.iter().all(|v| v.abs() <= 1.0 + 1e-3));
            }
        }
    }

    #[test]
    fn mip_ladder_thins_harmonics() {
        // Each deeper level keeps fewer harmonics; sine is flat at 1.
        for level in 0..MIP_LEVELS - 1 {
            assert!(Wave::Saw.harmonics_at(level + 1) <= Wave::Saw.harmonics_at(level));
        }
        assert_eq!(Wave::Sine.harmonics_at(0), 1);
        assert_eq!(Wave::Sine.harmonics_at(MIP_LEVELS - 1), 1);
    }

    #[test]
    fn level_selection_bright_for_low_dull_for_high() {
        let sr = 48_000.0;
        // 110 Hz (A2): budget = 21600/110 ≈ 196 harmonics → the first level
        // whose table keeps ≤196 harmonics is level 3 (128 harmonics).
        assert_eq!(select_level(Wave::Saw, 110.0, sr), 3);
        let hi = select_level(Wave::Saw, 4000.0, sr);
        assert!(hi > 3, "4 kHz must pick a duller table than A2, got {hi}");
        assert_eq!(select_level(Wave::Saw, 20_000.0, sr), MIP_LEVELS - 1);
        assert_eq!(select_level(Wave::Saw, -5.0, sr), MIP_LEVELS - 1);
        assert_eq!(select_level(Wave::Saw, f64::NAN, sr), MIP_LEVELS - 1);
    }

    #[test]
    fn read_sample_is_finite_periodic_and_in_range() {
        // A full cycle at the table rate returns to the start value.
        let mut vals = Vec::with_capacity(TABLE_LEN);
        for i in 0..TABLE_LEN {
            vals.push(read_sample(
                Wave::Triangle,
                48_000.0 / TABLE_LEN as f64,
                48_000.0,
                i as f64 / TABLE_LEN as f64,
            ));
        }
        assert!(vals.iter().all(|v| v.is_finite()));
        let peak = vals.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(peak <= 1.0 + 1e-3, "readback stays in range, peak {peak}");
        // Phase wraps: phase 0 and phase 1 read the same point.
        let a = read_sample(Wave::Saw, 440.0, 48_000.0, 0.0);
        let b = read_sample(Wave::Saw, 440.0, 48_000.0, 1.0);
        assert!((a - b).abs() < 1e-4);
    }
}
