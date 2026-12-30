//! ----- record ux 1 ----- Per-track self-monitor transport bus.
//!
//! Carries captured input frames from the cpal INPUT device callback to the
//! cpal OUTPUT device callback, where they mix into the rendered block.
//! This is the native backend's input monitoring (the web backend has the
//! WebAudio mic→destination chain in playback.ts; same audible contract:
//! the user hears the armed input only while a take is armed — the Auto
//! mapping — and owns the headphones warning).
//!
//! Callback rules (both callbacks already take short Mutex locks on their
//! cores, so one short lock here follows the established pattern):
//! - the input side pushes downmixed mono frames; the buffer is bounded —
//!   a stalled/slow output callback drops the OLDEST frames, so memory and
//!   audible delay stay bounded;
//! - the output side consumes exactly what its block needs, zero-filling
//!   shortfalls (production and consumption run at the same device rate —
//!   audio.rs refuses to activate the bus across mismatched rates);
//! - `set_active(false)` clears the buffer: no stale burst when monitoring
//!   re-arms.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

/// Bounded queue of mono frames. 8192 frames ≈ 170 ms at 48 kHz — far more
/// than any healthy output callback backlog, far less than an audible mess.
const CAP_FRAMES: usize = 8192;

struct MonitorState {
    /// Audible gate. `false` = the output callback mixes nothing.
    active: bool,
    /// Captured mono frames, oldest first. Pre-reserved: steady-state
    /// push/pop never allocates in an audio callback.
    buf: VecDeque<f32>,
}

/// Shared between the input stream, the output stream and the control
/// thread (audio.rs). Clone the Arc into both stream builders.
#[derive(Clone)]
pub struct MonitorBus {
    state: Arc<Mutex<MonitorState>>,
}

impl Default for MonitorBus {
    fn default() -> Self {
        Self::new()
    }
}

impl MonitorBus {
    pub fn new() -> Self {
        let mut buf = VecDeque::new();
        buf.reserve_exact(CAP_FRAMES);
        Self {
            state: Arc::new(Mutex::new(MonitorState {
                active: false,
                buf,
            })),
        }
    }

    /// Gate the bus. A transition clears the buffer so a re-arm never
    /// replays stale audio as a burst.
    pub fn set_active(&self, on: bool) {
        let mut s = self.state.lock().expect("monitor bus poisoned");
        if s.active != on {
            s.buf.clear();
        }
        s.active = on;
    }

    pub fn is_active(&self) -> bool {
        self.state.lock().expect("monitor bus poisoned").active
    }

    /// Input side: downmix one interleaved device block to mono frames and
    /// queue them. Inactive = drop on the floor (capture is untouched —
    /// the InputCore records regardless of monitoring). Bounded: oldest
    /// frames drop first when the output side falls behind.
    pub fn push_interleaved(&self, data: &[f32], channels: usize) {
        let mut s = self.state.lock().expect("monitor bus poisoned");
        if !s.active || channels == 0 {
            return;
        }
        for frame in data.chunks_exact(channels) {
            let sum: f32 = frame.iter().sum();
            s.buf.push_back(sum / channels as f32);
            if s.buf.len() > CAP_FRAMES {
                s.buf.pop_front();
            }
        }
    }

    /// Input side, i16 device format (the ladder's fallback): scale to f32
    /// exactly like `InputCore::push_interleaved_i16` before queueing.
    pub fn push_interleaved_i16(&self, data: &[i16], channels: usize) {
        let mut s = self.state.lock().expect("monitor bus poisoned");
        if !s.active || channels == 0 {
            return;
        }
        for frame in data.chunks_exact(channels) {
            let sum: f32 = frame.iter().map(|&v| v as f32 / 32768.0).sum();
            s.buf.push_back(sum / channels as f32);
            if s.buf.len() > CAP_FRAMES {
                s.buf.pop_front();
            }
        }
    }

    /// Input side, already-downmixed mono frame (the InputCore fast path:
    /// `push_frame` hands the (L+R)/2 mix here so the monitor never re-runs
    /// the per-device-format scaling the capture already did). Same bounds
    /// and inactive-drop rules as the interleaved pushes.
    pub fn push_mono(&self, v: f32) {
        let mut s = self.state.lock().expect("monitor bus poisoned");
        if !s.active {
            return;
        }
        s.buf.push_back(v);
        if s.buf.len() > CAP_FRAMES {
            s.buf.pop_front();
        }
    }

    /// Output side: mix up to `out.len() / 2` queued mono frames into the
    /// interleaved stereo block (mic centered, both channels equally).
    /// Shortfalls zero-fill: the queue runs at the input device's pace and
    /// the output block never waits on it.
    pub fn mix_into(&self, out: &mut [f32]) {
        let mut s = self.state.lock().expect("monitor bus poisoned");
        if !s.active {
            return;
        }
        let frames = out.len() / 2;
        for i in 0..frames {
            let v = s.buf.pop_front().unwrap_or(0.0);
            out[i * 2] += v;
            out[i * 2 + 1] += v;
        }
    }

    /// Test/inspection: queued frame count.
    pub fn queued(&self) -> usize {
        self.state.lock().expect("monitor bus poisoned").buf.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inactive_bus_mixes_nothing_and_queues_nothing() {
        let bus = MonitorBus::new();
        bus.push_interleaved(&[0.5, 0.5, 0.25, -0.25], 2);
        assert_eq!(bus.queued(), 0);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert_eq!(out, vec![0.0, 0.0, 0.0, 0.0]);
    }

    #[test]
    fn active_bus_downmixes_mono_and_mixes_centered() {
        let bus = MonitorBus::new();
        bus.set_active(true);
        // 2 frames of stereo: L+R/2 → (0.25+0.75)/2 = 0.5, (-1+1)/2 = 0.
        bus.push_interleaved(&[0.25, 0.75, -1.0, 1.0], 2);
        assert_eq!(bus.queued(), 2);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert!((out[0] - 0.5).abs() < 1e-6 && (out[1] - 0.5).abs() < 1e-6);
        assert!((out[2]).abs() < 1e-6 && (out[3]).abs() < 1e-6);
        assert_eq!(bus.queued(), 0);
    }

    #[test]
    fn i16_push_scales_like_the_capture_path() {
        let bus = MonitorBus::new();
        bus.set_active(true);
        // Mono i16 full-scale positive → 1.0.
        bus.push_interleaved_i16(&[32767], 1);
        let mut out = vec![0.0; 2];
        bus.mix_into(&mut out);
        assert!((out[0] - 32767.0 / 32768.0).abs() < 1e-3);
    }

    #[test]
    fn shortfall_zero_fills_without_panicking() {
        let bus = MonitorBus::new();
        bus.set_active(true);
        bus.push_interleaved(&[0.5, 0.5], 2); // 1 frame queued
        let mut out = vec![0.0; 8]; // 4 frames requested
        bus.mix_into(&mut out);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert_eq!(out[2..], [0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(bus.queued(), 0);
    }

    #[test]
    fn buffer_is_bounded_and_drops_oldest() {
        let bus = MonitorBus::new();
        bus.set_active(true);
        for i in 0..(CAP_FRAMES + 512) {
            bus.push_interleaved(&[i as f32 / 1000.0, 0.0], 2);
        }
        assert_eq!(bus.queued(), CAP_FRAMES);
        // Drop-OLDEST: the 512 overflowing frames evicted frame 0.., so the
        // HEAD is frame 512 — not frame 0, and not the newest frame. Frame
        // i's stored value is (i/1000 + 0)/2 (push_interleaved downmixes).
        let mut out = vec![0.0; 2];
        bus.mix_into(&mut out);
        let head = out[0];
        let expected_head = 512.0 / 1000.0 / 2.0;
        assert!((head - expected_head).abs() < 1e-3);
        // Drain the rest in one block: the TAIL is the LAST pushed frame
        // (CAP_FRAMES + 511), proving the newest audio survives the bound.
        let mut rest = vec![0.0f32; (CAP_FRAMES - 1) * 2];
        bus.mix_into(&mut rest);
        let tail = rest[rest.len() - 1];
        let expected_last = (CAP_FRAMES + 511) as f32 / 1000.0 / 2.0;
        assert!((tail - expected_last).abs() < 1e-3);
    }

    #[test]
    fn deactivate_clears_stale_frames() {
        let bus = MonitorBus::new();
        bus.set_active(true);
        bus.push_interleaved(&[0.9, 0.9, 0.9, 0.9], 2);
        bus.set_active(false);
        assert_eq!(bus.queued(), 0);
        bus.set_active(true);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert_eq!(out, vec![0.0; 4]);
    }

    #[test]
    fn mono_push_matches_the_interleaved_downmix() {
        let bus = MonitorBus::new();
        bus.set_active(true);
        // (L+R)/2 of (0.25, 0.75) = 0.5 — the same frame push_interleaved
        // would produce, but handed over pre-mixed by InputCore.
        bus.push_mono(0.5);
        bus.push_mono(-0.25);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert!((out[0] - 0.5).abs() < 1e-6 && (out[1] - 0.5).abs() < 1e-6);
        assert!((out[2] + 0.25).abs() < 1e-6 && (out[3] + 0.25).abs() < 1e-6);
    }

    #[test]
    fn odd_device_blocks_downmix_to_the_frame_boundary() {
        let bus = MonitorBus::new();
        bus.set_active(true);
        // 3 channels, 2 full frames + 1 dangling sample (chunks_exact drops it).
        bus.push_interleaved(&[0.0, 0.3, 0.6, 1.0, 1.0, 1.0, 99.0], 3);
        assert_eq!(bus.queued(), 2);
        let mut out = vec![0.0; 4];
        bus.mix_into(&mut out);
        assert!((out[0] - 0.3).abs() < 1e-6); // mean(0, .3, .6)
        assert!((out[2] - 1.0).abs() < 1e-6); // mean(1, 1, 1)
    }
}
