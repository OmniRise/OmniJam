//! MIDI scheduling: clips of PPQ-tick events convert to absolute sample
//! positions at PUSH time (via `graph::midi::TempoMap`), note-ons pair with
//! note-offs FIFO (the same law as the TS clip renderer), and the render
//! loop walks the sorted list with one cursor per track.
//!
//! Push-time work may allocate (it runs on the UI thread); the per-block
//! walk in the render loop is allocation-free — a cursor advance plus
//! equality/compare checks.
//!
//! PAIRING LAW (mirrors `drawMidiClip` in src/canvas/timeline.ts): note-on
//! pairs with the EARLIEST unpaired note-off on the same channel+pitch;
//! an unpaired note-off is ignored; an unpaired note-on runs to the clip
//! end. Program-change events are ignored (instrument selection is
//! explicit); CC 64/7/10 pass through as sustain/volume/pan; CC 123 (all
//! notes off) becomes a panic sweep event.

use crate::graph::midi::{MidiEvent, MidiEventKind, TempoMap, PROJECT_PPQ};

/// (channel, pitch) -> FIFO queue of pending note-on (tick, velocity).
/// Boxed in a type alias: the pairing state would otherwise trip the
/// type-complexity lint, and it reads worse than the alias.
type OpenNotes = Vec<(u8, u8, Vec<(u32, u8)>)>;

/// One scheduled event at an absolute sample position.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SchedEv {
    On { pitch: u8, vel: u8, chan: u8 },
    Off { pitch: u8, chan: u8 },
    Cc { num: u8, val: u8, chan: u8 },
    /// GM all-notes-off: panic sweep (no hang, ever).
    AllOff,
}

/// A raw clip as pushed from the UI: timeline start (samples), length in
/// ticks (unpaired note-ons run to this), and its M1-model events.
pub struct RawClip<'a> {
    pub start_sample: u64,
    pub len_ticks: u32,
    pub events: &'a [MidiEvent],
}

/// The scheduled timeline for one track: events sorted by absolute sample,
/// with the render cursor. `has_clips` stays true after a push so the bus
/// keeps wiring the (possibly silent) track to the synth path.
#[derive(Clone, Debug, Default)]
pub struct MidiTimeline {
    pub events: Vec<(u64, SchedEv)>,
    pub cursor: usize,
    pub has_clips: bool,
}

impl MidiTimeline {
    /// Build the absolute-sample event list for one track's clips. The
    /// tempo comes from the transport (single project tempo — the M1 law).
    pub fn build(clips: &[RawClip<'_>], tempo_bpm: f64, sample_rate: f64) -> MidiTimeline {
        let map = TempoMap::single(tempo_bpm);
        let mut events: Vec<(u64, SchedEv)> = Vec::new();
        for clip in clips {
            // (channel, pitch) -> FIFO queue of pending note-on (tick, vel).
            let mut open: OpenNotes = Vec::new();
            let push_open = |chan: u8, pitch: u8, tick: u32, vel: u8, open: &mut OpenNotes| {
                if let Some(slot) = open.iter_mut().find(|(c, p, _)| *c == chan && *p == pitch) {
                    slot.2.push((tick, vel));
                } else {
                    open.push((chan, pitch, vec![(tick, vel)]));
                }
            };
            for e in clip.events {
                match e.kind {
                    MidiEventKind::NoteOn if e.byte2 > 0 => {
                        push_open(e.channel, e.byte1, e.tick, e.byte2, &mut open);
                    }
                    // Note-on with velocity 0 == note-off (SMF law).
                    MidiEventKind::NoteOn | MidiEventKind::NoteOff => {
                        let sample_off = map.samples_at_tick(e.tick, PROJECT_PPQ, sample_rate);
                        if let Some(slot) =
                            open.iter_mut().find(|(c, p, _)| *c == e.channel && *p == e.byte1)
                        {
                            if let Some((on_tick, on_vel)) =
                                (!slot.2.is_empty()).then(|| slot.2.remove(0))
                            {
                                let on_sample = clip.start_sample
                                    + map.samples_at_tick(on_tick, PROJECT_PPQ, sample_rate);
                                let off_sample = clip.start_sample + sample_off;
                                events.push((
                                    on_sample,
                                    SchedEv::On { pitch: e.byte1, vel: on_vel, chan: e.channel },
                                ));
                                events.push((
                                    off_sample.max(on_sample),
                                    SchedEv::Off { pitch: e.byte1, chan: e.channel },
                                ));
                            }
                        }
                        // Unpaired note-off: ignored (no voice to stop).
                    }
                    MidiEventKind::Cc => match e.byte1 {
                        123 => events.push((clip.start_sample + sample_off_of(e.tick, &map, sample_rate), SchedEv::AllOff)),
                        1 | 7 | 10 | 64 => events.push((
                            clip.start_sample + sample_off_of(e.tick, &map, sample_rate),
                            SchedEv::Cc { num: e.byte1, val: e.byte2, chan: e.channel },
                        )),
                        _ => {}
                    },
                    MidiEventKind::Program => {}
                }
            }
            // Unpaired note-ons run to the clip end (the TS pairing law).
            for (chan, pitch, ticks) in open {
                for (tick, vel) in ticks {
                    let on_sample = clip.start_sample + map.samples_at_tick(tick, PROJECT_PPQ, sample_rate);
                    let off_sample =
                        clip.start_sample + map.samples_at_tick(clip.len_ticks, PROJECT_PPQ, sample_rate);
                    events.push((on_sample, SchedEv::On { pitch, vel, chan }));
                    events.push((off_sample.max(on_sample), SchedEv::Off { pitch, chan }));
                }
            }
        }
        // Sort by sample; stable so same-position events keep insertion
        // order (note-on before its note-off at the same sample, pushes in
        // push order — deterministic for tests and re-pushes).
        events.sort_by_key(|(s, _)| *s);
        MidiTimeline { events, cursor: 0, has_clips: true }
    }

    /// Restart the cursor at the first event at/after `pos` (seek, loop
    /// wrap, transport re-arm).
    pub fn seek(&mut self, pos: u64) {
        self.cursor = self.events.partition_point(|(s, _)| *s < pos);
    }

    /// Fire every event in `[pos, pos + n)` through `fire`. Returns the
    /// number fired; the cursor advances monotonically.
    pub fn fire_window(
        &mut self,
        pos: u64,
        n: u64,
        mut fire: impl FnMut(SchedEv, u64),
    ) -> usize {
        let end = pos.saturating_add(n);
        let mut fired = 0;
        while self.cursor < self.events.len() {
            let (s, ev) = self.events[self.cursor];
            if s >= end {
                break;
            }
            fire(ev, s);
            self.cursor += 1;
            fired += 1;
        }
        fired
    }
}

fn sample_off_of(tick: u32, map: &TempoMap, sample_rate: f64) -> u64 {
    map.samples_at_tick(tick, PROJECT_PPQ, sample_rate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::midi::MidiEvent;

    const SR: f64 = 48_000.0;

    fn on(tick: u32, pitch: u8) -> MidiEvent {
        MidiEvent { tick, kind: MidiEventKind::NoteOn, channel: 0, byte1: pitch, byte2: 100 }
    }

    fn off(tick: u32, pitch: u8) -> MidiEvent {
        MidiEvent { tick, kind: MidiEventKind::NoteOff, channel: 0, byte1: pitch, byte2: 0 }
    }

    fn samples(ticks: u32) -> u64 {
        // 120 BPM: 480 ticks = 0.5 s = 24000 samples.
        TempoMap::single(120.0).samples_at_tick(ticks, PROJECT_PPQ, SR)
    }

    #[test]
    fn clips_convert_ticks_to_absolute_samples() {
        let clip = MidiEvent { tick: 0, kind: MidiEventKind::NoteOn, channel: 0, byte1: 60, byte2: 100 };
        let off_ev = MidiEvent { tick: 240, kind: MidiEventKind::NoteOff, channel: 0, byte1: 60, byte2: 0 };
        let raw = [RawClip { start_sample: 100_000, len_ticks: 960, events: &[clip, off_ev] }];
        let tl = MidiTimeline::build(&raw, 120.0, SR);
        assert_eq!(tl.events.len(), 2);
        assert_eq!(tl.events[0].0, 100_000, "note-on lands at clip start");
        assert_eq!(tl.events[1].0, 100_000 + samples(240), "note-off at tick 240");
        assert!(matches!(tl.events[0].1, SchedEv::On { pitch: 60, .. }));
        assert!(matches!(tl.events[1].1, SchedEv::Off { pitch: 60, .. }));
    }

    #[test]
    fn unpaired_note_on_runs_to_clip_end() {
        let raw = [RawClip { start_sample: 0, len_ticks: 480, events: &[on(0, 60)] }];
        let tl = MidiTimeline::build(&raw, 120.0, SR);
        assert_eq!(tl.events.len(), 2);
        assert_eq!(tl.events[1].0, samples(480), "note-off at the clip end");
    }

    #[test]
    fn unpaired_note_off_is_ignored() {
        let raw = [RawClip { start_sample: 0, len_ticks: 480, events: &[off(240, 60)] }];
        let tl = MidiTimeline::build(&raw, 120.0, SR);
        assert_eq!(tl.events.len(), 0);
    }

    #[test]
    fn fifo_pairing_across_overlapping_notes() {
        // Two note-ons on pitch 60, then two offs: FIFO pairs 0->240, 120->480.
        let raw = [RawClip {
            start_sample: 0,
            len_ticks: 960,
            events: &[on(0, 60), on(120, 60), off(240, 60), off(480, 60)],
        }];
        let tl = MidiTimeline::build(&raw, 120.0, SR);
        let ons: Vec<u64> = tl
            .events
            .iter()
            .filter(|(_, e)| matches!(e, SchedEv::On { .. }))
            .map(|(s, _)| *s)
            .collect();
        let offs: Vec<u64> = tl
            .events
            .iter()
            .filter(|(_, e)| matches!(e, SchedEv::Off { .. }))
            .map(|(s, _)| *s)
            .collect();
        assert_eq!(ons, vec![samples(0), samples(120)]);
        assert_eq!(offs, vec![samples(240), samples(480)]);
    }

    #[test]
    fn note_on_velocity_zero_is_note_off() {
        let zero_on = MidiEvent { tick: 240, kind: MidiEventKind::NoteOn, channel: 0, byte1: 60, byte2: 0 };
        let raw = [RawClip { start_sample: 0, len_ticks: 960, events: &[on(0, 60), zero_on] }];
        let tl = MidiTimeline::build(&raw, 120.0, SR);
        assert!(matches!(tl.events[1].1, SchedEv::Off { .. }), "vel-0 on pairs as off");
    }

    #[test]
    fn cc_and_all_notes_off_pass_through() {
        let cc64 = MidiEvent { tick: 0, kind: MidiEventKind::Cc, channel: 0, byte1: 64, byte2: 127 };
        let cc20 = MidiEvent { tick: 10, kind: MidiEventKind::Cc, channel: 0, byte1: 20, byte2: 90 };
        let anoff = MidiEvent { tick: 20, kind: MidiEventKind::Cc, channel: 0, byte1: 123, byte2: 0 };
        let prog = MidiEvent { tick: 30, kind: MidiEventKind::Program, channel: 0, byte1: 5, byte2: 0 };
        let raw = [RawClip { start_sample: 0, len_ticks: 960, events: &[cc64, cc20, anoff, prog] }];
        let tl = MidiTimeline::build(&raw, 120.0, SR);
        assert_eq!(tl.events.len(), 2, "CC64 kept, CC20 dropped, CC123 kept, prog ignored");
        assert!(matches!(tl.events[0].1, SchedEv::Cc { num: 64, val: 127, .. }));
        assert!(matches!(tl.events[1].1, SchedEv::AllOff));
    }

    #[test]
    fn seek_and_windows_partition_exactly() {
        let evs = [
            on(0, 60),
            off(240, 60),
            on(480, 64),
            off(960, 64),
            on(1440, 67),
            off(1920, 67),
        ];
        let raw = [RawClip { start_sample: 0, len_ticks: 2400, events: &evs }];
        let mut tl = MidiTimeline::build(&raw, 120.0, SR);
        // Walk in odd-size windows; every event fires exactly once.
        let mut fired = Vec::new();
        let mut pos = 0u64;
        let mut guard = 0;
        while pos < samples(2400) {
            let n = if guard % 2 == 0 { 7000 } else { 13000 };
            tl.fire_window(pos, n, |_ev, s| fired.push(s));
            pos += n;
            guard += 1;
        }
        assert_eq!(
            fired,
            tl.events.iter().map(|(s, _)| *s).collect::<Vec<_>>(),
            "every event fires exactly once, in order"
        );
        // Seek back: the cursor re-arms and events at/after the seek point
        // re-fire (the note-off lands exactly at the window end — the
        // end-exclusive window leaves it for the next pass).
        tl.seek(samples(480));
        let mut refired = 0;
        tl.fire_window(samples(480), samples(480), |_ev, _s| refired += 1);
        assert!(refired >= 1, "events at the seek point re-fire");
    }

    #[test]
    fn multiple_clips_merge_sorted() {
        let evs_a = [on(0, 60)];
        let evs_b = [on(0, 72)];
        let clips = [
            RawClip { start_sample: 0, len_ticks: 480, events: &evs_a },
            RawClip { start_sample: 10_000, len_ticks: 480, events: &evs_b },
        ];
        let tl = MidiTimeline::build(&clips, 120.0, SR);
        let ons: Vec<u64> = tl
            .events
            .iter()
            .filter(|(_, e)| matches!(e, SchedEv::On { .. }))
            .map(|(s, _)| *s)
            .collect();
        assert_eq!(ons, vec![0, 10_000], "clips merge into one sorted timeline");
    }
}
