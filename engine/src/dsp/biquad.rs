//! RBJ cookbook biquad filters in transposed direct form II.
//!
//! Coefficients are recomputed per block from target parameters and ramped in
//! over a fixed 64-sample window, so parameter changes never click.

use std::f64::consts::PI;

/// Minimum de-zipper ramp length in samples.
pub const RAMP_LEN: usize = 64;

#[derive(Clone, Debug)]
pub struct Biquad {
    /// Currently active coefficients.
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    /// Coefficients at the start of the current ramp.
    s_b0: f64,
    s_b1: f64,
    s_b2: f64,
    s_a1: f64,
    s_a2: f64,
    /// Target coefficients (from the latest parameter set).
    t_b0: f64,
    t_b1: f64,
    t_b2: f64,
    t_a1: f64,
    t_a2: f64,
    ramp_pos: usize,
    z1: f64,
    z2: f64,
}

impl Biquad {
    pub fn new() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            s_b0: 1.0,
            s_b1: 0.0,
            s_b2: 0.0,
            s_a1: 0.0,
            s_a2: 0.0,
            t_b0: 1.0,
            t_b1: 0.0,
            t_b2: 0.0,
            t_a1: 0.0,
            t_a2: 0.0,
            ramp_pos: RAMP_LEN,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    fn set_targets(&mut self, b0: f64, b1: f64, b2: f64, a1: f64, a2: f64) {
        self.t_b0 = b0;
        self.t_b1 = b1;
        self.t_b2 = b2;
        self.t_a1 = a1;
        self.t_a2 = a2;
    }

    /// Low shelf (RBJ cookbook). Used for the EQ3 low band.
    pub fn set_low_shelf(&mut self, freq: f64, gain_db: f64, q: f64, sample_rate: f64) {
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * freq / sample_rate;
        let cw = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let sq = a.sqrt();
        let a0 = (a + 1.0) + (a - 1.0) * cw + 2.0 * sq * alpha;
        let b0 = a * ((a + 1.0) - (a - 1.0) * cw + 2.0 * sq * alpha) / a0;
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cw) / a0;
        let b2 = a * ((a + 1.0) - (a - 1.0) * cw - 2.0 * sq * alpha) / a0;
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cw) / a0;
        let a2 = ((a + 1.0) + (a - 1.0) * cw - 2.0 * sq * alpha) / a0;
        self.set_targets(b0, b1, b2, a1, a2);
    }

    /// Peaking band (RBJ cookbook). Used for the EQ3 mid band.
    pub fn set_peaking(&mut self, freq: f64, gain_db: f64, q: f64, sample_rate: f64) {
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * freq / sample_rate;
        let cw = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha / a;
        let b0 = (1.0 + alpha * a) / a0;
        let b1 = (-2.0 * cw) / a0;
        let b2 = (1.0 - alpha * a) / a0;
        let a1 = b1;
        let a2 = (1.0 - alpha / a) / a0;
        self.set_targets(b0, b1, b2, a1, a2);
    }

    /// High shelf (RBJ cookbook). Used for the EQ3 high band.
    pub fn set_high_shelf(&mut self, freq: f64, gain_db: f64, q: f64, sample_rate: f64) {
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * freq / sample_rate;
        let cw = w0.cos();
        let alpha = w0.sin() / (2.0 * q);
        let sq = a.sqrt();
        let a0 = (a + 1.0) - (a - 1.0) * cw + 2.0 * sq * alpha;
        let b0 = a * ((a + 1.0) + (a - 1.0) * cw + 2.0 * sq * alpha) / a0;
        let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cw) / a0;
        let b2 = a * ((a + 1.0) + (a - 1.0) * cw - 2.0 * sq * alpha) / a0;
        let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cw) / a0;
        let a2 = ((a + 1.0) - (a - 1.0) * cw - 2.0 * sq * alpha) / a0;
        self.set_targets(b0, b1, b2, a1, a2);
    }

    /// Snapshot the live coefficients so the ramp to the targets starts from
    /// exactly where the last block ended. Call once at the top of each block.
    pub fn begin_block(&mut self) {
        self.s_b0 = self.b0;
        self.s_b1 = self.b1;
        self.s_b2 = self.b2;
        self.s_a1 = self.a1;
        self.s_a2 = self.a2;
        self.ramp_pos = 0;
    }

    #[inline]
    pub fn process(&mut self, x: f32) -> f32 {
        let (b0, b1, b2, a1, a2) = if self.ramp_pos < RAMP_LEN {
            let t = (self.ramp_pos + 1) as f64 / RAMP_LEN as f64;
            self.ramp_pos += 1;
            (
                self.s_b0 + (self.t_b0 - self.s_b0) * t,
                self.s_b1 + (self.t_b1 - self.s_b1) * t,
                self.s_b2 + (self.t_b2 - self.s_b2) * t,
                self.s_a1 + (self.t_a1 - self.s_a1) * t,
                self.s_a2 + (self.t_a2 - self.s_a2) * t,
            )
        } else {
            (self.t_b0, self.t_b1, self.t_b2, self.t_a1, self.t_a2)
        };
        self.b0 = b0;
        self.b1 = b1;
        self.b2 = b2;
        self.a1 = a1;
        self.a2 = a2;
        let xf = x as f64;
        let y = b0 * xf + self.z1;
        self.z1 = b1 * xf - a1 * y + self.z2;
        self.z2 = b2 * xf - a2 * y;
        y as f32
    }

    pub fn process_block(&mut self, buf: &mut [f32]) {
        for s in buf.iter_mut() {
            *s = self.process(*s);
        }
    }

    /// Magnitude response (linear) of the *target* coefficients at `freq`.
    pub fn target_magnitude_at(&self, freq: f64, sample_rate: f64) -> f64 {
        let w = 2.0 * PI * freq / sample_rate;
        let c = w.cos();
        let c2 = (2.0 * w).cos();
        let num_b = self.t_b0 * self.t_b0
            + self.t_b1 * self.t_b1
            + self.t_b2 * self.t_b2
            + 2.0 * (self.t_b0 * self.t_b1 + self.t_b1 * self.t_b2) * c
            + 2.0 * self.t_b0 * self.t_b2 * c2;
        let den_a = 1.0
            + self.t_a1 * self.t_a1
            + self.t_a2 * self.t_a2
            + 2.0 * (self.t_a1 + self.t_a1 * self.t_a2) * c
            + 2.0 * self.t_a2 * c2;
        (num_b / den_a).sqrt()
    }
}

impl Default for Biquad {
    fn default() -> Self {
        Self::new()
    }
}
