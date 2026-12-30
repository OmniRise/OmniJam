//! v0.3-M1 MIDI tests: the data model (tick→seconds via the tempo map), the
//! SMF reader (formats 0/1, tempo metas, honest errors) and the format-1
//! writer (byte-pinned reference + round trip).

use engine::graph::midi::{MidiClip, MidiEvent, MidiEventKind, TempoMap, PROJECT_PPQ};
use engine::io::smf::{read_smf, write_smf_format1, SmfError, SmfEventKind};

const PPQ: u16 = PROJECT_PPQ;

fn note_on(tick: u32, pitch: u8, vel: u8) -> MidiEvent {
    MidiEvent { tick, kind: MidiEventKind::NoteOn, channel: 0, byte1: pitch, byte2: vel }
}

fn note_off(tick: u32, pitch: u8) -> MidiEvent {
    MidiEvent { tick, kind: MidiEventKind::NoteOff, channel: 0, byte1: pitch, byte2: 0 }
}

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------

#[test]
fn project_ppq_matches_the_ts_constant() {
    // src/state/project.ts exports MIDI_PPQ = 480 — keep both in lockstep.
    assert_eq!(PROJECT_PPQ, 480);
}

#[test]
fn clip_length_respects_the_tempo_map() {
    let clip = MidiClip::new("c", vec![note_on(0, 60, 100), note_off(960, 60)]);
    let map = TempoMap::single(120.0);
    // 960 ticks @ 480 PPQ = 2 quarters = 1 s @ 120 BPM.
    assert_eq!(clip.length_samples(&map, PPQ, 48_000.0), 48_000);
    // The same ticks at 240 BPM are half as long.
    let fast = TempoMap::single(240.0);
    assert_eq!(clip.length_samples(&fast, PPQ, 48_000.0), 24_000);
}

#[test]
fn empty_clip_reads_zero_length() {
    let clip = MidiClip::default();
    assert_eq!(clip.end_tick(), 0);
    assert_eq!(clip.length_samples(&TempoMap::single(120.0), PPQ, 48_000.0), 0);
    assert_eq!(clip.note_pitch_range(), None);
}

// ---------------------------------------------------------------------------
// SMF reader
// ---------------------------------------------------------------------------

/// Build a minimal format-0 file: one track, tempo meta, note with running
/// status (the note-off omits its status byte).
fn format0_with_running_status() -> Vec<u8> {
    let mut v = Vec::new();
    v.extend_from_slice(b"MThd");
    v.extend_from_slice(&6u32.to_be_bytes());
    v.extend_from_slice(&0u16.to_be_bytes()); // format 0
    v.extend_from_slice(&1u16.to_be_bytes()); // one track
    v.extend_from_slice(&480u16.to_be_bytes()); // PPQ
    // Track chunk body.
    let mut body = Vec::new();
    body.extend_from_slice(&[0x00, 0xFF, 0x51, 0x03, 0x07, 0xA1, 0x20]); // 500_000 usec = 120 BPM
    body.extend_from_slice(&[0x00, 0x90, 60, 100]); // note-on ch0 tick 0
    body.extend_from_slice(&[0x60, 60, 100]); // +96 ticks, RUNNING STATUS note-on ch0
    body.extend_from_slice(&[0x60, 0x80, 60, 0]); // +96 ticks, explicit note-off
    body.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]); // EOT
    v.extend_from_slice(b"MTrk");
    v.extend_from_slice(&(body.len() as u32).to_be_bytes());
    v.extend_from_slice(&body);
    v
}

#[test]
fn reads_format0_with_running_status_and_tempo() {
    let file = read_smf(&format0_with_running_status()).expect("parse ok");
    assert_eq!(file.format, 0);
    assert_eq!(file.ppq, 480);
    assert_eq!(file.tracks.len(), 1);
    let evs = &file.tracks[0].events;
    assert_eq!(evs.len(), 4);
    assert_eq!(evs[0].kind, SmfEventKind::Tempo(500_000));
    assert_eq!(evs[1], engine::io::smf::SmfEvent { tick: 0, kind: SmfEventKind::NoteOn, channel: 0, byte1: 60, byte2: 100 });
    assert_eq!(evs[2].tick, 96);
    assert_eq!(evs[2].kind, SmfEventKind::NoteOn);
    assert_eq!(evs[3].tick, 192);
    assert_eq!(evs[3].kind, SmfEventKind::NoteOff);
    // The tempo map from the file: 120 BPM — one quarter = 0.5 s.
    assert_eq!(file.tempo_changes(), vec![(0, 500_000)]);
}

#[test]
fn project_conversion_rescales_ticks_through_the_file_tempo() {
    // A 100 BPM source file (ppq 96): one quarter = 0.6 s. At a 120 BPM
    // project, 0.6 s is 1.2 quarters = 576 project ticks.
    let mut v = Vec::new();
    v.extend_from_slice(b"MThd");
    v.extend_from_slice(&6u32.to_be_bytes());
    v.extend_from_slice(&0u16.to_be_bytes());
    v.extend_from_slice(&1u16.to_be_bytes());
    v.extend_from_slice(&96u16.to_be_bytes()); // source PPQ 96
    let mut body = Vec::new();
    body.extend_from_slice(&[0x00, 0xFF, 0x51, 0x03, 0x09, 0x27, 0xC0]); // 600_000 usec = 100 BPM
    body.extend_from_slice(&[0x00, 0x90, 60, 100]); // quarter note at ticks 0..96
    body.extend_from_slice(&[0x60, 0x80, 60, 0]);
    body.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
    v.extend_from_slice(b"MTrk");
    v.extend_from_slice(&(body.len() as u32).to_be_bytes());
    v.extend_from_slice(&body);
    let file = read_smf(&v).expect("parse ok");
    assert_eq!(file.tempo_changes(), vec![(0, 600_000)]);
    let tracks = file.to_project_events(120.0);
    assert_eq!(tracks.len(), 1);
    // tick 96 @ ppq 96 @ 100 BPM = 0.6 s → project 120 BPM, PPQ 480 → 576.
    assert_eq!(tracks[0][0].tick, 0);
    assert_eq!(tracks[0][1].tick, 576);
    assert_eq!(tracks[0][1].kind, MidiEventKind::NoteOff);
}

#[test]
fn project_conversion_walks_mid_file_tempo_changes() {
    // Format 1: track 0 carries TWO tempo metas (120 BPM, then 60 BPM after
    // 1920 ticks). Track 1 holds a note at tick 2400 (2 s of 120 + 1 s of 60
    // = 3 s → at a 120 BPM project = 6 quarters = 2880 ticks).
    // VLQ notes: 1920 = [0x8F, 0x00], 2400 = [0x92, 0x60] (18<<7 | 96).
    let mut v = Vec::new();
    v.extend_from_slice(b"MThd");
    v.extend_from_slice(&6u32.to_be_bytes());
    v.extend_from_slice(&1u16.to_be_bytes());
    v.extend_from_slice(&2u16.to_be_bytes());
    v.extend_from_slice(&480u16.to_be_bytes());
    let mut t0 = Vec::new();
    t0.extend_from_slice(&[0x00, 0xFF, 0x51, 0x03, 0x07, 0xA1, 0x20]); // 120 BPM
    t0.extend_from_slice(&[0x8F, 0x00, 0xFF, 0x51, 0x03, 0x0F, 0x42, 0x40]); // tick 1920: 60 BPM
    t0.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
    let mut t1 = Vec::new();
    t1.extend_from_slice(&[0x92, 0x60, 0x90, 60, 100]); // note-on at tick 2400
    t1.extend_from_slice(&[0x60, 0x80, 60, 0]);
    t1.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
    for body in [t0, t1] {
        v.extend_from_slice(b"MTrk");
        v.extend_from_slice(&(body.len() as u32).to_be_bytes());
        v.extend_from_slice(&body);
    }
    let file = read_smf(&v).expect("parse ok");
    assert_eq!(file.tempo_changes(), vec![(0, 500_000), (1920, 1_000_000)]);
    let tracks = file.to_project_events(120.0);
    assert_eq!(tracks[1][0].tick, 2880); // 3 s at 120 BPM, PPQ 480
}

#[test]
fn honest_errors_on_corrupt_files() {
    // Not a MIDI file at all.
    assert_eq!(read_smf(b"RIFFxxxxWAVE"), Err(SmfError::NotSmf));
    assert_eq!(read_smf(&[]), Err(SmfError::NotSmf));
    // Truncated header (below the 14-byte minimum).
    assert_eq!(read_smf(&b"MThd\x00\x00\x00\x06\x00"[..]), Err(SmfError::NotSmf));
    // Format 2 refused honestly.
    let mut f2 = Vec::new();
    f2.extend_from_slice(b"MThd");
    f2.extend_from_slice(&6u32.to_be_bytes());
    f2.extend_from_slice(&2u16.to_be_bytes());
    f2.extend_from_slice(&1u16.to_be_bytes());
    f2.extend_from_slice(&480u16.to_be_bytes());
    assert_eq!(read_smf(&f2), Err(SmfError::UnsupportedFormat(2)));
    // SMPTE timing (high bit of division set) refused honestly — built on a
    // FORMAT-1 header so the format check passes and timing is what fires.
    let mut smpte = f2.clone();
    smpte[8..10].copy_from_slice(&1u16.to_be_bytes());
    smpte[12..14].copy_from_slice(&0xE728u16.to_be_bytes());
    assert_eq!(read_smf(&smpte), Err(SmfError::UnsupportedTiming));
    // Truncated track chunk (declared length past the buffer).
    let tr = format0_with_running_status();
    let n = tr.len();
    assert_eq!(read_smf(&tr[..n - 4]), Err(SmfError::Truncated));
    // Data byte above 0x7F.
    let mut bad = Vec::new();
    bad.extend_from_slice(b"MThd");
    bad.extend_from_slice(&6u32.to_be_bytes());
    bad.extend_from_slice(&0u16.to_be_bytes());
    bad.extend_from_slice(&1u16.to_be_bytes());
    bad.extend_from_slice(&480u16.to_be_bytes());
    let mut body = Vec::new();
    body.extend_from_slice(&[0x00, 0x90, 0xFF, 100]); // 0xFF is not a valid note number
    bad.extend_from_slice(b"MTrk");
    bad.extend_from_slice(&(body.len() as u32).to_be_bytes());
    bad.extend_from_slice(&body);
    assert!(matches!(read_smf(&bad), Err(SmfError::BadEvent("data byte above 0x7F"))));
}

// ---------------------------------------------------------------------------
// SMF writer: byte-pinned reference + round trip
// ---------------------------------------------------------------------------

/// The exact bytes `write_smf_format1` must produce for the reference clip
/// set: tempo 120, PPQ 480, track 1 = one quarter-note C4 note (ch 0),
/// track 2 = a CC7 + program change on ch 1.
fn reference_bytes() -> Vec<u8> {
    let mut v = Vec::new();
    // Header: format 1, 3 tracks, 480 PPQ.
    v.extend_from_slice(b"MThd\x00\x00\x00\x06\x00\x01\x00\x03\x01\xE0");
    // Track 0: tempo meta 500_000 usec + EOT.
    v.extend_from_slice(b"MTrk\x00\x00\x00\x0B");
    v.extend_from_slice(&[0x00, 0xFF, 0x51, 0x03, 0x07, 0xA1, 0x20]);
    v.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
    // Track 1: note-on at 0, note-off at 480 (delta 480 = VLQ [0x83, 0x60]:
    // 480 = 3<<7 | 96).
    v.extend_from_slice(b"MTrk\x00\x00\x00\x0D");
    v.extend_from_slice(&[0x00, 0x90, 60, 100]);
    v.extend_from_slice(&[0x83, 0x60, 0x80, 60, 0x00]);
    v.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
    // Track 2: CC7=100 at 0 + program 5 at 240 (delta 240 = VLQ [0x81, 0x70]).
    v.extend_from_slice(b"MTrk\x00\x00\x00\x0C");
    v.extend_from_slice(&[0x00, 0xB1, 0x07, 0x64]);
    v.extend_from_slice(&[0x81, 0x70, 0xC1, 0x05]);
    v.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
    v
}

#[test]
fn writer_matches_the_byte_pinned_reference() {
    let tracks = vec![
        vec![note_on(0, 60, 100), note_off(480, 60)],
        vec![
            MidiEvent { tick: 0, kind: MidiEventKind::Cc, channel: 1, byte1: 7, byte2: 100 },
            MidiEvent { tick: 240, kind: MidiEventKind::Program, channel: 1, byte1: 5, byte2: 0 },
        ],
    ];
    let bytes = write_smf_format1(PPQ, 120.0, &tracks);
    assert_eq!(bytes, reference_bytes());
}

#[test]
fn writer_round_trips_through_the_reader() {
    let tracks = vec![
        vec![note_on(0, 60, 100), note_off(480, 60)],
        vec![
            // CC + program here too: a regression pin for the data-byte-count
            // law (CC carries TWO data bytes — a 1-byte read desyncs the
            // stream; caught by the TS suite, pinned here).
            MidiEvent { tick: 0, kind: MidiEventKind::Cc, channel: 1, byte1: 7, byte2: 100 },
            MidiEvent { tick: 240, kind: MidiEventKind::Program, channel: 1, byte1: 5, byte2: 0 },
            note_on(960, 72, 90),
            note_off(1440, 72),
        ],
    ];
    let bytes = write_smf_format1(PPQ, 120.0, &tracks);
    let file = read_smf(&bytes).expect("round trip parses");
    assert_eq!(file.format, 1);
    assert_eq!(file.ppq, 480);
    assert_eq!(file.tracks.len(), 3); // tempo track + two musical tracks
    let t1 = &file.tracks[1].events;
    assert_eq!(t1.len(), 2);
    assert_eq!(t1[0].tick, 0);
    assert_eq!(t1[0].kind, SmfEventKind::NoteOn);
    assert_eq!(t1[1].tick, 480);
    assert_eq!(t1[1].kind, SmfEventKind::NoteOff);
    // Track 2 reads back EXACTLY what was written (CC stays a CC at tick 0).
    let t2 = &file.tracks[2].events;
    assert_eq!(t2.len(), 4);
    assert_eq!(t2[0].kind, SmfEventKind::Cc);
    assert_eq!(t2[0].tick, 0);
    assert_eq!(t2[0].byte1, 7);
    assert_eq!(t2[0].byte2, 100);
    assert_eq!(t2[1].kind, SmfEventKind::Program);
    assert_eq!(t2[1].tick, 240);
    assert_eq!(t2[2].tick, 960);
    assert_eq!(t2[2].kind, SmfEventKind::NoteOn);
    assert_eq!(t2[3].tick, 1440);
    assert_eq!(t2[3].kind, SmfEventKind::NoteOff);
    // Re-writing the parsed events produces identical bytes.
    let again = write_smf_format1(
        file.ppq,
        120.0,
        &file.tracks[1..]
            .iter()
            .map(|t| {
                t.events
                    .iter()
                    .map(|e| MidiEvent {
                        tick: e.tick,
                        kind: match e.kind {
                            SmfEventKind::NoteOn => MidiEventKind::NoteOn,
                            SmfEventKind::NoteOff => MidiEventKind::NoteOff,
                            SmfEventKind::Cc => MidiEventKind::Cc,
                            SmfEventKind::Program => MidiEventKind::Program,
                            SmfEventKind::Tempo(_) => unreachable!("musical tracks only"),
                        },
                        channel: e.channel,
                        byte1: e.byte1,
                        byte2: e.byte2,
                    })
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>(),
    );
    assert_eq!(again, bytes);
}

#[test]
fn writer_sorts_events_stably_before_encoding() {
    // Out-of-order input still produces the canonical sorted bytes.
    let ordered = vec![vec![note_on(0, 60, 100), note_off(480, 60)]];
    let shuffled = vec![vec![note_off(480, 60), note_on(0, 60, 100)]];
    assert_eq!(write_smf_format1(PPQ, 120.0, &shuffled), write_smf_format1(PPQ, 120.0, &ordered));
}

#[test]
fn writer_clamps_hostile_tempo() {
    // Non-finite / out-of-domain tempo falls back to the clamped domain,
    // mirroring the model clamp (20..300 BPM).
    let ok = write_smf_format1(PPQ, 120.0, &[]);
    let wild = write_smf_format1(PPQ, 5_000.0, &[]);
    let clamped_ok = write_smf_format1(PPQ, 300.0, &[]);
    assert_eq!(wild, clamped_ok);
    assert_ne!(wild, ok);
    let junk = write_smf_format1(PPQ, f64::NAN, &[]);
    assert_eq!(junk, ok); // NaN reads as 120
}
