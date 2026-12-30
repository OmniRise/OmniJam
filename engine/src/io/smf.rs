//! Standard MIDI File (SMF) I/O: read format 0/1, write format 1.
//!
//! M1 surface for the TS importer/exporter mirror (src/io/midi.ts): the
//! engine owns the byte-format truth (this module is the reference
//! implementation and is byte-pinned by tests); the TS side reimplements the
//! exact same rules for the UI file paths and is pinned to the same bytes by
//! the vitest round-trip suite.
//!
//! Read: header (format, PPQ), per-track events with running status,
//! sysex/meta consumption, tempo metas surfaced as events. Note-on with
//! velocity 0 normalizes to note-off. Channel messages outside the M1 model
//! (poly pressure, channel pressure, pitch bend, system common) are consumed
//! for delta-time correctness but not modeled.
//!
//! Write: format 1, `ppq` division, one tempo meta (FF 51) at tick 0 of
//! track 0, then one track per input event list. Deterministic: events are
//! stably sorted by tick before delta encoding, so identical input produces
//! identical bytes on every platform.

use crate::graph::midi::{MidiEvent, MidiEventKind, TempoMap, PROJECT_PPQ};
use std::fmt;

/// Honest parse/write failures — every variant renders a real reason for the
/// import status line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SmfError {
    /// Missing/invalid MThd magic — not a MIDI file at all.
    NotSmf,
    /// The file ends inside a chunk or an event.
    Truncated,
    /// SMF format other than 0/1 (format 2 = independent tracks, unsupported).
    UnsupportedFormat(u16),
    /// SMPTE-timed files (division high bit set) or a zero division.
    UnsupportedTiming,
    /// Malformed event stream (bad data byte, VLQ, or status).
    BadEvent(&'static str),
}

impl fmt::Display for SmfError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotSmf => write!(f, "not a Standard MIDI File (no MThd header)"),
            Self::Truncated => write!(f, "file ends in the middle of a chunk or event"),
            Self::UnsupportedFormat(v) => {
                write!(f, "SMF format {v} is not supported (only format 0 and 1)")
            }
            Self::UnsupportedTiming => {
                write!(f, "SMPTE-timed MIDI files are not supported (ticks-per-quarter only)")
            }
            Self::BadEvent(why) => write!(f, "corrupt MIDI event stream ({why})"),
        }
    }
}

impl std::error::Error for SmfError {}

/// Parsed event kind: the four M1-modeled channel kinds plus the tempo meta
/// (carrying microseconds per quarter note).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SmfEventKind {
    NoteOn,
    NoteOff,
    Cc,
    Program,
    Tempo(u32),
}

/// One parsed SMF event at its RAW tick (file PPQ units — the importer
/// rescales into project time through `TempoMap`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SmfEvent {
    pub tick: u32,
    pub kind: SmfEventKind,
    /// MIDI channel 0..=15 (0 for tempo metas).
    pub channel: u8,
    pub byte1: u8,
    pub byte2: u8,
}

/// One parsed SMF track chunk.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct SmfTrack {
    pub events: Vec<SmfEvent>,
}

/// A parsed SMF file: header fields plus the track event lists.
#[derive(Clone, Debug, PartialEq)]
pub struct SmfFile {
    pub format: u16,
    /// Ticks per quarter note (SMPTE timing rejected at parse).
    pub ppq: u16,
    pub tracks: Vec<SmfTrack>,
}

impl SmfFile {
    /// Every tempo change in file order (tick, usec/quarter) across tracks.
    pub fn tempo_changes(&self) -> Vec<(u32, u32)> {
        let mut out: Vec<(u32, u32)> = Vec::new();
        for t in &self.tracks {
            for e in &t.events {
                if let SmfEventKind::Tempo(usec) = e.kind {
                    out.push((e.tick, usec));
                }
            }
        }
        out.sort_by_key(|(tick, _)| *tick);
        out
    }

    /// Convert the file's channel events into project-time `MidiEvent`s:
    /// ticks rescale through the file's own tempo map into `target_bpm`
    /// seconds (honouring every tempo meta), then re-express at
    /// `PROJECT_PPQ` under the project tempo. This is where "tempo meta
    /// respected for tick→sec" happens — an event's TIMELINE PLACEMENT is
    /// its real seconds in the source file, independent of the project tempo.
    pub fn to_project_events(&self, target_bpm: f64) -> Vec<Vec<MidiEvent>> {
        let tempos = self.tempo_changes();
        let map = TempoMap::from_points(
            tempos
                .iter()
                .map(|(tick, usec)| (*tick, if *usec == 0 { 120.0 } else { 60_000_000.0 / f64::from(*usec) }))
                .collect(),
        );
        let scale = f64::from(PROJECT_PPQ) * target_bpm / 60.0;
        self.tracks
            .iter()
            .map(|t| {
                t.events
                    .iter()
                    .filter(|e| !matches!(e.kind, SmfEventKind::Tempo(_)))
                    .map(|e| MidiEvent {
                        tick: ((map.seconds_at_tick(e.tick, self.ppq) * scale) + 0.5).floor() as u32,
                        kind: match e.kind {
                            SmfEventKind::NoteOn => MidiEventKind::NoteOn,
                            SmfEventKind::NoteOff => MidiEventKind::NoteOff,
                            SmfEventKind::Cc => MidiEventKind::Cc,
                            SmfEventKind::Program => MidiEventKind::Program,
                            SmfEventKind::Tempo(_) => unreachable!("filtered above"),
                        },
                        channel: e.channel,
                        byte1: e.byte1,
                        byte2: e.byte2,
                    })
                    .collect::<Vec<_>>()
            })
            .collect()
    }
}

fn be_u16(b: &[u8]) -> u16 {
    u16::from_be_bytes([b[0], b[1]])
}

fn be_u32(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}

/// Read a variable-length quantity; returns `(value, bytes_consumed)` in the
/// updated `pos`. More than 4 bytes is a malformed stream.
fn read_vlq(data: &[u8], pos: &mut usize) -> Result<u32, SmfError> {
    let mut value: u32 = 0;
    for _ in 0..4 {
        let byte = *data.get(*pos).ok_or(SmfError::Truncated)?;
        *pos += 1;
        value = (value << 7) | u32::from(byte & 0x7F);
        if byte & 0x80 == 0 {
            return Ok(value);
        }
    }
    Err(SmfError::BadEvent("variable-length quantity over 4 bytes"))
}

/// Parse one MTrk body into events (raw ticks, running status honoured).
/// Only channel messages (0x80..0xEF) set running status; sysex, metas and
/// realtime bytes never cancel it (spec practice).
fn parse_track(data: &[u8]) -> Result<SmfTrack, SmfError> {
    let mut track = SmfTrack::default();
    let mut pos = 0usize;
    let mut tick: u32 = 0;
    let mut running: Option<u8> = None;
    while pos < data.len() {
        let delta = read_vlq(data, &mut pos)?;
        tick = tick.checked_add(delta).ok_or(SmfError::BadEvent("tick overflow"))?;
        let mut status = *data.get(pos).ok_or(SmfError::Truncated)?;
        if status < 0x80 {
            // Running status: reuse the previous channel status byte.
            status = running.ok_or(SmfError::BadEvent("data byte with no running status"))?;
        } else {
            pos += 1;
            if (0x80..0xF0).contains(&status) {
                running = Some(status);
            }
        }
        match status {
            // Sysex: length-prefixed, consumed wholesale.
            0xF0 | 0xF7 => {
                let len = read_vlq(data, &mut pos)? as usize;
                if pos.checked_add(len).map(|end| end > data.len()).unwrap_or(true) {
                    return Err(SmfError::Truncated);
                }
                pos += len;
            }
            // Meta: type + length + data. Tempo (0x51) is surfaced; 0x2F ends
            // the track per spec.
            0xFF => {
                let meta = *data.get(pos).ok_or(SmfError::Truncated)?;
                pos += 1;
                let len = read_vlq(data, &mut pos)? as usize;
                if pos.checked_add(len).map(|end| end > data.len()).unwrap_or(true) {
                    return Err(SmfError::Truncated);
                }
                if meta == 0x51 && len == 3 {
                    let usec = (u32::from(data[pos]) << 16)
                        | (u32::from(data[pos + 1]) << 8)
                        | u32::from(data[pos + 2]);
                    track.events.push(SmfEvent { tick, kind: SmfEventKind::Tempo(usec), channel: 0, byte1: 0, byte2: 0 });
                }
                pos += len;
                if meta == 0x2F {
                    break;
                }
            }
            // System common (rare inside SMF): consume their fixed data bytes.
            0xF1 | 0xF3 => pos += 1,
            0xF2 => pos += 2,
            // Tune request + realtime: zero data bytes, no effect on running.
            0xF6 | 0xF8..=0xFE => {}
            // Channel messages: (status high nibble selects the model kind).
            s => {
                let mut bytes = [0u8; 2];
                for slot in bytes.iter_mut().take(data_bytes(s)) {
                    let v = *data.get(pos).ok_or(SmfError::Truncated)?;
                    if v > 0x7F {
                        return Err(SmfError::BadEvent("data byte above 0x7F"));
                    }
                    *slot = v;
                    pos += 1;
                }
                let channel = s & 0x0F;
                // Nibbles ((s>>4)&7): 0=note-off, 1=note-on, 2=poly pressure,
                // 3=CC, 4=program, 5=channel pressure, 6=bend.
                match (s >> 4) & 0x07 {
                    0x0 => track.events.push(SmfEvent { tick, kind: SmfEventKind::NoteOff, channel, byte1: bytes[0], byte2: bytes[1] }),
                    0x1 => {
                        // Note-on with velocity 0 IS a note-off (spec law).
                        if bytes[1] == 0 {
                            track.events.push(SmfEvent { tick, kind: SmfEventKind::NoteOff, channel, byte1: bytes[0], byte2: 0 });
                        } else {
                            track.events.push(SmfEvent { tick, kind: SmfEventKind::NoteOn, channel, byte1: bytes[0], byte2: bytes[1] });
                        }
                    }
                    0x3 => track.events.push(SmfEvent { tick, kind: SmfEventKind::Cc, channel, byte1: bytes[0], byte2: bytes[1] }),
                    0x4 => track.events.push(SmfEvent { tick, kind: SmfEventKind::Program, channel, byte1: bytes[0], byte2: 0 }),
                    // Poly pressure / bend: consumed for correctness, not modeled in M1.
                    _ => {}
                }
            }
        }
    }
    Ok(track)
}

/// Data-byte count for a channel status byte. Nibbles: 0=note-off, 1=note-on,
/// 2=poly pressure, 3=CC, 4=program, 5=channel pressure, 6=bend. Only
/// program (0xCn) and channel pressure (0xDn) carry ONE data byte.
fn data_bytes(status: u8) -> usize {
    match (status >> 4) & 0x07 {
        0x4 | 0x5 => 1,
        _ => 2,
    }
}

/// Parse a Standard MIDI File (format 0 or 1).
pub fn read_smf(data: &[u8]) -> Result<SmfFile, SmfError> {
    if data.len() < 14 || &data[0..4] != b"MThd" {
        return Err(SmfError::NotSmf);
    }
    let header_len = be_u32(&data[4..8]) as usize;
    if header_len < 6 || data.len() < 8 + header_len {
        return Err(SmfError::Truncated);
    }
    let format = be_u16(&data[8..10]);
    if format > 1 {
        return Err(SmfError::UnsupportedFormat(format));
    }
    let division = be_u16(&data[12..14]);
    if division & 0x8000 != 0 || division == 0 {
        return Err(SmfError::UnsupportedTiming);
    }
    let mut file = SmfFile { format, ppq: division, tracks: Vec::new() };
    let mut pos = 8 + header_len;
    while pos + 8 <= data.len() {
        let id = &data[pos..pos + 4];
        let len = be_u32(&data[pos + 4..pos + 8]) as usize;
        pos += 8;
        if pos + len > data.len() {
            return Err(SmfError::Truncated);
        }
        if id == b"MTrk" {
            file.tracks.push(parse_track(&data[pos..pos + len])?);
        }
        pos += len;
    }
    if file.tracks.is_empty() {
        return Err(SmfError::NotSmf);
    }
    Ok(file)
}

/// Write a variable-length quantity at `out`'s end.
fn write_vlq(out: &mut Vec<u8>, mut value: u32) {
    debug_assert!(value <= 0x0FFF_FFFF);
    let mut group = [0u8; 5];
    let mut n = 0;
    loop {
        group[n] = (value & 0x7F) as u8;
        value >>= 7;
        n += 1;
        if value == 0 {
            break;
        }
    }
    for i in (0..n).rev() {
        let last = i == 0;
        out.push(group[i] | if last { 0x00 } else { 0x80 });
    }
}

fn push_event_bytes(out: &mut Vec<u8>, kind: MidiEventKind, channel: u8, byte1: u8, byte2: u8) {
    let status: u8 = match kind {
        MidiEventKind::NoteOn => 0x90,
        MidiEventKind::NoteOff => 0x80,
        MidiEventKind::Cc => 0xB0,
        MidiEventKind::Program => 0xC0,
    };
    out.push(status | (channel & 0x0F));
    out.push(byte1 & 0x7F);
    if kind != MidiEventKind::Program {
        out.push(byte2 & 0x7F);
    }
}

fn push_track(out: &mut Vec<u8>, body: &[u8]) {
    out.extend_from_slice(b"MTrk");
    out.extend_from_slice(&u32::to_be_bytes(body.len() as u32));
    out.extend_from_slice(body);
}

/// Render a format-1 SMF: PPQ division, tempo meta (from `tempo_bpm`) in
/// track 0, then one track per entry of `tracks`. Deterministic — events are
/// stably sorted by tick first, so identical input yields identical bytes.
pub fn write_smf_format1(ppq: u16, tempo_bpm: f64, tracks: &[Vec<MidiEvent>]) -> Vec<u8> {
    let mut out = Vec::new();
    // Header.
    out.extend_from_slice(b"MThd");
    out.extend_from_slice(&6u32.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes()); // format 1
    out.extend_from_slice(&((tracks.len() as u16 + 1).to_be_bytes()));
    out.extend_from_slice(&ppq.to_be_bytes());
    // Track 0: the tempo meta (project tempo) + end-of-track.
    let bpm = if tempo_bpm.is_finite() { tempo_bpm.clamp(20.0, 300.0) } else { 120.0 };
    let usec = ((60_000_000.0 / bpm).round() as u32).clamp(1, 0x00FF_FFFF);
    let mut t0 = Vec::with_capacity(16);
    t0.push(0x00); // delta 0
    t0.extend_from_slice(&[0xFF, 0x51, 0x03]);
    t0.extend_from_slice(&usec.to_be_bytes()[1..4]);
    t0.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]); // delta 0 + EOT
    push_track(&mut out, &t0);
    // Musical tracks.
    for events in tracks {
        let mut sorted = events.clone();
        sorted.sort_by_key(|e| e.tick);
        let mut body = Vec::new();
        let mut last: u32 = 0;
        for e in sorted {
            write_vlq(&mut body, e.tick.saturating_sub(last));
            last = e.tick;
            push_event_bytes(&mut body, e.kind, e.channel, e.byte1, e.byte2);
        }
        body.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]); // EOT
        push_track(&mut out, &body);
    }
    out
}
