//! Sample-accurate transport clock: play/stop, loop region, tempo and a
//! deterministic metronome click generator.

#[derive(Clone, Debug)]
pub struct Clock {
    sample_rate: f64,
    tempo_bpm: f64,
    beats_per_bar: u32,
    playing: bool,
    position_samples: u64,
    loop_region: Option<(u64, u64)>,
    click_enabled: bool,
    click_gain: f32,
    /// ----- hear choice ----- (wave 6) Exclusive END of a click WINDOW, in
    /// samples: `Some(end)` silences every beat at/after `end`, `None` is
    /// unrestricted. The record flow sets it to the capture downbeat
    /// (startPos + count-in trim) so the click sounds ONLY during the
    /// count-in — the playback metronome toggle stays unrestricted (`None`).
    /// Sample-accurate by construction (a pure position predicate), so a
    /// stalled rAF in a background tab can never let the click run on.
    click_until: Option<u64>,
}

impl Clock {
    pub fn new(sample_rate: f64, tempo_bpm: f64) -> Self {
        Self {
            sample_rate: sample_rate.max(1.0),
            tempo_bpm: tempo_bpm.clamp(20.0, 300.0),
            beats_per_bar: 4,
            playing: false,
            position_samples: 0,
            loop_region: None,
            click_enabled: false,
            click_gain: 0.5,
            click_until: None,
        }
    }

    pub fn play(&mut self, start_sample: u64) {
        self.playing = true;
        self.position_samples = start_sample;
    }

    pub fn stop(&mut self) {
        self.playing = false;
    }

    pub fn is_playing(&self) -> bool {
        self.playing
    }

    pub fn position(&self) -> u64 {
        self.position_samples
    }

    pub fn loop_region(&self) -> Option<(u64, u64)> {
        self.loop_region
    }

    pub fn click_enabled(&self) -> bool {
        self.click_enabled
    }

    pub fn click_gain(&self) -> f32 {
        self.click_gain
    }

    pub fn set_tempo(&mut self, bpm: f64) {
        self.tempo_bpm = bpm.clamp(20.0, 300.0);
    }

    pub fn tempo(&self) -> f64 {
        self.tempo_bpm
    }

    pub fn set_loop(&mut self, start: u64, end: u64) {
        if end > start {
            self.loop_region = Some((start, end));
        } else {
            self.loop_region = None;
        }
    }

    pub fn clear_loop(&mut self) {
        self.loop_region = None;
    }

    pub fn set_click(&mut self, enabled: bool, gain: f32) {
        self.click_enabled = enabled;
        self.click_gain = gain.clamp(0.0, 1.0);
    }

    /// ----- hear choice ----- (wave 6) Bound the click to `[0, until)`:
    /// `None` (the default) is unrestricted — the playback metronome as
    /// before. The record flow passes the capture downbeat so count-in
    /// clicks stop exactly there.
    pub fn set_click_window(&mut self, until: Option<u64>) {
        self.click_until = until;
    }

    pub fn click_until(&self) -> Option<u64> {
        self.click_until
    }

    pub fn samples_per_beat(&self) -> f64 {
        self.sample_rate * 60.0 / self.tempo_bpm
    }

    /// Advance `n` samples, wrapping inside the loop region when set. Returns
    /// the new position.
    pub fn advance(&mut self, n: u64) -> u64 {
        if !self.playing {
            return self.position_samples;
        }
        let mut pos = self.position_samples + n;
        if let Some((ls, le)) = self.loop_region {
            if pos >= le {
                let span = (le - ls).max(1);
                let over = pos - le;
                pos = ls + over % span;
            }
        }
        self.position_samples = pos;
        pos
    }

    /// Add the metronome clicks whose beat boundaries fall inside
    /// `[start_sample, start_sample + n)` into `out` (additive). Clicks are a
    /// pure function of position, so overlapping blocks glue seamlessly and
    /// renders are deterministic.
    pub fn generate_clicks(&self, start_sample: u64, n: usize, out: &mut [f32]) -> usize {
        if !self.click_enabled || !self.playing {
            return 0;
        }
        let spb = self.samples_per_beat();
        let click_len = (0.05 * self.sample_rate) as usize;
        let end = start_sample + n as u64;
        let mut count = 0usize;
        // Beat boundaries are rounded integer positions.
        let mut b = (start_sample as f64 / spb).floor() as u64;
        loop {
            let t0 = (b as f64 * spb).round() as u64;
            if t0 >= end {
                break;
            }
            // ----- hear choice ----- window gate: beats at/after the window
            // end are silent. Beats iterate in ascending order, so the first
            // out-of-window beat ends the scan.
            if let Some(until) = self.click_until {
                if t0 >= until {
                    break;
                }
            }
            let freq = if b.is_multiple_of(self.beats_per_bar.max(1) as u64) {
                1200.0
            } else {
                800.0
            };
            let decay = 1.0 / (0.008 * self.sample_rate);
            for i in 0..click_len {
                let abs = t0 as usize + i;
                if abs < start_sample as usize {
                    continue;
                }
                let k = abs - start_sample as usize;
                if k >= n || k >= out.len() {
                    break;
                }
                let phase = 2.0 * std::f64::consts::PI * freq * (i as f64 / self.sample_rate);
                out[k] += (phase.sin() as f32) * (-decay * i as f64).exp() as f32 * self.click_gain;
            }
            count += 1;
            b += 1;
            if b > (end as f64 / spb).ceil() as u64 + 1 {
                break;
            }
        }
        count
    }
}
