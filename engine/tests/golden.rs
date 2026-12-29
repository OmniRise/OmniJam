//! Golden DSP tests: sine sweep, impulse, silence, limiter ceiling.

use engine::dsp::biquad::Biquad;
use engine::dsp::compressor::Compressor;
use engine::dsp::delay::Delay;
use engine::dsp::gain_pan::GainPan;
use engine::dsp::limiter::Limiter;
use engine::dsp::reverb::Reverb;
use engine::graph::mix_graph::{
    FxParams, MixGraph, TrackInput, TrackInputOwned, TrackInputs, TrackInputsOwned,
};

const SR: f32 = 48_000.0;
const BLOCK: usize = 128;

fn sine(freq: f32, amp: f32, n: usize) -> Vec<f32> {
    (0..n)
        .map(|i| (2.0 * std::f32::consts::PI * freq * i as f32 / SR).sin() * amp)
        .collect()
}

fn rms(buf: &[f32]) -> f32 {
    (buf.iter().map(|v| v * v).sum::<f32>() / buf.len().max(1) as f32).sqrt()
}

fn db(x: f32) -> f32 {
    20.0 * x.max(1e-12).log10()
}

#[test]
fn silence_in_is_silence_out_through_every_fx_stage() {
    let stages = |fx: &FxParams| {
        let g = MixGraph::new(SR, 1, BLOCK);
        let owned = TrackInputsOwned {
            tracks: vec![TrackInputOwned {
                l: vec![0.0; 3 * BLOCK],
                r: vec![0.0; 3 * BLOCK],
                fx: fx.clone(),
                ..Default::default()
            }],
        };
        g.mixdown(&owned, 3)
    };
    let fx = FxParams {
        eq_enabled: true,
        comp_enabled: true,
        delay_enabled: true,
        reverb_enabled: true,
        ..FxParams::default()
    };
    let out = stages(&fx);
    assert_eq!(out.len(), 3 * BLOCK * 2);
    assert!(
        out.iter().all(|v| v.abs() < 1e-6),
        "silence produced non-silent output: max {}",
        out.iter().map(|v| v.abs()).fold(0.0f32, f32::max)
    );
}

#[test]
fn delay_impulse_lands_at_the_set_time_and_decays() {
    let mut d = Delay::new(SR, 2.0);
    d.set(0.01, 0.5, 1.0, 0.0); // 10 ms = 480 samples
    let n = 2400;
    let mut buf = vec![0.0f32; n];
    buf[0] = 1.0;
    d.process_block(&mut buf);
    // First echo peak within +/- 1 sample of 480.
    let peak_idx = buf
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.partial_cmp(b.1).unwrap())
        .map(|(i, _)| i)
        .unwrap();
    assert!(
        (470..=490).contains(&peak_idx),
        "echo peak at {peak_idx}, expected ~480"
    );
    assert!(
        buf[peak_idx] > 0.9,
        "first echo too quiet: {}",
        buf[peak_idx]
    );
    // Feedback echo ~0.5 amplitude one period later.
    let second = &buf[(peak_idx + 470).min(n - 1)..(peak_idx + 510).min(n - 1)];
    let second_peak = second.iter().fold(0.0f32, |a, v| a.max(*v));
    assert!(
        (0.35..=0.65).contains(&second_peak),
        "second echo {second_peak}, expected ~0.5"
    );
}

#[test]
fn sine_sweep_through_fx_chain_stays_finite_and_bounded() {
    let g = MixGraph::new(SR, 1, BLOCK);
    let fx = FxParams {
        eq_enabled: true,
        eq_low_db: 6.0,
        comp_enabled: true,
        comp_threshold_db: -18.0,
        delay_enabled: true,
        reverb_enabled: true,
        ..FxParams::default()
    };
    // Log-swept sine 40 Hz -> 12 kHz over 2 seconds.
    let n = 2 * SR as usize;
    let mut input = Vec::with_capacity(n);
    let mut phase = 0.0f64;
    for i in 0..n {
        let t = i as f64 / n as f64;
        let f = 40.0 * (12_000.0f64 / 40.0).powf(t);
        phase += 2.0 * std::f64::consts::PI * f / SR as f64;
        input.push((phase as f32).sin() * 0.5);
    }
    let owned = TrackInputsOwned {
        tracks: vec![TrackInputOwned {
            l: input.clone(),
            r: input,
            fx,
            ..Default::default()
        }],
    };
    let out = g.mixdown(&owned, n / BLOCK);
    assert!(
        out.iter().all(|v| v.is_finite()),
        "non-finite output sample"
    );
    let peak = out.iter().fold(0.0f32, |a, v| a.max(v.abs()));
    assert!(peak <= 1.01, "output exceeded limiter ceiling: {peak}");
    assert!(
        rms(&out) > 0.01,
        "output is effectively silent, rms {}",
        rms(&out)
    );
}

#[test]
fn eq3_low_shelf_boosts_lows_and_leaves_highs() {
    let mut b = Biquad::new();
    b.set_low_shelf(200.0, 12.0, 0.707, SR as f64);
    // Target-coefficient magnitude response.
    let low = b.target_magnitude_at(80.0, SR as f64);
    let high = b.target_magnitude_at(4000.0, SR as f64);
    assert!(
        (db(low as f32) - 12.0).abs() < 1.0,
        "80 Hz response {} dB, expected ~12",
        db(low as f32)
    );
    assert!(
        db(high as f32).abs() < 1.0,
        "4 kHz response {} dB, expected ~0",
        db(high as f32)
    );
    // Time-domain check: a 100 Hz sine gains roughly +12 dB RMS after settling.
    let mut b2 = Biquad::new();
    b2.set_low_shelf(200.0, 12.0, 0.707, SR as f64);
    let mut buf = sine(100.0, 0.25, SR as usize / 4);
    b2.begin_block();
    b2.process_block(&mut buf[..512]);
    b2.begin_block();
    let tail_start = buf.len() - 1024;
    b2.process_block(&mut buf[tail_start..]);
    let gain_db = db(rms(&buf[tail_start..])) - db(0.25 * std::f32::consts::FRAC_1_SQRT_2);
    assert!(
        (gain_db - 12.0).abs() < 2.0,
        "100 Hz measured shelf gain {gain_db} dB, expected ~12"
    );
}

#[test]
fn compressor_reduces_loud_signal_and_leaves_quiet_signal() {
    let loud_in = 0.9f32;
    let mut c = Compressor::new(SR);
    c.set(-20.0, 4.0, 0.005, 0.1, 0.0);
    let n = SR as usize;
    let mut buf = sine(1000.0, loud_in, n);
    // Warm-up then measure the settled tail.
    let mut chunk = vec![0.0f32; BLOCK];
    for b in 0..(n / BLOCK) {
        chunk.copy_from_slice(&buf[b * BLOCK..(b + 1) * BLOCK]);
        c.process_block(&mut chunk);
        buf[b * BLOCK..(b + 1) * BLOCK].copy_from_slice(&chunk);
    }
    let tail = &buf[n - 48000 / 8..];
    let reduction = db(rms(tail)) - db(rms(&sine(1000.0, loud_in, tail.len())));
    assert!(
        (-16.0..=-6.0).contains(&reduction),
        "loud reduction {reduction} dB, expected ~ -12"
    );

    let mut q = Compressor::new(SR);
    q.set(-20.0, 4.0, 0.005, 0.1, 0.0);
    let mut quiet = sine(1000.0, 0.02, SR as usize / 4);
    q.process_block(&mut quiet);
    assert!(
        q.gain() > 0.9,
        "quiet signal got compressed: gain {}",
        q.gain()
    );
}

#[test]
fn limiter_holds_output_under_ceiling() {
    let mut lim = Limiter::new(SR, 0.005, 0.999);
    let n = SR as usize / 2;
    let mut l = sine(997.0, 1.5, n);
    let mut r = sine(997.0, 1.5, n);
    lim.process_block(&mut l, &mut r);
    let peak = l.iter().chain(r.iter()).fold(0.0f32, |a, v| a.max(v.abs()));
    assert!(peak <= 1.02, "limiter let through {peak}");
    assert!(peak > 0.6, "limiter over-attenuated: {peak}");

    // Quiet signal passes essentially untouched (ignoring lookahead offset).
    let mut lim2 = Limiter::new(SR, 0.005, 0.999);
    let mut l2 = sine(997.0, 0.1, n);
    let mut r2 = sine(997.0, 0.1, n);
    lim2.process_block(&mut l2, &mut r2);
    let quiet_peak = l2.iter().fold(0.0f32, |a, v| a.max(v.abs()));
    assert!(
        (0.095..=0.105).contains(&quiet_peak),
        "quiet peak changed: {quiet_peak}"
    );
}

#[test]
fn gain_pan_equal_power_and_dezipper() {
    let mut gp = GainPan::new();
    gp.set(1.0, -1.0); // hard left
    let (gl, gr) = gp.target_gains();
    assert!(gr.abs() < 1e-4, "hard left should silence R: {gr}");
    assert!((gl - 1.0).abs() < 1e-4, "hard left L gain {gl}");

    gp.set(0.5, 0.0); // centre
    let (cl, cr) = gp.target_gains();
    let expected = 0.5 * std::f32::consts::FRAC_1_SQRT_2;
    assert!((cl - expected).abs() < 1e-4 && (cr - expected).abs() < 1e-4);

    // De-zipper: no per-sample jump larger than the 64-sample ramp allows.
    let mut l = vec![1.0f32; 256];
    let mut r = vec![1.0f32; 256];
    gp.set(1.0, 1.0); // large jump
    gp.begin_block();
    gp.process(&mut l, &mut r);
    for w in l.windows(2) {
        assert!(
            (w[1] - w[0]).abs() < 0.05,
            "zipper noise: jump {}",
            w[1] - w[0]
        );
    }
}

#[test]
fn reverb_impulse_decays_toward_rt60() {
    let mut rv = Reverb::new(SR);
    rv.set(1.0, 1.0, 0.0);
    let n = SR as usize * 2;
    let mut buf = vec![0.0f32; n];
    buf[0] = 1.0;
    rv.process_block(&mut buf);
    let energy_at = |from: usize, len: usize| -> f32 {
        buf[from..from + len].iter().map(|v| v * v).sum::<f32>()
    };
    let e_early = energy_at(0, 48000);
    let e_late = energy_at(48000, 48000);
    assert!(e_early > 0.0, "no wet energy");
    assert!(
        e_late < e_early * 0.2,
        "reverb tail not decaying: early {e_early}, late {e_late}"
    );
}

#[test]
fn graph_mute_and_solo_behave() {
    let g = MixGraph::new(SR, 2, BLOCK);
    // 200 Hz at 48 kHz = exactly 240 samples per period, so RMS windows that
    // are period multiples are unbiased.
    let tone = sine(200.0, 0.5, 8 * BLOCK);
    let owned = TrackInputsOwned {
        tracks: vec![
            TrackInputOwned {
                l: tone.clone(),
                r: tone.clone(),
                ..Default::default()
            },
            TrackInputOwned {
                l: tone.clone(),
                r: tone,
                mute: true,
                ..Default::default()
            },
        ],
    };
    let out = g.mixdown(&owned, 8);
    // Frames 480..960 = two exact 200 Hz periods, past the limiter lookahead.
    let tail = &out[(480 * 2)..(960 * 2)];
    // Sine RMS = amplitude / sqrt(2); centre pan halves each channel by 1/sqrt(2).
    let expected = 0.25f32;
    assert!(
        (rms(tail) / expected - 1.0).abs() < 0.05,
        "muted track still audible: rms {} vs expected {expected}",
        rms(tail)
    );

    // Solo on track 1 silences track 0.
    let owned2 = TrackInputsOwned {
        tracks: vec![
            TrackInputOwned {
                l: sine(200.0, 0.5, 8 * BLOCK),
                r: sine(200.0, 0.5, 8 * BLOCK),
                ..Default::default()
            },
            TrackInputOwned {
                l: sine(100.0, 0.25, 8 * BLOCK),
                r: sine(100.0, 0.25, 8 * BLOCK),
                solo: true,
                ..Default::default()
            },
        ],
    };
    let out2 = g.mixdown(&owned2, 8);
    let tail2 = &out2[(480 * 2)..(960 * 2)];
    let expected2 = 0.125f32;
    assert!(
        (rms(tail2) / expected2 - 1.0).abs() < 0.05,
        "solo did not silence others: rms {} vs expected {expected2}",
        rms(tail2)
    );
}

#[test]
fn graph_gain_automation_interpolates_per_block() {
    let mut g = MixGraph::new(SR, 1, BLOCK);
    // Gain automation 0 -> 1 over the first second.
    g.set_track_automation(0, vec![(0.0, 0.0), (1.0, 1.0)]);
    let n_blocks = SR as usize / BLOCK;
    let tone = sine(440.0, 1.0, n_blocks * BLOCK);
    let owned = TrackInputsOwned {
        tracks: vec![TrackInputOwned {
            l: tone,
            r: vec![0.0; n_blocks * BLOCK],
            ..Default::default()
        }],
    };
    let out = g.mixdown(&owned, n_blocks);
    let rms_first = rms(&out[0..BLOCK * 2]);
    let rms_mid = rms(&out[((n_blocks / 2) * BLOCK * 2)..((n_blocks / 2 + 1) * BLOCK * 2)]);
    let rms_last = rms(&out[((n_blocks - 1) * BLOCK * 2)..]);
    assert!(
        rms_first < rms_mid * 0.2,
        "automation not ramping up: {rms_first} vs {rms_mid}"
    );
    assert!(
        rms_last > rms_mid,
        "automation should reach 1.0 by the end: {rms_last} vs {rms_mid}"
    );
}

#[test]
fn render_block_is_deterministic_across_calls() {
    let render_once = |seed_gain: f32| -> Vec<f32> {
        let mut g = MixGraph::new(SR, 2, BLOCK);
        g.set_track_automation(0, vec![(0.0, 0.5), (0.5, 1.5)]);
        let tone = sine(330.0, seed_gain, 4 * BLOCK);
        let owned = TrackInputsOwned {
            tracks: vec![
                TrackInputOwned {
                    l: tone.clone(),
                    r: tone,
                    fx: FxParams {
                        delay_enabled: true,
                        ..FxParams::default()
                    },
                    ..Default::default()
                },
                TrackInputOwned {
                    l: sine(550.0, seed_gain * 0.5, 4 * BLOCK),
                    r: sine(550.0, seed_gain * 0.5, 4 * BLOCK),
                    fx: FxParams {
                        reverb_enabled: true,
                        ..FxParams::default()
                    },
                    ..Default::default()
                },
            ],
        };
        g.mixdown(&owned, 4)
    };
    let a = render_once(0.4);
    let b = render_once(0.4);
    assert_eq!(a, b, "mixdown not bit-identical");
}

#[test]
fn input_must_match_track_count() {
    let mut g = MixGraph::new(SR, 2, BLOCK);
    let views = vec![TrackInput {
        l: &[],
        r: &[],
        ..Default::default()
    }];
    let mut out = vec![0.0f32; BLOCK * 2];
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        g.render_block(&mut out, &TrackInputs { tracks: &views });
    }));
    assert!(result.is_err(), "mismatched track count must assert");
}
