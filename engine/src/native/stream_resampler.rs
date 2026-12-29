//! Streaming wrapper around the offline windowed-sinc resampler
//! (`crate::dsp::resampler`).
//!
//! The offline kernel converts a whole buffer at once. A realtime device
//! stream arrives in small pulls, so this wrapper keeps the SAME kernel
//! (identical constants `HALF`/`BETA`, identical per-output weight math in
//! identical f64 evaluation order) with carried history and a global output
//! counter — which makes a streamed conversion BIT-IDENTICAL to
//! `resample_interleaved` over the whole stream (the integration test proves
//! it with odd chunk boundaries).
//!
//! Rates equal → passthrough mode: straight copies, zero kernel lag, bounded
//! memory. Different rates → kernel mode: output lags input by HALF frames
//! (24 @ 48 kHz = 0.5 ms — included in the latency estimate's safety term).

use crate::dsp::resampler::{bessel_i0, BETA, HALF};

/// Consumed-source frames before a drain compaction (memory bound).
const DRAIN_THRESHOLD: usize = 65_536;

pub struct StreamingResampler {
    channels: usize,
    /// Input frames per output frame (`src/dst`); 1.0 in passthrough.
    step: f64,
    passthrough: bool,
    src_rate: u32,
    dst_rate: u32,
    /// Kernel cutoff as a fraction of input Nyquist (<= 1), as in the
    /// offline kernel: `min(src,dst)/2 / (src/2)`.
    cutoff: f64,
    /// Interleaved source frames, global index = `origin + local index`.
    src: Vec<f32>,
    /// Global frame index of `src[0]` (compaction offset).
    origin: u64,
    /// Passthrough: frames consumed from `src`.
    read: usize,
    /// Global count of output frames emitted so far.
    n_out: u64,
    /// After `end_of_stream()`: total output frames we will ever emit
    /// (round(source_frames * dst/src) — zero drift, as offline).
    total_out: Option<u64>,
}

impl StreamingResampler {
    pub fn new(channels: usize, src_rate: u32, dst_rate: u32) -> Self {
        let ch = channels.max(1);
        let passthrough = src_rate == dst_rate || src_rate == 0 || dst_rate == 0;
        let step = if passthrough {
            1.0
        } else {
            f64::from(src_rate) / f64::from(dst_rate)
        };
        let cutoff = if passthrough {
            1.0
        } else {
            (f64::from(dst_rate.min(src_rate)) / 2.0) / (f64::from(src_rate) / 2.0)
        };
        Self {
            channels: ch,
            step,
            passthrough,
            src_rate,
            dst_rate,
            cutoff,
            src: Vec::new(),
            origin: 0,
            read: 0,
            n_out: 0,
            total_out: None,
        }
    }

    /// Append interleaved source frames (len must be a multiple of channels).
    pub fn push(&mut self, interleaved: &[f32]) {
        debug_assert_eq!(
            interleaved.len() % self.channels,
            0,
            "streaming resampler fed a partial frame"
        );
        self.src.extend_from_slice(interleaved);
    }

    /// Mark the source finished: remaining outputs flush with zero edge
    /// padding, exactly like the offline kernel at the buffer tail. Total
    /// output = round(GLOBAL source frames * dst/src) — zero drift, as
    /// offline, compaction included.
    pub fn end_of_stream(&mut self) {
        if self.total_out.is_none() {
            let total = if self.passthrough {
                self.origin + self.src_frames() as u64
            } else {
                // Same expression shape as the offline kernel
                // (`frames * dst / src`, multiply first) so the length lands
                // on the same integer even at exact .5 boundaries.
                ((self.origin + self.src_frames() as u64) as f64 * f64::from(self.dst_rate)
                    / f64::from(self.src_rate))
                .round() as u64
            };
            self.total_out = Some(total);
        }
    }

    /// Pull output frames into `out` (interleaved, len a multiple of
    /// channels). Returns the number of FRAMES written; may be less than
    /// requested mid-stream (kernel window not yet filled) and stops at the
    /// exact total after `end_of_stream()`.
    pub fn pull(&mut self, out: &mut [f32]) -> usize {
        if self.passthrough {
            self.pull_passthrough(out)
        } else {
            self.pull_kernel(out)
        }
    }

    fn pull_passthrough(&mut self, out: &mut [f32]) -> usize {
        let ch = self.channels;
        let available = self.src_frames().saturating_sub(self.read);
        let want = out.len() / ch;
        let frames = available.min(want);
        if frames > 0 {
            let from = self.read * ch;
            out[..frames * ch].copy_from_slice(&self.src[from..from + frames * ch]);
            self.read += frames;
        }
        if self.read >= DRAIN_THRESHOLD {
            self.src.drain(..self.read * ch);
            self.origin += self.read as u64;
            self.read = 0;
        }
        frames
    }

    fn pull_kernel(&mut self, out: &mut [f32]) -> usize {
        let ch = self.channels;
        let mut written = 0usize;
        loop {
            if written == out.len() / ch {
                break;
            }
            if let Some(total) = self.total_out {
                if self.n_out >= total {
                    break;
                }
            } else if self.emittable_kernel_frames() == 0 {
                break;
            }
            let n = self.n_out;
            let t = n as f64 * self.step;
            let base = t.floor() as isize;
            for c in 0..ch {
                let mut acc = 0.0f64;
                let mut wsum = 0.0f64;
                for k in -(HALF as isize)..=(HALF as isize) {
                    let idx = base + k; // global input frame index
                    let x = t - idx as f64;
                    let sinc = if x.abs() < 1e-12 {
                        self.cutoff
                    } else {
                        let a = std::f64::consts::PI * self.cutoff * x;
                        (self.cutoff * a.sin()) / a
                    };
                    let u = x * (1.0 / (HALF as f64));
                    let win = if u.abs() >= 1.0 {
                        0.0
                    } else {
                        bessel_i0(BETA * (1.0 - u * u).sqrt()) / i0_cache()
                    };
                    let w = sinc * win;
                    acc += self.sample_at(idx, c) * w;
                    wsum += w;
                }
                let slot = written * ch + c;
                out[slot] = if wsum.abs() > 1e-12 {
                    (acc / wsum) as f32
                } else {
                    0.0
                };
            }
            self.n_out += 1;
            written += 1;
        }
        self.maybe_compact_kernel();
        written
    }

    /// One source sample with zero padding outside the received range —
    /// identical semantics to `dsp::resampler::sample_at` at the buffer edges.
    #[inline]
    fn sample_at(&self, global_idx: isize, c: usize) -> f64 {
        if global_idx < 0 {
            return 0.0;
        }
        let local = global_idx - self.origin as isize;
        if local < 0 || local as usize >= self.src_frames() {
            return 0.0;
        }
        self.src[local as usize * self.channels + c] as f64
    }

    /// Number of output frames emittable right now without end padding:
    /// output `n` needs source frames up to `floor(n*step) + HALF`, counted
    /// against the GLOBAL stream end (`origin` + retained frames).
    fn emittable_kernel_frames(&self) -> u64 {
        let received_end = (self.origin + self.src_frames() as u64) as i64;
        // First global n whose window reaches past the received audio.
        let first_blocked = (((received_end - HALF as i64) as f64) / self.step).ceil();
        let first_blocked = if first_blocked < 0.0 {
            0.0
        } else {
            first_blocked
        };
        let first_blocked = first_blocked as u64;
        first_blocked.saturating_sub(self.n_out)
    }

    /// Trim consumed history once the buffer grows past the drain threshold.
    /// Future output `n` can only read `floor(n*step) - HALF` and newer, so
    /// everything below that is dead weight. Values are unchanged — only
    /// indexing shifts (`origin`), so bit-parity with the offline kernel holds.
    fn maybe_compact_kernel(&mut self) {
        if self.src.len() / self.channels <= DRAIN_THRESHOLD {
            return;
        }
        let oldest_needed = ((self.n_out as f64 * self.step).floor() as i64 - HALF as i64)
            .max(self.origin as i64)
            .max(0) as u64;
        if oldest_needed > self.origin {
            let drop_frames = (oldest_needed - self.origin) as usize;
            self.src
                .drain(..drop_frames.min(self.src_frames()) * self.channels);
            self.origin = oldest_needed;
        }
    }

    fn src_frames(&self) -> usize {
        self.src.len() / self.channels
    }

    /// Output frames emitted so far (== frames handed to the device).
    pub fn frames_emitted(&self) -> u64 {
        self.n_out
    }

    /// Source (project-rate) position covered by the emitted output:
    /// `floor(frames_emitted * step)` — at equal rates this equals the frames
    /// written, so the position clock always derives from samples written.
    pub fn source_position(&self) -> u64 {
        if self.passthrough {
            self.origin + self.read as u64
        } else {
            (self.n_out as f64 * self.step).floor() as u64
        }
    }

    /// Forget all stream history and return to the just-constructed state:
    /// empty source buffer, zeroed cursors, `source_position() == 0`. The
    /// transport flush uses this after a seek: the shell re-anchors its
    /// position math to the new clock instead of draining stale kernel
    /// history from before the jump. Channels/rates/cutoff are unchanged —
    /// only the stream state resets.
    pub fn reset(&mut self) {
        self.src.clear();
        self.origin = 0;
        self.read = 0;
        self.n_out = 0;
        self.total_out = None;
    }

    pub fn passthrough(&self) -> bool {
        self.passthrough
    }
}

// Cache for the Kaiser normalization constant (i0(BETA) is constant per
// process and expensive enough to hoist out of the sample loop).
use std::sync::OnceLock;
static I0: OnceLock<f64> = OnceLock::new();
#[inline]
fn i0_cache() -> f64 {
    *I0.get_or_init(|| bessel_i0(BETA))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::resampler::resample_interleaved;

    fn tone(freq: f64, rate: f64, frames: usize, amp: f32) -> Vec<f32> {
        (0..frames)
            .map(|i| (std::f64::consts::TAU * freq * i as f64 / rate).sin() as f32 * amp)
            .collect()
    }

    /// Streamed 48k→44.1k must be BIT-IDENTICAL to the offline whole-buffer
    /// conversion — odd push/pull sizes, compaction active, end flush.
    #[test]
    fn streaming_kernel_matches_offline_bit_exact() {
        for &(push_frames, pull_frames) in &[(333usize, 257usize), (1, 1), (997, 128)] {
            let src = tone(1000.0, 48_000.0, 9_000, 0.5);
            let mut sr = StreamingResampler::new(1, 48_000, 44_100);
            let mut got: Vec<f32> = Vec::new();
            for chunk in src.chunks(push_frames) {
                sr.push(chunk);
                loop {
                    let mut out = vec![0.0f32; pull_frames];
                    let n = sr.pull(&mut out);
                    got.extend_from_slice(&out[..n]);
                    if n == 0 {
                        break;
                    }
                }
            }
            sr.end_of_stream();
            loop {
                let mut out = vec![0.0f32; 4096];
                let n = sr.pull(&mut out);
                got.extend_from_slice(&out[..n]);
                if n == 0 {
                    break;
                }
            }
            let want = resample_interleaved(&src, 1, 48_000, 44_100);
            assert_eq!(
                got.len(),
                want.len(),
                "push={push_frames} pull={pull_frames}"
            );
            for (i, (a, b)) in got.iter().zip(want.iter()).enumerate() {
                assert_eq!(a, b, "push={push_frames} pull={pull_frames} sample {i}");
            }
        }
    }

    /// Inverse direction (44.1k→48k, the "device upsamples the project" case).
    #[test]
    fn streaming_kernel_inverse_direction_bit_exact() {
        let src = tone(440.0, 44_100.0, 8_820, 0.4);
        let mut sr = StreamingResampler::new(1, 44_100, 48_000);
        let mut got: Vec<f32> = Vec::new();
        for chunk in src.chunks(147) {
            sr.push(chunk);
            let mut out = vec![0.0f32; 96];
            loop {
                let n = sr.pull(&mut out);
                got.extend_from_slice(&out[..n]);
                if n == 0 {
                    break;
                }
            }
        }
        sr.end_of_stream();
        loop {
            let mut out = vec![0.0f32; 4096];
            let n = sr.pull(&mut out);
            got.extend_from_slice(&out[..n]);
            if n == 0 {
                break;
            }
        }
        let want = resample_interleaved(&src, 1, 44_100, 48_000);
        assert_eq!(got, want);
    }

    /// Stereo stays per-channel exact (interleaved kernel, same as offline).
    #[test]
    fn streaming_kernel_stereo_bit_exact() {
        let frames = 6_000usize;
        let mut src = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            src.push((std::f64::consts::TAU * 500.0 * i as f64 / 48_000.0).sin() as f32 * 0.3);
            src.push((std::f64::consts::TAU * 700.0 * i as f64 / 48_000.0).sin() as f32 * 0.6);
        }
        let mut sr = StreamingResampler::new(2, 48_000, 44_100);
        let mut got: Vec<f32> = Vec::new();
        for chunk in src.chunks(2 * 211) {
            sr.push(chunk);
            let mut out = vec![0.0f32; 2 * 173];
            loop {
                let n = sr.pull(&mut out);
                got.extend_from_slice(&out[..n * 2]);
                if n == 0 {
                    break;
                }
            }
        }
        sr.end_of_stream();
        loop {
            let mut out = vec![0.0f32; 8192];
            let n = sr.pull(&mut out);
            got.extend_from_slice(&out[..n * 2]);
            if n == 0 {
                break;
            }
        }
        let want = resample_interleaved(&src, 2, 48_000, 44_100);
        assert_eq!(got, want);
    }

    /// Equal rates: pure passthrough, exact identity, bounded memory.
    #[test]
    fn passthrough_equal_rate_is_identity() {
        let src: Vec<f32> = (0..20_000).map(|i| (i % 7) as f32 * 0.1).collect();
        let mut sr = StreamingResampler::new(1, 48_000, 48_000);
        assert!(sr.passthrough());
        let mut got = Vec::new();
        for chunk in src.chunks(1234) {
            sr.push(chunk);
            let mut out = vec![0.0f32; 777];
            loop {
                let n = sr.pull(&mut out);
                got.extend_from_slice(&out[..n]);
                if n == 0 {
                    break;
                }
            }
        }
        assert_eq!(got, src);
    }

    /// Mid-stream pulls never over-emit: total emitted ≤ offline length until
    /// the end flush, and the flushed total lands exactly on round(N*dst/src).
    #[test]
    fn output_length_is_exact_and_zero_drift() {
        let src = tone(250.0, 48_000.0, 60_000, 0.3);
        let mut sr = StreamingResampler::new(1, 48_000, 44_100);
        let mut mid = 0u64;
        for chunk in src.chunks(480) {
            sr.push(chunk);
            let mut out = vec![0.0f32; 4096];
            loop {
                let n = sr.pull(&mut out);
                mid += n as u64;
                if n == 0 {
                    break;
                }
            }
        }
        sr.end_of_stream();
        let mut tail = 0u64;
        loop {
            let mut out = vec![0.0f32; 4096];
            let n = sr.pull(&mut out);
            tail += n as u64;
            if n == 0 {
                break;
            }
        }
        let total = (60_000.0f64 * 44_100.0 / 48_000.0).round() as u64;
        assert_eq!(mid + tail, total);
        // End flush must be bounded: at most HALF+2 frames come out after end.
        assert!(tail <= (HALF as u64) + 2, "flush tail {tail} too long");
    }

    /// Long stream (100k frames) with compaction active mid-flight — proves
    /// history trimming never changes a value (bit-exact vs offline).
    #[test]
    fn streaming_kernel_survives_history_compaction_bit_exact() {
        let src = tone(310.0, 48_000.0, 100_000, 0.45);
        let mut sr = StreamingResampler::new(1, 48_000, 44_100);
        let mut got: Vec<f32> = Vec::new();
        for chunk in src.chunks(4096) {
            sr.push(chunk);
            let mut out = vec![0.0f32; 512];
            loop {
                let n = sr.pull(&mut out);
                got.extend_from_slice(&out[..n]);
                if n == 0 {
                    break;
                }
            }
        }
        sr.end_of_stream();
        loop {
            let mut out = vec![0.0f32; 4096];
            let n = sr.pull(&mut out);
            got.extend_from_slice(&out[..n]);
            if n == 0 {
                break;
            }
        }
        let want = resample_interleaved(&src, 1, 48_000, 44_100);
        assert_eq!(got, want);
    }

    /// Silence in, silence out (no NaN/inf through the kernel).
    #[test]
    fn silence_stays_silent() {
        let src = vec![0.0f32; 24_000];
        let mut sr = StreamingResampler::new(1, 48_000, 44_100);
        sr.push(&src);
        sr.end_of_stream();
        let mut got = Vec::new();
        loop {
            let mut out = vec![0.0f32; 4096];
            let n = sr.pull(&mut out);
            got.extend_from_slice(&out[..n]);
            if n == 0 {
                break;
            }
        }
        assert_eq!(got.len(), 22_050);
        assert!(got.iter().all(|v| v.abs() < 1e-6));
    }
}
