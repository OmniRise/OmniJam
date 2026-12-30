//! ----- rec depth ----- In-app loopback latency probe (wave 5).
//!
//! Measures the REAL round-trip of the app's own device pair: mix a click
//! burst into the live OUTPUT callback, capture the INPUT meanwhile, then
//! correlate the captured audio against the emitted burst. The lag finder
//! is `super::latency::find_loopback_lag` (pure, already tested) — this
//! module adds the shared probe the two audio callbacks feed plus the
//! reading (lag → ms, honest notes when the measurement cannot be trusted).
//!
//! Why a shared probe instead of `latency::measure_round_trip`: that one
//! opens its OWN device pair behind `live-audio` — right for CI-adjacent
//! hardware benches, wrong inside the running shell (the app already owns
//! open streams, and the user picked them). The probe attaches to the SAME
//! cores the MonitorBus uses (audio.rs clones one Arc into both stream
//! builders at every (re)open).
//!
//! Callback rules (mirrors monitor.rs):
//! - both methods short-lock one Mutex and no-op when inactive — Off/Auto
//!   costs one early-return in the callbacks;
//! - the capture side is bounded (`CAP_MAX_FRAMES` ≈ 2 s) so a stalled
//!   finish() cannot grow memory;
//! - `arm()` resets every clock, so back-to-back tests start clean.
//!
//! Accuracy: the emission index is counted on the OUTPUT frame clock, the
//! arrival index on the INPUT frame clock. Equal device rates are enforced
//! by the shell before arming, so sample arithmetic is exact; the residual
//! unknown is the callback PHASE between the two clocks (± one audio
//! block). Documented in the founder checklist: measure at a small buffer
//! for a tight number; the result rounds to whole ms.

use super::latency::find_loopback_lag;
use std::sync::{Arc, Mutex};

/// Captured-mono cap: 2 s at 96 kHz — far more than the ~1.5 s test needs,
/// small enough that an abandoned probe cannot matter.
const CAP_MAX_FRAMES: usize = 96_000 * 2;

/// The probe waits this many OUTPUT frames before emitting the click, so
/// device startup garbage (driver warm-up, first-block glitches) never
/// precedes the reference burst in the capture.
pub const WARMUP_FRAMES: u64 = 9_600; // 200 ms at 48 kHz

/// Correlation search window: round trips past 600 ms are not a "latency"
/// anymore — report the failure honestly instead of locking onto noise.
const MAX_LAG: usize = 28_800; // 600 ms at 48 kHz

/// Minimum normalized-correlation score to trust a lag (`latency.rs`
/// uses the same bar in `measure_round_trip`).
pub const MIN_SCORE: f64 = 0.3;

struct ProbeState {
    /// Measurement gate. `false` = both callbacks no-op.
    active: bool,
    /// Device rate both sides run at (the shell refuses to arm across a
    /// mismatch, so one rate serves both clocks).
    rate: u32,
    /// The emitted reference burst (mono, `rate` domain).
    click: Vec<f32>,
    /// Next index into `click` to emit.
    click_pos: usize,
    /// OUTPUT frame clock: frames mixed since `arm()`.
    out_frames: u64,
    /// OUTPUT frame index where the first click sample left, if it did.
    emit_at: Option<u64>,
    /// INPUT mono capture since `arm()`, bounded.
    captured: Vec<f32>,
}

/// The reading of one finished measurement — everything the shell needs to
/// render the result line and the Apply button state.
#[derive(Clone, Debug, PartialEq)]
pub struct LoopbackReading {
    /// Measured round trip in ms when trustworthy, else `None`.
    pub measured_ms: Option<f64>,
    /// Normalized correlation score of the found lag, 0 when none.
    pub confidence: f64,
    /// '' when the measurement stands; else the honest reason it does not.
    pub note: String,
}

/// Shared between the input stream, the output stream and the control
/// thread (audio.rs). Clone the Arc into both stream builders, exactly like
/// the MonitorBus.
#[derive(Clone)]
pub struct LoopbackProbe {
    state: Arc<Mutex<ProbeState>>,
}

/// The emitted click: 10 ms of 1 kHz sine with cosine fade edges — sharp
/// enough to correlate sample-exact, band-limited enough to survive a
/// cheap speaker→mic air path without aliasing junk.
pub fn click_pulse(rate: u32) -> Vec<f32> {
    let n = (rate as usize / 100).max(64); // 10 ms
    let mut v = Vec::with_capacity(n);
    for i in 0..n {
        let t = i as f64 / rate as f64;
        // Raised-cosine fades at both ends kill the spectral splatter a
        // hard on/off edge would put into the correlation window.
        let edge = if i < 32 {
            let f = i as f64 / 32.0;
            0.5 - 0.5 * (std::f64::consts::PI * f).cos()
        } else if i >= n - 32 {
            let f = (i - (n - 32)) as f64 / 32.0;
            0.5 + 0.5 * (std::f64::consts::PI * f).cos()
        } else {
            1.0
        };
        let s = (std::f64::consts::TAU * 1000.0 * t).sin() * 0.8;
        v.push((s * edge) as f32);
    }
    v
}

impl LoopbackProbe {
    pub fn new(rate: u32) -> Self {
        Self {
            state: Arc::new(Mutex::new(ProbeState {
                active: false,
                rate: rate.max(8000),
                click: click_pulse(rate.max(8000)),
                click_pos: 0,
                out_frames: 0,
                emit_at: None,
                captured: Vec::new(),
            })),
        }
    }

    /// Begin a measurement: reset both clocks, activate the feed gates.
    /// Called on the control thread inside the arming `run()` closure, so
    /// callbacks observe a consistent reset through the state mutex.
    pub fn arm(&self) {
        let mut s = self.state.lock().expect("loopback probe poisoned");
        s.active = true;
        s.click_pos = 0;
        s.out_frames = 0;
        s.emit_at = None;
        s.captured.clear();
        s.captured.reserve(CAP_MAX_FRAMES);
    }

    pub fn is_active(&self) -> bool {
        self.state.lock().expect("loopback probe poisoned").active
    }

    /// OUTPUT side: mix the click into one interleaved stereo block once the
    /// warmup has passed; count the frame clock either way. Inactive = no-op.
    pub fn mix_click(&self, out: &mut [f32]) {
        let mut s = self.state.lock().expect("loopback probe poisoned");
        if !s.active {
            return;
        }
        let frames = out.len() / 2;
        for i in 0..frames {
            let idx = s.out_frames + i as u64;
            if idx >= WARMUP_FRAMES && s.click_pos < s.click.len() {
                if s.emit_at.is_none() {
                    s.emit_at = Some(idx);
                }
                let v = s.click[s.click_pos];
                s.click_pos += 1;
                out[i * 2] += v;
                out[i * 2 + 1] += v;
            }
        }
        s.out_frames += frames as u64;
    }

    /// INPUT side: one mono frame (the same (L+R)/2 downmix the capture and
    /// the monitor use). Inactive or full = drop.
    pub fn feed_mono(&self, v: f32) {
        let mut s = self.state.lock().expect("loopback probe poisoned");
        if !s.active || s.captured.len() >= CAP_MAX_FRAMES {
            return;
        }
        s.captured.push(v);
    }

    /// End the measurement and correlate. Deactivates the probe, so later
    /// callbacks no-op until the next `arm()`.
    pub fn finish(&self) -> LoopbackReading {
        let mut s = self.state.lock().expect("loopback probe poisoned");
        s.active = false;
        let rate = s.rate;
        let Some(emit_at) = s.emit_at else {
            return LoopbackReading {
                measured_ms: None,
                confidence: 0.0,
                note: "the click never reached the output — no output stream is mixing"
                    .to_string(),
            };
        };
        let Some((lag, score)) = find_loopback_lag(&s.click, &s.captured, MAX_LAG) else {
            return LoopbackReading {
                measured_ms: None,
                confidence: 0.0,
                note: "no signal captured — connect a loopback (cable or speaker→mic)".to_string(),
            };
        };
        if score < MIN_SCORE {
            return LoopbackReading {
                measured_ms: None,
                confidence: score,
                note: "correlation too weak — quiet room, direct cable loopback works best"
                    .to_string(),
            };
        }
        // The arrival index is INPUT-clock; emission is OUTPUT-clock. Equal
        // rates make the subtraction exact up to the ± one-block callback
        // phase documented in the module header.
        let measured = lag as i64 - emit_at as i64;
        if measured < 0 {
            return LoopbackReading {
                measured_ms: None,
                confidence: score,
                note: "the echo landed before the emission index — callback-phase skew, rerun"
                    .to_string(),
            };
        }
        LoopbackReading {
            measured_ms: Some((measured as f64 / f64::from(rate)) * 1000.0),
            confidence: score,
            note: String::new(),
        }
    }

    /// Test/inspection: captured frame count.
    pub fn captured_len(&self) -> usize {
        self.state
            .lock()
            .expect("loopback probe poisoned")
            .captured
            .len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48_000;

    /// Drive the probe exactly the way the real callbacks would: `blocks`
    /// output blocks of `bf` frames each; the input side hears silence until
    /// the emission index, then the burst delayed by `lag` frames at
    /// `atten` gain — the offline pattern every engine test uses.
    fn drive(probe: &LoopbackProbe, blocks: usize, bf: usize, lag: usize, atten: f32) {
        let click = click_pulse(RATE);
        let emit = WARMUP_FRAMES as usize; // deterministic: first idx ≥ warmup
        for b in 0..blocks {
            let mut out = vec![0.0f32; bf * 2];
            probe.mix_click(&mut out);
            for f in 0..bf {
                let idx = b * bf + f;
                let v = if idx >= emit + lag && idx < emit + lag + click.len() {
                    click[idx - emit - lag] * atten
                } else {
                    0.0
                };
                probe.feed_mono(v);
            }
        }
    }

    #[test]
    fn pulse_is_bounded_and_fades_to_silence() {
        let click = click_pulse(RATE);
        assert_eq!(click.len(), 480); // 10 ms at 48 kHz
        assert!(click[0].abs() < 1e-3, "fade-in starts silent");
        assert!(click[click.len() - 1].abs() < 1e-3, "fade-out ends silent");
        let peak = click.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!((peak - 0.8).abs() < 0.05, "peak ≈ 0.8, got {peak}");
    }

    #[test]
    fn clean_synthetic_loopback_recovers_the_lag_exactly() {
        let probe = LoopbackProbe::new(RATE);
        probe.arm();
        // 32 × 512 = 16384 frames covers warmup (9600) + burst (480) with
        // room; the copy arrives 2_137 frames after the emission index.
        drive(&probe, 32, 512, 2_137, 0.5);
        let reading = probe.finish();
        let ms = reading.measured_ms.expect("clean loopback must measure");
        let expected = 2_137.0 / f64::from(RATE) * 1000.0;
        assert!(
            (ms - expected).abs() < 0.01,
            "measured {ms} ms, expected {expected} ms"
        );
        assert!(reading.confidence > 0.99, "clean score, got {}", reading.confidence);
        assert_eq!(reading.note, "");
    }

    #[test]
    fn noisy_attenuated_loopback_still_measures() {
        let probe = LoopbackProbe::new(RATE);
        probe.arm();
        // Same drive, then overlay a deterministic noise walk on the input.
        drive(&probe, 32, 512, 613, 0.35);
        let s = probe.clone();
        // Noise rides AFTER the burst frames: the walk corrupts a late tail
        // of the capture the same way a noisy room would.
        let mut n = 0.0f32;
        for i in 0..8_192 {
            n = (n * 0.7) + 0.13 * ((i % 17) as f32 - 8.0).signum() * 0.31;
            s.feed_mono(n * 0.04);
        }
        let reading = probe.finish();
        assert!(
            reading.measured_ms.is_some(),
            "noisy loopback measures, note: {}",
            reading.note
        );
        assert!(reading.confidence > MIN_SCORE, "score {}", reading.confidence);
    }

    #[test]
    fn silence_reports_a_honest_failure() {
        let probe = LoopbackProbe::new(RATE);
        probe.arm();
        // Warmup passes, click emits, but the input hears nothing.
        for _ in 0..24_000 {
            let mut out = [0.0f32; 2];
            probe.mix_click(&mut out);
            probe.feed_mono(0.0);
        }
        let reading = probe.finish();
        assert_eq!(reading.measured_ms, None);
        assert!(reading.note.contains("no signal"), "note: {}", reading.note);
    }

    #[test]
    fn inactive_probe_noops_and_arm_resets() {
        let probe = LoopbackProbe::new(RATE);
        let mut out = [0.0f32; 512];
        probe.mix_click(&mut out); // inactive: nothing
        assert_eq!(probe.captured_len(), 0);
        probe.arm();
        probe.feed_mono(0.5);
        assert_eq!(probe.captured_len(), 1);
        probe.arm(); // reset clears
        assert_eq!(probe.captured_len(), 0);
        assert!(probe.is_active());
        let reading = probe.finish(); // no emission: honest note, no panic
        assert_eq!(reading.measured_ms, None);
        assert!(!probe.is_active());
    }

    #[test]
    fn capture_is_bounded() {
        let probe = LoopbackProbe::new(RATE);
        probe.arm();
        for i in 0..(CAP_MAX_FRAMES + 4_096) {
            probe.feed_mono(i as f32 * 0.001);
        }
        assert_eq!(probe.captured_len(), CAP_MAX_FRAMES);
    }
}
