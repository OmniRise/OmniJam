//! FX bus (v0.3-W10): per-track reverb sends into ONE shared stereo room,
//! plus a master soft-limiter. Additive module — it does NOT change the
//! existing render path yet; hosts add sends per block and add the wet
//! output onto the mix (the one-line bus hookup is a later merge).
//!
//! HONEST NOTE: this is a SPACE/WIDTH effect — a cheap Schroeder/Moorer
//! network (4 parallel feedback combs -> 2 series allpasses per channel,
//! right-channel delays offset for decorrelation). It adds diffuse size
//! and stereo width; it is NOT a hardware/sampled reverb (no early-
//! reflection model, no modulation, no frequency-dependent decay).
//!
//! RENDER LAW (same as the synth bus): every buffer is preallocated at
//! construction and the per-sample pass NEVER allocates. Pushes
//! (`set_track_fx_send`) happen from the UI thread and may grow the send
//! table; `accumulate_send` + `render_wet_into` never do. Processing is
//! per-sample with no per-block state, so block partitioning cannot
//! change the output (pinned by the invariance test in `tests/synth.rs`).
//!
//! DETERMINISM: pure arithmetic (mul/add/tanh), fixed delay lines, no RNG,
//! no time source — the same input sequence always renders the same wet
//! signal.

/// Reverb decay time (RT60 in seconds) the comb feedback targets.
const RT60_S: f32 = 1.6;
/// Wet input scale. 1.0 keeps sends honest: send 1.0 = full signal in.
const WET_GAIN: f32 = 1.0;

/// One Schroeder feedback comb: `y = x[n-D] + g*y[n-D]`.
#[derive(Clone)]
struct Comb {
    buf: Vec<f32>,
    idx: usize,
    g: f32,
}

impl Comb {
    fn new(delay_s: f32, sample_rate: f32) -> Self {
        let len = ((delay_s * sample_rate).round() as usize).max(1);
        // Feedback from the RT60 law: g = 10^(-3 * D / RT60).
        let g = 10f32.powf(-3.0 * delay_s / RT60_S);
        Self { buf: vec![0.0; len], idx: 0, g }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.buf[self.idx];
        self.buf[self.idx] = x + self.g * y;
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
        y
    }
}

/// One Schroeder allpass: `v = x + g*y[n-D]; y = y[n-D] - g*v`.
#[derive(Clone)]
struct Allpass {
    buf: Vec<f32>,
    idx: usize,
    g: f32,
}

impl Allpass {
    fn new(delay_s: f32, g: f32, sample_rate: f32) -> Self {
        let len = ((delay_s * sample_rate).round() as usize).max(1);
        Self { buf: vec![0.0; len], idx: 0, g }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let b = self.buf[self.idx];
        let v = x + self.g * b;
        self.buf[self.idx] = v;
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
        b - self.g * v
    }
}

/// One stereo reverb channel (4 combs -> 2 allpasses).
#[derive(Clone)]
struct Network {
    combs: [Comb; 4],
    allpasses: [Allpass; 2],
}

impl Network {
    fn new(delays_s: [f32; 4], ap_delays_s: [f32; 2], ap_g: f32, sample_rate: f32) -> Self {
        Self {
            combs: [
                Comb::new(delays_s[0], sample_rate),
                Comb::new(delays_s[1], sample_rate),
                Comb::new(delays_s[2], sample_rate),
                Comb::new(delays_s[3], sample_rate),
            ],
            allpasses: [
                Allpass::new(ap_delays_s[0], ap_g, sample_rate),
                Allpass::new(ap_delays_s[1], ap_g, sample_rate),
            ],
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let summed = self.combs[0].process(x)
            + self.combs[1].process(x)
            + self.combs[2].process(x)
            + self.combs[3].process(x);
        let y = self.allpasses[0].process(summed);
        self.allpasses[1].process(y)
    }
}

/// Master soft-limiter: linear under `threshold`, tanh compression above,
/// asymptote exactly at `ceiling` — |output| can never exceed it. C1
/// continuous at the threshold (the tanh slope times the span = 1).
pub struct SoftLimiter {
    threshold: f32,
    ceiling: f32,
}

impl SoftLimiter {
    /// A limiter with a 0.8 headroom knee and a 1.0 ceiling — the audit
    /// shape used at the master bus.
    pub fn new() -> Self {
        Self { threshold: 0.8, ceiling: 1.0 }
    }

    /// Custom threshold/ceiling (tests). Both must be finite and positive,
    /// threshold < ceiling; junk falls back to the safe default shape.
    pub fn with_shape(threshold: f32, ceiling: f32) -> Self {
        if !threshold.is_finite() || !ceiling.is_finite() || ceiling <= 0.0 || threshold <= 0.0 || threshold >= ceiling {
            return Self::new();
        }
        Self { threshold, ceiling }
    }

    pub fn threshold(&self) -> f32 {
        self.threshold
    }

    pub fn ceiling(&self) -> f32 {
        self.ceiling
    }

    /// In-place pass over interleaved-stereo-free L/R slices. Allocation-free.
    pub fn process(&self, l: &mut [f32], r: &mut [f32]) {
        for s in l.iter_mut().chain(r.iter_mut()) {
            *s = self.limit_one(*s);
        }
    }

    /// Limit a single sample.
    #[inline]
    pub fn limit_one(&self, x: f32) -> f32 {
        let a = x.abs();
        if a <= self.threshold || !a.is_finite() {
            return x;
        }
        let span = self.ceiling - self.threshold;
        let mag = self.threshold + span * ((a - self.threshold) / span).tanh();
        if x < 0.0 { -mag } else { mag }
    }
}

impl Default for SoftLimiter {
    fn default() -> Self {
        Self::new()
    }
}

/// The FX bus: per-track send table + one shared stereo reverb network.
/// Block-sized scratch is preallocated; the render pass never allocates.
#[derive(Clone)]
pub struct FxBus {
    sample_rate: f32,
    /// Per-track send amounts, 0.0..1.0 (index = track order).
    sends: Vec<f32>,
    /// Block-sized wet-input accumulator (cleared after every render).
    in_l: Vec<f32>,
    in_r: Vec<f32>,
    block: usize,
    net_l: Network,
    net_r: Network,
}

impl FxBus {
    /// Build the bus for `num_tracks` sends and a max render block of
    /// `block` samples. Both networks are preallocated here.
    pub fn new(sample_rate: f32, num_tracks: usize, block: usize) -> Self {
        // Classic Moorer delays; the right channel runs slightly longer
        // delays so the two channels decorrelate (width without pitch).
        let l_delays = [0.029_7, 0.037_1, 0.041_1, 0.043_7];
        let r_delays = [0.031_1, 0.038_3, 0.042_3, 0.046_9];
        Self {
            sample_rate,
            sends: vec![0.0; num_tracks.max(1)],
            in_l: vec![0.0; block.max(1)],
            in_r: vec![0.0; block.max(1)],
            block: block.max(1),
            net_l: Network::new(l_delays, [0.005_3, 0.001_7], 0.5, sample_rate),
            net_r: Network::new(r_delays, [0.004_7, 0.002_1], 0.5, sample_rate),
        }
    }

    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    /// Set track `track`'s reverb send (0.0 = dry only, 1.0 = fully sent).
    /// Amounts clamp into 0.0..1.0; a track past the table grows it with
    /// silence-filled sends (UI-thread call — the render loop never grows).
    pub fn set_track_fx_send(&mut self, track: usize, amt: f32) {
        let amt = if amt.is_finite() { amt.clamp(0.0, 1.0) } else { 0.0 };
        if track >= self.sends.len() {
            self.sends.resize(track + 1, 0.0);
        }
        self.sends[track] = amt;
    }

    pub fn send_amount(&self, track: usize) -> f32 {
        self.sends.get(track).copied().unwrap_or(0.0)
    }

    /// True when at least one track sends (the render loop can skip the
    /// wet pass entirely on dry-only projects — but the Engine keeps the
    /// networks running when enabled so a mid-tail send change drains
    /// honestly instead of freezing).
    pub fn any_send(&self) -> bool {
        self.sends.iter().any(|&s| s > 0.0)
    }

    /// Accumulate track `track`'s stereo signal into the wet input, scaled
    /// by its send. Zero-send tracks are a no-op (cheap dry-only path).
    /// Call once per track per block BEFORE `render_wet_into`.
    pub fn accumulate_send(&mut self, track: usize, l: &[f32], r: &[f32], n: usize) {
        let send = self.send_amount(track);
        if send <= 0.0 {
            return;
        }
        let n = n.min(self.block).min(l.len()).min(r.len());
        for i in 0..n {
            self.in_l[i] += l[i] * send;
            self.in_r[i] += r[i] * send;
        }
    }

    /// Render `n` samples of wet reverb ADDITIVELY onto `out_l`/`out_r`
    /// (the host adds it to the dry mix), then clear the wet input for the
    /// next block. Allocation-free; per-sample processing, so any block
    /// partition renders bit-identically.
    pub fn render_wet_into(&mut self, out_l: &mut [f32], out_r: &mut [f32], n: usize) {
        let n = n.min(self.block).min(out_l.len()).min(out_r.len());
        for i in 0..n {
            let wl = self.net_l.process(self.in_l[i] * WET_GAIN);
            let wr = self.net_r.process(self.in_r[i] * WET_GAIN);
            out_l[i] += wl;
            out_r[i] += wr;
        }
        // Clear only what this block consumed (the input scratch is the
        // ONLY per-block state; the networks carry the multi-block tail).
        self.in_l[..n].fill(0.0);
        self.in_r[..n].fill(0.0);
    }

    /// Zero the delay-line state (fresh render / export clone parity with
    /// `SynthBus::reset_for_render`). Patches/persist nothing else here.
    pub fn reset(&mut self) {
        for c in self.net_l.combs.iter_mut().chain(self.net_r.combs.iter_mut()) {
            c.buf.fill(0.0);
            c.idx = 0;
        }
        for a in self.net_l.allpasses.iter_mut().chain(self.net_r.allpasses.iter_mut()) {
            a.buf.fill(0.0);
            a.idx = 0;
        }
        self.in_l.fill(0.0);
        self.in_r.fill(0.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: f32 = 48_000.0;

    #[test]
    fn send_table_clamps_and_grows() {
        let mut fx = FxBus::new(SR, 2, 128);
        fx.set_track_fx_send(0, 1.5);
        fx.set_track_fx_send(1, -0.5);
        fx.set_track_fx_send(5, 0.4);
        assert_eq!(fx.send_amount(0), 1.0);
        assert_eq!(fx.send_amount(1), 0.0);
        assert_eq!(fx.send_amount(5), 0.4);
        // Untouched tracks between 2..5 read zero, not garbage.
        assert_eq!(fx.send_amount(3), 0.0);
        assert_eq!(fx.send_amount(99), 0.0);
        fx.set_track_fx_send(0, f32::NAN);
        assert_eq!(fx.send_amount(0), 0.0);
    }

    #[test]
    fn limiter_never_exceeds_ceiling_and_is_linear_under_threshold() {
        let lim = SoftLimiter::new();
        // Quiet signal passes through untouched.
        for x in [-0.3f32, 0.0, 0.5, 0.8] {
            assert_eq!(lim.limit_one(x), x);
        }
        // Hot signal clamps below the ceiling, non-decreasing (the tanh
        // saturates to exactly 1.0, so the top is a plateau, not a slope),
        // no NaN.
        let mut prev = -f32::INFINITY;
        for i in 0..2000 {
            let x = i as f32 / 100.0 - 10.0;
            let y = lim.limit_one(x);
            assert!(y.is_finite());
            assert!(y.abs() <= lim.ceiling());
            assert!(y >= prev, "limiter must stay monotone");
            prev = y;
        }
        assert!((lim.limit_one(1.0e9) - 1.0).abs() < 1e-5);
        assert!((lim.limit_one(-1.0e9) + 1.0).abs() < 1e-5);
        // Junk shape falls back to the safe default.
        let junk = SoftLimiter::with_shape(f32::NAN, 2.0);
        assert_eq!(junk.ceiling(), 1.0);
    }
}
