//! RMS-envelope compressor: threshold, ratio, attack/release, makeup gain.
//!
//! The envelope follows signal power with separate attack/release one-pole
//! coefficients; the gain computer derives a linear reduction from RMS level
//! in dB and smooths toward it, so parameter changes are click-free.

#[derive(Clone, Debug)]
pub struct Compressor {
    sample_rate: f32,
    threshold_db: f32,
    ratio: f32,
    attack_s: f32,
    release_s: f32,
    makeup_db: f32,
    /// Smoothed linear gain currently in effect.
    gain: f32,
    /// Smoothed envelope (mean square).
    env_sq: f32,
}

impl Compressor {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate: sample_rate.max(1.0),
            threshold_db: -24.0,
            ratio: 3.0,
            attack_s: 0.01,
            release_s: 0.15,
            makeup_db: 0.0,
            gain: 1.0,
            env_sq: 0.0,
        }
    }

    pub fn set(
        &mut self,
        threshold_db: f32,
        ratio: f32,
        attack_s: f32,
        release_s: f32,
        makeup_db: f32,
    ) {
        self.threshold_db = threshold_db.clamp(-80.0, 0.0);
        self.ratio = ratio.clamp(1.0, 20.0);
        self.attack_s = attack_s.clamp(0.0005, 1.0);
        self.release_s = release_s.clamp(0.005, 5.0);
        self.makeup_db = makeup_db.clamp(-24.0, 24.0);
    }

    pub fn reset(&mut self) {
        self.env_sq = 0.0;
        self.gain = 1.0;
    }

    /// One-pole coefficients per sample: (env attack, env release, gain attack, gain release).
    fn coefficients(&self) -> (f32, f32, f32, f32) {
        let ea = (-1.0 / (self.sample_rate * self.attack_s)).exp();
        let er = (-1.0 / (self.sample_rate * self.release_s)).exp();
        // Gain smoothing follows the same envelopes.
        let ga = ea;
        let gr = er;
        (ea, er, ga, gr)
    }

    pub fn process_block(&mut self, buf: &mut [f32]) {
        let (ea, er, ga, gr) = self.coefficients();
        let makeup = 10f32.powf(self.makeup_db / 20.0);
        for x in buf.iter_mut() {
            let sq = *x * *x;
            self.env_sq += if sq > self.env_sq {
                ea * (sq - self.env_sq)
            } else {
                er * (sq - self.env_sq)
            };
            let env_db = 10.0 * self.env_sq.max(1e-12).log10();
            let over_db = env_db - self.threshold_db;
            let target = if over_db <= 0.0 {
                1.0
            } else {
                10f32.powf(-over_db * (1.0 - 1.0 / self.ratio) / 20.0)
            };
            self.gain += if target < self.gain {
                ga * (target - self.gain)
            } else {
                gr * (target - self.gain)
            };
            *x *= self.gain * makeup;
        }
    }

    /// Current smoothed linear gain (for tests / metering).
    pub fn gain(&self) -> f32 {
        self.gain
    }
}
