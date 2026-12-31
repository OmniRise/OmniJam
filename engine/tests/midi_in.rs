//! ----- midi in ----- (W9b) deterministic fake-input tests for the MIDI
//! hardware capture core. NO hardware is touched: synthetic note events go
//! through `inject_raw` — the SAME ring the real midir callback writes — so
//! CI proves the capture path without a keyboard.

#![cfg(all(not(target_arch = "wasm32"), feature = "native"))]

use engine::midi_in::{now_us, MidiInCore};

#[test]
fn fake_take_records_note_on_cc_and_note_off_in_order() {
    let mut core = MidiInCore::new();
    core.inject_raw(&[0x90, 60, 100], now_us());
    core.inject_raw(&[0xB0, 64, 127], now_us());
    core.inject_raw(&[0x80, 60, 64], now_us());
    let drained = core.drain();
    assert_eq!(drained.len(), 3, "FIFO: three captured messages");
    assert_eq!(&drained[0].bytes[..2], &[0x90, 60]);
    assert_eq!(drained[0].bytes[2], 100, "velocity preserved");
    assert_eq!(drained[1].bytes, [0xB0, 64, 127], "CC64 sustain captured");
    assert_eq!(drained[2].bytes, [0x80, 60, 64]);
    assert!(
        drained.windows(2).all(|w| w[0].us <= w[1].us),
        "timestamps are monotonic"
    );
    assert_eq!(core.drain().len(), 0, "drain is destructive");
    assert_eq!(core.dropped_total(), 0);
}

#[test]
fn ring_overflow_drops_newest_and_counts_never_silently() {
    let mut core = MidiInCore::new();
    for i in 0..5000u32 {
        let n = (i % 128) as u8;
        core.inject_raw(&[0x90, n, 100], now_us());
    }
    let drained = core.drain();
    assert_eq!(drained.len(), 4096, "the ring holds its capacity");
    assert_eq!(core.dropped_total(), 904, "dropped = 5000 - 4096, counted");
    // Still coherent after overflow: drain, inject, drain.
    core.inject_raw(&[0x90, 60, 100], now_us());
    assert_eq!(core.drain().len(), 1);
}

#[test]
fn opening_a_missing_device_is_an_honest_error_with_context() {
    let mut core = MidiInCore::new();
    let err = core.open("Definitely Not Plugged In").expect_err("must fail");
    assert!(err.contains("not found"), "names the failure: {err}");
    assert!(err.contains("available"), "lists what IS there: {err}");
    assert!(!core.is_open());
    assert_eq!(core.device_name(), None);
}

#[test]
fn enumeration_is_safe_without_hardware() {
    // No unwrap/no panic headless: backend-less environments yield the
    // "<backend unavailable: …>" marker the UI filters from the picker.
    let names = MidiInCore::list_names();
    assert!(names.iter().all(|n| n.len() < 512));
}

#[test]
fn close_after_inject_leaves_a_clean_core() {
    let mut core = MidiInCore::new();
    core.inject_raw(&[0x90, 60, 100], now_us());
    assert_eq!(core.drain().len(), 1);
    core.close();
    assert!(!core.is_open());
    assert_eq!(core.device_name(), None);
}
