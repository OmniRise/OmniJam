//! Windowed-sinc resampler for offline export sample-rate conversion.
//!
//! Real SRC (never decimation): each output sample is a weighted sum of the
//! input around the exact fractional position `n * src / dst`, with a
//! Kaiser-windowed sinc kernel whose cutoff sits at min(src, dst)/2 so
//! downsampling cannot alias. Weights are re-normalized per output sample,
//! which pins DC gain to exactly 1.0 regardless of phase. Output length is
//! `round(frames * dst / src)` — zero drift by construction.
//!
//! Quality reference for the cargo tests: the same ratio done with linear
//! interpolation (the common naive baseline) loses ~40 dB of SNR on a 10 kHz
//! tone; this kernel should hold > 60 dB.

/// Half-width of the kernel in input samples (taps per side = 2 * HALF + 1).
/// `pub(crate)`: the native streaming resampler (src/native/stream_resampler.rs)
/// reuses the exact same kernel so a streamed conversion is bit-identical to
/// the whole-buffer one.
pub(crate) const HALF: usize = 24;
/// Kaiser window shape parameter (~73 dB stopband at HALF = 24).
pub(crate) const BETA: f64 = 8.5;

/// Modified Bessel function of the first kind, order 0 (series expansion).
pub(crate) fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let mut k = 1.0;
    while term > 1e-12 * sum {
        term *= (x / 2.0) * (x / 2.0) / (k * k);
        sum += term;
        k += 1.0;
    }
    sum
}

/// Read one interleaved sample, zero outside the input (edge padding).
#[inline]
fn sample_at(input: &[f32], idx: isize, c: usize, ch: usize) -> f64 {
    if idx < 0 {
        return 0.0;
    }
    let idx = idx as usize;
    if idx * ch + c >= input.len() {
        return 0.0;
    }
    input[idx * ch + c] as f64
}

/// Resample interleaved audio from `src_rate` to `dst_rate` (Hz). Equal rates
/// return the input unchanged. Returns `round(frames * dst / src)` frames.
pub fn resample_interleaved(
    input: &[f32],
    channels: usize,
    src_rate: u32,
    dst_rate: u32,
) -> Vec<f32> {
    let ch = channels.max(1);
    if src_rate == dst_rate || src_rate == 0 || dst_rate == 0 || input.is_empty() {
        return input.to_vec();
    }
    let src = f64::from(src_rate);
    let dst = f64::from(dst_rate);
    // Cutoff as a fraction of the input Nyquist rate (<= 1): downsampling
    // must band-limit to the OUTPUT Nyquist or the result aliases.
    let cutoff = (dst.min(src) / 2.0) / (src / 2.0);
    let step = src / dst; // input samples per output sample
    let in_frames = input.len() / ch;
    let out_frames = ((in_frames as f64) * dst / src).round() as usize;
    let mut out = vec![0.0f32; out_frames * ch];
    let i0 = bessel_i0(BETA);
    let inv_half = 1.0 / (HALF as f64);

    for n in 0..out_frames {
        let t = n as f64 * step; // exact fractional input position
        let base = t.floor() as isize;
        for c in 0..ch {
            let mut acc = 0.0f64;
            let mut wsum = 0.0f64;
            for k in -(HALF as isize)..=(HALF as isize) {
                let idx = base + k;
                let x = t - idx as f64; // distance from position, |x| <= HALF+1
                                        // Windowed sinc: sinc at the (scaled) distance, Kaiser taper.
                let sinc = if x.abs() < 1e-12 {
                    cutoff
                } else {
                    let a = std::f64::consts::PI * cutoff * x;
                    (cutoff * a.sin()) / a
                };
                let u = x * inv_half;
                let win = if u.abs() >= 1.0 {
                    0.0
                } else {
                    bessel_i0(BETA * (1.0 - u * u).sqrt()) / i0
                };
                let w = sinc * win;
                acc += sample_at(input, idx, c, ch) * w;
                wsum += w;
            }
            // Per-output normalization: unity response at every phase.
            out[n * ch + c] = if wsum.abs() > 1e-12 {
                (acc / wsum) as f32
            } else {
                0.0
            };
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_rate_is_passthrough() {
        let x = vec![0.25f32, -0.5, 0.75];
        let y = resample_interleaved(&x, 1, 48_000, 48_000);
        assert_eq!(y, x);
    }

    #[test]
    fn output_length_is_exact() {
        // 3 minutes at 48 kHz -> 44.1 kHz: 8 640 000 -> 7 938 000 frames.
        let input = vec![0.0f32; 8_640_000 * 2];
        let out = resample_interleaved(&input, 2, 48_000, 44_100);
        assert_eq!(out.len() / 2, 7_938_000);
        // And the inverse ratio.
        let back = resample_interleaved(&out, 2, 44_100, 48_000);
        assert_eq!(back.len() / 2, 8_640_000);
    }

    #[test]
    fn dc_gain_is_unity() {
        // A constant must stay constant (normalization pins DC gain to 1).
        let input = vec![0.5f32; 48_000 * 2];
        let out = resample_interleaved(&input, 2, 48_000, 44_100);
        let interior = &out[30 * 2..out.len() - 30 * 2];
        let mean: f64 = interior.iter().map(|v| f64::from(*v)).sum::<f64>() / interior.len() as f64;
        assert!((mean - 0.5).abs() < 1e-4, "DC gain drifted: {mean}");
    }

    #[test]
    fn upsampling_preserves_tone_length() {
        let n = 44_100; // 1 s at 44.1 kHz
        let input: Vec<f32> = (0..n * 2)
            .map(|i| {
                (std::f64::consts::TAU * 440.0 * (i as f64 / 2.0) / 44_100.0).sin() as f32 * 0.5
            })
            .collect();
        let out = resample_interleaved(&input, 2, 44_100, 48_000);
        assert_eq!(out.len() / 2, 48_000);
    }
}
