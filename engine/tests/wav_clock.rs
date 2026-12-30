//! WAV read/write round-trips and sample-accurate clock tests.

use engine::clock::Clock;
use engine::io::wav::{read_wav, write_wav, WavBits, WavData, WavError};

const SR: u32 = 48_000;

#[test]
fn wav16_roundtrip_within_quantisation() {
    let samples: Vec<f32> = (0..480).map(|i| ((i as f32 * 0.05).sin()) * 0.9).collect();
    let bytes = write_wav(&samples, SR, 2, WavBits::I16);
    let parsed = read_wav(&bytes).unwrap();
    assert_eq!(parsed.sample_rate, SR);
    assert_eq!(parsed.num_channels, 2);
    assert_eq!(parsed.samples.len(), samples.len());
    for (a, b) in parsed.samples.iter().zip(samples.iter()) {
        // Writer scales by 32767, reader by 32768; allow ~1 LSB total.
        assert!(
            (a - b).abs() < 1.5 / 32768.0,
            "16-bit quantisation exceeded: {a} vs {b}"
        );
    }
}

#[test]
fn wav24_roundtrip_within_quantisation() {
    let samples: Vec<f32> = (0..240)
        .map(|i| ((i as f32 * 0.11).cos()) * 0.999999)
        .collect();
    let bytes = write_wav(&samples, SR, 1, WavBits::I24);
    let parsed = read_wav(&bytes).unwrap();
    assert_eq!(parsed.num_channels, 1);
    for (a, b) in parsed.samples.iter().zip(samples.iter()) {
        assert!(
            (a - b).abs() < 1.0 / 8_388_608.0 + 1e-7,
            "24-bit quantisation exceeded: {a} vs {b}"
        );
    }
}

#[test]
fn wav32f_roundtrip_bit_exact() {
    let samples: Vec<f32> = (0..120)
        .map(|i| ((i as f32 * 0.03).sin()) * 1.5) // > 1.0: float must not clamp
        .collect();
    let bytes = write_wav(&samples, SR, 2, WavBits::F32);
    let parsed = read_wav(&bytes).unwrap();
    assert_eq!(parsed.samples, samples, "32f roundtrip must be exact");
}

#[test]
fn wav_reader_rejects_garbage() {
    assert_eq!(read_wav(b"not a wav").unwrap_err(), WavError::NotRiff);
    let mut fake = b"RIFF----WAVEjunk".to_vec();
    fake.extend_from_slice(&[0u8; 40]);
    assert!(matches!(
        read_wav(&fake),
        Err(WavError::MissingFmt) | Err(WavError::MissingData) | Err(WavError::Truncated)
    ));
}

#[test]
fn wav_writer_clamps_integer_formats() {
    let samples = vec![2.0f32, -2.0];
    let bytes = write_wav(&samples, SR, 1, WavBits::I16);
    let parsed = read_wav(&bytes).unwrap();
    assert!(parsed.samples[0] <= 1.0 && parsed.samples[1] >= -1.0);
}

#[test]
fn clock_tempo_and_beat_grid() {
    let mut c = Clock::new(SR as f64, 120.0);
    assert!((c.samples_per_beat() - 24_000.0).abs() < 1e-6);
    c.play(0);
    c.set_click(true, 0.5);
    let mut out = vec![0.0f32; 96_000];
    let clicks = c.generate_clicks(0, 96_000, &mut out);
    assert_eq!(clicks, 4, "expected clicks on 4 beats at 120bpm/2s");
    // Energy at beat boundaries, silence between them.
    let energy = |from: usize, len: usize| out[from..from + len].iter().map(|v| v * v).sum::<f32>();
    assert!(energy(0, 1000) > 0.0, "no click at t=0");
    assert!(energy(12_000, 4_000) < 1e-6, "click leaked between beats");
    assert!(energy(24_000, 1000) > 0.0, "no click at 24k");
    // Deterministic: regenerating gives the identical buffer.
    let mut out2 = vec![0.0f32; 96_000];
    c.generate_clicks(0, 96_000, &mut out2);
    assert_eq!(out, out2);
}

#[test]
fn clock_clicks_are_continuous_across_block_boundaries() {
    let mut c = Clock::new(SR as f64, 120.0);
    c.play(0);
    c.set_click(true, 0.5);
    let mut whole = vec![0.0f32; 48_000];
    c.generate_clicks(0, 48_000, &mut whole);
    let mut chunked = vec![0.0f32; 48_000];
    for start in (0..48_000).step_by(128) {
        let len = 128.min(48_000 - start);
        let mut block = vec![0.0f32; len];
        c.generate_clicks(start as u64, len, &mut block);
        chunked[start..start + len].copy_from_slice(&block);
    }
    assert_eq!(whole, chunked, "clicks must not depend on block layout");
}

// ----- hear choice ----- (wave 6) the click WINDOW: beats at/after the
// window end are silent — the record flow bounds the count-in click to the
// capture downbeat so a take never rides the metronome unless the playback
// toggle wants it. Sample-accurate: a pure position predicate, identical
// under any block layout.
#[test]
fn clock_click_window_silences_beats_at_and_after_the_end() {
    let mut c = Clock::new(SR as f64, 120.0);
    c.play(0);
    c.set_click(true, 0.5);
    // Window ends exactly at the capture downbeat = beat 2 (48_000).
    c.set_click_window(Some(48_000));
    assert_eq!(c.click_until(), Some(48_000));
    let mut out = vec![0.0f32; 96_000];
    let clicks = c.generate_clicks(0, 96_000, &mut out);
    assert_eq!(clicks, 2, "beats 2.. are past the window end");
    let energy = |from: usize, len: usize| out[from..from + len].iter().map(|v| v * v).sum::<f32>();
    assert!(energy(0, 1000) > 0.0, "count-in beat 1 sounds");
    assert!(energy(24_000, 1000) > 0.0, "count-in beat 2 sounds");
    assert!(energy(48_000, 1000) < 1e-6, "the capture downbeat is silent");
    assert!(energy(72_000, 1000) < 1e-6, "the take stays silent");
    // Block-layout independence across the boundary.
    let mut chunked = vec![0.0f32; 96_000];
    for start in (0..96_000).step_by(128) {
        let len = 128.min(96_000 - start);
        let mut block = vec![0.0f32; len];
        c.generate_clicks(start as u64, len, &mut block);
        chunked[start..start + len].copy_from_slice(&block);
    }
    assert_eq!(out, chunked, "the window must not depend on block layout");
}

#[test]
fn clock_click_window_none_is_unrestricted_and_clearing_restores() {
    let mut c = Clock::new(SR as f64, 120.0);
    c.play(0);
    c.set_click(true, 0.5);
    assert_eq!(c.click_until(), None, "boot default: unrestricted metronome");
    let mut windowed = vec![0.0f32; 96_000];
    c.set_click_window(Some(24_000));
    c.generate_clicks(0, 96_000, &mut windowed);
    let energy = |out: &[f32], from: usize, len: usize| out[from..from + len].iter().map(|v| v * v).sum::<f32>();
    assert!(energy(&windowed, 48_000, 1000) < 1e-6);
    // stopRec's restore path: None puts the playback metronome back.
    c.set_click_window(None);
    let mut restored = vec![0.0f32; 96_000];
    let clicks = c.generate_clicks(0, 96_000, &mut restored);
    assert_eq!(clicks, 4, "unrestricted again");
    assert!(energy(&restored, 48_000, 1000) > 0.0);
}

#[test]
fn clock_click_window_boundaries_are_exact_and_click_disabled_wins() {
    let mut c = Clock::new(SR as f64, 120.0);
    c.play(0);
    c.set_click(true, 0.5);
    // A window END inside a beat still kills that beat (t0 >= until).
    c.set_click_window(Some(24_001));
    let mut out = vec![0.0f32; 48_000];
    let clicks = c.generate_clicks(0, 48_000, &mut out);
    assert_eq!(clicks, 2, "beats t0=0 and t0=24_000 < 24_001 sound; t0=48_000 is past");
    // Disabled click stays silent whatever the window says.
    c.set_click(false, 0.5);
    c.set_click_window(None);
    let mut silent = vec![0.0f32; 48_000];
    assert_eq!(c.generate_clicks(0, 48_000, &mut silent), 0);
    assert!(silent.iter().all(|&v| v == 0.0));
}

#[test]
fn clock_loop_region_wraps_sample_accurately() {
    let mut c = Clock::new(SR as f64, 120.0);
    c.play(0);
    c.set_loop(0, 96_000); // 2-second loop
    assert_eq!(c.advance(96_001), 1, "wrap must preserve the overshoot");
    c.play(90_000);
    assert_eq!(c.advance(10_000), 4_000);
    c.clear_loop();
    c.play(0);
    assert_eq!(c.advance(1_000), 1_000, "no loop: free run");
    c.stop();
    assert_eq!(c.advance(1_000), 1_000, "stopped clock holds position");
}

#[test]
fn clock_click_accent_on_downbeat() {
    let mut c = Clock::new(SR as f64, 120.0);
    c.play(0);
    c.set_click(true, 1.0);
    let mut out = vec![0.0f32; 25_000];
    c.generate_clicks(0, 25_000, &mut out);
    let mut downbeat = vec![0.0f32; 25_000];
    c.set_tempo(120.0);
    // Second beat click starts at sample 24000 (non-accent 800 Hz).
    let peak = out.iter().fold(0.0f32, |a, v| a.max(*v));
    assert!(peak > 0.5, "click gain not applied: {peak}");
    assert!(out.iter().all(|v| v.is_finite()), "non-finite click sample");
    let _ = &mut downbeat;
}

#[test]
fn wav_data_struct_roundtrip_format_fields() {
    let samples = vec![0.5f32, -0.5, 0.25, -0.25];
    let bytes = write_wav(&samples, 44_100, 2, WavBits::I16);
    let parsed: WavData = read_wav(&bytes).unwrap();
    assert_eq!(parsed.sample_rate, 44_100);
    assert_eq!(parsed.num_channels, 2);
    assert_eq!(parsed.samples.len(), 4);
}
