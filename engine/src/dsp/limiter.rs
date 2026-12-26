//! Lookahead brickwall limiter (stereo-linked).
//!
//! A 5 ms lookahead delay lets the gain computer see the peaks before they
//! reach the output; the gain descends within one lookahead window and rises
//! with the release time. Window peak is recomputed per sample from the
//! preallocated lookahead buffer (allocation-free, deterministic).

#[derive(Clone, Debug)]
pub struct Limiter {
    sample_rate: f32,
    ceiling: f32,
    release_s: f32,
    len: usize,
    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    write: usize,
    gain: f32,
}

impl Limiter {
    pub fn new(sample_rate: f32, lookahead_s: f32, ceiling: f32) -> Self {
        let sr = sample_rate.max(1.0);
        let len = ((sr * lookahead_s.clamp(0.0005, 0.05)).floor() as usize).max(8);
        Self {
            sample_rate: sr,
            ceiling: ceiling.clamp(0.1, 1.0),
            release_s: 0.05,
            len,
            buf_l: vec![0.0; len],
            buf_r: vec![0.0; len],
            write: 0,
            gain: 1.0,
        }
    }

    /// Set the output ceiling (linear amplitude).
    pub fn set_ceiling(&mut self, ceiling: f32) {
        self.ceiling = ceiling.clamp(0.1, 1.0);
    }

    pub fn reset(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.write = 0;
        self.gain = 1.0;
    }

    /// Process one interleaved stereo block in place.
    pub fn process_block(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len().min(r.len());
        // Descend to the target so it is reached (to within 0.1%) within one
        // lookahead window — the peak must be limited before it is audible.
        let att_coef = 1.0 - 1e-3f32.powf(1.0 / self.len as f32);
        let rel_coef = (-1.0 / (self.sample_rate * self.release_s)).exp();
        for i in 0..n {
            self.buf_l[self.write] = l[i];
            self.buf_r[self.write] = r[i];

            let mut peak = 0.0f32;
            for k in 0..self.len {
                let al = self.buf_l[k].abs();
                let ar = self.buf_r[k].abs();
                if al > peak {
                    peak = al;
                }
                if ar > peak {
                    peak = ar;
                }
            }
            let target = (self.ceiling / peak.max(1e-9)).min(1.0);
            self.gain += if target < self.gain {
                att_coef * (target - self.gain)
            } else {
                rel_coef * (target - self.gain)
            };

            let read = (self.write + 1) % self.len;
            l[i] = self.buf_l[read] * self.gain;
            r[i] = self.buf_r[read] * self.gain;
            self.write = read;
        }
    }

    pub fn gain(&self) -> f32 {
        self.gain
    }
}
