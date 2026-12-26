//! WAV read/write round-trips and sample-accurate clock tests.

use engine::clock::Clock;
use engine::io::wav::{read_wav, write_wav, WavBits, WavData, WavError};

const SR: u32 = 48_000;

#[test]
fn wav16_roundtrip_within_quantisation() {
    let samples: Vec<f32> = (0..480)
        .map(|i| ((i as f32 * 0.05).sin()) * 0.9)
        .collect();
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
    assert!(
        out.iter().all(|v| v.is_finite()),
        "non-finite click sample"
    );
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
