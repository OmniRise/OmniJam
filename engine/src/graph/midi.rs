//! MIDI data model (v0.3-M1): clips of timed channel events plus a
//! tempo-map-aware tick -> seconds conversion.
//!
//! M1 SCOPE (v0.3 Instruments, milestone 1): this is the DATA foundation
//! only. No synth, no audible playback — the realtime graph and the offline
//! export simply never receive MIDI clips (the TS engine push sends `clips`
//! per track, and a MIDI track's audio `clips` array is always empty), so
//! MIDI playback is skipped silently by construction. Piano-roll editing is
//! out of scope. The types here give M2 (instruments/synth) a stable base.
//!
//! TEMPO LIMITATION (documented, accepted for M1): the PROJECT-time
//! conversion uses a single fixed tempo — the project tempo — via
//! `TempoMap::single`. The map type already carries multiple (tick, bpm)
//! points (imported files honour every tempo meta through this API), but the
//! project itself exposes one tempo, so project-time conversion is
//! single-tempo. A project-wide tempo map is an M2 concern.
//!
//! Ticks are always in PPQ units (ticks per quarter note). Project-time
//! clips use `PROJECT_PPQ`; SMF files carry their own PPQ and the importer
//! rescales ticks into project time (see the TS importer in src/io/midi.ts).

/// The project-wide PPQ: every stored `MidiEvent.tick` on a MIDI clip is in
/// these units, and SMF export writes this PPQ. Matches the TS constant
/// `MIDI_PPQ` in src/state/project.ts — keep both in lockstep.
pub const PROJECT_PPQ: u16 = 480;

/// The kind of a channel event. Only the four M1-modeled kinds exist;
/// parsers consume other channel messages (pressure, bend, sysex) for
/// delta-time correctness but do not model them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MidiEventKind {
    NoteOn,
    NoteOff,
    Cc,
    Program,
}

/// One timed MIDI channel event, relative to its clip start.
///
/// `byte1` / `byte2` follow the SMF data-byte convention: note/cc/program
/// number first, then velocity/cc value (0 for program changes). Data bytes
/// are 7-bit (0..=127); the channel is 0..=15.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MidiEvent {
    /// Position in PPQ ticks from the clip start (0 = clip start).
    pub tick: u32,
    pub kind: MidiEventKind,
    /// MIDI channel 0..=15.
    pub channel: u8,
    pub byte1: u8,
    pub byte2: u8,
}

/// Tempo map: sorted `(start_tick, bpm)` change points. Conversion walks the
/// segments so any number of tempo changes is honoured; M1 projects build one
/// from the single project tempo.
#[derive(Clone, Debug, PartialEq)]
pub struct TempoMap {
    points: Vec<(u32, f64)>,
}

impl TempoMap {
    /// A single fixed tempo for the whole timeline (the M1 project shape).
    /// bpm clamps to the project domain 20..300 (same as the Clock).
    pub fn single(bpm: f64) -> Self {
        Self::from_points(vec![(0, bpm)])
    }

    /// Build from `(start_tick, bpm)` points. Sorted, clamped, deduped by
    /// tick (the LAST entry at a tick wins); non-finite tempos drop; an
    /// empty list reads as 120 BPM (the project boot default), a missing
    /// tick-0 point prepends 120 there.
    pub fn from_points(mut points: Vec<(u32, f64)>) -> Self {
        points.sort_by_key(|(tick, _)| *tick);
        points.retain(|(_, bpm)| bpm.is_finite());
        for p in points.iter_mut() {
            p.1 = p.1.clamp(20.0, 300.0);
        }
        // Dedup keeping the LAST entry per tick: reverse (stable), dedup
        // (keeps the first of the descending run = the ascending last),
        // reverse back.
        points.reverse();
        points.dedup_by_key(|p| p.0);
        points.reverse();
        if points.first().map(|(t, _)| *t) != Some(0) {
            points.insert(0, (0, 120.0));
        }
        Self { points }
    }

    /// The tempo points, sorted (first is always tick 0).
    pub fn points(&self) -> &[(u32, f64)] {
        &self.points
    }

    /// Absolute seconds at `tick` (tick 0 = 0 s). Walks the tempo segments.
    pub fn seconds_at_tick(&self, tick: u32, ppq: u16) -> f64 {
        let ppq = f64::from(ppq.max(1));
        let tick = f64::from(tick);
        let mut secs = 0.0;
        for window in self.points.windows(2) {
            let (seg_start, bpm) = window[0];
            let (next_start, _) = window[1];
            if f64::from(seg_start) >= tick {
                break;
            }
            let seg_end = f64::from(next_start).min(tick);
            secs += (seg_end - f64::from(seg_start)) * 60.0 / (bpm * ppq);
        }
        let (last_start, last_bpm) = self.points.last().copied().unwrap_or((0, 120.0));
        if f64::from(last_start) < tick {
            secs += (tick - f64::from(last_start)) * 60.0 / (last_bpm * ppq);
        }
        secs
    }

    /// Absolute sample position at `tick` at the given sample rate (floor).
    pub fn samples_at_tick(&self, tick: u32, ppq: u16, sample_rate: f64) -> u64 {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 { sample_rate } else { 48_000.0 };
        (self.seconds_at_tick(tick, ppq) * sr).floor().max(0.0) as u64
    }
}

impl Default for TempoMap {
    fn default() -> Self {
        Self::single(120.0)
    }
}

/// A MIDI clip: named list of channel events in PPQ ticks from the clip
/// start. Timeline placement (`start` in samples) lives on the TS side; the
/// engine model keeps the musical content only (M1: the engine never plays
/// clips, so there is nothing to place yet).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct MidiClip {
    pub name: String,
    pub events: Vec<MidiEvent>,
}

impl MidiClip {
    /// Build a clip, sorting events by tick (stable — same-tick order is
    /// insertion order, so serialization stays deterministic).
    pub fn new(name: impl Into<String>, mut events: Vec<MidiEvent>) -> Self {
        events.sort_by_key(|e| e.tick);
        Self { name: name.into(), events }
    }

    /// Last event tick (0 for an empty clip). A clip with only note-offs at
    /// tick 0 reads length 0 — the TS renderer skips zero-length clips.
    pub fn end_tick(&self) -> u32 {
        self.events.last().map(|e| e.tick).unwrap_or(0)
    }

    /// Clip length in seconds under `tempo_map` (end tick converted).
    pub fn length_seconds(&self, tempo_map: &TempoMap, ppq: u16) -> f64 {
        tempo_map.seconds_at_tick(self.end_tick(), ppq)
    }

    /// Clip length in samples at `sample_rate` (floor; 0 for empty clips).
    pub fn length_samples(&self, tempo_map: &TempoMap, ppq: u16, sample_rate: f64) -> u64 {
        tempo_map.samples_at_tick(self.end_tick(), ppq, sample_rate)
    }

    /// Note pitch range (min, max) over note events, or `None` when the clip
    /// has no notes (the renderer centres an empty lane instead).
    pub fn note_pitch_range(&self) -> Option<(u8, u8)> {
        let mut min = u8::MAX;
        let mut max = u8::MIN;
        for e in &self.events {
            if e.kind == MidiEventKind::NoteOn || e.kind == MidiEventKind::NoteOff {
                min = min.min(e.byte1);
                max = max.max(e.byte1);
            }
        }
        (min <= max).then_some((min, max))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PPQ: u16 = PROJECT_PPQ;

    #[test]
    fn single_tempo_converts_quarter_notes() {
        let map = TempoMap::single(120.0);
        // 120 BPM: one quarter = 0.5 s.
        assert_eq!(map.seconds_at_tick(0, PPQ), 0.0);
        assert_eq!(map.seconds_at_tick(480, PPQ), 0.5);
        assert_eq!(map.seconds_at_tick(960, PPQ), 1.0);
        let map = TempoMap::single(60.0);
        assert_eq!(map.seconds_at_tick(480, PPQ), 1.0);
        let map = TempoMap::single(240.0);
        assert_eq!(map.seconds_at_tick(480, PPQ), 0.25);
    }

    #[test]
    fn single_tempo_samples_floor_at_project_rate() {
        let map = TempoMap::single(120.0);
        assert_eq!(map.samples_at_tick(480, PPQ, 48_000.0), 24_000);
        assert_eq!(map.samples_at_tick(960, PPQ, 48_000.0), 48_000);
        // A fractional second floors (never rounds): 100 BPM quarter = 0.6 s.
        let map = TempoMap::single(100.0);
        assert_eq!(map.samples_at_tick(480, PPQ, 48_000.0), 28_800);
    }

    #[test]
    fn tempo_map_walks_multiple_segments() {
        // 120 BPM for one bar (4 beats = 1920 ticks), then 60 BPM after.
        let map = TempoMap::from_points(vec![(0, 120.0), (1920, 60.0)]);
        assert_eq!(map.seconds_at_tick(1920, PPQ), 2.0);
        // One more quarter at 60 BPM: +1 s.
        assert_eq!(map.seconds_at_tick(2400, PPQ), 3.0);
        // A segment opening exactly at the query tick contributes nothing yet.
        assert_eq!(map.seconds_at_tick(1920, PPQ), 2.0);
    }

    #[test]
    fn tempo_map_normalizes_hostile_input() {
        // Unsorted, non-finite, duplicate ticks: sorted + finite-filtered +
        // clamped, deduped by tick with the LAST entry winning, and a missing
        // tick-0 point prepends the 120 BPM default. The NaN point at 480
        // DROPS (no hole-filling) — conversion simply skips that tick.
        let map = TempoMap::from_points(vec![(960, 1_000.0), (960, 500.0), (480, f64::NAN)]);
        assert_eq!(map.points(), &[(0, 120.0), (960, 300.0)]);
        let empty = TempoMap::from_points(Vec::new());
        assert_eq!(empty.points(), &[(0, 120.0)]);
        // Last entry at a tick wins (sorted stable, dedup keeps the last).
        let dup = TempoMap::from_points(vec![(480, 100.0), (480, 200.0)]);
        assert_eq!(dup.points(), &[(0, 120.0), (480, 200.0)]);
    }

    fn note_on(tick: u32, pitch: u8) -> MidiEvent {
        MidiEvent { tick, kind: MidiEventKind::NoteOn, channel: 0, byte1: pitch, byte2: 100 }
    }

    fn note_off(tick: u32, pitch: u8) -> MidiEvent {
        MidiEvent { tick, kind: MidiEventKind::NoteOff, channel: 0, byte1: pitch, byte2: 0 }
    }

    #[test]
    fn clip_length_and_end_tick() {
        let clip = MidiClip::new(
            "clip",
            vec![note_on(0, 60), note_off(240, 60), note_on(240, 64), note_off(960, 64)],
        );
        assert_eq!(clip.end_tick(), 960);
        let map = TempoMap::single(120.0);
        assert_eq!(clip.length_seconds(&map, PPQ), 1.0);
        assert_eq!(clip.length_samples(&map, PPQ, 48_000.0), 48_000);
        assert_eq!(MidiClip::default().end_tick(), 0);
        assert_eq!(MidiClip::default().length_samples(&map, PPQ, 48_000.0), 0);
    }

    #[test]
    fn clip_sorts_events_by_tick_stably() {
        let clip = MidiClip::new("clip", vec![note_off(480, 60), note_on(0, 60), note_on(0, 64)]);
        assert_eq!(clip.events[0], note_on(0, 60));
        assert_eq!(clip.events[1], note_on(0, 64)); // stable: insertion order at tick 0
        assert_eq!(clip.events[2], note_off(480, 60));
    }

    #[test]
    fn clip_pitch_range_ignores_non_notes() {
        let clip = MidiClip::new(
            "clip",
            vec![
                note_on(0, 48),
                note_off(240, 48),
                MidiEvent { tick: 0, kind: MidiEventKind::Cc, channel: 0, byte1: 7, byte2: 100 },
                note_on(0, 72),
            ],
        );
        assert_eq!(clip.note_pitch_range(), Some((48, 72)));
        let no_notes = MidiClip::new("c", vec![MidiEvent {
            tick: 0,
            kind: MidiEventKind::Program,
            channel: 0,
            byte1: 5,
            byte2: 0,
        }]);
        assert_eq!(no_notes.note_pitch_range(), None);
    }
}
