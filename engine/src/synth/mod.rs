//! The OmniJam synth engine (v0.3-M3): a polyphonic subtractive synthesizer
//! that renders MIDI clip events to audio inside the EXISTING transport mix
//! path (`wasm_api::Engine::render_play_block`).
//!
//! ONE CODE PATH: the bus renders each MIDI track's voices into that track's
//! stereo `TrackInput` L/R buffers, so the existing per-track gain/pan/FX/
//! mute/solo chain and the master limiter apply to synth output exactly like
//! they apply to audio clips. Realtime playback (web timer + native cpal
//! callback) and the offline export (`mixdown_timeline`) all ride
//! `render_play_block`, so a MIDI project renders bit-identically everywhere.
//!
//! VOICE ARCHITECTURE (`voice`): a preallocated polyphonic voice pool
//! (hard cap 64 voices per bus, default limit 32) — 2 oscillators per voice
//! (saw/square/triangle/sine read from mipmapped single-cycle wavetables),
//! detune + mix, a per-voice state-variable lowpass (cutoff + resonance +
//! keytrack), an exponential ADSR, optional glide/portamento and pitch bend.
//! Voice stealing is oldest-first and prefers already-released voices.
//!
//! INSTRUMENTS (`instruments`): five starter patches — Grand Piano,
//! Electric Piano, Strings, Bass (subtractive patches, documented parameter
//! sets) and a Drum Kit of one-shot synthesized drums on the GM percussion
//! map. See `instruments` for the honest limits of subtractive patches.
//!
//! MIX BUS (`bus`): per-voice constant-power pan (the same law as
//! `dsp::gain_pan`), per-track bus volume, a transparent-under-threshold
//! soft clipper at each track bus, and block-based rendering with NO heap
//! allocation in the render loop (every buffer is preallocated at
//! construction; pushes happen from the UI thread and may allocate, the
//! audio callback never does). All rates derive from the stream rate.
//! The whole bus sits behind a kill switch (`set_synth_enabled`, default
//! ON) — off means MIDI tracks render silence, audio clips untouched.
//!
//! SEQUENCING (`scheduler`): MIDI clips are pushed as pre-converted absolute
//! sample event lists (tick -> samples via `graph::midi::TempoMap` at push
//! time). The scheduler walks armed clips per audio block, fires
//! note-on/note-off sample-accurately, honours sustain (CC64) and channel
//! volume/pan (CC7/CC10), and panic-sweeps all voices on stop/pause/seek and
//! at every loop wrap so a transport discontinuity can never hang a note.
//!
//! HONEST LIMITS (v0.3-M3, all deliberate):
//! - Subtractive piano ≠ sampled piano: the Grand Piano patch is an
//!   approximation (no multi-layer samples, no real hammer noise, no
//!   soundboard resonance). Same for the other patches.
//! - Single project tempo: clip ticks convert under `TempoMap::single`
//!   (the M1 project shape). Re-push MIDI clips after a tempo change — the
//!   timeline is sample-based, like the PCM timeline.
//! - No effects bus yet: reverb/chorus/synth-LFO are future work. Per-track
//!   FX from the mix graph DO apply to synth output today.
//! - Pitch bend is a live channel input (`set_track_bend` / wasm api), not
//!   parsed from M1 clips (the M1 event model has no bend kind). Bend range
//!   is a per-patch parameter.
//! - Program-change events in clips are ignored; instrument selection is
//!   explicit per track via `set_instrument`.
//! - Wavetable mips reduce aliasing; they do not eliminate it (linear
//!   interpolation, fixed 2048-sample tables).
//!
//! DETERMINISM: rendering is a pure function of (event timeline, transport
//! position, patch state) — per-sample processing with no per-block state,
//! so block partitioning cannot change the output (pinned by the
//! block-boundary invariance test in `tests/synth.rs`).

pub mod bus;
pub mod fx;
pub mod instruments;
pub mod scheduler;
pub mod voice;
pub mod wavetable;

/// The default polyphony limit (the user-facing cap; the pool itself is
/// always preallocated at [`bus::HARD_MAX_VOICES`]).
pub const DEFAULT_MAX_VOICES: usize = 32;
