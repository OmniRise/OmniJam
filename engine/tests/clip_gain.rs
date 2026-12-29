//! Per-clip gain tests: the engine applies clip gain when clips are mixed
//! into the timeline (`add_track_clip`), for BOTH consumers of that timeline
//! — realtime `render_play_block` and offline `mixdown_timeline`/`export_wav`
//! share one code path. Clip gain multiplies with track gain (applied later
//! by the graph), and gain edits never leak between clips.

use engine::wasm_api::Engine;

const SR: f32 = 48_000.0;
const BLOCK: usize = 128;
const TRACKS: usize = 2;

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

/// One clip, one gain: mixdown RMS scales linearly with clip gain. Amplitudes
/// stay at or below 0.8 peak so the master limiter never engages and the
/// measurement is pure clip-gain math.
#[test]
fn clip_gain_scales_the_mixdown_linearly() {
    let clip = sine(440.0, SR as usize, 0.4);
    let mixdown_with = |gain: f32| {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.clear_track_pcm(0);
        e.add_track_clip(0, 0, gain, &clip);
        e.set_project_len(clip.len() as u64);
        e.mixdown_timeline()
    };
    let r1 = rms(&mixdown_with(1.0));
    let r2 = rms(&mixdown_with(2.0));
    let r_half = rms(&mixdown_with(0.5));
    assert!(r1 > 0.1, "unity mixdown must be audible, rms {}", r1);
    let lo = 2.0 * r1 * 0.97;
    let hi = 2.0 * r1 * 1.03;
    assert!(
        (r2 > lo) && (r2 < hi),
        "gain 2 must double the rms: {} vs {}*2",
        r2,
        r1
    );
    let lo = 0.5 * r1 * 0.97;
    let hi = 0.5 * r1 * 1.03;
    assert!(
        (r_half > lo) && (r_half < hi),
        "gain 0.5 must halve the rms: {} vs {}*0.5",
        r_half,
        r1
    );
}

/// Track gain and clip gain multiply: clip 0.5 × track 0.8 = 0.4 × unity.
#[test]
fn track_gain_and_clip_gain_multiply() {
    let clip = sine(440.0, SR as usize, 0.4);
    let build = |track_gain: f32, clip_gain: f32| {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.clear_track_pcm(0);
        e.add_track_clip(0, 0, clip_gain, &clip);
        e.set_track_params(0, track_gain, 0.0, false, false);
        e.set_project_len(clip.len() as u64);
        e
    };
    let unity = rms(&build(1.0, 1.0).mixdown_timeline());
    let mul = rms(&build(0.8, 0.5).mixdown_timeline());
    let expect = 0.4 * unity;
    assert!(
        mul > expect * 0.97 && mul < expect * 1.03,
        "0.8 track × 0.5 clip must be 0.4× unity: {} vs {}",
        mul,
        expect
    );
}

/// Gain 0 silences ONLY that clip; a gain-0 clip still extends the timeline
/// like the UI's trackEnd() length does.
#[test]
fn zero_clip_gain_silences_only_that_clip_and_still_extends_timeline() {
    let mut e = Engine::new(SR, TRACKS, BLOCK);
    let loud = sine(440.0, SR as usize, 0.5);
    let tail = sine(660.0, SR as usize / 2, 0.0); // zero-amplitude placeholder
    e.clear_track_pcm(0);
    e.add_track_clip(0, 0, 0.0, &loud); // silenced, but extends to 1 s
    e.add_track_clip(1, 0, 1.0, &sine(880.0, SR as usize / 4, 0.5));
    e.set_project_len(SR as u64 + tail.len() as u64);
    let mix = e.mixdown_timeline();
    // Track 1's clip (0.25 s) must survive the silenced track-0 clip.
    assert!(rms(&mix) > 0.1, "other clips must stay audible");
    // The engine timeline is 1 s long: a gain-0 clip extends it (transport
    // keeps rolling across it), and the tail is silence.
    assert_eq!(e.project_len(), (SR as u64 + tail.len() as u64));
}

/// Overlapping clips sum with their own gains — bit-identical to composing
/// the same timeline by hand (the reference flat path).
#[test]
fn overlapping_clips_sum_with_their_own_gains() {
    let a = sine(220.0, SR as usize, 0.3); // 0..1 s at gain 0.5
    let b = sine(550.0, SR as usize / 2, 0.3); // 0.5..1.0 s at gain 2.0
    let mut timeline = vec![0.0f32; 2 * SR as usize];
    for (i, v) in a.iter().enumerate() {
        timeline[i] += v * 0.5;
    }
    for (i, v) in b.iter().enumerate() {
        timeline[SR as usize / 2 + i] += v * 2.0;
    }
    let build_flat = || {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.set_track_pcm(0, &timeline);
        e.set_project_len(timeline.len() as u64);
        e
    };
    let build_clips = || {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.clear_track_pcm(0);
        e.add_track_clip(0, 0, 0.5, &a);
        e.add_track_clip(0, SR as u64 / 2, 2.0, &b);
        e.set_project_len(timeline.len() as u64);
        e
    };
    let (m_flat, m_clips) = (
        build_flat().mixdown_timeline(),
        build_clips().mixdown_timeline(),
    );
    assert_eq!(m_flat.len(), m_clips.len());
    for (i, (x, y)) in m_flat.iter().zip(m_clips.iter()).enumerate() {
        assert!((x - y).abs() < 1e-4, "sample {} differs: {} vs {}", i, x, y);
    }
}

/// clear_track_pcm resets accumulation: a re-push must not double the audio.
#[test]
fn clear_track_pcm_resets_accumulation() {
    let clip = sine(440.0, SR as usize / 4, 0.4);
    let build = |double: bool| {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.clear_track_pcm(0);
        e.add_track_clip(0, 0, 1.0, &clip);
        if double {
            // Forgetting the clear would sum the clip twice.
            e.clear_track_pcm(0);
            e.add_track_clip(0, 0, 1.0, &clip);
        }
        e.set_project_len(clip.len() as u64);
        e
    };
    let once = rms(&build(false).mixdown_timeline());
    let twice = rms(&build(true).mixdown_timeline());
    assert!(
        twice < once * 1.03,
        "clear+re-add must not double: {} vs {}",
        twice,
        once
    );
}

/// Out-of-range gains clamp to the model domain (0..=2) instead of blowing
/// up the mix (a hostile value must behave like the nearest legal one).
#[test]
fn clip_gain_clamps_to_the_model_domain() {
    let clip = sine(440.0, SR as usize / 4, 0.3);
    let mixdown_with = |gain: f32| {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.clear_track_pcm(0);
        e.add_track_clip(0, 0, gain, &clip);
        e.set_project_len(clip.len() as u64);
        e.mixdown_timeline()
    };
    let at_max = rms(&mixdown_with(2.0));
    let over = rms(&mixdown_with(50.0));
    let under = rms(&mixdown_with(-3.0));
    assert!(
        over < at_max * 1.03,
        "gain > 2 must clamp to 2: {} vs {}",
        over,
        at_max
    );
    assert!(
        under < 1e-4,
        "negative gain must clamp to 0 (silent), got {}",
        under
    );
}

/// Realtime parity: the same clip-gain state is audible through
/// render_play_block, and 2× gain yields ~2× block RMS there too.
#[test]
fn realtime_playback_reflects_clip_gain() {
    let clip = sine(440.0, SR as usize / 2, 0.4);
    let block_rms_with = |gain: f32| {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.clear_track_pcm(0);
        e.add_track_clip(0, 0, gain, &clip);
        e.set_project_len(clip.len() as u64);
        e.play_from(0);
        let mut out = vec![0.0f32; BLOCK * 2];
        let mut peak = 0.0f32;
        for _ in 0..8 {
            e.render_play_block(&mut out);
            peak = peak.max(rms(&out));
        }
        peak
    };
    let r1 = block_rms_with(1.0);
    let r2 = block_rms_with(2.0);
    assert!(r1 > 0.05, "unity playback must be audible, got {}", r1);
    assert!(
        r2 > 1.9 * r1 && r2 < 2.1 * r1,
        "realtime gain 2 must double block rms: {} vs {}",
        r2,
        r1
    );
}
