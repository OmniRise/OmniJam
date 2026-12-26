//! Gain and equal-power panning with de-zippered (ramped) parameter changes.

/// Minimum de-zipper ramp length in samples.
pub const RAMP_MIN: usize = 64;

#[derive(Clone, Debug)]
pub struct GainPan {
    /// Target gain (linear) and pan in [-1, 1].
    gain: f32,
    pan: f32,
    /// Per-channel gains at the start of the current ramp.
    start_l: f32,
    start_r: f32,
    /// Per-channel gains currently in effect.
    cur_l: f32,
    cur_r: f32,
    ramp_pos: usize,
}

impl GainPan {
    pub fn new() -> Self {
        Self {
            gain: 1.0,
            pan: 0.0,
            start_l: 1.0,
            start_r: 1.0,
            cur_l: 1.0,
            cur_r: 1.0,
            ramp_pos: RAMP_MIN,
        }
    }

    /// Set the target gain (linear) and pan in [-1, 1].
    pub fn set(&mut self, gain: f32, pan: f32) {
        self.gain = gain.clamp(0.0, 4.0);
        self.pan = pan.clamp(-1.0, 1.0);
    }

    /// Equal-power per-channel gains for the target parameters.
    pub fn target_gains(&self) -> (f32, f32) {
        let theta = (self.pan + 1.0) * (std::f32::consts::FRAC_PI_4);
        (self.gain * theta.cos(), self.gain * theta.sin())
    }

    /// Snapshot current gains so the ramp starts where the last block ended.
    pub fn begin_block(&mut self) {
        self.start_l = self.cur_l;
        self.start_r = self.cur_r;
        self.ramp_pos = 0;
    }

    /// Apply gain/pan in place. The per-channel gains move toward the targets
    /// over at least `RAMP_MIN` samples (de-zippering).
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let (tl, tr) = self.target_gains();
        let n = l.len().min(r.len());
        let ramp = RAMP_MIN.min(n);
        for i in 0..n {
            let a = if i < ramp {
                (i + 1) as f32 / ramp as f32
            } else {
                1.0
            };
            let cl = self.start_l + (tl - self.start_l) * a;
            let cr = self.start_r + (tr - self.start_r) * a;
            l[i] *= cl;
            r[i] *= cr;
        }
        self.cur_l = tl;
        self.cur_r = tr;
    }

    pub fn current_gains(&self) -> (f32, f32) {
        (self.cur_l, self.cur_r)
    }
}

impl Default for GainPan {
    fn default() -> Self {
        Self::new()
    }
}
