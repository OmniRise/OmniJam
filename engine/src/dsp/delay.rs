//! Feedback delay with fractional (linear-interpolated) read, wet/dry mix.
//! Time range: 0 (clamped to a 1-sample floor) up to the max passed at
//! construction (2 s in the OmniJam graph). All buffers preallocated.

#[derive(Clone, Debug)]
pub struct Delay {
    buf: Vec<f32>,
    write: usize,
    sample_rate: f32,
    max_delay_s: f32,
    delay_target_s: f32,
    delay_smooth_s: f32,
    feedback: f32,
    wet_target: f32,
    wet: f32,
    dry_target: f32,
    dry: f32,
}

impl Delay {
    pub fn new(sample_rate: f32, max_delay_s: f32) -> Self {
        let sr = sample_rate.max(1.0);
        let max_s = max_delay_s.clamp(0.001, 2.0);
        let len = ((sr * max_s).floor() as usize).max(16) + 4;
        Self {
            buf: vec![0.0; len],
            write: 0,
            sample_rate: sr,
            max_delay_s: max_s,
            delay_target_s: 0.25,
            delay_smooth_s: 0.25,
            feedback: 0.35,
            wet_target: 0.3,
            wet: 0.3,
            dry_target: 1.0,
            dry: 1.0,
        }
    }

    /// Set target parameters. Time is clamped to [0, max_delay_s], feedback to
    /// [0, 0.95] so the loop always decays.
    pub fn set(&mut self, delay_s: f32, feedback: f32, wet: f32, dry: f32) {
        self.delay_target_s = delay_s.clamp(0.0, self.max_delay_s);
        self.feedback = feedback.clamp(0.0, 0.95);
        self.wet_target = wet.clamp(0.0, 1.0);
        self.dry_target = dry.clamp(0.0, 1.0);
    }

    pub fn reset(&mut self) {
        self.buf.fill(0.0);
        self.write = 0;
        self.delay_smooth_s = self.delay_target_s;
        self.wet = self.wet_target;
        self.dry = self.dry_target;
    }

    #[inline]
    pub fn process(&mut self, x: f32) -> f32 {
        // De-zipper parameters on a fixed 64-sample scale.
        const A: f32 = 1.0 / 64.0;
        self.delay_smooth_s += A * (self.delay_target_s - self.delay_smooth_s);
        self.wet += A * (self.wet_target - self.wet);
        self.dry += A * (self.dry_target - self.dry);

        let len = self.buf.len();
        let max_samples = (self.max_delay_s * self.sample_rate).floor();
        // Floor at 1 sample: a 0-sample tap would read the slot about to be written.
        let d = (self.delay_smooth_s * self.sample_rate)
            .floor()
            .clamp(1.0, max_samples.max(1.0));
        let rp = self.write as f32 - d;
        let i0 = (rp.floor() as isize).rem_euclid(len as isize) as usize;
        let i1 = (i0 + 1) % len;
        let frac = rp - rp.floor();
        let delayed = self.buf[i0] * (1.0 - frac) + self.buf[i1] * frac;
        let out = self.dry * x + self.wet * delayed;
        self.buf[self.write] = x + self.feedback * delayed;
        self.write += 1;
        if self.write == len {
            self.write = 0;
        }
        out
    }

    pub fn process_block(&mut self, buf: &mut [f32]) {
        for s in buf.iter_mut() {
            *s = self.process(*s);
        }
    }
}
