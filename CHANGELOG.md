# OmniJam changelog

## v0.3.0-desktop (DRAFT — W10 slice, uncommitted)
- FX bus LIVE: the shared stereo room (cheap Schroeder/Moorer comb+allpass, preallocated, allocation-free render, bit-exact block invariance) is now wired through the ONE render path — a patch pick arms a per-patch default send (Piano 0.14, EP 0.30, Strings 0.42, Bass 0.05, Drums 0.10), the wet return sums into the master pre-limiter (`MixGraph::render_block_with_aux`, dry path bit-identical when disabled), and realtime + export share it automatically. Wasm/TS surface live (`set_track_fx_send`, optional StudioHost member). Master soft-limiter unchanged: linear under the knee, tanh above, ceiling never exceeded (re-pinned by new engine tests). Honest label: a space/width effect, not a hardware reverb. The explicit per-track send knob lands with the params popover (v0.4).
- Project templates + "New from template": three starter .omnijam files (Empty / Drums beat — GM kick-snare-hat groove / Keys sketch — Am-F-C-G piano chords) in resources/templates/ with an embedded loader (src/io/templates.ts, byte-pinned by tests). The native Session menu now lists them under "New from template" and applies each track's patch id — a new user hears instruments in under 30 seconds (confirm-free, one undo step restores the previous project). Web UI exposes the files via Open for now.
- MIDI input (W9b): midir 0.9 device picker with last-device memory, live monitor-through the armed track's synth, record-into-clip with count-in cut, velocity + CC64 capture, optional quantize (off by default).
- Instruments alive (W9a): per-track instrument picker (5 starter voices), audible auditions on key click / note place / drag-pitch (even while the transport is parked), MIDI clips playing audibly through their track's synth, Drum Kit auto-flips the piano-roll drum view, migration-safe persistence in .omnijam + autosave.
- Engine stress gate: 32-voice × 2-MIDI-track seek/loop storm renders 4 s with panic sweeps every few blocks — no NaN/∞, voice cap held, bounded render time.

### Known limits (honest) — each a v0.4 candidate
- Synth patches are modeled (subtractive/wavetable), not sampled: no FM bell-tine layer on the EP, no ensemble detune-width on Strings. Candidate: per-instrument 2-op FM layer.
- One tempo per project (no tempo map). Candidate: tempo lane.
- No MIDI-out — hardware gear cannot be driven. Candidate: midir MidiOutput.
- No per-note automation (fixed velocity, no per-note fades/CC). Candidate: note-level automation lane.
- FX send has engine + wasm surface but no UI knob; live MIDI monitored notes auto-release at ~0.35 s (no synth-internal live note-off); MIDI-in latency/jitter readout not built (audio loopback latency panel ships; capture compensates event age).

## v0.2.10-desktop (2026-12-30) — v0.3 synth engine (foundation release)
- Real synth inside the engine: 64-voice polyphonic pool (musical oldest/released-first stealing), dual oscillators + wavetables, per-voice state-variable filter with resonance and keytrack, exponential ADSR, glide and pitch-bend — rendered through the same mix path as audio clips (web, native and export are bit-identical).
- Five starter instruments wired to the MIDI graph: Grand Piano, Electric Piano, Strings, Bass (documented subtractive patches — honestly not sampled-piano quality yet) and a General-Mapped drum kit whose rows match the piano-roll drum view.
- Sample-accurate MIDI playback: events applied per-sample (not per-block — fixes early note-offs and block-size-dependent output), sustain pedal CC64 held, CC7/CC10 volume/pan honored, panic sweep on stop/seek/loop so notes never hang.
- Safety rails: allocation-free render loop, a synth kill switch (default on), bit-exact block-boundary invariance proven by tests (64 vs 1024 with loop wraps), NaN/∞ fuzz asserted never.
- Piano roll editor core also ships in this release (v0.3-M2a): BandLab-style bottom drawer, note draw/drag/resize/velocity/scale-lock/drum view, full undo.

## v0.2.9-desktop (2026-12-30) — v0.3 milestone M1
- MIDI foundation: import .mid files (format 0/1) as MIDI tracks, export MIDI tracks to a standard .mid (format 1, PPQ 480, project tempo). Mixed projects export their MIDI tracks only — stated in the export dialog.
- MIDI clips persist inside .omnijam projects (old projects load unchanged); read-only violet note rendering on the timeline; MIDI tracks can't be armed; playback skips MIDI silently for now (synth comes in the next v0.3 milestone).
- Single-tempo limitation for this milestone is documented in code and the import status line.

## v0.2.8-desktop (2026-12-30)
- Count-in recording: the live waveform now grows at the exact spot the take will land (it used to draw where a zero-count take would — at the canvas origin instead of the countdown's end). Finalize placement verified sample-exact for count-in 0/1/2, composing correctly with latency compensation (no double-trim) and with loop recording; zero-count takes land byte-identically to before.

## v0.2.7-desktop (2026-12-30)
- Close is instant on every route: the engine pauses (then shuts down) Rust-side the moment a close arrives — sound stops immediately, the webview event loop is no longer starved, and closing during playback works on the first X / Alt-F4 click (no Alt-Tab needed). Every close-path audio job is bounded at 250ms so a wedged audio thread can never stall a close.
- Out picker lists render endpoints only — microphones are gone (direction proven from the audio API itself, no name guessing). Speakers/HDMI/NVIDIA-Broadcast-speakers remain; mid-playback switching untouched.
- New 'what you hear while recording' choice: Click / Self / Both / Nothing — the count-in metronome is no longer forced; silence is a valid choice.
- Monitoring made visible: labeled OFF/AUTO/IN control on the track head and a 'hearing: …' indicator while a take runs.

## v0.2.6-desktop (2026-12-30)
- Keyboard QoL: S splits at the playhead, Ctrl+D duplicates at the snapped right edge (chains, pooled takes graduate), G toggles snap off/last-used, L toggles loop, H / Shift+H / + / − zoom anchored on the playhead — every key undoable.
- Export presets: Master WAV 48k/24, Stems WAV, MP3 320 chips + a persisted 'Last used' preset; preset export is bit-identical to the same settings applied manually.
- Autosave hardening: autosave never writes during a take (flushes once on stop), write failures surface once (not every 5s), beforeunload warns only with unsaved changes, and the boot banner states the recovery gap ('Autosave from N — Open or Discard') with a working Discard.
- Recording depth: per-track monitor is now Off / Auto / In on native ('In' audible even between takes; web keeps the safe Auto-only chain), with a first-time dismissible headphones warning.
- Latency panel (native): round-trip estimate readout, ±500 ms manual offset, and an in-app loopback test helper (measures on your live input+output pair, ± one audio block; applies to the next take).

## v0.2.5-desktop (2026-12-30)
- Recording UX: armed tracks glow red (head, record button, lane accent); plain click arms exclusively, Ctrl+click arms multiple.
- Per-track self-monitor (input monitoring) — first-class on both backends: native mixes the armed input into the output through a MonitorBus (honest refusal on input/output rate mismatch), web keeps a safe live monitor chain; ON = hear yourself while armed + recording; headphones warning on enable.
- Native-only latency readout (`latency ~N ms`) in the transport line; refreshes on device/buffer change and after each take.
- Count-in Off / 1 bar / 2 bars (legacy projects migrate automatically), exact trim for the chosen length, Ableton-style negative transport countdown (`-2.1.1 → 1.1.1`), count-in click always sounds even with the metronome off.
- Take lanes on the canvas: stacked takes render as named sub-lane rows, active take promoted, click to promote, per-row delete — replaces the popover.

## v0.2.4-desktop (2026-12-30)
- Timeline canvas-first: brand-new projects boot zero-track with the full-width/full-height bar·beat grid rendered immediately and a centered Add Track prompt.
- Every lane and empty space is a live drop target — dropping a file on empty space creates the track and lands the clip in one undo step.
- Top time ruler: bars·beats primary labels with zoom-adaptive subdivisions (bars → beats → quarter-beats), secondary min:sec row, snap-aware click/drag scrub, and a yellow loop brace (drag edges to resize, middle to move).
- Fix: zoom now always refreshes the cached grid/ruler layer (stale-density edge case at viewport-floor width).

## v0.2.3-desktop (2026-12-30)
- Close path: Cancel now releases the Rust close latch — the app no longer self-exits seconds after a cancelled close; new `oj-close-diag` diagnostic log (console + persistent close-diag.log) makes every close-path decision (state, ladder rung, held-time, failures) diagnosable from logs alone.
- Output device: swap is atomic — a failed device open restores the old stream and reports the real error; the selector follows the device actually opened, and failure shows `Output device <label> failed to open (<reason>) — keeping <current label>`. Selection and sound can no longer disagree.
- Top bar: Native/WebAudio backend chip removed — audio backend info lives in the status line only.

## v0.2.2-desktop (2026-12-29)
- Release engineering: desktop.yml builds all signed bundles (NSIS + deb + AppImage + .sig + latest.json); duplicate release workflow removed.
