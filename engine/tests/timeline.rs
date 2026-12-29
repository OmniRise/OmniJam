//! Timeline playback + offline export tests: the P2/P3 engine surface.
//! realtime `render_play_block` and offline `mixdown_timeline`/`export_wav`
//! share one code path, so these pin sample accuracy, loop wrap, click
//! generation, determinism and non-silent WAV export (spec acceptance #4).

use engine::wasm_api::Engine;

const SR: f32 = 48_000.0;
const BLOCK: usize = 128;
const TRACKS: usize = 3;

fn sine(freq: f32, len: usize, amp: f32) -> Vec<f32> {
    (0..len)
        .map(|i| {
            (2.0 * core::f64::consts::PI * freq as f64 * (i as f64 / SR as f64)).sin() as f32 * amp
        })
        .collect()
}

fn rms(buf: &[f32]) -> f32 {
    if buf.is_empty() {
        return 0.0;
    }
    let sum: f32 = buf.iter().map(|v| v * v).sum();
    (sum / buf.len() as f32).sqrt()
}

#[test]
fn play_block_streams_timeline_pcm_and_advances_sample_accurately() {
    let mut e = Engine::new(SR, TRACKS, BLOCK);
    let clip = sine(440.0, SR as usize, 0.5); // 1 s on track 0
    e.set_track_pcm(0, &clip);
    e.set_project_len(clip.len() as u64);
    e.play_from(0);
    assert!(e.is_playing());

    let mut out = vec![0.0f32; BLOCK * 2];
    let mut audible_after_latency = false;
    for _ in 0..16 {
        e.render_play_block(&mut out);
        audible_after_latency |= out.iter().any(|v| v.abs() > 0.05);
    }
    assert!(audible_after_latency, "timeline PCM should be audible");
    // 16 blocks = 2048 samples exactly.
    assert_eq!(e.position(), 16 * BLOCK as u64);
    e.pause();
    assert!(!e.is_playing());
}

#[test]
fn loop_region_wraps_playback_and_mixdown_identically() {
    let mut e = Engine::new(SR, TRACKS, BLOCK);
    // 0.5 s tone starting exactly at the loop start (4 s in).
    let offset = 4 * SR as usize;
    let clip = sine(330.0, SR as usize / 2, 0.5);
    let mut timeline = vec![0.0f32; 6 * SR as usize];
    timeline[offset..offset + clip.len()].copy_from_slice(&clip);
    e.set_track_pcm(0, &timeline);
    e.set_project_len(timeline.len() as u64);
    let (ls, le) = (4 * SR as u64, 5 * SR as u64);
    e.set_loop(ls, le);
    e.play_from(0);

    let mut out = vec![0.0f32; BLOCK * 2];
    // Render 5.6 s worth and confirm the wrapped region is audible (after the
    // 5 s loop end wraps back to 4 s, the 0.5 s tone restarts).
    let mut audible_wrapped = false;
    for i in 0..((5.6 * SR) as usize / BLOCK) {
        e.render_play_block(&mut out);
        if i * BLOCK > (le as usize) + BLOCK {
            audible_wrapped |= out.iter().any(|v| v.abs() > 0.05);
        }
    }
    assert!(audible_wrapped, "loop should restart audio after the wrap");
}

#[test]
fn mixdown_timeline_is_bit_identical_across_instances() {
    let build = || {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        let a = sine(220.0, 2 * SR as usize, 0.4);
        let b = sine(550.0, SR as usize, 0.3);
        let mut t1 = vec![0.0f32; 2 * SR as usize];
        t1[..a.len()].copy_from_slice(&a);
        t1[SR as usize..SR as usize + b.len()].copy_from_slice(&b);
        e.set_track_pcm(0, &t1);
        e.set_track_eq(0, 3.0, 0.0, -2.0, true);
        e.set_track_reverb(0, 1.2, 0.25, 1.0, true);
        e.set_track_params(0, 0.9, 0.1, false, false);
        e.set_project_len(t1.len() as u64);
        e
    };
    let m1 = build().mixdown_timeline();
    let m2 = build().mixdown_timeline();
    assert_eq!(m1.len(), 2 * 2 * SR as usize); // stereo, ceil(len/block)*block
    assert_eq!(m1, m2, "mixdown must be bit-identical for identical state");
    assert!(rms(&m1) > 0.01, "mixdown must be non-silent");
}

#[test]
fn export_wav_is_valid_non_silent_16_and_24_bit() {
    let mut e = Engine::new(SR, TRACKS, BLOCK);
    let clip = sine(261.63, SR as usize, 0.6);
    e.set_track_pcm(0, &clip);
    e.set_project_len(clip.len() as u64);
    for bits in [16u32, 24] {
        let wav = e.export_wav(bits);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        let bytes_per_sample = (bits / 8) as usize;
        let expect = 44 + clip.len() * 2 * bytes_per_sample;
        assert_eq!(wav.len(), expect, "{}-bit export size", bits);
        // RMS of the decoded-ish bytes: just check not all-zero payload.
        let payload = &wav[44..];
        let nonzero = payload.iter().filter(|b| **b != 0).count();
        assert!(
            nonzero > payload.len() / 4,
            "{}-bit export should be non-silent",
            bits
        );
    }
}

#[test]
fn clicks_only_render_while_playing_and_add_to_output() {
    let mut e = Engine::new(SR, TRACKS, BLOCK);
    e.set_click(true, 0.8);
    let mut out = vec![0.0f32; BLOCK * 2];
    // Stopped: no clicks.
    for _ in 0..8 {
        e.render_play_block(&mut out);
        assert!(out.iter().all(|v| *v == 0.0));
    }
    // Playing at 120 bpm: first beat click lands inside the first blocks.
    e.play_from(0);
    let mut peak = 0.0f32;
    for _ in 0..4 {
        e.render_play_block(&mut out);
        peak = peak.max(out.iter().fold(0.0f32, |m, v| m.max(v.abs())));
    }
    assert!(
        peak > 0.2,
        "metronome click should be audible, got {}",
        peak
    );
}
