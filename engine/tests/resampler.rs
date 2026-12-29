//! Resampler quality gates (task t_a4c178fc): a tone sent through 48 k ->
//! 44.1 k must come out at > 60 dB SNR against its analytic ideal, with
//! harmonic distortion < -65 dB — while a naive linear-interpolation
//! baseline on the same material is measurably worse. Also pins the
//! engine-level `export_wav_resampled` WAV surface (rate header + frame
//! count + audible content).

use engine::dsp::resampler::resample_interleaved;
use engine::io::wav::read_wav;
use engine::wasm_api::Engine;

/// Naive baseline: linear interpolation between the two neighbours
/// (the "just decimate/lerp" approach real SRC exists to replace).
fn naive_linear(input: &[f32], channels: usize, src_rate: u32, dst_rate: u32) -> Vec<f32> {
    let ch = channels.max(1);
    let in_frames = input.len() / ch;
    let out_frames =
        ((in_frames as f64) * f64::from(dst_rate) / f64::from(src_rate)).round() as usize;
    let step = f64::from(src_rate) / f64::from(dst_rate);
    let mut out = vec![0.0f32; out_frames * ch];
    for n in 0..out_frames {
        let t = n as f64 * step;
        let i = t.floor() as usize;
        let frac = (t - i as f64) as f32;
        for c in 0..ch {
            let a = input.get(i * ch + c).copied().unwrap_or(0.0);
            let b = input.get((i + 1) * ch + c).copied().unwrap_or(0.0);
            out[n * ch + c] = a + (b - a) * frac;
        }
    }
    out
}

/// Best-fit SNR (dB) of `out` against an analytic sine of `freq` Hz at
/// `rate`, amplitude 0.5. Both resamplers here are effectively zero-delay
/// (taps sit symmetrically around the fractional position), so the fit
/// scans tau around 0 sub-sample and phase misalignment never flatters or
/// punishes either one.
fn snr_vs_ideal(out: &[f32], rate: u32, freq: f64, center_samples: f64) -> f64 {
    let dst = f64::from(rate);
    let ch = 2usize; // all call sites are stereo
    let frames = out.len() / ch;
    let center = center_samples;
    let skip = 1000usize;
    let n = frames - 2 * skip;
    let mut best_tau = center;
    let mut best_err = f64::INFINITY;
    let mut tau = center - 4.0;
    while tau <= center + 4.0 {
        let mut err2 = 0.0f64;
        for i in skip..frames - skip {
            let t = i as f64 / dst - tau / dst;
            let ideal = 0.5 * (std::f64::consts::TAU * freq * t).sin();
            let e = f64::from(out[i * ch]) - ideal;
            err2 += e * e;
        }
        if err2 < best_err {
            best_err = err2;
            best_tau = tau;
        }
        tau += 0.005;
    }
    // Signal rms from the analytic amplitude; error rms with DC removed.
    let mut mean = 0.0f64;
    for i in skip..frames - skip {
        let t = i as f64 / dst - best_tau / dst;
        let ideal = 0.5 * (std::f64::consts::TAU * freq * t).sin();
        mean += f64::from(out[i * ch]) - ideal;
    }
    mean /= n as f64;
    let mut err2 = 0.0f64;
    for i in skip..frames - skip {
        let t = i as f64 / dst - best_tau / dst;
        let ideal = 0.5 * (std::f64::consts::TAU * freq * t).sin();
        let e = f64::from(out[i * ch]) - ideal - mean;
        err2 += e * e;
    }
    let sig_rms = 0.5 / std::f64::consts::SQRT_2;
    let err_rms = (err2 / n as f64).sqrt();
    20.0 * (sig_rms / err_rms).log10()
}

/// Total harmonic distortion (dB, relative to the fundamental) via Goertzel
/// bins at 2f/3f/4f vs f — computed on the interior of `out`.
fn thd_db(out: &[f32], rate: u32, freq: f64) -> f64 {
    let ch = 2usize; // stereo, matching snr_vs_ideal
    let frames = out.len() / ch;
    let skip = 1000usize;
    let n = frames - 2 * skip;
    let goertzel = |freq: f64| -> f64 {
        let k = ((n as f64) * freq / f64::from(rate)).round();
        let w = std::f64::consts::TAU * k / n as f64;
        let coeff = 2.0 * w.cos();
        let (mut s1, mut s2) = (0.0f64, 0.0f64);
        for i in skip..frames - skip {
            let s = f64::from(out[i * ch]) + coeff * s1 - s2;
            s2 = s1;
            s1 = s;
        }
        (s1 * s1 + s2 * s2 - coeff * s1 * s2).max(1e-30)
    };
    let fund = goertzel(freq);
    let harm = goertzel(2.0 * freq) + goertzel(3.0 * freq) + goertzel(4.0 * freq);
    10.0 * (harm / fund).log10()
}

fn sine_stereo(rate: u32, freq: f64, seconds: f64) -> Vec<f32> {
    let n = (rate as f64 * seconds) as usize;
    let mut v = Vec::with_capacity(n * 2);
    for i in 0..n {
        let s = (0.5 * (std::f64::consts::TAU * freq * i as f64 / f64::from(rate)).sin()) as f32;
        v.push(s);
        v.push(s);
    }
    v
}

#[test]
fn tone_48k_to_44k1_snr_beats_naive() {
    let seconds = 2.0;
    for (freq, floor, naive_ceiling) in [(1000.0, 75.0, 65.0), (10_000.0, 60.0, 45.0)] {
        let input = sine_stereo(48_000, freq, seconds);
        let ours = resample_interleaved(&input, 2, 48_000, 44_100);
        let naive = naive_linear(&input, 2, 48_000, 44_100);
        assert_eq!(ours.len() / 2, 88_200);
        let snr_ours = snr_vs_ideal(&ours, 44_100, freq, 0.0);
        let snr_naive = snr_vs_ideal(&naive, 44_100, freq, 0.0);
        println!("{freq} Hz: ours {snr_ours:.1} dB, naive {snr_naive:.1} dB");
        assert!(
            snr_ours > floor,
            "{freq} Hz SNR {snr_ours:.1} dB below floor {floor} dB"
        );
        assert!(
            snr_naive < snr_ours - 15.0 && snr_naive < naive_ceiling,
            "{freq} Hz: naive baseline {snr_naive:.1} dB not clearly worse than ours {snr_ours:.1} dB"
        );
        let thd = thd_db(&ours, 44_100, freq);
        println!("{freq} Hz THD: {thd:.1} dB");
        assert!(thd < -65.0, "{freq} Hz THD {thd:.1} dB above -65 dB");
    }
}

#[test]
fn engine_export_wav_resampled_writes_real_src() {
    // 1 s of 1 kHz stereo on track 0, exported at 44.1 kHz from a 48 k graph.
    let mut eng = Engine::new(48_000.0, 1, 128);
    let pcm = sine_stereo(48_000, 1000.0, 1.0);
    // Track PCM is mono per sample; feed the sine once (both channels mix L/R
    // in the graph from the same mono timeline buffer).
    let mono: Vec<f32> = pcm.chunks(2).map(|c| c[0]).collect();
    eng.set_track_pcm(0, &mono);
    let bytes = eng.export_wav_resampled(16, 44_100);
    let wav = read_wav(&bytes).expect("engine resampled export must parse");
    assert_eq!(wav.sample_rate, 44_100);
    assert_eq!(wav.num_channels, 2);
    // 48 000 input frames -> exactly 44 100 output frames (zero drift).
    assert_eq!(wav.samples.len() / 2, 44_100);
    // Same-rate shortcut must keep the graph rate and the raw frame count.
    let same = read_wav(&eng.export_wav_resampled(16, 48_000)).expect("same-rate export parses");
    assert_eq!(same.sample_rate, 48_000);
    // The 44.1 k output must still carry the tone audibly (energy present).
    let energy: f64 = wav
        .samples
        .iter()
        .map(|v| f64::from(*v) * f64::from(*v))
        .sum();
    assert!(
        energy > 1.0,
        "resampled export lost its tone (energy {energy})"
    );
}

#[test]
fn engine_export_wav_resampled_zero_means_project_rate() {
    let mut eng = Engine::new(48_000.0, 1, 128);
    eng.set_project_len(4800);
    let bytes = eng.export_wav_resampled(16, 0);
    let wav = read_wav(&bytes).expect("zero-rate export parses");
    assert_eq!(wav.sample_rate, 48_000);
}
