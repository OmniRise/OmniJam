//! Synth engine integration tests (v0.3-M3): deterministic OFFLINE renders
//! through the EXACT playback surface (`wasm_api::Engine::render_play_block`
//! — the same call the web timer and the native cpal callback make), plus
//! `SynthBus`-level probes and the native `OutputCore` parity path.
//!
//! Covers the M3 gate list: envelope shapes, note-off tails, polyphony cap
//! and steal order, filter sweeps, drum-band energy, NaN/inf fuzz, block-
//! boundary invariance (64 vs 1024), and the MIDI-clip-to-audio integration
//! (nonzero RMS where notes exist, silence where they don't, identical
//! through export and the native callback path).

use engine::synth::bus::{midi_events_from_flat, SynthBus, HARD_MAX_VOICES};
use engine::synth::instruments;
use engine::wasm_api::Engine;

const SR: f64 = 48_000.0;
const BLOCK: usize = 128;

/// The wasm-boundary flat event arrays: (ticks, kinds, channels, byte1, byte2).
type FlatEvents = (Vec<u32>, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>);

// ----- helpers -----

/// Note-on/off event pairs in engine wasm-api flat form:
/// (tick, kind 0=on/1=off, pitch).
fn clip_events_2(notes: &[(u32, u32, u32)]) -> FlatEvents {
    let mut ticks = Vec::new();
    let mut kinds = Vec::new();
    let mut chans = Vec::new();
    let mut b1 = Vec::new();
    let mut b2 = Vec::new();
    for (tick, kind, pitch) in notes {
        ticks.push(*tick);
        kinds.push(*kind as u8);
        chans.push(0);
        b1.push(*pitch as u8);
        b2.push(if *kind == 0 { 100u8 } else { 0u8 });
    }
    (ticks, kinds, chans, b1, b2)
}

/// Build `MidiEvent`s from the flat arrays (the SynthBus-level push form).
fn events_of(flat: &FlatEvents) -> Vec<engine::graph::midi::MidiEvent> {
    midi_events_from_flat(&flat.0, &flat.1, &flat.2, &flat.3, &flat.4)
}

/// An engine with a piano MIDI clip of `notes` (tick, pitch, dur_ticks) on
/// track 0, transport parked at 0, project length `len` samples.
fn midi_engine(notes: &[(u32, u32, u32)], len: u64) -> Engine {
    let mut e = Engine::new(SR as f32, 2, BLOCK);
    e.set_instrument(0, instruments::PIANO);
    e.set_instrument(1, instruments::STRINGS);
    e.set_track_params(0, 1.0, 0.0, false, false);
    e.set_track_params(1, 1.0, 0.0, false, false);
    let mut ticks = Vec::new();
    let mut kinds = Vec::new();
    let mut chans = Vec::new();
    let mut b1 = Vec::new();
    let mut b2 = Vec::new();
    for (tick, pitch, dur) in notes {
        ticks.push(*tick);
        kinds.push(0u8);
        chans.push(0u8);
        b1.push(*pitch as u8);
        b2.push(100u8);
        ticks.push(tick + dur);
        kinds.push(1u8);
        chans.push(0u8);
        b1.push(*pitch as u8);
        b2.push(0u8);
    }
    e.add_track_midi_clip(0, 0, 4800, 120.0, &ticks, &kinds, &chans, &b1, &b2);
    e.set_project_len(len);
    e
}

/// Render `seconds` of a playing engine from sample 0 into an interleaved
/// Vec (deterministic offline render, transport advancing exactly like the
/// hosts do).
fn render_playing(e: &mut Engine, seconds: f64, block: usize) -> Vec<f32> {
    let cs = block * 2;
    let total = (seconds * SR) as usize / block * block;
    let mut out = Vec::with_capacity(total * 2);
    let mut chunk = vec![0.0f32; cs];
    e.play_from(0);
    for _ in 0..total / block {
        e.render_play_block(&mut chunk);
        out.extend_from_slice(&chunk);
    }
    out
}

fn rms(buf: &[f32]) -> f64 {
    if buf.is_empty() {
        return 0.0;
    }
    (buf.iter().map(|v| (*v * *v) as f64).sum::<f64>() / buf.len() as f64).sqrt()
}

/// The interleaved-stereo window for `[from_s, to_s)` in seconds: sample
/// indices are FRAME indices ×2 (L/R interleaved).
fn window(buf: &[f32], from_s: f64, to_s: f64) -> &[f32] {
    let a = (((from_s * SR) as usize) * 2).min(buf.len());
    let b = (((to_s * SR) as usize) * 2).min(buf.len());
    &buf[a..b.max(a)]
}

/// A crude high-frequency proxy: RMS of the first-difference signal.
fn hf_energy(buf: &[f32]) -> f64 {
    rms(&buf.windows(2).map(|w| w[1] - w[0]).collect::<Vec<_>>())
}

// ----- envelope + tail tests -----

#[test]
fn attack_ramp_and_release_tail_are_exponential_and_bounded() {
    // One piano note at t=0, released at 0.5 s (240 ticks @120bpm).
    let mut e = midi_engine(&[(0, 60, 240)], (SR as u64) * 2);
    let out = render_playing(&mut e, 2.0, BLOCK);
    // Attack: the first 20 ms ramps UP from silence (sample-exact trigger).
    let early = window(&out, 0.0, 0.01);
    assert!(rms(early) < 0.05, "starts quiet, rms {}", rms(early));
    let peak = window(&out, 0.0, 0.2)
        .iter()
        .fold(0.0f64, |m, v| m.max(v.abs() as f64));
    assert!(peak > 0.05, "note swells in, peak {peak}");
    // Release: after the note-off at 0.5 s + 0.35 s release the dry tail is
    // gone — probe AFTER 0.9 s. v0.3 W10: the shared reverb room extends
    // what remains; the bound is the wet-tail level (measured ≤ ~7e-3 at
    // patch-default sends, PIANO 0.14 here) — still far below the note.
    let after = window(&out, 0.9, 1.1);
    let r = rms(after);
    assert!(r < 2e-2, "release tail drained to room level by 0.9 s, rms {r}");
    // No NaN/inf anywhere.
    assert!(out.iter().all(|v| v.is_finite()));
}

#[test]
fn note_off_stops_sound_within_release_plus_margin() {
    // Long-held note, off at 240 ticks (0.5 s): energy must collapse fast.
    let mut e = midi_engine(&[(0, 60, 240)], (SR as u64) * 2);
    let out = render_playing(&mut e, 1.5, BLOCK);
    let before = rms(window(&out, 0.2, 0.45));
    let after = rms(window(&out, 0.9, 1.1));
    assert!(before > 0.01, "held note is loud, rms {before}");
    assert!(
        after < before * 0.15,
        "note-off collapses energy: before {before}, after {after}"
    );
}

// ----- polyphony + stealing -----

#[test]
fn polyphony_cap_respected_and_steal_keeps_the_pool_bounded() {
    // Direct bus probe: 40 simultaneous auditions with cap 8.
    let mut bus = SynthBus::new(SR as f32, 1, 128);
    bus.set_synth_max_voices(8);
    bus.reset_for_render();
    for pitch in 40u32..80 {
        assert!(bus.note_audition(0, pitch, 100, 480_000));
    }
    bus.render_into(false, 0, 128, None);
    let active = bus.active_voices();
    assert!(active <= 8, "cap respected, got {active}");
    assert!(active > 0, "voices triggered");
    // Steal churn: a long clip re-triggering over and over never exceeds
    // the cap and never dies (voices are reused, oldest first).
    let mut bus = SynthBus::new(SR as f32, 1, 128);
    bus.set_synth_max_voices(2);
    let events: Vec<(u32, u32, u32)> =
        (0..12u32).map(|i| (i * 160, 0, 60 + (i % 5))).collect();
    let flat = clip_events_2(&events);
    bus.add_track_midi_clip(0, 0, 4800, 120.0, &events_of(&flat));
    bus.reset_for_render();
    let mut pos = 0u64;
    for _ in 0..(1.5 * SR) as usize / 128 {
        bus.render_into(true, pos, 128, None);
        pos += 128;
        assert!(bus.active_voices() <= 2, "pool never exceeds the cap");
    }
    assert!(bus.active_voices() >= 1, "steal churn keeps notes alive");
}

// ----- filter + timbre -----

#[test]
fn filter_cutoff_sweep_changes_spectral_balance() {
    // Same saw-ish string note, dark vs bright cutoff: HF proxy differs.
    let render_hf = |cutoff: f32| -> f64 {
        let mut bus = SynthBus::new(SR as f32, 1, 128);
        bus.set_instrument(0, instruments::STRINGS);
        bus.set_instrument_filter(0, cutoff, 0.2);
        let events = [(0u32, 0u32, 60u32)];
        let flat = clip_events_2(&events);
        bus.add_track_midi_clip(0, 0, 2400, 120.0, &events_of(&flat));
        bus.reset_for_render();
        let mut buf = Vec::new();
        let mut pos = 0u64;
        for _ in 0..(0.6 * SR) as usize / 128 {
            bus.render_into(true, pos, 128, None);
            pos += 128;
            buf.extend_from_slice(bus.bus_l(0));
        }
        hf_energy(&buf)
    };
    let dark = render_hf(400.0);
    let bright = render_hf(8000.0);
    assert!(bright > dark * 2.0, "bright cutoff passes more HF: {bright} vs {dark}");
}

#[test]
fn instrument_patches_have_distinct_timbre() {
    let hf_for = |patch: u32| -> f64 {
        let mut bus = SynthBus::new(SR as f32, 1, 128);
        bus.set_instrument(0, patch);
        let events = [(0u32, 0u32, 60u32)];
        let flat = clip_events_2(&events);
        bus.add_track_midi_clip(0, 0, 2400, 120.0, &events_of(&flat));
        bus.reset_for_render();
        let mut buf = Vec::new();
        let mut pos = 0u64;
        for _ in 0..(0.4 * SR) as usize / 128 {
            bus.render_into(true, pos, 128, None);
            pos += 128;
            buf.extend_from_slice(bus.bus_l(0));
        }
        // RELATIVE brightness (HF proxy normalized by level): patches have
        // different attack loudness, so absolute HF would just rank volume.
        hf_energy(&buf) / rms(&buf).max(1e-9)
    };
    let strings = hf_for(instruments::STRINGS);
    let bass = hf_for(instruments::BASS);
    let piano = hf_for(instruments::PIANO);
    let epiano = hf_for(instruments::E_PIANO);
    assert!(
        strings > bass * 1.3,
        "strings are relatively brighter than bass: {strings} vs {bass}"
    );
    assert!(piano > 0.0);
    assert!(epiano > 0.0);
}

// ----- drums -----

#[test]
fn drum_map_events_produce_expected_band_energy() {
    let band = |note: u32| -> (f64, f64) {
        let mut bus = SynthBus::new(SR as f32, 1, 128);
        bus.set_instrument(0, instruments::DRUM_KIT);
        let events = [(0u32, 0u32, note)];
        let flat = clip_events_2(&events);
        bus.add_track_midi_clip(0, 0, 240, 120.0, &events_of(&flat));
        bus.reset_for_render();
        let mut buf = Vec::new();
        let mut pos = 0u64;
        for _ in 0..(0.5 * SR) as usize / 128 {
            bus.render_into(true, pos, 128, None);
            pos += 128;
            buf.extend_from_slice(bus.bus_l(0));
        }
        // Low band: one-pole lowpass at ~250 Hz (stateless estimate via a
        // short moving average is too crude — use a real one-pole).
        let coef = (-(2.0 * std::f64::consts::PI * 250.0 / SR)).exp();
        let mut low = 0.0f64;
        let mut last = 0.0f32;
        for v in &buf {
            last = (coef * (last as f64) + (1.0 - coef) * (*v as f64)) as f32;
            low += (last * last) as f64;
        }
        let total: f64 = buf.iter().map(|v| (*v * *v) as f64).sum();
        (low.sqrt(), total.sqrt())
    };
    let (kick_low, kick_total) = band(36);
    let (hat_low, hat_total) = band(42);
    assert!(kick_total > 0.5, "kick sounds, total rms {}", kick_total);
    assert!(hat_total > 0.2, "hat sounds, total rms {}", hat_total);
    assert!(
        kick_low * kick_low / (kick_total * kick_total) > 0.4,
        "kick energy concentrates in the low band: ratio {}",
        kick_low * kick_low / (kick_total * kick_total)
    );
    assert!(
        hat_low * hat_low / (hat_total * hat_total) < 0.15,
        "hat energy is mostly high band: ratio {}",
        hat_low * hat_low / (hat_total * hat_total)
    );
    // A note outside the kit renders silence on the Drum Kit.
    let (none_low, none_total) = band(72);
    assert!(none_total < 1e-4 && none_low < 1e-4, "unmapped drum note is silent");
}

// ----- fuzz: never NaN/inf -----

#[test]
fn fuzz_never_produces_nan_or_inf() {
    // Deterministic xorshift fuzz: random clips, params, transport jumps.
    let mut seed = 0x2545_F491_4F6C_DD1Du64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    let mut e = Engine::new(SR as f32, 3, BLOCK);
    e.set_instrument(0, instruments::PIANO);
    e.set_instrument(1, instruments::BASS);
    e.set_instrument(2, instruments::DRUM_KIT);
    for round in 0..6 {
        for track in 0..3 {
            e.clear_track_midi(track);
            let n_events = next() % 24;
            let mut ticks = Vec::new();
            let mut kinds = Vec::new();
            let mut chans = Vec::new();
            let mut b1 = Vec::new();
            let mut b2 = Vec::new();
            for _ in 0..n_events {
                ticks.push((next() % 4000) as u32);
                let kind = (next() % 3) as u8;
                kinds.push(kind);
                chans.push((next() % 16) as u8);
                b1.push(if kind == 2 { 64 } else { (next() % 128) as u8 });
                b2.push((next() % 128) as u8);
            }
            let start = next() % 24_000;
            e.add_track_midi_clip(
                track,
                start,
                4800,
                120.0,
                &ticks,
                &kinds,
                &chans,
                &b1,
                &b2,
            );
        }
        e.set_track_params(0, ((next() % 200) as f32) / 100.0, 0.5, false, false);
        e.set_project_len(96_000);
        e.set_loop(0, 24_000);
        let mut chunk = vec![0.0f32; BLOCK * 2];
        e.play_from(next() % 48_000);
        for i in 0..240 {
            e.render_play_block(&mut chunk);
            assert!(
                chunk.iter().all(|v| v.is_finite()),
                "round {round} block {i}: non-finite sample"
            );
            if i % 60 == 59 {
                // Jump the transport mid-stream (seek/loop stress).
                e.play_from(next() % 48_000);
            }
            if i == 120 {
                e.pause();
            }
            if i == 130 {
                e.play_from(0);
            }
        }
        e.clear_loop();
    }
}

// ----- block-boundary invariance -----

#[test]
fn block_boundary_invariance_64_vs_1024_bit_exact() {
    // Two engines, identical project state, CONSTRUCTED with different
    // block sizes; identical event timelines.
    let render = |block: usize| -> Vec<f32> {
        let mut e = Engine::new(SR as f32, 2, block);
        e.set_instrument(0, instruments::PIANO);
        e.set_instrument(1, instruments::STRINGS);
        e.set_track_params(0, 1.0, 0.0, false, false);
        e.set_track_params(1, 1.0, 0.0, false, false);
        let mut ticks = Vec::new();
        let mut kinds = Vec::new();
        let mut chans = Vec::new();
        let mut b1 = Vec::new();
        let mut b2 = Vec::new();
        for (tick, pitch, dur) in
            [(0u32, 60u32, 240u32), (480, 64, 120), (1200, 67, 360)]
        {
            ticks.push(tick);
            kinds.push(0u8);
            chans.push(0u8);
            b1.push(pitch as u8);
            b2.push(100u8);
            ticks.push(tick + dur);
            kinds.push(1u8);
            chans.push(0u8);
            b1.push(pitch as u8);
            b2.push(0u8);
        }
        e.add_track_midi_clip(0, 0, 4800, 120.0, &ticks, &kinds, &chans, &b1, &b2);
        e.set_project_len(96_000);
        e.set_loop(0, 48_000);
        let cs = block * 2;
        // A frame count that is an exact multiple of BOTH block sizes, so
        // the two renders produce the same length.
        let total = 96_000usize.div_ceil(1024) * 1024;
        let mut out = Vec::with_capacity(total * 2);
        let mut chunk = vec![0.0f32; cs];
        e.play_from(0);
        for _ in 0..total / block {
            e.render_play_block(&mut chunk);
            out.extend_from_slice(&chunk);
        }
        out
    };
    let a = render(64);
    let b = render(1024);
    assert_eq!(a.len(), b.len(), "same rendered length");
    for (i, (x, y)) in a.iter().zip(b.iter()).enumerate() {
        assert_eq!(x, y, "sample {i} differs across block sizes");
    }
}

// ----- MIDI-clip-to-audio integration -----

#[test]
fn midi_clip_rms_windows_match_notes_and_gaps() {
    // Notes 0-0.5 s, silence 0.5-1.0 s, notes 1.0-1.5 s.
    let mut e = midi_engine(
        &[(0, 60, 240), (960, 64, 240), (1920, 67, 240)],
        (SR as u64) * 2,
    );
    let out = render_playing(&mut e, 2.0, BLOCK);
    let n1 = rms(window(&out, 0.05, 0.45));
    let gap = rms(window(&out, 0.55, 0.95));
    let n2 = rms(window(&out, 1.05, 1.45));
    assert!(n1 > 0.005, "first note window audible, rms {n1}");
    assert!(n2 > 0.005, "second note window audible, rms {n2}");
    // v0.3 W10: gaps are no longer bit-silent — the shared reverb room
    // keeps decaying there (measured ~7e-3 at patch-default sends). The
    // invariant that matters holds: the gap is ~100× quieter than a note
    // window, and the tail decays to silence (< 1e-5, fx_wet_tail test).
    assert!(gap < 2e-2, "gap window is room-tail only, rms {gap}");
}

#[test]
fn export_mixdown_includes_midi_and_matches_the_playback_path() {
    // Same MIDI project: mixdown_timeline (export path) vs a plain
    // render_play_block loop. The synth rides both.
    let notes = [(0, 60, 240), (480, 64, 240), (960, 67, 480)];
    let e_export = midi_engine(&notes, 96_000);
    let mix = e_export.mixdown_timeline();
    assert!(rms(window(&mix, 0.05, 0.45)) > 0.005, "export contains the synth");

    let mut e_play = midi_engine(&notes, 96_000);
    let out = render_playing(&mut e_play, 2.0, BLOCK);
    assert_eq!(mix.len(), out.len());
    for (i, (x, y)) in mix.iter().zip(out.iter()).enumerate() {
        assert_eq!(x, y, "export vs playback differ at sample {i}");
    }
}

#[test]
fn native_output_path_parity_with_midi_bit_exact() {
    // The cpal callback math (OutputCore) must match the export mixdown
    // bit-exactly for a MIDI project — the synth rides the same Engine.
    use engine::native::OutputCore;
    let notes = [(0, 60, 240), (960, 64, 240), (240, 36, 120)];
    let e_ref = midi_engine(&notes, 96_000);
    let want = e_ref.mixdown_timeline();
    assert!(rms(window(&want, 0.05, 0.45)) > 0.005, "reference contains audio");

    let mut e_dev = midi_engine(&notes, 96_000);
    e_dev.reset();
    e_dev.play_from(0);
    let mut core = OutputCore::new(e_dev, 48_000);
    core.set_auto_stop(false);
    let mut got = Vec::with_capacity(want.len());
    let mut buf = vec![0.0f32; 300 * 2];
    while got.len() < want.len() {
        let frames = core.render_device_block(&mut buf);
        got.extend_from_slice(&buf[..frames * 2]);
    }
    got.truncate(want.len());
    for (i, (x, y)) in got.iter().zip(want.iter()).enumerate() {
        assert_eq!(x, y, "native callback differs from export at sample {i}");
    }
    assert_eq!(core.underruns(), 0);
}

// ----- transport laws through the ENGINE surface -----

#[test]
fn engine_pause_and_seek_do_not_hang_notes() {
    let mut e = midi_engine(&[(0, 60, 4800)], (SR as u64) * 4);
    let mut chunk = vec![0.0f32; BLOCK * 2];
    e.play_from(0);
    for _ in 0..20 {
        e.render_play_block(&mut chunk);
    }
    assert!(e.synth_active_voices() >= 1, "note is playing");
    e.pause();
    for _ in 0..60 {
        e.render_play_block(&mut chunk);
    }
    assert_eq!(e.synth_active_voices(), 0, "pause sweeps all notes");
    // Seek while playing: sweep + re-seek, still no hangs.
    e.play_from(0);
    for _ in 0..10 {
        e.render_play_block(&mut chunk);
    }
    e.play_from(24_000);
    for _ in 0..60 {
        e.render_play_block(&mut chunk);
    }
    assert_eq!(e.synth_active_voices(), 0, "seek leaves no hanging voices");
}

#[test]
fn engine_loop_wrap_retriggers_cleanly() {
    let mut e = midi_engine(&[(0, 60, 240)], 96_000);
    e.set_loop(0, 48_000);
    let out = render_playing(&mut e, 2.0, BLOCK);
    // Pass 2 (1.0-1.5 s window = second pass of the 0.5 s loop) must sound.
    let pass1 = rms(window(&out, 0.05, 0.45));
    let pass2 = rms(window(&out, 1.05, 1.45));
    assert!(pass1 > 0.005);
    assert!(pass2 > 0.005, "notes re-fire after the loop wrap: {pass2}");
    assert!(out.iter().all(|v| v.is_finite()));
    // And no voices hang after stopping.
    e.pause();
    let mut chunk = vec![0.0f32; BLOCK * 2];
    for _ in 0..40 {
        e.render_play_block(&mut chunk);
    }
    assert_eq!(e.synth_active_voices(), 0);
}

#[test]
fn audition_fires_at_expected_window_and_auto_releases() {
    let mut e = Engine::new(SR as f32, 1, BLOCK);
    e.set_instrument(0, instruments::PIANO);
    e.set_project_len(96_000);
    // Queue audition (dur 6k samples = 0.125 s), then render PARKED.
    assert!(e.note_audition(0, 69, 100, 6_000));
    assert!(!e.note_audition(0, 200, 100, 12_000), "invalid note refused");
    assert!(!e.note_audition(9, 60, 100, 12_000), "bad track refused");
    let out = render_parked(&mut e, 0.8);
    let during = rms(window(&out, 0.02, 0.1));
    let after = rms(window(&out, 0.55, 0.75));
    assert!(during > 0.005, "audition is audible while parked, rms {during}");
    // v0.3 W10: the auto-release still happens (voices = 0 below); the
    // bound is the room tail (measured ≤ ~7e-3 at patch-default sends).
    assert!(after < 2e-2, "audition auto-released, tail rms {after}");
    assert_eq!(e.synth_active_voices(), 0, "no hanging voices after audition");
}

/// Render `seconds` while PARKED (clock not advancing — the audition path).
fn render_parked(e: &mut Engine, seconds: f64) -> Vec<f32> {
    let mut out = Vec::new();
    let mut chunk = vec![0.0f32; BLOCK * 2];
    for _ in 0..(seconds * SR) as usize / BLOCK {
        e.render_play_block(&mut chunk);
        out.extend_from_slice(&chunk);
    }
    out
}

#[test]
fn synth_kill_switch_silences_midi_and_restores() {
    let mut e = midi_engine(&[(0, 60, 240)], (SR as u64) * 2);
    assert!(e.synth_enabled(), "default is ON");
    e.set_synth_enabled(false);
    let out = render_playing(&mut e, 1.0, BLOCK);
    assert!(out.iter().all(|v| *v == 0.0), "MIDI project renders silence with the synth off");
    e.set_synth_enabled(true);
    let out = render_playing(&mut e, 1.0, BLOCK);
    assert!(rms(window(&out, 0.05, 0.45)) > 0.005, "sound returns after re-enable");
}

#[test]
fn hard_max_voices_constant_is_the_preallocated_pool() {
    // The pool constant is part of the wasm-api contract docs.
    let pool = HARD_MAX_VOICES;
    assert!(pool >= 32);
    assert_eq!(pool, 64);
}

// ----- fx -----
// W10: FX bus (engine/src/synth/fx.rs) — per-track reverb send into ONE
// stereo room + master soft-limiter. Deterministic OFFLINE checks: impulse
// tail decays to silence, block partitioning is bit-exact, the limiter
// ceiling holds under a hot send.

use engine::synth::fx::{FxBus, SoftLimiter};

/// One impulse sample sent at 1.0, rendered as a 3 s stereo wet tail.
fn fx_impulse_tail(block: usize) -> (Vec<f32>, Vec<f32>) {
    let mut fx = FxBus::new(SR as f32, 1, block);
    fx.set_track_fx_send(0, 1.0);
    let total = (SR * 3.0) as usize;
    let mut wl = vec![0.0f32; total];
    let mut wr = vec![0.0f32; total];
    let mut pos = 0usize;
    let mut impulse = true;
    while pos < total {
        let n = block.min(total - pos);
        if impulse {
            let mut l = vec![0.0f32; n];
            l[0] = 1.0;
            let r = vec![0.0f32; n];
            fx.accumulate_send(0, &l, &r, n);
            impulse = false;
        }
        fx.render_wet_into(&mut wl[pos..pos + n], &mut wr[pos..pos + n], n);
        pos += n;
    }
    (wl, wr)
}

#[test]
fn fx_impulse_tail_decays_to_silence_and_stays_finite() {
    let (wl, wr) = fx_impulse_tail(128);
    assert!(
        wl.iter().chain(&wr).all(|v| v.is_finite()),
        "no NaN/inf anywhere in the wet tail"
    );
    let early = rms(window(&wl, 0.05, 1.5));
    assert!(early > 1.0e-4, "the tail must be audible early (rms {early})");
    assert!(wl != wr, "stereo decorrelation: the two channels differ");
    let tail_l = window(&wl, 2.5, 3.0);
    let peak_l = tail_l.iter().fold(0.0f32, |a, v| a.max(v.abs()));
    assert!(peak_l < 1.0e-3, "L tail decays to silence (peak {peak_l})");
    let tail_r = window(&wr, 2.5, 3.0);
    let peak_r = tail_r.iter().fold(0.0f32, |a, v| a.max(v.abs()));
    assert!(peak_r < 1.0e-3, "R tail decays to silence (peak {peak_r})");
}

#[test]
fn fx_render_is_block_partition_invariant_bit_exact() {
    let (a_l, a_r) = fx_impulse_tail(128);
    let (b_l, b_r) = fx_impulse_tail(1024);
    let (c_l, c_r) = fx_impulse_tail(333);
    assert_eq!(a_l, b_l, "128 vs 1024 L");
    assert_eq!(a_l, c_l, "128 vs 333 L");
    assert_eq!(a_r, b_r, "128 vs 1024 R");
    assert_eq!(a_r, c_r, "128 vs 333 R");
}

#[test]
fn fx_zero_send_adds_nothing_and_send_amounts_clamp() {
    let mut fx = FxBus::new(SR as f32, 1, 128);
    fx.set_track_fx_send(0, 2.5);
    assert_eq!(fx.send_amount(0), 1.0, "over-unity send clamps to 1.0");
    fx.set_track_fx_send(0, -3.0);
    assert_eq!(fx.send_amount(0), 0.0);
    fx.set_track_fx_send(0, 0.0);
    let l = vec![1.0f32; 128];
    let r = vec![1.0f32; 128];
    fx.accumulate_send(0, &l, &r, 128);
    let mut wl = vec![0.0f32; 128];
    let mut wr = vec![0.0f32; 128];
    fx.render_wet_into(&mut wl, &mut wr, 128);
    assert!(wl.iter().all(|v| *v == 0.0) && wr.iter().all(|v| *v == 0.0));
}

#[test]
fn fx_hot_wet_signal_is_finite_and_limiter_holds_the_ceiling() {
    let mut fx = FxBus::new(SR as f32, 2, 1024);
    fx.set_track_fx_send(0, 1.0);
    fx.set_track_fx_send(1, 0.35);
    let total = (SR * 2.0) as usize;
    let mut wl = vec![0.0f32; total];
    let mut wr = vec![0.0f32; total];
    let dt = 1.0 / SR;
    let mut pos = 0usize;
    let mut t = 0.0f64;
    while pos < total {
        let n = 1024.min(total - pos);
        let mut l = vec![0.0f32; n];
        let mut r = vec![0.0f32; n];
        for (i, s) in l.iter_mut().enumerate() {
            let tt = t + i as f64 * dt;
            // A clipped three-partial stack at full scale: the comb bank
            // rings far past unity, which is exactly what the limiter is for.
            *s = ((0.9 * (std::f64::consts::TAU * 220.0 * tt).sin())
                + (0.5 * (std::f64::consts::TAU * 331.0 * tt + 1.3).sin())
                + (0.3 * (std::f64::consts::TAU * 587.0 * tt + 0.7).sin())) as f32;
            r[i] = -*s;
        }
        fx.accumulate_send(0, &l, &r, n);
        fx.accumulate_send(1, &l, &r, n);
        fx.render_wet_into(&mut wl[pos..pos + n], &mut wr[pos..pos + n], n);
        pos += n;
        t += n as f64 * dt;
    }
    assert!(wl.iter().chain(&wr).all(|v| v.is_finite()), "wet path stays finite");
    let pre_max = wl.iter().chain(&wr).fold(0.0f32, |a, v| a.max(v.abs()));
    assert!(pre_max > 1.0, "the comb bank rings hot on this send (peak {pre_max})");
    let lim = SoftLimiter::new();
    lim.process(&mut wl, &mut wr);
    for v in wl.iter().chain(&wr) {
        assert!(v.is_finite(), "limiter output stays finite");
        assert!(v.abs() <= lim.ceiling() + 1.0e-6, "ceiling never exceeded: {v}");
    }
}

// ----- stress -----
// W10: 32-voice × 2-MIDI-track seek/loop storm. Dense overlapping sustains
// on BOTH tracks pin the pool at the 32-voice cap while a pseudo-random
// seek + loop-wrap storm forces panic sweeps every few blocks. Gate: no
// NaN/inf, the cap holds, nothing hangs, bounded render time.

#[test]
fn stress_32_voices_two_tracks_seek_loop_storm_survives() {
    let mut bus = SynthBus::new(SR as f32, 2, 128);
    bus.set_instrument(0, instruments::PIANO);
    bus.set_instrument(1, instruments::DRUM_KIT);
    bus.set_synth_max_voices(32);

    // 8 bars of material (2 s per bar @120 BPM): 4-note piano chords on
    // every 8th with 960-tick sustains (4 chords overlap = 16 voices on
    // the piano track alone) + drums on every 16th (channel 9, GM map).
    let bars = 8u32;
    let total_ticks = bars * 1920 + 960;
    let mut ticks: Vec<u32> = Vec::new();
    let mut kinds: Vec<u8> = Vec::new();
    let mut chans: Vec<u8> = Vec::new();
    let mut b1: Vec<u8> = Vec::new();
    let mut b2: Vec<u8> = Vec::new();
    let mut push = |t: u32, on: bool, ch: u8, p: u32, v: u32| {
        ticks.push(t);
        kinds.push(if on { 0 } else { 1 });
        chans.push(ch);
        b1.push(p as u8);
        b2.push(if on { v as u8 } else { 0 });
    };
    let mut bar = 0;
    while bar < bars {
        let base = bar * 1920;
        for step in 0..8u32 {
            let t = base + step * 240;
            for p in [55u32, 59, 62, 67] {
                push(t, true, 0, p, 100);
                push(t + 960, false, 0, p, 0);
            }
        }
        for step in 0..16u32 {
            let t = base + step * 120;
            let p = match step % 4 {
                0 => 36u32,
                2 => 38,
                _ => 42,
            };
            push(t, true, 9, p, 100);
            push(t + 120, false, 9, p, 0);
        }
        bar += 1;
    }
    let events = events_of(&(ticks, kinds, chans, b1, b2));
    bus.add_track_midi_clip(0, 0, total_ticks, 120.0, &events);
    bus.add_track_midi_clip(1, 0, total_ticks, 120.0, &events);

    // Storm: 4 s of render, an LCG seek jump every 7 blocks, a 2 s loop
    // region (host contract: pass the loop-wrapped position per block).
    let blocks = (SR as usize) * 4 / 128;
    let region_end = (SR as u64) * 2;
    let mut pos: u64 = 0;
    let mut seed: u32 = 0x1234_5678;
    let mut hot_samples = 0usize;
    let started = std::time::Instant::now();
    for step in 0..blocks {
        if step % 7 == 3 {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            pos = (seed as u64) % region_end;
        }
        bus.render_into(true, pos, 128, Some((0, region_end)));
        {
            let (l0, r0, l1, r1) = (bus.bus_l(0), bus.bus_r(0), bus.bus_l(1), bus.bus_r(1));
            for i in 0..128 {
                assert!(
                    l0[i].is_finite() && r0[i].is_finite() && l1[i].is_finite() && r1[i].is_finite(),
                    "NaN/inf at block {step} sample {i}"
                );
                if l0[i] != 0.0 || r0[i] != 0.0 || l1[i] != 0.0 || r1[i] != 0.0 {
                    hot_samples += 1;
                }
            }
        }
        assert!(bus.active_voices() <= 32, "the 32-voice cap holds under the storm");
        pos = if pos + 128 >= region_end { 0 } else { pos + 128 };
    }
    let elapsed = started.elapsed();
    assert!(hot_samples > 0, "the storm must render actual sound");
    assert!(elapsed.as_secs_f64() < 15.0, "bounded render time: took {elapsed:?}");
}

// ----- fx hookup -----
// W10 merge: the FxBus reverb return is wired through `render_play_block`
// (the ONE render path), so realtime AND the export mixdown share the room.
// Engine-level gates: a patch pick arms its default send (audible), the
// explicit 0.0 override differs from it, the 64-sample partition is
// bit-identical to 128 (sample-accurate wet), the tail drains to silence,
// and the limiter ceiling still holds.

#[test]
fn fx_send_wet_is_audible_finite_and_ceiling_bounded() {
    let mut e = midi_engine(&[(0, 60, 240), (480, 64, 240)], (SR as u64) * 2);
    e.set_instrument(0, instruments::STRINGS); // default send 0.42
    let out = render_playing(&mut e, 2.0, BLOCK);
    assert!(out.iter().all(|v| v.is_finite()), "no NaN/inf in the wet mix");
    let peak = out.iter().fold(0.0f64, |m, v| m.max(v.abs() as f64));
    assert!(peak <= 1.0 + 1e-6, "limiter ceiling holds with aux, peak {peak}");
    assert!(rms(window(&out, 0.05, 0.45)) > 0.01, "dry + wet audible");
}

#[test]
fn fx_send_zero_override_differs_from_patch_default() {
    let render = |send_override: bool| -> Vec<f32> {
        let mut e = midi_engine(&[(0, 60, 240)], (SR as u64) * 2);
        e.set_instrument(0, instruments::STRINGS);
        if send_override {
            e.set_track_fx_send(0, 0.0);
        }
        render_playing(&mut e, 1.5, BLOCK)
    };
    let wet = render(false);
    let dry = render(true);
    assert!(
        wet.iter().zip(&dry).any(|(a, b)| a != b),
        "send 0.42 must differ from an explicit 0.0 override"
    );
}

#[test]
fn fx_send_block_invariance_bit_exact() {
    let render = |block: usize| -> Vec<f32> {
        let mut e = Engine::new(SR as f32, 2, block);
        e.set_instrument(0, instruments::STRINGS);
        e.set_instrument(1, instruments::BASS);
        e.set_track_params(0, 1.0, 0.0, false, false);
        e.set_track_params(1, 1.0, 0.0, false, false);
        e.set_track_fx_send(1, 0.30);
        let mut ticks = Vec::new();
        let mut kinds = Vec::new();
        let mut chans = Vec::new();
        let mut b1 = Vec::new();
        let mut b2 = Vec::new();
        for (tick, pitch, dur) in [(0u32, 60u32, 240u32), (480, 64, 240)] {
            ticks.push(tick);
            kinds.push(0u8);
            chans.push(0u8);
            b1.push(pitch as u8);
            b2.push(100u8);
            ticks.push(tick + dur);
            kinds.push(1u8);
            chans.push(0u8);
            b1.push(pitch as u8);
            b2.push(0u8);
        }
        e.add_track_midi_clip(0, 0, 4800, 120.0, &ticks, &kinds, &chans, &b1, &b2);
        // A length that is a multiple of BOTH partitions (128 and 64), so
        // the two renders produce equal-length outputs to compare.
        let total = ((1.5 * SR) as usize / 128) * 128;
        let cs = block * 2;
        let mut out = Vec::with_capacity(total * 2);
        let mut chunk = vec![0.0f32; cs];
        e.play_from(0);
        for _ in 0..total / block {
            e.render_play_block(&mut chunk);
            out.extend_from_slice(&chunk);
        }
        out
    };
    let a = render(128);
    let b = render(64);
    assert_eq!(a.len(), b.len());
    assert!(a == b, "64-partition must be bit-identical (sample-accurate wet)");
}

#[test]
fn fx_wet_tail_drains_to_silence() {
    let mut e = midi_engine(&[(0, 60, 60)], (SR as u64) * 4);
    e.set_instrument(0, instruments::STRINGS);
    let out = render_playing(&mut e, 4.0, BLOCK);
    // Note ends at 60 ticks (0.125 s) + release; the room tail must be
    // fully drained long before the 2 s mark.
    let tail = window(&out, 2.0, 4.0);
    let r = rms(tail);
    assert!(r < 1e-5, "wet tail drains to silence, rms {r}");
}
