//! Offline smoke: render the OmniJam fixture project through the FULL native
//! chain — engine graph (`render_play_block` ticks) → `OutputCore` callback
//! math → streaming windowed-sinc SRC for a forced 44.1 kHz device → WAV —
//! with zero audio hardware. This is the gate that proves the native host
//! path is end-to-end sound; the Tauri shell later swaps the offline sink
//! for the real cpal stream using the same `OutputCore`.
//!
//! Run: cargo run --release --example offline_smoke [-- <out-dir>]
//! Writes: omnijam-native-smoke-48k.wav + omnijam-native-smoke-44100f32.wav

use engine::io::wav::{write_wav, WavBits};
use engine::native::OutputCore;
use engine::wasm_api::Engine;
use std::f64::consts::TAU;
use std::path::PathBuf;

const SR: f32 = 48_000.0;
const BLOCK: usize = 128;

fn sine(freq: f32, len: usize, amp: f32) -> Vec<f32> {
    (0..len)
        .map(|i| (TAU * freq as f64 * (i as f64 / SR as f64)).sin() as f32 * amp)
        .collect()
}

/// The parity fixture (same shape as tests/native_host.rs): overlapping
/// clips with per-clip gains, track gain/pan, EQ + comp + delay + reverb on
/// track 1, master gain — the full graph, not just silence.
fn fixture() -> Engine {
    let mut e = Engine::new(SR, 2, BLOCK);
    let a = sine(440.0, SR as usize, 0.4);
    let b = sine(550.0, SR as usize / 2, 0.3);
    let c = sine(880.0, SR as usize / 4, 0.35);
    e.clear_track_pcm(0);
    e.add_track_clip(0, 0, 0.9, &a);
    e.add_track_clip(0, SR as u64 / 2, 1.7, &b);
    e.clear_track_pcm(1);
    e.add_track_clip(1, SR as u64 / 4, 0.6, &c);
    e.set_track_params(0, 0.8, -0.3, false, false);
    e.set_track_params(1, 1.0, 0.0, false, false);
    e.set_track_eq(1, 2.0, 0.0, -1.5, true);
    e.set_track_comp(1, -18.0, 4.0, 1.0, true);
    e.set_track_delay(1, 0.12, 0.35, 0.25, 0.9, true);
    e.set_track_reverb(1, 1.2, 0.2, 0.9, true);
    e.set_master_gain(0.9);
    e.set_project_len(SR as u64);
    e
}

fn stats(name: &str, mix: &[f32], rate: u32) -> (f32, f32) {
    let peak = mix.iter().fold(0.0f32, |a, v| a.max(v.abs()));
    let rms = (mix.iter().map(|v| v * v).sum::<f32>() / mix.len().max(1) as f32).sqrt();
    assert!(!mix.is_empty(), "{name}: empty render");
    assert!(
        mix.iter().all(|v| v.is_finite()),
        "{name}: non-finite sample"
    );
    assert!(
        peak <= 1.02,
        "{name}: output exceeded limiter ceiling: {peak}"
    );
    assert!(
        rms > 0.01,
        "{name}: render is effectively silent, rms {rms}"
    );
    println!(
        "{name}: {} frames @ {rate} Hz, peak {peak:.4}, rms {rms:.4}",
        mix.len() / 2
    );
    (peak, rms)
}

fn main() {
    let out_dir = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    if let Err(e) = std::fs::create_dir_all(&out_dir) {
        eprintln!("cannot create output dir {}: {e}", out_dir.display());
        std::process::exit(1);
    }

    // Path 1: 48 kHz device (project rate, passthrough — bit-exact vs
    // mixdown_timeline), 128-frame device buffers.
    let len = fixture().project_len();
    let mut e1 = fixture();
    e1.reset();
    e1.play_from(0);
    let mut core48 = OutputCore::new(e1, 48_000);
    core48.set_auto_stop(false);
    let mix48 = core48.offline_render_to_vec(len, BLOCK);
    let wav48 = write_wav(&mix48, 48_000, 2, WavBits::I16);
    stats("48k/I16", &mix48, 48_000);

    // Path 2: 44.1 kHz forced device (streaming SRC through the host path),
    // 256-frame device buffers, f32 WAV to keep the conversion lossless.
    let mut e2 = fixture();
    e2.reset();
    e2.play_from(0);
    let mut core44 = OutputCore::new(e2, 44_100);
    core44.set_auto_stop(false);
    let mix44 = core44.offline_render_to_vec(len, 256);
    let wav44 = write_wav(&mix44, 44_100, 2, WavBits::F32);
    stats("44.1k/F32", &mix44, 44_100);

    let p48 = out_dir.join("omnijam-native-smoke-48k.wav");
    let p44 = out_dir.join("omnijam-native-smoke-44100f32.wav");
    std::fs::write(&p48, &wav48).expect("write 48k wav");
    std::fs::write(&p44, &wav44).expect("write 44.1k wav");
    let want44 =
        ((len.div_ceil(BLOCK as u64) * BLOCK as u64) as f64 * 44_100.0 / 48_000.0).round() as usize;
    assert_eq!(mix44.len() / 2, want44, "44.1k length must be zero-drift");
    println!("wrote {} ({} bytes)", p48.display(), wav48.len());
    println!("wrote {} ({} bytes)", p44.display(), wav44.len());
    println!(
        "underruns: 48k core {}, 44.1k core {}",
        core48.underruns(),
        core44.underruns()
    );
    println!("OFFLINE SMOKE OK");
}
