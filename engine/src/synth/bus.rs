//! The synth bus: per-track channels (patch + MIDI channel state), the
//! shared voice pool, the transport-aware MIDI scheduler, audition support,
//! and per-track stereo output with a transparent-under-threshold soft
//! clipper.
//!
//! MIX POINT: the bus renders each MIDI track into its OWN stereo scratch
//! buffers (`bus_l`/`bus_r`); `wasm_api::Engine::render_play_block` feeds
//! those to the mix graph as the track's `TrackInput` L/R — so per-track
//! gain/pan/FX/mute/solo and the master limiter apply to synth output
//! exactly like they apply to audio clips. Realtime (web timer + native
//! cpal callback) and the offline export all ride `render_play_block`.
//!
//! NO-ALLOC LAW: `render_into` never allocates — the voice pool, scratch
//! buffers, timelines and audition queues are preallocated at construction.
//! Push/set methods (UI thread) may allocate.
//!
//! TRANSPORT LAW: the bus mirrors `Clock::advance` arithmetic exactly
//! (`expected_next`), so any position mismatch — seek, fresh play-from, or
//! a loop wrap — is detected and panic-swept: no note ever hangs across a
//! transport discontinuity. Sustain pedal (CC64) defers note-offs; channel
//! volume/pan (CC7/CC10) apply at the bus; CC123 sweeps.
//!
//! PAN LAW: per-voice constant power, identical to `dsp::gain_pan`
//! (`theta = (pan + 1) * pi/4` — center reads −3 dB per channel). CC10 and
//! patch-pan changes take effect at the next block boundary (≤ one block of
//! pan lag; inaudible, and it keeps per-sample trig out of the loop).

use std::collections::VecDeque;

use super::fx::FxBus;
use super::instruments::Patch;
use super::scheduler::{MidiTimeline, RawClip, SchedEv};
use super::voice::{pick_voice, Voice, VoiceState};
use crate::graph::midi::{MidiEvent, MidiEventKind, PROJECT_PPQ};

/// The preallocated pool size. The ACTIVE limit (steal-visible voices) is
/// `max_voices`, user-configurable 1..=HARD_MAX_VOICES, default 32.
pub const HARD_MAX_VOICES: usize = 64;
/// Audition queues are bounded: more than this many pending auditions drop
/// the NEW request (the UI fires auditions at key-click rate; 64 is ample).
const AUDITION_CAP: usize = 64;

/// Soft-clip knee: output is transparent below this, smoothly saturated to
/// ~1.0 above it (tanh shoulder).
const CLIP_KNEE: f32 = 0.7;

/// Transparent-below-knee soft clipper (bus guard against stacked voices).
fn soft_clip(x: f32) -> f32 {
    let a = x.abs();
    if a <= CLIP_KNEE || !a.is_finite() {
        if a.is_finite() {
            x
        } else {
            0.0
        }
    } else {
        let over = (a - CLIP_KNEE) / (1.0 - CLIP_KNEE);
        x.signum() * (CLIP_KNEE + (1.0 - CLIP_KNEE) * over.tanh())
    }
}

/// Constant-power pan gains (the `dsp::gain_pan` law).
fn pan_gains(pan: f32) -> (f32, f32) {
    let theta = (pan.clamp(-1.0, 1.0) + 1.0) * std::f32::consts::FRAC_PI_4;
    (theta.cos(), theta.sin())
}

/// Per-track synth channel: the patch (with UI param overrides applied) and
/// the MIDI channel state the scheduler drives.
#[derive(Clone, Debug)]
pub struct Channel {
    pub patch: Patch,
    /// Octave/semitone transpose (UI knob; ignored in drum mode).
    pub transpose: i32,
    /// Pitch bend in [-1, 1] (live input; M1 clips carry no bend events).
    pub bend: f32,
    /// CC64 hold: note-offs defer while true.
    sustain: bool,
    /// CC7 channel volume (linear 0..1, default 1).
    cc_volume: f32,
    /// CC10 channel pan offset (-1..1, default 0).
    cc_pan: f32,
    /// Last triggered note frequency — the glide source for legato notes.
    last_note_hz: Option<f32>,
}

impl Channel {
    fn new(patch: Patch) -> Self {
        Self {
            patch,
            transpose: 0,
            bend: 0.0,
            sustain: false,
            cc_volume: 1.0,
            cc_pan: 0.0,
            last_note_hz: None,
        }
    }

    /// The block-level pan + volume gains for voices on this channel.
    fn gains(&self) -> (f32, f32) {
        let (pl, pr) = pan_gains(self.patch.pan + self.cc_pan);
        (pl * self.cc_volume, pr * self.cc_volume)
    }
}

/// A queued audition: fires at the START of the next rendered block.
#[derive(Clone)]
struct Audition {
    track: usize,
    pitch: u8,
    vel: f32,
    dur_samples: u64,
}

/// The synth bus. `Clone` rides the `Engine` clone (export parity: the
/// mixdown clone resets to the same state the native reset path does).
#[derive(Clone)]
pub struct SynthBus {
    sample_rate: f32,
    block: usize,
    /// Kill switch (default ON): when off, the bus keeps its transport
    /// bookkeeping but fires no events, renders no voices and drops
    /// auditions — MIDI tracks go silent, audio tracks are untouched.
    enabled: bool,
    /// Active polyphony limit (the pool itself is HARD_MAX_VOICES).
    max_voices: usize,
    voices: Vec<Voice>,
    channels: Vec<Channel>,
    timelines: Vec<MidiTimeline>,
    /// Per-track stereo scratch the mix graph reads as TrackInput L/R.
    bus_l: Vec<Vec<f32>>,
    bus_r: Vec<Vec<f32>>,
    /// Pending auditions (fire at the next block start).
    auditions: VecDeque<Audition>,
    /// Per-track mask: did the synth render (or queue) anything for this
    /// track in the LAST rendered block? The Engine reads this to wire the
    /// track's `TrackInput` to the synth scratch instead of the PCM buffer
    /// (auditions on clip-less tracks must reach the mix, and the check
    /// must not depend on a queue that render_into already drained).
    activity: Vec<bool>,
    /// Pending audition note-offs: (track, pitch, at = bus sample counter).
    aud_offs: VecDeque<(usize, u8, u64)>,
    /// The position the NEXT block must start at (Clock::advance mirror).
    expected_next: u64,
    was_playing: bool,
    /// Monotonic rendered-sample counter (audition note-off clock; runs
    /// while parked too — auditions can't hang a stopped transport).
    counter: u64,
    /// Deterministic noise-seed counter for drum voices.
    noise_counter: u32,
    /// ----- fx ----- Shared reverb return: per-track send amounts (in the
    /// FxBus) + the block-sized wet scratch the Engine sums into the master
    /// PRE-limiter via `MixGraph::render_block_with_aux`. ONE room for all
    /// tracks — coherent space, not per-track hardware reverbs.
    fx: FxBus,
    wet_l: Vec<f32>,
    wet_r: Vec<f32>,
}

/// ----- fx ----- Per-patch DEFAULT reverb send (0..1), indexed by patch id.
/// Starting points, honestly chosen: keys sit in a small room, strings get
/// width, bass/drums stay near-dry. An explicit `set_track_fx_send` (the
/// params-popover knob, v0.4 candidate) always wins after a pick.
const PATCH_DEFAULT_SEND: [f32; super::instruments::PATCH_COUNT] =
    [0.14, 0.30, 0.42, 0.05, 0.10];

impl SynthBus {
    pub fn new(sample_rate: f32, num_tracks: usize, block: usize) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 { sample_rate } else { 48_000.0 };
        let tracks = num_tracks.max(1);
        let block = block.max(1);
        Self {
            sample_rate: sr,
            block,
            enabled: true,
            max_voices: super::DEFAULT_MAX_VOICES.min(HARD_MAX_VOICES),
            voices: (0..HARD_MAX_VOICES).map(|_| Voice::new()).collect(),
            channels: (0..tracks)
                .map(|_| Channel::new(Patch::preset(0).expect("starter patch 0 exists")))
                .collect(),
            timelines: (0..tracks).map(|_| MidiTimeline::default()).collect(),
            bus_l: (0..tracks).map(|_| vec![0.0; block]).collect(),
            bus_r: (0..tracks).map(|_| vec![0.0; block]).collect(),
            auditions: VecDeque::with_capacity(AUDITION_CAP),
            activity: vec![false; tracks],
            aud_offs: VecDeque::with_capacity(AUDITION_CAP),
            expected_next: 0,
            was_playing: false,
            counter: 0,
            noise_counter: 0x1D0F_E1CE,
            fx: FxBus::new(sr, tracks, block),
            wet_l: vec![0.0; block],
            wet_r: vec![0.0; block],
        }
    }

    // ----- UI-facing state (may allocate; never called in the render loop) -----

    /// Kill switch (default on). Disabling sweeps voices and drops pending
    /// auditions; enabling re-arms the event cursors at the expected
    /// transport position so no stale event fires late.
    pub fn set_synth_enabled(&mut self, on: bool) {
        if self.enabled == on {
            return;
        }
        self.enabled = on;
        if on {
            let at = self.expected_next;
            for tl in &mut self.timelines {
                tl.seek(at);
            }
        } else {
            self.panic_sweep();
            self.auditions.clear();
        }
    }

    /// Whether the synth bus is enabled (the wasm kill switch reads this).
    pub fn synth_enabled(&self) -> bool {
        self.enabled
    }

    pub fn set_instrument(&mut self, track: usize, patch_id: u32) {
        if let (Some(ch), Some(patch)) = (self.channels.get_mut(track), Patch::preset(patch_id)) {
            ch.patch = patch;
            // ----- fx ----- A patch pick also arms its DEFAULT send (the
            // explicit per-track knob overrides afterwards). This is what
            // makes the shared room audible with no UI at all.
            let send = PATCH_DEFAULT_SEND
                .get(patch_id as usize)
                .copied()
                .unwrap_or(0.0);
            self.fx.set_track_fx_send(track, send);
        }
    }

    /// ----- fx ----- Explicit per-track reverb send 0.0..1.0 (UI knob
    /// surface; clamped inside the FxBus). Overrides the patch default.
    pub fn set_track_fx_send(&mut self, track: usize, amt: f32) {
        self.fx.set_track_fx_send(track, amt);
    }

    /// ----- fx ----- Wet return scratch for the current/last block (zeros
    /// while disabled). The Engine reads these exactly like `bus_l`/`bus_r`.
    pub fn wet_l(&self) -> &[f32] {
        &self.wet_l
    }

    pub fn wet_r(&self) -> &[f32] {
        &self.wet_r
    }

    pub fn set_instrument_filter(&mut self, track: usize, cutoff_hz: f32, resonance: f32) {
        if let Some(ch) = self.channels.get_mut(track) {
            ch.patch.cutoff_hz = cutoff_hz.clamp(20.0, 20_000.0);
            ch.patch.resonance = resonance.clamp(0.0, 1.0);
        }
    }

    pub fn set_instrument_adsr(&mut self, track: usize, a: f32, d: f32, s: f32, r: f32) {
        if let Some(ch) = self.channels.get_mut(track) {
            ch.patch.attack_s = a.max(0.0);
            ch.patch.decay_s = d.max(0.001);
            ch.patch.sustain = s.clamp(0.0, 1.0);
            ch.patch.release_s = r.max(0.005);
        }
    }

    pub fn set_instrument_transpose(&mut self, track: usize, semitones: i32) {
        if let Some(ch) = self.channels.get_mut(track) {
            ch.transpose = semitones.clamp(-48, 48);
        }
    }

    pub fn set_instrument_glide(&mut self, track: usize, glide_s: f32) {
        if let Some(ch) = self.channels.get_mut(track) {
            ch.patch.glide_s = glide_s.clamp(0.0, 2.0);
        }
    }

    pub fn set_instrument_bend_range(&mut self, track: usize, semitones: f32) {
        if let Some(ch) = self.channels.get_mut(track) {
            ch.patch.bend_range_semitones = semitones.clamp(0.0, 24.0);
        }
    }

    pub fn set_instrument_volume(&mut self, track: usize, volume: f32) {
        if let Some(ch) = self.channels.get_mut(track) {
            ch.patch.volume = volume.clamp(0.0, 1.0);
        }
    }

    pub fn set_track_bend(&mut self, track: usize, bend: f32) {
        if let Some(ch) = self.channels.get_mut(track) {
            ch.bend = bend.clamp(-1.0, 1.0);
        }
    }

    pub fn set_synth_max_voices(&mut self, n: usize) {
        self.max_voices = n.clamp(1, HARD_MAX_VOICES);
    }

    /// The active voice count (diagnostics; probes/tests read this).
    pub fn active_voices(&self) -> usize {
        self.voices.iter().take(self.max_voices).filter(|v| v.active()).count()
    }

    pub fn has_track(&self, track: usize) -> bool {
        // Synth-routed = the track has scheduled clips (true from push time,
        // before any render) OR something synth-rendered in the last block
        // (pending auditions, sounding release tails — the Engine reads this
        // right after render_into, so the mask is fresh for the block).
        self.timelines.get(track).map(|t| t.has_clips).unwrap_or(false)
            || self.activity.get(track).copied().unwrap_or(false)
    }

    /// The track's synth bus left channel scratch (the mix graph reads it
    /// as `TrackInput` L when the track has MIDI clips).
    pub fn bus_l(&self, track: usize) -> &[f32] {
        self.bus_l.get(track).map(Vec::as_slice).unwrap_or(&[])
    }

    /// The track's synth bus right channel scratch.
    pub fn bus_r(&self, track: usize) -> &[f32] {
        self.bus_r.get(track).map(Vec::as_slice).unwrap_or(&[])
    }

    /// Replace a track's scheduled MIDI timeline with ONE clip. Call
    /// `clear_track_midi` first, then once per clip (the `add_track_clip`
    /// push pattern). Events are M1-model ticks relative to the clip start;
    /// they convert to absolute samples HERE, under `tempo_bpm` — re-push
    /// after a tempo change (the timeline is sample-based, like the PCM
    /// one).
    #[allow(clippy::too_many_arguments)]
    pub fn add_track_midi_clip(
        &mut self,
        track: usize,
        start_sample: u64,
        len_ticks: u32,
        tempo_bpm: f64,
        events: &[MidiEvent],
    ) {
        let Some(slot) = self.timelines.get_mut(track) else {
            return;
        };
        let raw = [RawClip { start_sample, len_ticks, events }];
        let built = MidiTimeline::build(&raw, tempo_bpm, f64::from(self.sample_rate));
        if !slot.has_clips {
            *slot = built;
        } else {
            // Append into the existing sorted list (push-order stable).
            slot.events.extend(built.events);
            slot.events.sort_by_key(|(s, _)| *s);
        }
        // Re-arm the cursor for a mid-play push: everything before the
        // current expected position is already played.
        let expected = self.expected_next;
        slot.cursor = slot.events.partition_point(|(s, _)| *s < expected);
    }

    pub fn clear_track_midi(&mut self, track: usize) {
        if let Some(slot) = self.timelines.get_mut(track) {
            *slot = MidiTimeline::default();
        }
    }

    /// Queue an audition note: fires at the next rendered block start,
    /// auto-releases after `dur_samples`. Safe from the UI thread at any
    /// transport state (playing or parked). Returns false when the queue is
    /// full (extreme key-mashing; the note is dropped, nothing hangs).
    pub fn note_audition(&mut self, track: usize, midi_note: u32, velocity: u32, dur_samples: u64) -> bool {
        if self.channels.get(track).is_none()
            || midi_note > 127
            || dur_samples == 0
            || self.auditions.len() >= AUDITION_CAP
        {
            return false;
        }
        self.auditions.push_back(Audition {
            track,
            pitch: midi_note as u8,
            vel: (velocity.min(127) as f32) / 127.0,
            dur_samples: dur_samples.max(self.block as u64),
        });
        true
    }

    /// Full reset for a fresh render (export clone / `Engine::reset`):
    /// transport state zeroed, all voices swept, auditions dropped. Patches
    /// and channel state persist (they are project state, not transport).
    pub fn reset_for_render(&mut self) {
        self.panic_sweep();
        for tl in &mut self.timelines {
            tl.seek(0);
        }
        self.expected_next = 0;
        self.was_playing = false;
        self.counter = 0;
        self.auditions.clear();
        self.aud_offs.clear();
        // ----- fx ----- Fresh room + zeroed wet scratch: an export clone
        // must start dry, exactly like the realtime path after Engine::reset.
        self.fx.reset();
        self.wet_l.fill(0.0);
        self.wet_r.fill(0.0);
    }

    /// Panic sweep: fast (~8 ms) release on every voice, pedals up, pending
    /// note-offs dropped. Pending AUDITIONS survive (a queued audition may
    /// legitimately ride into the next transport state).
    pub fn panic_sweep(&mut self) {
        for v in &mut self.voices {
            v.sustaining = false;
            v.release_note(true);
        }
        for c in &mut self.channels {
            c.sustain = false;
        }
        self.aud_offs.clear();
    }

    // ----- render -----

    /// Render one transport block into the per-track scratch buffers. The
    /// Engine calls this from `render_play_block` with the SAME `pos`/`n`/
    /// region values the PCM path uses, BEFORE the graph mixes.
    pub fn render_into(&mut self, playing: bool, pos: u64, n: usize, region: Option<(u64, u64)>) {
        let n = n.min(self.block);
        // Transport continuity: any position mismatch (seek, fresh play,
        // loop wrap handled per-segment below) sweeps voices and re-seeks
        // the cursors. A paused transport sweeps exactly once (transition).
        if playing {
            if pos != self.expected_next {
                // Seek / fresh play-from: sweep + re-arm (no note hangs).
                self.panic_sweep();
                for tl in &mut self.timelines {
                    tl.seek(pos);
                }
            }
        } else if self.was_playing {
            // Stop/pause: all-notes-off (the transport law).
            self.panic_sweep();
        }

        // Clear the per-track scratch for this block.
        for i in 0..self.bus_l.len() {
            self.bus_l[i][..n].fill(0.0);
            self.bus_r[i][..n].fill(0.0);
        }

        // Fire queued auditions at the block start (offset 0). Disabled bus
        // drops them (the kill switch is honest: nothing sounds).
        if self.enabled {
            while let Some(a) = self.auditions.pop_front() {
                let at = self.counter;
                let (chan, pitch, vel) = (a.track, a.pitch, a.vel);
                self.trigger_note(chan, pitch, vel, at, 0);
                if self.aud_offs.len() < AUDITION_CAP {
                    self.aud_offs.push_back((chan, pitch, at.saturating_add(a.dur_samples)));
                }
            }
        } else {
            self.auditions.clear();
        }

        // Unified per-sample pass (allocation-free, segment-aware): every
        // event kind applies AT ITS SAMPLE — note-offs, CC and sweeps too.
        // (Applying them at block start released notes up to one block
        // early and made the render block-size dependent.) Then audition
        // note-offs, then voice rendering. One pass, any block partition,
        // identical samples.
        let sr = self.sample_rate;
        let mut remaining = n as u64;
        let mut read = pos;
        let mut write = 0usize;
        let mut wrapped_in_block = false;
        while remaining > 0 {
            let mut source = read;
            let mut take = remaining;
            if playing {
                if let Some((ls, le)) = region {
                    if source >= le {
                        source = ls + ((source - le) % (le - ls).max(1));
                    }
                    take = take.min(le - source);
                }
            }
            if self.enabled {
                for j in 0..take as usize {
                    let k = write + j;
                    // Sample-accurate timeline events at source + j.
                    if playing {
                        let p = source + j as u64;
                        for t in 0..self.timelines.len() {
                            loop {
                                let due = {
                                    let tl = &self.timelines[t];
                                    tl.cursor < tl.events.len() && tl.events[tl.cursor].0 == p
                                };
                                if !due {
                                    break;
                                }
                                let ev = {
                                    let tl = &self.timelines[t];
                                    tl.events[tl.cursor].1
                                };
                                self.timelines[t].cursor += 1;
                                self.apply_event(t, ev, p, k);
                            }
                        }
                    }
                    // Audition note-offs due by this sample.
                    let due = self.counter + k as u64 + 1;
                    let mut i = 0usize;
                    while i < self.aud_offs.len() {
                        let (track, pitch, at) = self.aud_offs[i];
                        if at <= due {
                            self.release_note_on_channel(track, pitch);
                            self.aud_offs.remove(i);
                        } else {
                            i += 1;
                        }
                    }
                    // Voices. Disjoint field borrows (voices / channels /
                    // scratch).
                    let (voices, channels, bus_l, bus_r) = (
                        &mut self.voices,
                        &self.channels,
                        &mut self.bus_l,
                        &mut self.bus_r,
                    );
                    for v in voices.iter_mut() {
                        if !v.active() || v.block_offset > k as u32 {
                            continue;
                        }
                        let ch = &channels[v.channel];
                        let (gl, gr) = ch.gains();
                        let (l, r) = (&mut bus_l[v.channel][k], &mut bus_r[v.channel][k]);
                        v.render(&ch.patch, ch.bend, sr, gl, gr, l, r);
                    }
                }
            } else if playing {
                // Disabled: consume the window's events so a re-enable
                // never re-fires stale ones (parked renders advance no
                // clock, so they consume nothing).
                let end = source + take;
                for tl in &mut self.timelines {
                    while tl.cursor < tl.events.len() && tl.events[tl.cursor].0 < end {
                        tl.cursor += 1;
                    }
                }
            }
            write += take as usize;
            read += take;
            remaining -= take;
            if playing && remaining > 0 {
                // Loop wrap inside this block: clean slate at the boundary
                // (notes re-articulate on the next pass) AND re-arm the
                // event cursors for the wrapped pass — otherwise the next
                // pass would never re-fire its notes.
                self.panic_sweep();
                wrapped_in_block = true;
                if let Some((ls, le)) = region {
                    let span = (le - ls).max(1);
                    let next_source = ls + ((read - le) % span);
                    for tl in &mut self.timelines {
                        tl.seek(next_source);
                    }
                }
            }
        }
        // expected_next must mirror Clock::advance EXACTLY.
        if playing {
            let mut expected = pos + n as u64;
            if let Some((ls, le)) = region {
                if expected >= le {
                    let span = (le - ls).max(1);
                    expected = ls + (expected - le) % span;
                }
            }
            self.expected_next = expected;
            if !wrapped_in_block && expected < pos {
                // The clock wrapped BETWEEN blocks (a block-aligned loop
                // end): the mid-block path above never ran, so apply the
                // same clean-slate law AFTER this block's samples — the
                // release tail then drains across the next block's wrapped
                // positions, exactly like the mid-block sweep.
                self.panic_sweep();
                for tl in &mut self.timelines {
                    tl.seek(expected);
                }
            }
        }
        self.was_playing = playing;

        // Voices triggered this block render from any offset next block.
        for v in &mut self.voices {
            v.block_offset = 0;
        }
        // ----- fx ----- Wet return: accumulate every track's send into the
        // shared room, then render the wet ADDITIVELY into the wet scratch
        // (the Engine sums it pre-limiter via render_block_with_aux).
        // Accumulate skips zero-send tracks; the networks always run while
        // enabled so a mid-tail send change drains honestly instead of
        // freezing. Disabled → wet stays zeros (the kill switch is honest).
        self.wet_l[..n].fill(0.0);
        self.wet_r[..n].fill(0.0);
        if self.enabled {
            for t in 0..self.bus_l.len() {
                self.fx
                    .accumulate_send(t, &self.bus_l[t][..n], &self.bus_r[t][..n], n);
            }
            self.fx
                .render_wet_into(&mut self.wet_l[..n], &mut self.wet_r[..n], n);
        }
        // Activity mask for the Engine's view wiring: clips OR anything
        // rendered this block (pending auditions included, sounding voice
        // tails included so a release tail is never cut mid-drain).
        for (i, slot) in self.activity.iter_mut().enumerate() {
            *slot = self.timelines.get(i).map(|t| t.has_clips).unwrap_or(false)
                || !self.auditions.is_empty() && self.auditions.iter().any(|a| a.track == i)
                || self.voices.iter().any(|v| v.active() && v.channel == i);
        }
        // Bus guard: transparent below the knee, smoothly saturates when
        // stacked voices sum hot. Per-sample and stateless — block
        // partitioning cannot change it.
        for i in 0..self.bus_l.len() {
            for v in self.bus_l[i][..n].iter_mut() {
                *v = soft_clip(*v);
            }
            for v in self.bus_r[i][..n].iter_mut() {
                *v = soft_clip(*v);
            }
        }
        self.counter += n as u64;
    }

    /// Apply one scheduled event (may trigger/sweep voices).
    fn apply_event(&mut self, track: usize, ev: SchedEv, abs_sample: u64, offset: usize) {
        match ev {
            SchedEv::On { pitch, vel, .. } => {
                let v = (f32::from(vel.min(127)) / 127.0).max(0.05);
                self.trigger_note(track, pitch, v, abs_sample, offset);
            }
            SchedEv::Off { pitch, chan: _ } => {
                // The track IS the channel in OmniJam's per-track
                // instrument model; the pedal state decides defer/release.
                self.release_note_on_channel(track, pitch);
            }
            SchedEv::Cc { num, val, .. } => match num {
                64 => {
                    let down = val >= 64;
                    if let Some(ch) = self.channels.get_mut(track) {
                        ch.sustain = down;
                    }
                    if !down {
                        // Pedal up: release everything it was holding.
                        for v in &mut self.voices {
                            if v.channel == track && v.sustaining {
                                v.sustaining = false;
                                v.state = VoiceState::Released;
                                v.released_at = Some(abs_sample);
                                v.release_note(false);
                            }
                        }
                    }
                }
                7 => {
                    if let Some(ch) = self.channels.get_mut(track) {
                        ch.cc_volume = (f32::from(val) / 127.0).clamp(0.0, 1.0);
                    }
                }
                10 => {
                    if let Some(ch) = self.channels.get_mut(track) {
                        ch.cc_pan = (f32::from(val) / 127.0) * 2.0 - 1.0;
                    }
                }
                _ => {}
            },
            SchedEv::AllOff => self.panic_sweep(),
        }
    }

    /// Release the first held voice matching (track, pitch), honoring the
    /// pedal state (pedal down defers by marking the voice sustaining).
    fn release_note_on_channel(&mut self, track: usize, pitch: u8) {
        let sustain = self.channels.get(track).map(|c| c.sustain).unwrap_or(false);
        let at = self.counter;
        for v in &mut self.voices {
            if v.channel == track && v.note == pitch && v.state == VoiceState::Playing {
                if sustain {
                    // Pedal down: defer (idempotent — a second note-off for
                    // an already-deferred voice changes nothing).
                    v.sustaining = true;
                    return;
                }
                v.released_at = Some(at);
                v.release_note(false);
                return;
            }
        }
    }

    /// Trigger a note on a track's channel through the voice pool
    /// (stealing: idle -> oldest released -> oldest playing).
    fn trigger_note(&mut self, track: usize, pitch: u8, vel: f32, abs_sample: u64, offset: usize) {
        if self.channels.get(track).is_none() {
            return;
        }
        let Some(idx) = pick_voice(&self.voices, self.max_voices) else {
            return;
        };
        let ch = &self.channels[track];
        // Glide source: the channel's previous note (legato law), only when
        // the patch enables glide.
        let glide_from = if ch.patch.glide_s > 0.0 { ch.last_note_hz } else { None };
        // Deterministic drum noise seed from a monotonic counter.
        let seed = self
            .noise_counter
            .wrapping_mul(0x9E37_79B9)
            .wrapping_add(u32::from(pitch).wrapping_mul(0x85EB_CA6B))
            | 1;
        self.noise_counter = self.noise_counter.wrapping_add(1);
        let sr = self.sample_rate;
        let transpose = ch.transpose;
        let bend = ch.bend;
        let v = &mut self.voices[idx];
        v.channel = track;
        v.trigger(&ch.patch, pitch, vel, transpose, bend, glide_from, seed, abs_sample, sr);
        v.block_offset = offset as u32;
        // Remember the sounding pitch for the next glide.
        let semi = f64::from(pitch) + f64::from(transpose)
            + f64::from(bend) * f64::from(ch.patch.bend_range_semitones);
        self.channels[track].last_note_hz =
            Some((440.0_f64 * ((semi - 69.0) / 12.0).exp2()) as f32);
    }
}

/// Convenience: build `MidiEvent` values from flat parallel arrays (the
/// wasm boundary shape). `kinds`: 0=NoteOn 1=NoteOff 2=Cc 3=Program.
/// Length mismatches truncate to the shortest slice — a malformed push
/// degrades honestly instead of panicking.
#[must_use]
pub fn midi_events_from_flat(
    ticks: &[u32],
    kinds: &[u8],
    channels: &[u8],
    byte1: &[u8],
    byte2: &[u8],
) -> Vec<MidiEvent> {
    let n = ticks.len().min(kinds.len()).min(channels.len()).min(byte1.len()).min(byte2.len());
    (0..n)
        .map(|i| MidiEvent {
            tick: ticks[i],
            kind: match kinds[i] {
                0 => MidiEventKind::NoteOn,
                1 => MidiEventKind::NoteOff,
                2 => MidiEventKind::Cc,
                _ => MidiEventKind::Program,
            },
            channel: channels[i].min(15),
            byte1: byte1[i],
            byte2: byte2[i],
        })
        .collect()
}

/// The clip length in ticks a UI pushes when it only knows seconds:
/// `secs * bpm / 60 * PROJECT_PPQ`. (Convenience for the wasm layer.)
#[must_use]
pub fn ticks_for_seconds(secs: f64, bpm: f64) -> u32 {
    if !secs.is_finite() || !bpm.is_finite() || bpm <= 0.0 {
        return 0;
    }
    (secs * bpm / 60.0 * f64::from(PROJECT_PPQ)).floor().max(0.0) as u32
}

/// Number of starter patches (re-export for the wasm API docs).
pub const PATCH_ID_COUNT: usize = super::instruments::PATCH_COUNT;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::midi::MidiEventKind;

    const SR: f32 = 48_000.0;

    fn bus(tracks: usize) -> SynthBus {
        SynthBus::new(SR, tracks, 128)
    }

    fn ev(tick: u32, kind: MidiEventKind, pitch: u8) -> MidiEvent {
        MidiEvent { tick, kind, channel: 0, byte1: pitch, byte2: 100 }
    }

    #[test]
    fn midi_clip_push_and_render_produces_sound() {
        let mut b = bus(2);
        b.set_instrument(0, crate::synth::instruments::PIANO);
        let events = [ev(0, MidiEventKind::NoteOn, 60), ev(240, MidiEventKind::NoteOff, 60)];
        b.add_track_midi_clip(0, 0, 480, 120.0, &events);
        assert!(b.has_track(0));
        assert!(!b.has_track(1), "track 1 has no clips");
        // Render 0.5 s playing from 0: the note fires at sample 0.
        b.reset_for_render();
        let mut energy = 0.0f64;
        for _ in 0..(0.5 * SR) as usize / 128 {
            b.render_into(true, b.expected_next, 128, None);
            energy += b.bus_l[0].iter().map(|v| (*v * *v) as f64).sum::<f64>();
        }
        assert!(energy > 1.0, "clip renders audible audio, energy {energy}");
    }

    #[test]
    fn pause_sweeps_and_tail_decays() {
        let mut b = bus(1);
        b.set_instrument(0, crate::synth::instruments::STRINGS);
        let events = [ev(0, MidiEventKind::NoteOn, 60)];
        b.add_track_midi_clip(0, 0, 4 * 480, 120.0, &events);
        b.reset_for_render();
        for _ in 0..10 {
            b.render_into(true, b.expected_next, 128, None);
        }
        assert!(b.active_voices() >= 1, "note is playing");
        // Pause: panic sweep on the transition; the tail drains fast.
        for _ in 0..40 {
            b.render_into(false, b.expected_next, 128, None);
        }
        assert_eq!(b.active_voices(), 0, "panic sweep leaves no hanging voices");
    }

    #[test]
    fn seek_never_hangs_notes() {
        let mut b = bus(1);
        b.set_instrument(0, crate::synth::instruments::STRINGS);
        let events = [ev(0, MidiEventKind::NoteOn, 60)];
        b.add_track_midi_clip(0, 0, 8 * 480, 120.0, &events);
        b.reset_for_render();
        for _ in 0..10 {
            b.render_into(true, b.expected_next, 128, None);
        }
        // Seek backwards: sweep + re-seek; the tail decays to nothing.
        b.render_into(true, 0, 128, None);
        for _ in 0..40 {
            b.render_into(false, b.expected_next, 128, None);
        }
        assert_eq!(b.active_voices(), 0);
    }

    #[test]
    fn loop_wrap_retriggers_and_never_hangs() {
        let mut b = bus(1);
        b.set_instrument(0, crate::synth::instruments::PIANO);
        // Note at sample 0 (kick the envelope), clip long enough to cover
        // two loop passes.
        let events = [ev(0, MidiEventKind::NoteOn, 60), ev(240, MidiEventKind::NoteOff, 60)];
        b.add_track_midi_clip(0, 0, 480, 120.0, &events);
        b.reset_for_render();
        // Loop [0, 0.5 s): pass 1 fires the note; wrap sweeps; pass 2
        // re-fires it.
        let loop_end = 24_000u64;
        let mut pass2_energy = 0.0f64;
        for i in 0..(1.0 * SR) as usize / 128 {
            b.render_into(true, b.expected_next, 128, Some((0, loop_end)));
            if i >= (0.5 * SR) as usize / 128 {
                pass2_energy += b.bus_l[0].iter().map(|v| (*v * *v) as f64).sum::<f64>();
            }
        }
        assert!(pass2_energy > 1.0, "notes re-fire after the loop wrap");
    }

    #[test]
    fn sustain_pedal_defers_and_pedal_up_releases() {
        let mut b = bus(1);
        b.set_instrument(0, crate::synth::instruments::PIANO);
        // One clip tells the whole story: note-on, pedal down, note-off
        // (deferred by the pedal), pedal up (releases).
        let events = [
            MidiEvent { tick: 0, kind: MidiEventKind::NoteOn, channel: 0, byte1: 60, byte2: 100 },
            MidiEvent { tick: 10, kind: MidiEventKind::Cc, channel: 0, byte1: 64, byte2: 127 },
            MidiEvent { tick: 240, kind: MidiEventKind::NoteOff, channel: 0, byte1: 60, byte2: 0 },
            MidiEvent { tick: 480, kind: MidiEventKind::Cc, channel: 0, byte1: 64, byte2: 0 },
        ];
        b.add_track_midi_clip(0, 0, 960, 120.0, &events);
        b.reset_for_render();
        // At 0.4 s (past the note-off at 0.25 s, pedal still down): held.
        while b.expected_next < 19_200 {
            b.render_into(true, b.expected_next, 128, None);
        }
        assert!(b.active_voices() >= 1, "sustain pedal keeps the note alive");
        // At 1.2 s (pedal up at 0.5 s + release tail): fully drained.
        while b.expected_next < 57_600 {
            b.render_into(true, b.expected_next, 128, None);
        }
        assert_eq!(b.active_voices(), 0, "pedal up releases the held note");
    }

    #[test]
    fn audition_fires_and_auto_releases_while_parked() {
        let mut b = bus(1);
        b.set_instrument(0, crate::synth::instruments::E_PIANO);
        b.reset_for_render();
        assert!(b.note_audition(0, 60, 100, 12_000), "audition queues");
        // Parked renders advance the counter, so the off must land — and
        // the 0.5 s release tail must fully drain before the assertion.
        for _ in 0..(1.0 * SR) as usize / 128 {
            b.render_into(false, b.expected_next, 128, None);
        }
        assert_eq!(b.active_voices(), 0, "audition auto-released while parked");
    }

    #[test]
    fn audition_queue_is_bounded() {
        let mut b = bus(1);
        let mut queued = 0;
        for _ in 0..(AUDITION_CAP + 10) {
            if b.note_audition(0, 60, 100, 1_000) {
                queued += 1;
            }
        }
        assert_eq!(queued, AUDITION_CAP, "queue caps and drops honestly");
    }

    #[test]
    fn soft_clip_is_transparent_below_knee_and_bounded_above() {
        for x in [0.0f32, 0.3, 0.7] {
            assert!((soft_clip(x) - x).abs() < 1e-6, "transparent at {x}");
        }
        for x in [1.0f32, 2.0, 8.0, -3.0] {
            let y = soft_clip(x);
            assert!(y.abs() < 1.001, "bounded at {x} -> {y}");
            assert!(y.signum() == x.signum());
        }
        assert_eq!(soft_clip(f32::NAN), 0.0, "NaN flushes to silence");
    }

    #[test]
    fn flat_event_arrays_truncate_to_the_shortest() {
        let evs = midi_events_from_flat(
            &[0, 240, 480],
            &[0, 1],
            &[0, 0, 0],
            &[60, 60, 60],
            &[100, 0, 0],
        );
        assert_eq!(evs.len(), 2, "truncates to the shortest slice");
        assert_eq!(evs[0].kind, MidiEventKind::NoteOn);
        assert_eq!(evs[1].kind, MidiEventKind::NoteOff);
        let empty = midi_events_from_flat(&[], &[], &[], &[], &[]);
        assert!(empty.is_empty());
    }

    #[test]
    fn ticks_for_seconds_converts() {
        assert_eq!(ticks_for_seconds(0.5, 120.0), 480);
        assert_eq!(ticks_for_seconds(2.0, 120.0), 1920);
        assert_eq!(ticks_for_seconds(1.0, 60.0), 480);
        assert_eq!(ticks_for_seconds(f64::NAN, 120.0), 0);
        assert_eq!(ticks_for_seconds(1.0, 0.0), 0);
    }

    #[test]
    fn kill_switch_is_silent_and_clean_to_reenable() {
        let mut b = bus(1);
        b.set_instrument(0, crate::synth::instruments::PIANO);
        let events = [ev(0, MidiEventKind::NoteOn, 60), ev(240, MidiEventKind::NoteOff, 60)];
        b.add_track_midi_clip(0, 0, 480, 120.0, &events);
        assert!(b.synth_enabled(), "default is ON");
        // Disabled: the transport advances, no events fire, silence out.
        b.set_synth_enabled(false);
        b.reset_for_render();
        b.render_into(true, 0, 128, None);
        b.render_into(true, b.expected_next, 128, None);
        assert!(b.bus_l[0].iter().all(|v| *v == 0.0), "disabled bus is silent");
        assert_eq!(b.active_voices(), 0, "no voices fired while disabled");
        // Re-enable then play from the top: events re-fire, sound returns.
        b.set_synth_enabled(true);
        b.reset_for_render();
        let mut energy = 0.0f64;
        for _ in 0..(0.5 * SR) as usize / 128 {
            b.render_into(true, b.expected_next, 128, None);
            energy += b.bus_l[0].iter().map(|v| (*v * *v) as f64).sum::<f64>();
        }
        assert!(energy > 1.0, "re-enabled bus sounds again, energy {energy}");
        // An audition queued while disabled never fires, and the frozen
        // pool (a voice caught mid-sweep stays parked while disabled) fully
        // drains once re-enabled: nothing hangs through the cycle.
        b.set_synth_enabled(false);
        assert!(b.note_audition(0, 60, 100, 4_800));
        for _ in 0..40 {
            b.render_into(false, b.expected_next, 128, None);
        }
        b.set_synth_enabled(true);
        for _ in 0..40 {
            b.render_into(false, b.expected_next, 128, None);
        }
        assert_eq!(b.active_voices(), 0, "nothing hangs through disable/re-enable");
    }

    #[test]
    fn max_voices_clamps_into_the_pool() {
        let mut b = bus(1);
        b.set_synth_max_voices(0);
        assert_eq!(b.active_voices(), 0);
        b.set_synth_max_voices(10_000);
        b.set_synth_max_voices(2);
        // Fill beyond the cap: steals keep the count at the cap.
        for pitch in 40u8..50 {
            b.note_audition(0, u32::from(pitch), 100, 480_000);
        }
        b.render_into(false, b.expected_next, 128, None);
        b.render_into(false, b.expected_next, 128, None);
        assert!(
            b.active_voices() <= 2,
            "cap respected, got {}",
            b.active_voices()
        );
    }
}
