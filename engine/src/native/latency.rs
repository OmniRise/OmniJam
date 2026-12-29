//! Latency: conversion helpers, round-trip estimation, and a loopback
//! measurement helper.
//!
//! The lag FINDER is a pure function over captured buffers — unit-tested
//! offline against synthetic delayed signals. The full device round-trip
//! MEASUREMENT (pulse out, capture in, find the lag) needs REAL hardware and
//! lives behind the `live-audio` feature: CI runners have no audio devices.

use super::config::{ms_to_samples_rounded, samples_to_ms};

/// Best alignment (lag in frames, 0..=max_lag) between `sent` and `received`
/// by normalized cross-correlation. Returns `(lag, score)` where score is in
/// [-1, 1]; `None` when the buffers are too short to correlate at all.
///
/// Implementation: direct dot products over the candidate lags. Cost is
/// `O(max_lag * len)` — bounded by callers to short pulse windows (tens of
/// ms), not whole takes.
pub fn find_loopback_lag(sent: &[f32], received: &[f32], max_lag: usize) -> Option<(usize, f64)> {
    if sent.is_empty() || received.is_empty() || max_lag == 0 {
        return None;
    }
    let max_lag = max_lag.min(received.len().saturating_sub(1));
    if max_lag == 0 || received.len() < sent.len() {
        // Not enough received audio to slide the window even once meaningfully.
        if received.len() < sent.len() / 2 {
            return None;
        }
    }
    let sent_energy: f64 = sent.iter().map(|v| (*v as f64) * (*v as f64)).sum();
    if sent_energy <= 0.0 {
        return None;
    }
    let mut best: Option<(usize, f64)> = None;
    for lag in 0..=max_lag {
        let n = received.len().saturating_sub(lag).min(sent.len());
        if n == 0 {
            break;
        }
        let mut dot = 0.0f64;
        let mut rec_energy = 0.0f64;
        for i in 0..n {
            let r = received[lag + i] as f64;
            dot += (sent[i] as f64) * r;
            rec_energy += r * r;
        }
        if rec_energy <= 0.0 || sent_energy <= 0.0 {
            continue;
        }
        let score = dot / (sent_energy.sqrt() * rec_energy.sqrt());
        if best.map(|(_, s)| score > s).unwrap_or(true) {
            best = Some((lag, score));
        }
    }
    best
}

/// Measured + estimated round-trip numbers for a real device pair.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LatencyReport {
    /// Correlation lag of the returned signal, in capture-rate frames.
    pub lag_frames: u32,
    /// Device rates the measurement ran at.
    pub output_rate: u32,
    pub input_rate: u32,
    /// lag converted to milliseconds at the input rate.
    pub lag_ms: f64,
    /// Buffer-based estimate (`round_trip_estimate_ms`) for comparison.
    pub estimate_ms: f64,
}

/// Measure the real round-trip: play a metronome click train out the default
/// output, capture the default input, find the dominant lag by correlation.
/// The reference signal is rebuilt locally with the same `Clock` click math
/// the engine plays, so the correlation compares like with like.
///
/// REQUIRES a real loopback (cable, loopback device, or speaker+mic) and the
/// `live-audio` feature — CI runners must never call this. Forces 48 kHz on
/// both streams so the reference and capture share a clock; a device that
/// cannot do 48 kHz fails the open with a typed error.
#[cfg(feature = "live-audio")]
pub fn measure_round_trip(
    requested_buffer: Option<u32>,
    safety_ms: f64,
) -> Result<LatencyReport, super::NativeAudioError> {
    use super::config::round_trip_estimate_ms;
    use super::input::open_input_stream;
    use super::output::open_output_stream;
    use crate::clock::Clock;
    use crate::wasm_api::Engine;
    use std::time::Duration;

    const RATE: u32 = 48_000;
    const CAPTURE_FRAMES: usize = RATE as usize; // 1 second
    const MAX_LAG: usize = RATE as usize / 10; // 100 ms search window
    const CLICK_GAIN: f32 = 0.8;

    let mut engine = Engine::new(RATE as f32, 1, 128);
    engine.set_click(true, CLICK_GAIN);
    engine.play_from(0);
    let out = open_output_stream(None, Some(RATE), requested_buffer, engine)?;
    let inp = open_input_stream(None, Some(RATE), requested_buffer)?;
    let out_rate = out.device_rate;
    let in_rate = inp
        .core()
        .lock()
        .expect("input core poisoned")
        .capture_rate();

    std::thread::sleep(Duration::from_millis(1200));
    let landing = {
        let core = inp.core();
        let mut core = core.lock().expect("input core poisoned");
        let landing = core.landing(RATE);
        core.take_chunks();
        landing
    };
    drop(out);
    drop(inp);

    // Reference: the same click train, rendered locally by the same Clock
    // math (120 bpm, gain matched, block-walked like the core renders).
    let mut clock = Clock::new(RATE as f64, 120.0);
    clock.set_click(true, CLICK_GAIN);
    clock.play(0);
    let mut sent = vec![0.0f32; CAPTURE_FRAMES.min(landing.mono_project_rate.len().max(1))];
    for start in (0..sent.len()).step_by(128) {
        let end = (start + 128).min(sent.len());
        clock.generate_clicks(start as u64, end - start, &mut sent[start..end]);
    }

    let received = &landing.mono_project_rate;
    let (lag, score) = find_loopback_lag(&sent, received, MAX_LAG)
        .ok_or_else(|| super::NativeAudioError::StreamFailed("no signal captured".into()))?;
    if score < 0.3 {
        return Err(super::NativeAudioError::StreamFailed(
            "correlation too weak — connect a loopback or check the input device".into(),
        ));
    }
    Ok(LatencyReport {
        lag_frames: lag as u32,
        output_rate: out_rate,
        input_rate: in_rate,
        lag_ms: samples_to_ms(lag as u64, RATE),
        estimate_ms: round_trip_estimate_ms(
            requested_buffer.unwrap_or(256),
            requested_buffer.unwrap_or(256),
            safety_ms,
            RATE,
        ),
    })
}

/// Frames a measured lag corresponds to at `rate`, rounded (helper for the
/// shell when it wants to place takes by a measured offset).
pub fn lag_frames_to_offset(lag_frames: u32, rate: u32) -> u32 {
    ms_to_samples_rounded(samples_to_ms(u64::from(lag_frames), rate), rate)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pulse_train(n: usize, period: usize, plen: usize) -> Vec<f32> {
        (0..n)
            .map(|i| {
                if i % period < plen {
                    (std::f64::consts::TAU * 1000.0 * i as f64 / 48_000.0).sin() as f32 * 0.7
                } else {
                    0.0
                }
            })
            .collect()
    }

    /// Clean loopback: exact lag recovery.
    #[test]
    fn finds_exact_lag_on_clean_loopback() {
        let sent = pulse_train(8_000, 4_000, 240);
        let lag = 137;
        let mut received = vec![0.0f32; lag];
        received.extend_from_slice(&sent);
        let (found, score) = find_loopback_lag(&sent, &received, 1_000).expect("correlation");
        assert_eq!(found, lag);
        assert!(score > 0.99, "score {score}");
    }

    /// Noisy, attenuated loopback still locks onto the true lag.
    #[test]
    fn finds_lag_under_noise_and_attenuation() {
        let sent = pulse_train(8_000, 4_000, 240);
        let lag = 613;
        let mut received: Vec<f32> = Vec::with_capacity(sent.len() + lag);
        // Deterministic "noise" (no rand dep): alternating small values.
        let mut noise = 0.0f32;
        for i in 0..sent.len() + lag {
            noise = (noise * 0.7) + 0.13 * ((i % 23) as f32 - 11.0).signum() * 0.31;
            let s = if i >= lag { sent[i - lag] * 0.35 } else { 0.0 };
            received.push(s + noise * 0.05);
        }
        let (found, score) = find_loopback_lag(&sent, &received, 1_000).expect("correlation");
        assert_eq!(found, lag);
        assert!(score > 0.3, "score {score}");
    }

    /// Silence in → no correlation, typed None (not a panic, not lag 0).
    #[test]
    fn silence_yields_none() {
        let sent = vec![0.0f32; 4_096];
        let received = vec![0.0f32; 4_096];
        assert!(find_loopback_lag(&sent, &received, 1_000).is_none());
        assert!(find_loopback_lag(&[], &received, 1_000).is_none());
        assert!(find_loopback_lag(&sent, &[], 1_000).is_none());
        assert!(find_loopback_lag(&sent, &received, 0).is_none());
    }

    /// The lag→offset helper round-trips through ms cleanly.
    #[test]
    fn lag_offset_conversion_round_trips() {
        assert_eq!(lag_frames_to_offset(480, 48_000), 480);
        assert_eq!(lag_frames_to_offset(441, 44_100), 441);
    }
}
