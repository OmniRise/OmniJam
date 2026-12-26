//! Schroeder/FDN-style reverb: 8 parallel dampened combs into 4 series
//! allpasses (Freeverb tuning, resampled to the project rate).
//! Wet/dry mix, RT60 in [0.05, 1.8] s. All buffers preallocated.

const COMB_DELAYS_44K: [usize; 8] = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASS_DELAYS_44K: [usize; 4] = [556, 441, 341, 225];
const ALLPASS_GAIN: f32 = 0.5;
/// Max RT60 per spec.
pub const MAX_RT60_S: f32 = 1.8;

#[derive(Clone, Debug)]
struct Comb {
    buf: Vec<f32>,
    idx: usize,
    feedback: f32,
    damp: f32,
    store: f32,
}

impl Comb {
    fn new(delay_samples: usize) -> Self {
        Self {
            buf: vec![0.0; delay_samples.max(4)],
            idx: 0,
            feedback: 0.8,
            damp: 0.2,
            store: 0.0,
        }
    }

    /// Set feedback from RT60: after rt60 seconds the loop amplitude must have
    /// decayed to 10^(-60/20) = 10^-3 of its start.
    fn set_rt60(&mut self, rt60_s: f32, sample_rate: f32) {
        let delay_s = self.buf.len() as f32 / sample_rate;
        self.feedback = 10f32.powf(-3.0 * delay_s / rt60_s.max(0.05));
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.buf[self.idx];
        self.store = y * (1.0 - self.damp) + self.store * self.damp;
        self.buf[self.idx] = x + self.store * self.feedback;
        self.idx += 1;
        if self.idx == self.buf.len() {
            self.idx = 0;
        }
        y
    }

    fn reset(&mut self) {
        self.buf.fill(0.0);
        self.idx = 0;
        self.store = 0.0;
    }
}

#[derive(Clone, Debug)]
struct Allpass {
    buf: Vec<f32>,
    idx: usize,
}

impl Allpass {
    fn new(delay_samples: usize) -> Self {
        Self {
            buf: vec![0.0; delay_samples.max(4)],
            idx: 0,
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let bufout = self.buf[self.idx];
        let out = -x + bufout;
        self.buf[self.idx] = x + bufout * ALLPASS_GAIN;
        self.idx += 1;
        if self.idx == self.buf.len() {
            self.idx = 0;
        }
        out
    }

    fn reset(&mut self) {
        self.buf.fill(0.0);
        self.idx = 0;
    }
}

#[derive(Clone, Debug)]
pub struct Reverb {
    combs: Vec<Comb>,
    aps: Vec<Allpass>,
    sample_rate: f32,
    rt60_s: f32,
    wet_target: f32,
    wet: f32,
    dry_target: f32,
    dry: f32,
}

impl Reverb {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sample_rate.max(1.0);
        let scale = sr / 44100.0;
        let combs = COMB_DELAYS_44K
            .iter()
            .map(|d| Comb::new(((*d as f32) * scale).round() as usize))
            .collect();
        let aps = ALLPASS_DELAYS_44K
            .iter()
            .map(|d| Allpass::new(((*d as f32) * scale).round() as usize))
            .collect();
        Self {
            combs,
            aps,
            sample_rate: sr,
            rt60_s: 1.2,
            wet_target: 0.25,
            wet: 0.25,
            dry_target: 1.0,
            dry: 1.0,
        }
    }

    /// Set target parameters. RT60 clamped to [0.05, 1.8] s (spec max).
    pub fn set(&mut self, rt60_s: f32, wet: f32, dry: f32) {
        self.rt60_s = rt60_s.clamp(0.05, MAX_RT60_S);
        self.wet_target = wet.clamp(0.0, 1.0);
        self.dry_target = dry.clamp(0.0, 1.0);
        let fb = self.rt60_s;
        for c in &mut self.combs {
            c.set_rt60(fb, self.sample_rate);
        }
    }

    pub fn reset(&mut self) {
        for c in &mut self.combs {
            c.reset();
        }
        for a in &mut self.aps {
            a.reset();
        }
        self.wet = self.wet_target;
        self.dry = self.dry_target;
    }

    #[inline]
    pub fn process(&mut self, x: f32) -> f32 {
        const A: f32 = 1.0 / 64.0;
        self.wet += A * (self.wet_target - self.wet);
        self.dry += A * (self.dry_target - self.dry);

        let mut acc = 0.0f32;
        for c in self.combs.iter_mut() {
            acc += c.process(x);
        }
        acc /= self.combs.len() as f32;
        for a in self.aps.iter_mut() {
            acc = a.process(acc);
        }
        // Normalise the wet path (comb sum then allpass gain ~1).
        self.dry * x + self.wet * acc * 1.5
    }

    pub fn process_block(&mut self, buf: &mut [f32]) {
        for s in buf.iter_mut() {
            *s = self.process(*s);
        }
    }
}
