//! Native host parity tests (no hardware in CI).
//!
//! Every test runs the EXACT callback math the cpal device thread runs —
//! `OutputCore::render_device_block` / `InputCore::push_interleaved` — fed
//! synthetic device buffers offline. Parity targets:
//! - `mixdown_timeline` (the deterministic export path — the same one the
//!   web golden/clip_gain suites pin down), bit-exact at equal rates;
//! - the offline windowed-sinc resampler, bit-exact through the streaming
//!   host path when a device forces 44.1 kHz;
//! - the recorder worklet chunk semantics (4096-frame chunks, per-chunk
//!   min/max peaks, 1024-sample live envelope, disarm flush, (L+R)/2 landing).
//!
//! Tests that need a REAL device sit behind `#[cfg(feature = "live-audio")]`
//! at the bottom — CI runners have no audio hardware and never enable it.

#![cfg(all(not(target_arch = "wasm32"), feature = "native"))]

use engine::dsp::resampler::resample_interleaved;
use engine::native::{BufferConfig, InputCore, OutputCore, StreamingResampler, CHUNK_FRAMES, PEAK_BUCKET};
use engine::wasm_api::Engine;
use std::f64::consts::TAU;

const SR: f32 = 48_000.0;
const BLOCK: usize = 128;
const TRACKS: usize = 2;

fn sine(freq: f32, len: usize, amp: f32) -> Vec<f32> {
    (0..len)
        .map(|i| (TAU * freq as f64 * (i as f64 / SR as f64)).sin() as f32 * amp)
        .collect()
}

fn rms(buf: &[f32]) -> f32 {
    if buf.is_empty() {
        return 0.0;
    }
    (buf.iter().map(|v| v * v).sum::<f32>() / buf.len() as f32).sqrt()
}

/// The parity fixture: two tracks, overlapping clips with per-clip gains,
/// track gain/pan, FX on track 1 — enough of the graph that "the same mix
/// path" claim covers gain, pan, mute/solo, EQ, comp, delay, reverb and the
/// limiter, not just silence. Mirrors the clip_gain.rs fixture shape.
fn fixture() -> Engine {
    let mut e = Engine::new(SR, TRACKS, BLOCK);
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

/// Render `frames` device frames through the core in `device_block` chunks
/// and return the interleaved stereo output (the exact callback math).
fn render_native(core: &mut OutputCore, frames: usize, device_block: usize) -> Vec<f32> {
    let mut out = Vec::with_capacity(frames * 2);
    let mut buf = vec![0.0f32; device_block.max(1) * 2];
    while out.len() < frames * 2 {
        let n = ((frames * 2 - out.len()) / 2).min(device_block.max(1));
        let got = core.render_device_block(&mut buf[..n * 2]);
        out.extend_from_slice(&buf[..got * 2]);
    }
    out
}

/// Direct rate: the native host path must be BIT-IDENTICAL to the offline
/// mixdown for every device block size — including non-multiples of the
/// graph block (real hosts hand over arbitrary buffer sizes).
#[test]
fn native_output_parity_direct_rate_bit_exact() {
    let want = fixture().mixdown_timeline();
    assert!(want.len() > 50_000, "fixture too small to be meaningful");
    for device_block in [128usize, 256, 4096, 300, 961] {
        let mut e = fixture();
        e.reset();
        e.play_from(0);
        let mut core = OutputCore::new(e, 48_000);
        core.set_auto_stop(false);
        let got = render_native(&mut core, want.len() / 2, device_block);
        assert_eq!(
            got.len(),
            want.len(),
            "device block {device_block}: length drifted"
        );
        for (i, (a, b)) in got.iter().zip(want.iter()).enumerate() {
            assert_eq!(a, b, "device block {device_block}: sample {i} differs");
        }
        assert_eq!(core.underruns(), 0, "device block {device_block}: underrun");
    }
}

/// Forced 44.1 kHz device: the streaming host path must match a whole-buffer
/// resample of the mixdown BIT-EXACTLY (the resampler from commit 87ed62a,
/// streamed — zero drift, no per-block edge artifacts).
#[test]
fn native_output_parity_forced_44k1_bit_exact_vs_offline_src() {
    let want_mix = fixture().mixdown_timeline();
    let want = resample_interleaved(&want_mix, 2, 48_000, 44_100);
    let mut e = fixture();
    e.reset();
    e.play_from(0);
    let mut core = OutputCore::new(e, 44_100);
    core.set_auto_stop(false);
    let mix_frames = want_mix.len() / 2;
    let got = core.offline_render_to_vec(mix_frames as u64, 257);
    assert_eq!(got.len(), want.len(), "converted length must be exact");
    for (i, (a, b)) in got.iter().zip(want.iter()).enumerate() {
        assert_eq!(a, b, "sample {i} differs from offline SRC");
    }
    assert_eq!(core.device_rate(), 44_100);
}

/// The clip_gain.rs expectations (±3% linear scaling) must hold THROUGH the
/// native callback path — same math, same tolerances, new transport.
#[test]
fn native_path_reflects_clip_gain_expectations() {
    let clip = sine(440.0, SR as usize, 0.4);
    let native_mixdown = |gain: f32| -> f32 {
        let mut e = Engine::new(SR, TRACKS, BLOCK);
        e.clear_track_pcm(0);
        e.add_track_clip(0, 0, gain, &clip);
        e.set_project_len(clip.len() as u64);
        e.reset();
        e.play_from(0);
        let mut core = OutputCore::new(e, 48_000);
        core.set_auto_stop(false);
        let mix = render_native(&mut core, clip.len(), 256);
        rms(&mix)
    };
    let r1 = native_mixdown(1.0);
    let r2 = native_mixdown(2.0);
    let r_half = native_mixdown(0.5);
    assert!(r1 > 0.1, "unity native mixdown must be audible, rms {r1}");
    assert!(
        r2 > 1.97 * r1 && r2 < 2.03 * r1,
        "gain 2 must double the native rms: {r2} vs {r1}*2"
    );
    assert!(
        r_half > 0.485 * r1 && r_half < 0.515 * r1,
        "gain 0.5 must halve the native rms: {r_half} vs {r1}*0.5"
    );
}

/// Position clock derives from samples written: exact at equal rates,
/// `floor(emitted * step)` under conversion.
#[test]
fn position_clock_tracks_samples_written() {
    let mut e = fixture();
    e.reset();
    e.play_from(0);
    let mut core = OutputCore::new(e, 48_000);
    core.set_auto_stop(false);
    let mut buf = vec![0.0f32; 2 * 300];
    for _ in 0..10 {
        core.render_device_block(&mut buf);
    }
    assert_eq!(core.device_frames_written(), 10 * 300);
    assert_eq!(core.position_samples(), 10 * 300);

    let mut e = fixture();
    e.reset();
    e.play_from(0);
    let mut core = OutputCore::new(e, 44_100);
    core.set_auto_stop(false);
    for _ in 0..10 {
        core.render_device_block(&mut buf);
    }
    let want = ((10 * 300) as f64 * 48_000.0 / 44_100.0).floor() as u64;
    assert_eq!(core.device_frames_written(), 10 * 300);
    assert_eq!(core.position_samples(), want);
}

/// Auto-stop parity: the core pauses the engine at project end (web shell
/// behavior); the device keeps running into the FX-tail silence, the engine
/// transport position freezes, and no underrun is counted.
#[test]
fn auto_stop_freezes_transport_at_project_end() {
    let mut e = fixture();
    e.play_from(0);
    let len = e.project_len();
    let mut core = OutputCore::new(e, 48_000);
    assert!(core.is_playing());
    // Render well past the project end.
    let _ = render_native(&mut core, len as usize + 8 * BLOCK, 256);
    assert!(!core.is_playing(), "engine must be paused after auto-stop");
    let frozen = core.engine().position();
    // More device frames: transport stays frozen, stream keeps flowing.
    let _ = render_native(&mut core, 4 * BLOCK, 256);
    assert_eq!(
        core.engine().position(),
        frozen,
        "transport must stay frozen"
    );
    assert!(
        core.device_frames_written() >= len + (8 * BLOCK) as u64,
        "device clock must keep counting past the end"
    );
    assert_eq!(core.underruns(), 0);
}

// ---------------------------------------------------------------------------
// INPUT: recorder worklet chunk semantics
// ---------------------------------------------------------------------------

/// 4096-frame chunks from arbitrary device callbacks; disarm flushes the
/// tail; unarmed pushes are ignored (worklet `armed` gate); mono duplicates.
#[test]
fn chunk_assembler_matches_worklet_semantics() {
    // 16 × 512-frame stereo callbacks = 8192 frames → exactly 2 full chunks.
    let mut rec = InputCore::new(48_000);
    rec.arm();
    for k in 0..16u32 {
        let data: Vec<f32> = (0..512)
            .flat_map(|_i| [(k as f32) * 0.1, -(k as f32) * 0.1])
            .collect();
        rec.push_interleaved(&data, 2);
    }
    assert_eq!(rec.captured_frames(), 8192);
    assert_eq!(rec.chunk_count(), 2);
    rec.disarm();
    let chunks = rec.take_chunks();
    assert_eq!(chunks.len(), 2, "no tail expected: buffers were empty");
    assert!(chunks.iter().all(|c| c.frames == CHUNK_FRAMES));
    // Per-chunk min/max over the LEFT channel: chunk 0 covers callbacks
    // k=0..8 (DC 0.0..0.7), chunk 1 covers k=8..16 (DC 0.8..1.5).
    assert_eq!(chunks[0].min, 0.0);
    assert_eq!(chunks[0].max, 0.7);
    assert_eq!(chunks[1].min, 0.8);
    assert_eq!(chunks[1].max, 1.5);

    // Odd device size + partial tail on disarm.
    let mut rec = InputCore::new(48_000);
    rec.arm();
    for k in 0..10u32 {
        let data: Vec<f32> = (0..777).map(|_| (k as f32) * 0.05).collect();
        rec.push_interleaved(&data, 1); // mono — duplicates to L/R
    }
    assert_eq!(rec.captured_frames(), 7_770);
    assert_eq!(rec.chunk_count(), 1, "7770 frames → one full chunk so far");
    rec.disarm();
    let chunks = rec.take_chunks();
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[0].frames, CHUNK_FRAMES);
    assert_eq!(chunks[1].frames, 7_770 - CHUNK_FRAMES, "disarm flush tail");
    // Mono duplication: L == R everywhere.
    for c in &chunks {
        assert_eq!(c.left, c.right, "mono input must duplicate to L/R");
    }

    // Unarmed pushes are dropped (worklet: `if (!this.armed) return`).
    let mut rec = InputCore::new(48_000);
    rec.push_interleaved(&vec![0.5f32; 8192], 1);
    assert_eq!(rec.captured_frames(), 0);
    assert_eq!(rec.chunk_count(), 0);
}

/// Live envelope == `mergeChunkPeaks`: 1024-sample buckets over the left
/// channel; full chunks align to buckets; the disarm tail may end one early.
#[test]
fn live_envelope_buckets_match_merge_chunk_peaks() {
    let mut rec = InputCore::new(48_000);
    rec.arm();
    // Chunk pattern: bucket b of chunk 0 carries DC value b.
    let mut data = Vec::with_capacity(CHUNK_FRAMES);
    for b in 0..4usize {
        data.extend_from_slice(&vec![b as f32 / 4.0; PEAK_BUCKET]);
    }
    rec.push_interleaved(&data, 1);
    rec.disarm();
    let (_, peaks, buckets, bucket_samples) = rec.capture_info();
    assert_eq!(bucket_samples, PEAK_BUCKET);
    assert_eq!(buckets, 4);
    assert_eq!(rec.captured_frames(), CHUNK_FRAMES as u64);
    for b in 0..4usize {
        let v = b as f32 / 4.0;
        assert_eq!(peaks[b * 2], v, "bucket {b} min");
        assert_eq!(peaks[b * 2 + 1], v, "bucket {b} max");
    }

    // Tail bucket from a partial disarm flush: 4096 + 512 frames — the last
    // bucket covers only the samples that exist.
    let mut rec = InputCore::new(48_000);
    rec.arm();
    rec.push_interleaved(&vec![0.25f32; CHUNK_FRAMES], 1);
    rec.push_interleaved(&vec![-0.75f32; 512], 1);
    rec.disarm();
    let (_, peaks, buckets, _) = rec.capture_info();
    assert_eq!(buckets, 5, "4 full buckets + one partial tail bucket");
    assert_eq!(peaks.len(), 10, "bucket 4 is the partial tail bucket");
    assert_eq!(peaks[6], 0.25, "last full bucket");
    assert_eq!(peaks[7], 0.25);
    assert_eq!(peaks[8], -0.75, "partial bucket min over existing samples");
    assert_eq!(peaks[9], -0.75);
}

/// `landing()` == stopRecording's assembly: chunks in order, mono (L+R)/2,
/// then project-rate conversion through the offline kernel when the capture
/// device ran at 44.1 kHz.
#[test]
fn take_landing_matches_web_stop_recording_path() {
    // Stereo, odd device sizes, right at half of left.
    let mut rec = InputCore::new(48_000);
    rec.arm();
    let mut expected = Vec::new();
    let mut pushed = 0u64;
    for k in 0..9u32 {
        let n = 700 + k as usize * 37; // varied callback sizes
        let data: Vec<f32> = (0..n)
            .flat_map(|i| {
                let l = ((i as f32 + k as f32) * 0.03).clamp(-0.9, 0.9);
                [l, l * 0.5]
            })
            .collect();
        for i in 0..n {
            let l = data[i * 2];
            expected.push((l + data[i * 2 + 1]) * 0.5);
        }
        pushed += n as u64;
        rec.push_interleaved(&data, 2);
    }
    rec.disarm();
    let landing = rec.landing(48_000);
    assert_eq!(landing.frames_captured, pushed);
    assert_eq!(landing.capture_rate, 48_000);
    assert_eq!(landing.project_rate, 48_000);
    assert_eq!(
        landing.mono_project_rate, expected,
        "L+R)/2 assembly in chunk order"
    );

    // 44.1 kHz capture device: length is exact, values == offline SRC of the
    // assembled mono (the export path's kernel, one code path).
    let mut rec = InputCore::new(44_100);
    rec.arm();
    rec.push_interleaved(&vec![0.5f32; 44_100], 1); // 1 s of DC
    rec.disarm();
    let landing = rec.landing(48_000);
    assert_eq!(landing.frames_captured, 44_100);
    assert_eq!(landing.project_rate, 48_000);
    assert_eq!(
        landing.mono_project_rate.len(),
        48_000,
        "1 s @44.1k → 48k exactly"
    );
    let manual: Vec<f32> = rec
        .take_chunks()
        .iter()
        .flat_map(|c| {
            (0..c.frames)
                .map(|i| (c.left[i] + c.right[i]) * 0.5)
                .collect::<Vec<f32>>()
        })
        .collect();
    let want = resample_interleaved(&manual, 1, 44_100, 48_000);
    assert_eq!(landing.mono_project_rate, want);
}

/// Enumeration stays typed and panic-free even on device-less boxes; when it
/// succeeds, at most one device reports the default flag per direction.
#[test]
fn enumeration_is_typed_and_sane() {
    let outs = engine::native::list_output_devices();
    let ins = engine::native::list_input_devices();
    for list in [outs, ins] {
        match list {
            Ok(devices) => {
                assert!(devices.iter().filter(|d| d.is_default).count() <= 1);
                for d in &devices {
                    assert!(!d.name.is_empty() || d.name == "(unnamed)");
                }
            }
            Err(e) => {
                // Headless box without any backend: still a typed error.
                let msg = format!("{e}");
                assert!(!msg.is_empty());
            }
        }
    }
}

/// No zero-config ghosts in either picker (founder bug 3, real hardware):
/// the enumeration now proves direction host-side — every listed OUTPUT
/// carries at least one render config range (the old loop pushed capture
/// endpoints — `Microphone (…)` — with an empty config list). The In picker
/// has enforced the same since founder bug 2; this pins both.
#[test]
fn enumerated_devices_all_carry_configs() {
    // Err (headless box, typed error) flattens to nothing — the invariant is
    // proven whenever enumeration succeeds, same rule as the typed-and-sane
    // test above.
    for devices in [
        engine::native::list_output_devices(),
        engine::native::list_input_devices(),
    ]
    .into_iter()
    .flatten()
    {
        for d in &devices {
            assert!(
                !d.configs.is_empty(),
                "endpoint {:?} listed with zero configs — direction proof missing",
                d.name
            );
        }
    }
}

/// `BufferConfig::from_supported` maps the cpal "no control" case to None.
#[test]
fn buffer_config_maps_unknown_to_none() {
    use cpal::SupportedBufferSize;
    assert_eq!(
        BufferConfig::from_supported(SupportedBufferSize::Range { min: 64, max: 512 }),
        Some(BufferConfig {
            min_frames: 64,
            max_frames: 512
        })
    );
    assert_eq!(
        BufferConfig::from_supported(SupportedBufferSize::Unknown),
        None
    );
}

/// `flush_transport` drops in-flight audio and restarts the lead counters:
/// after a mid-playback flush the shell's lead math
/// (`blocks*block - (source - source@flush)`) reads exactly 0 again, and the
/// audible-position subtraction stays loop-safe.
#[test]
fn flush_transport_restarts_lead_accounting() {
    let mut core = OutputCore::new(fixture(), 44_100);
    core.engine_mut().play_from(0);
    let mut buf = vec![0.0f32; 512 * 2];
    for _ in 0..8 {
        core.render_device_block(&mut buf);
    }
    let (blocks, src) = (core.blocks_rendered(), core.position_samples());
    assert!(blocks >= 8 && src > 0, "no progress: blocks={blocks} src={src}");
    // Lead = rendered source frames - emitted source coverage. Rendered
    // leads emitted by at most the kernel window; both derived from the
    // SAME counters the shell reads.
    let lead = blocks as i64 * 128 - src as i64;
    assert!(
        (0..4096).contains(&lead),
        "lead out of kernel-window range: {lead}"
    );
    core.engine_mut().play_from(48_000); // seek mid-project
    core.flush_transport();
    assert_eq!(core.blocks_rendered(), 0);
    assert_eq!(core.position_samples(), 0);
    // Playback continues cleanly after the flush.
    for _ in 0..4 {
        core.render_device_block(&mut buf);
    }
    assert!(core.blocks_rendered() >= 4);
    let lead2 = core.blocks_rendered() as i64 * 128 - core.position_samples() as i64;
    assert!((0..4096).contains(&lead2), "post-flush lead: {lead2}");
}

/// `StreamingResampler::reset` returns the stream to the constructed state:
/// `pull` yields nothing until fresh audio is pushed, and the kernel output
/// then matches a fresh resampler fed the same tail — no stale pre-reset
/// samples survive.
#[test]
fn resampler_reset_drops_all_history() {
    let mut a = StreamingResampler::new(1, 48_000, 44_100);
    let mut b = StreamingResampler::new(1, 48_000, 44_100);
    let head = sine(1000.0, 3_000, 0.5);
    let tail = sine(500.0, 2_000, 0.5);
    for chunk in head.chunks(300) {
        a.push(chunk);
    }
    drain(&mut a, &mut Vec::new());
    a.reset();
    assert_eq!(a.source_position(), 0);
    // Nothing pullable right after reset.
    let mut out = vec![0.0f32; 512];
    assert_eq!(a.pull(&mut out), 0);
    // The post-reset tail must be bit-identical to a fresh stream.
    for chunk in tail.chunks(97) {
        a.push(chunk);
        b.push(chunk);
        assert_stream_eq(&mut a, &mut b, 333);
    }
    a.end_of_stream();
    b.end_of_stream();
    assert_stream_eq(&mut a, &mut b, 4096);
}

fn drain(sr: &mut StreamingResampler, sink: &mut Vec<f32>) {
    loop {
        let mut out = vec![0.0f32; 4096];
        let n = sr.pull(&mut out);
        sink.extend_from_slice(&out[..n]);
        if n == 0 {
            break;
        }
    }
}

fn assert_stream_eq(a: &mut StreamingResampler, b: &mut StreamingResampler, pull: usize) {
    let mut oa = vec![0.0f32; pull];
    let mut ob = vec![0.0f32; pull];
    let na = a.pull(&mut oa);
    let nb = b.pull(&mut ob);
    assert_eq!(na, nb);
    assert_eq!(&oa[..na], &ob[..nb]);
}

// ---------------------------------------------------------------------------
// input format ladder (founder bug 1) — i16 streams + multichannel fold +
// the picker matrix, all hardware-free
// ---------------------------------------------------------------------------

use engine::native::{choose_input_config, InputPick, InputRangeSpec};

fn ispec(format: cpal::SampleFormat, channels: u16, lo: u32, hi: u32) -> InputRangeSpec {
    InputRangeSpec {
        format,
        channels,
        min_rate: lo,
        max_rate: hi,
        min_buffer: None,
        max_buffer: None,
    }
}

/// REQUIRED (founder bug 1): an i16 mono device stream must produce chunk /
/// envelope / landing output BIT-IDENTICAL to an f32 stream of the same
/// samples — the existing worklet-parity fixtures, fed through the i16
/// conversion the format ladder adds.
#[test]
fn i16_mono_input_matches_f32_fixture_semantics() {
    // Same shape as `chunk_assembler_matches_worklet_semantics`: 10 odd
    // callbacks of 777 mono frames → 1 full chunk + a disarm tail.
    let mut rec_i16 = InputCore::new(48_000);
    let mut rec_f32 = InputCore::new(48_000);
    rec_i16.arm();
    rec_f32.arm();
    let mut converted: Vec<f32> = Vec::new();
    for k in 0..10i16 {
        let n = 777usize;
        let device: Vec<i16> = (0..n)
            .map(|i| {
                ((i as i16) + k * 13).clamp(-9000, 9000)
            })
            .collect();
        let twin: Vec<f32> = device.iter().map(|v| *v as f32 / 32_768.0).collect();
        converted.extend_from_slice(&twin);
        rec_f32.push_interleaved(&twin, 1);
        rec_i16.push_interleaved_i16(&device, 1);
    }
    assert_eq!(rec_i16.captured_frames(), 7_770);
    rec_i16.disarm();
    rec_f32.disarm();
    assert_eq!(
        rec_i16.capture_info(),
        rec_f32.capture_info(),
        "envelope identical"
    );
    // Landing parity FIRST (take_chunks drains): (L+R)/2 of the duplicated
    // mono == the converted samples, no resample at equal rates.
    let landing = rec_i16.landing(48_000);
    assert_eq!(landing.mono_project_rate, converted);
    assert_eq!(landing.frames_captured, 7_770);
    let chunks_i16 = rec_i16.take_chunks();
    let chunks_f32 = rec_f32.take_chunks();
    assert_eq!(chunks_i16.len(), 2);
    assert_eq!(chunks_i16, chunks_f32, "chunks bit-identical to the f32 path");
    assert_eq!(chunks_i16[0].frames, CHUNK_FRAMES);
    assert_eq!(chunks_i16[1].frames, 7_770 - CHUNK_FRAMES);
    for c in &chunks_i16 {
        assert_eq!(c.left, c.right, "mono input duplicates to L/R");
    }

    // 44.1 kHz i16 capture → 48 kHz landing through the offline kernel,
    // BIT-IDENTICAL to the f32 twin (the existing 44.1k fixture only
    // asserts length; this asserts full conversion parity).
    let mut rec = InputCore::new(44_100);
    rec.arm();
    rec.push_interleaved_i16(&vec![16_384i16; 44_100], 1); // 1 s of DC @ 0.5
    rec.disarm();
    let mut rec_twin = InputCore::new(44_100);
    rec_twin.arm();
    rec_twin.push_interleaved(&vec![0.5f32; 44_100], 1);
    rec_twin.disarm();
    let landing = rec.landing(48_000);
    let landing_twin = rec_twin.landing(48_000);
    assert_eq!(landing.mono_project_rate.len(), 48_000, "1 s @44.1k → 48k");
    assert_eq!(
        landing.mono_project_rate, landing_twin.mono_project_rate,
        "i16 44.1k landing == f32 44.1k landing"
    );
}

/// Channels beyond stereo fold to ONE mono bus (mean of all channels,
/// duplicated to L/R) — envelope, peaks and landing all read the fold.
#[test]
fn multichannel_input_folds_to_mono_bus() {
    let mut rec = InputCore::new(48_000);
    rec.arm();
    let frame = [0.4f32, 0.8, -0.2, 1.0];
    let data: Vec<f32> = frame.iter().cycle().copied().take(4 * 100).collect();
    rec.push_interleaved(&data, 4);
    rec.disarm();
    assert_eq!(rec.captured_frames(), 100);
    let (_, peaks, buckets, bucket_samples) = rec.capture_info();
    assert_eq!(buckets, 1, "100 frames = one partial bucket");
    assert_eq!(bucket_samples, PEAK_BUCKET);
    let m = (0.4 + 0.8 - 0.2 + 1.0) / 4.0;
    assert_eq!(peaks[0], m, "bucket min == fold");
    assert_eq!(peaks[1], m, "bucket max == fold");
    let landing = rec.landing(48_000);
    assert_eq!(landing.mono_project_rate, vec![m; 100]);
    let chunks = rec.take_chunks();
    assert_eq!(chunks.len(), 1);
    assert_eq!(chunks[0].frames, 100);
    assert_eq!(chunks[0].min, m);
    assert_eq!(chunks[0].max, m);
    assert!((chunks[0].left[42] - m).abs() < 1e-6);
}

/// The picker matrix — every real-device shape picks the right rung.
#[test]
fn input_format_ladder_matrix() {
    use cpal::SampleFormat as F;

    // Step 1: f32 stereo at the requested rate — pre-ladder path, unchanged.
    let specs = vec![ispec(F::F32, 2, 44_100, 96_000)];
    let (pick, _) = choose_input_config(&specs, None, Some(48_000)).expect("step 1");
    assert_eq!(
        pick,
        InputPick { format: F::F32, channels: 2, rate: 48_000, native_default: false }
    );

    // Step 1 keeps first-fit in DEVICE ORDER (old picker parity).
    let specs = vec![ispec(F::F32, 1, 16_000, 16_000), ispec(F::F32, 2, 44_100, 96_000)];
    let (pick, _) = choose_input_config(&specs, None, Some(48_000)).expect("order");
    assert_eq!(pick.channels, 2, "48k fits only the second range");
    let (pick, _) = choose_input_config(&specs, None, Some(16_000)).expect("order 16k");
    assert_eq!(pick.channels, 1, "16k fits the first range");

    // Step 2: f32 mono/stereo fallback — highest max rate, request clamped.
    let specs = vec![ispec(F::F32, 2, 8_000, 16_000)];
    let (pick, _) = choose_input_config(&specs, None, Some(48_000)).expect("step 2");
    assert_eq!(pick.rate, 16_000);
    assert!(!pick.native_default);

    // Step 3: f32 native default (6ch mic array with no mono/stereo f32).
    let specs = vec![ispec(F::F32, 6, 48_000, 48_000)];
    let (pick, _) =
        choose_input_config(&specs, Some((F::F32, 6, 48_000)), Some(48_000)).expect("step 3");
    assert_eq!(
        pick,
        InputPick { format: F::F32, channels: 6, rate: 48_000, native_default: true }
    );

    // Step 4: i16 stereo at the requested rate when no f32 exists.
    let specs = vec![ispec(F::I16, 2, 44_100, 48_000)];
    let (pick, _) = choose_input_config(&specs, None, Some(48_000)).expect("step 4");
    assert_eq!(
        pick,
        InputPick { format: F::I16, channels: 2, rate: 48_000, native_default: false }
    );

    // Step 5: THE FOUNDER'S HEADSET SHAPE — i16 mono 8k..16k, project 48k
    // requested → best native rate, clamped.
    let specs = vec![ispec(F::I16, 1, 8_000, 16_000)];
    let (pick, _) =
        choose_input_config(&specs, Some((F::I16, 1, 16_000)), Some(48_000)).expect("step 5");
    assert_eq!(
        pick,
        InputPick { format: F::I16, channels: 1, rate: 16_000, native_default: false }
    );

    // f32 wins over i16 at equal shape, regardless of list order.
    let specs = vec![ispec(F::I16, 2, 48_000, 48_000), ispec(F::F32, 2, 48_000, 48_000)];
    let (pick, _) = choose_input_config(&specs, None, Some(48_000)).expect("f32 first");
    assert_eq!(pick.format, F::F32);

    // Step 6: i16 native default when no mono/stereo i16 range exists.
    let specs = vec![ispec(F::I16, 4, 16_000, 16_000)];
    let (pick, _) =
        choose_input_config(&specs, Some((F::I16, 4, 16_000)), Some(48_000)).expect("step 6");
    assert_eq!(
        pick,
        InputPick { format: F::I16, channels: 4, rate: 16_000, native_default: true }
    );

    // Step 7: u16-only device → honest error naming what it offers.
    let specs = vec![ispec(F::U16, 1, 8_000, 16_000)];
    let err = choose_input_config(&specs, None, Some(48_000)).expect_err("step 7");
    assert!(err.contains("no usable input configuration"), "{err}");
    assert!(err.contains("U16"), "error names the observed format: {err}");
}

// ---------------------------------------------------------------------------
// live-audio (REAL hardware — never on CI runners)
// ---------------------------------------------------------------------------

#[cfg(feature = "live-audio")]
mod live_audio {
    use super::*;
    use engine::native::{list_input_devices, list_output_devices, open_output_stream};
    use std::time::Duration;

    /// Doc note: requires a real output device. CI runners have none — this
    /// module only compiles in with the opt-in `live-audio` feature.
    #[test]
    fn default_output_stream_runs_and_advances() {
        let devices = list_output_devices().expect("enumerate");
        if devices.is_empty() {
            eprintln!("live-audio: no output device — skipped");
            return;
        }
        let e = fixture();
        let stream = open_output_stream(None, Some(48_000), None, e).expect("open");
        std::thread::sleep(Duration::from_millis(300));
        let written = stream.device_frames_written();
        assert!(written > 0, "device wrote no frames in 300 ms");
        let _ = stream.position_samples();
        drop(stream);
    }
}
