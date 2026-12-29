//! Buffer-size and latency math for the native host. Pure functions only —
//! everything here is unit-tested without hardware.
//!
//! Conventions: `samples`/`frames` always mean FRAMES (per channel) unless a
//! name says `samples`; sample rates are Hz; ms are f64 milliseconds.

use cpal::SupportedBufferSize;

/// Reference project rate of the OmniJam engine. The graph renders at the
/// rate the `Engine` was built with — this constant documents the default
/// the UI uses (48 kHz) and is what a forced 44.1 kHz device gets resampled
/// down to via `StreamingResampler`.
pub const PROJECT_SAMPLE_RATE: u32 = 48_000;

/// A device's supported buffer-size window (frames). `Unknown` hosts map to
/// `None` — you cannot pin a buffer size on them, so don't pretend to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BufferConfig {
    pub min_frames: u32,
    pub max_frames: u32,
}

impl BufferConfig {
    /// Extract a clampable window from a cpal config range. `Unknown` →
    /// `None` (the host gives no buffer-size control before starting).
    pub fn from_supported(supported: SupportedBufferSize) -> Option<Self> {
        match supported {
            SupportedBufferSize::Range { min, max } => Some(Self {
                min_frames: min,
                max_frames: max,
            }),
            SupportedBufferSize::Unknown => None,
        }
    }

    /// Clamp a requested buffer size into the device window. Defensive against
    /// hosts reporting an inverted window: normalize (min, max) first, so a
    /// hostile min>max still produces a value inside the real span.
    pub fn clamp(&self, requested: u32) -> u32 {
        let (min, max) = if self.min_frames <= self.max_frames {
            (self.min_frames, self.max_frames)
        } else {
            (self.max_frames, self.min_frames)
        };
        requested.clamp(min, max)
    }
}

/// Frames → milliseconds.
pub fn samples_to_ms(samples: u64, sample_rate: u32) -> f64 {
    if sample_rate == 0 {
        return 0.0;
    }
    (samples as f64) * 1000.0 / f64::from(sample_rate)
}

/// Milliseconds → frames, rounded half-up (the usual "10 ms at 48 kHz = 480"
/// convention). Saturates instead of panicking on absurd inputs.
pub fn ms_to_samples_rounded(ms: f64, sample_rate: u32) -> u32 {
    if sample_rate == 0 || ms <= 0.0 || !ms.is_finite() {
        return 0;
    }
    let raw = ms * f64::from(sample_rate) / 1000.0;
    if raw >= u32::MAX as f64 {
        return u32::MAX;
    }
    raw.round() as u32
}

/// Estimated round-trip latency: input buffer drain + output buffer fill +
/// a configurable safety margin (device-driver jitter that the buffers can't
/// describe). All terms are frames of the SAME clock, converted at `rate`.
pub fn round_trip_estimate_ms(
    input_buffer_frames: u32,
    output_buffer_frames: u32,
    safety_ms: f64,
    sample_rate: u32,
) -> f64 {
    let total_frames = u64::from(input_buffer_frames) + u64::from(output_buffer_frames);
    samples_to_ms(total_frames, sample_rate) + safety_ms.max(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_into_the_device_window() {
        let cfg = BufferConfig {
            min_frames: 64,
            max_frames: 1024,
        };
        assert_eq!(cfg.clamp(128), 128);
        assert_eq!(cfg.clamp(16), 64);
        assert_eq!(cfg.clamp(4096), 1024);
        assert_eq!(cfg.clamp(1024), 1024);
    }

    #[test]
    fn clamps_defensively_when_host_reports_inverted_window() {
        let cfg = BufferConfig {
            min_frames: 1024,
            max_frames: 64,
        };
        assert_eq!(cfg.clamp(0), 64);
        assert_eq!(cfg.clamp(500), 500);
        assert_eq!(cfg.clamp(2000), 1024);
    }

    #[test]
    fn conversions_hit_the_documented_points() {
        assert_eq!(ms_to_samples_rounded(10.0, 48_000), 480);
        assert_eq!(ms_to_samples_rounded(10.0, 44_100), 441);
        assert_eq!(samples_to_ms(480, 48_000), 10.0);
        assert_eq!(samples_to_ms(441, 44_100), 10.0);
        assert_eq!(ms_to_samples_rounded(-1.0, 48_000), 0);
        assert_eq!(ms_to_samples_rounded(f64::INFINITY, 48_000), 0);
        assert_eq!(ms_to_samples_rounded(1e12, 48_000), u32::MAX);
    }

    #[test]
    fn round_trip_estimate_sums_buffers_plus_safety() {
        // (128 + 256) frames @ 48 kHz = 8 ms, + 5 ms safety.
        let est = round_trip_estimate_ms(128, 256, 5.0, 48_000);
        assert!((est - 13.0).abs() < 1e-9, "got {est}");
        // Safety never lowers the estimate.
        assert_eq!(round_trip_estimate_ms(128, 256, -3.0, 48_000), 8.0);
    }
}
