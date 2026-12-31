# Windows Test Checklist — for Manak (hardware-only items)

Items below CANNOT be verified headless on the Linux build box. Everything else
(lint, vitest 320/320, vite build, engine 71 cargo tests, src-tauri 27 cargo
tests, headless probes) is already green per release.

## v0.2.3-desktop — close path (W1a)
Background: cancel used to leave the Rust close watchdog latched → app
self-exited ~6 s after pressing Cancel. Fixed; watchdog now released on cancel.

1. Clean project → click X (topbar). Expect: app closes immediately, no dialog.
2. Clean project → Alt-F4. Expect: same immediate close.
3. Clean project → taskbar right-click → Close window. Expect: same immediate close.
4. Make a change (dirty) → X. Expect: Save / Discard / Cancel dialog.
5. Dirty → **Cancel**. Expect: dialog closes, app STAYS OPEN for at least 60 s
   (this was the bug — it used to quit by itself ~6 s later).
6. Dirty → Discard. Expect: app closes.
7. Dirty → Save. Expect: save completes, app closes.
8. Dirty → X, then while the dialog is open press Alt-F4 again (retry path).
   Expect: same ladder every time — never a silent tray-minimize or freeze.
9. Diagnostics: after any close test, check
   `%APPDATA%\dev.omnijam.studio\logs\close-diag.log` (or the log dir named in
   the app's data folder) for `oj-close-diag ts=… ev=… state=… rung=… held=…`
   lines covering every step above. If a close ever misbehaves again, send the
   log — it names the exact state and ladder rung.

## v0.2.3-desktop — output device swap (W1b)
Background: a failed device swap used to drop the old audio stream (silence)
while the UI showed the new device. Now the swap is atomic: failed open → old
stream keeps playing, select reverts, status names the failure.

10. Play audio on Speakers → open the Out picker → choose an UNPLUGGED device
    (Bluetooth/HDMI that is not connected). Expect: status
    `Output device <label> failed to open (<reason>) — keeping Speakers`,
    the select snaps back to Speakers, audio CONTINUES uninterrupted.
11. Pick "System default". Expect: status names the resolved endpoint, audio moves.
12. Pick a working second output. Expect: audio audibly moves to it, no gap.
13. Change the buffer preference. Expect: same-device reopen still works (audio continues).

## Later waves (extend as released)
- (wave 2+) timeline/ruler hardware checks — ruler gestures are pointer-only, all verified headless; no Windows-specific step.
- (v0.2.5 wave) recording UX — see below.

## Recording UX (W3a — self-monitor + armed visuals + latency readout)
1. Arm a track (R), click monitor ON, record: you hear yourself ONLY while the take captures (Auto). Speakers WILL feed back — use headphones (warning is in the status line).
2. Monitor OFF: take records silently and lands identically — recording never depends on monitoring.
3. Toggle monitor while NOT recording: silent (Auto gate) — the button still shows ON and arms monitoring for the next take.
4. Input at 44.1 kHz + output at 48 kHz: status must say monitoring is unavailable (rate mismatch — a monitor would pitch-shift); takes still record.
5. Latency readout `latency ~N ms` shows in the transport line (native only); Buffer 64 → number drops, 2048 → rises; refreshes after each take.
6. Armed head glows red + record button hot + lane shows the red accent; plain R click re-arms exclusively, Ctrl+click arms multiple tracks.
7. Monitor latency ≈ one output buffer + one input buffer — with 2048-frame buffers the self-hear lag is audible; use a smaller buffer for monitoring sessions.

## Recording depth (W5 — monitor Auto/In/Off + latency panel + loopback)
Monitor is now a THREE-way cycle per armed track (research doc §3, Ableton/
Reaper): OFF → AUTO → IN. AUTO = hear the input only while it records (the
W3a behavior). IN = hear it ALWAYS, even when nothing is armed or recording
(headphones mandatory). OFF = never.

1. Arm a track, click the monitor button: it cycles MON OFF → MON AUTO →
   MON IN → MON OFF. Each click states the mode in the status line.
2. MON AUTO + record: you hear yourself only while the take captures
   (identical to W3a step 1).
3. MON IN with nothing recording: you hear the input continuously, transport
   parked. This is the new 'always' mode — speakers WILL howl; headphones only.
4. MON IN + record: input stays audible before, during and after the take;
   the take records identically with monitoring on or off.
5. First time monitoring turns on: a yellow warning strip appears under the
   topbar ("Monitoring sends your input to the output live — wear
   headphones. Speakers will feed back.") with a Got it button. Dismissing
   it persists — it never nags again on this machine.
6. Latency control in the transport is now a button (native only):
   `Latency: auto (est N ms)` — clicking opens the panel. It shows the
   measured round-trip estimate (read-only), an AUTO/MANUAL offset toggle,
   a ±ms offset field (−500…500, saved instantly), a Run loopback test
   button, and the note "The offset applies to the NEXT take".
7. Manual offset: pick MANUAL, type e.g. 120 → status-ready on next take;
   a NEGATIVE value (e.g. −100) makes the next take land LATER (less head
   cut); the take can never start before the record position.
8. LOOPBACK TEST (needs a real loopback: a cable from output to input, or
   the mic close enough to hear the speakers — quiet room):
   a. No loopback connected → after ~1.5 s the panel says "no signal
      captured — connect a loopback (cable or speaker→mic)". Honest failure,
      no number invented.
   b. Cable output→input → one click sounds, then the panel shows
      "measured N ms · confidence X%" and an `Apply N ms` button. Apply
      saves N as the manual offset (status names it; applies to the NEXT
      take).
   c. Accuracy is ± one audio buffer block — measure with Buffer 64–256 for
      a tight number, then raise the buffer for everyday work.
   d. A take must NOT be running when the test starts (refused honestly),
      and monitoring pauses for the ~1.5 s measurement (restored after).
9. Mismatched rates (44.1 kHz in + 48 kHz out): MON IN/ AUTO still refuses
   honestly (a monitor would pitch-shift); the loopback test refuses with
   "needs equal rates".

## Device pickers (W6b — Out lists render endpoints only)
The Out picker used to list microphones (v0.2.6: `Microphone (Realtek
Audio)`, `Microphone (NVIDIA Broadcast)` and friends). Enumeration now keeps
only RENDER endpoints, proven with the host's own direction info — not the
name. Capture endpoints cannot enter Out; a genuinely ambiguous endpoint
stays out too (short list beats wrong list).

1. Open the Out picker. Expect: ONLY render endpoints — Speakers,
   Headphones, HDMI/digital output, the NVIDIA Broadcast SPEAKERS endpoint —
   and NO entry starting with `Microphone`. (A headset the host exposes as
   ONE combined render endpoint stays in.)
2. Open the In picker. Expect: unchanged — every microphone still listed.
3. Regression (v0.2.3 swap, W1b step 12): play audio on Speakers → switch
   to another working output (e.g. NVIDIA Broadcast speakers) MID-PLAYBACK.
   Expect: audio audibly moves, no gap, no error. This fix touches only the
   LISTING — the swap path is untouched.

## What you hear while recording (W6c — hear choice + monitoring visibility)
Founder verdict that produced this wave: the metronome through a whole take
is impossible to tolerate, and monitoring was invisible. The transport now
has a `hear while rec` control — [CLICK] [SELF] [BOTH] [NOTHING] — next to
the count-in selector. It is INDEPENDENT of the `click` (playback metronome)
checkbox; the count-in click obeys it too and is NEVER forced. The armed
track head shows a labeled monitor control (headphones icon + MON OFF /
MON AUTO / MON IN, solid teal when active), and while a take runs the
transport shows a live `hearing: …` chip. Default: CLICK (count-in click
only; after the capture downbeat the click returns only if the playback
metronome checkbox is on).

Hardware steps (real mic + headphones; SPEAKERS OFF for monitor tests):

1. CLICK (default), metronome checkbox OFF, count-in 1 bar, monitor OFF:
   arm + record. Expect: 4 click beats (1 bar), then SILENCE for the whole
   take. Status reads `Recording (count-in: 1 bar of click)…`; chip reads
   `hearing: click` during the bar, `hearing: nothing` after. The take must
   contain NO metronome audio.
2. CLICK, metronome checkbox ON: count-in clicks continue into the take
   (playback metronome behaves exactly as during normal playback). Chip
   stays `hearing: click`. Stop: metronome checkbox unchanged.
3. SELF (track monitor AUTO), metronome OFF: NO click at all; you hear
   yourself in the count-in AND the take. Chip: `hearing: yourself`.
   Status: `Recording (count-in: 1 bar, silent)…`.
4. SELF + track monitor OFF: silence everywhere; chip honestly reads
   `hearing: nothing` (the composition is visible, not hidden).
5. BOTH + monitor AUTO: click + yourself during the count-in; after the
   downbeat only yourself (unless the metronome checkbox is on → both).
   Chip: `hearing: click + you`, then `hearing: yourself`.
6. NOTHING: silent count-in, silent take, even with the metronome checkbox
   ON and the track monitor AUTO/IN. Chip: `hearing: nothing`. The track
   monitor control keeps its state; IN is audible again between takes
   right after Stop (bus restore).
7. Count-in OFF (`count-in: OFF` selector) + CLICK + metronome OFF: no
   clicks anywhere (there is no count-in to click), capture starts at once.
8. Take lands identically in every mode (choice is audible-only): region
   == landed clip, count-in trim cut, latency offset applied as before.
9. Mid-take checks: flipping the metronome checkbox during a take does NOT
   inject/cut clicks (the record flow owns the transport; the chip keeps
   reporting the real state). Stopping always restores the playback
   metronome and an unrestricted click window — play afterward sounds
   exactly as before the take.
10. Background-tab rule (the reason the gate is engine-side): with the tab
    hidden mid-count-in, the click must still stop at the capture downbeat
    (sample-accurate, no rAF dependency).
11. The `hear while rec` choice persists: set NOTHING, save/reload the
    project (.omnijam + autosave slot) — the choice comes back. Old
    projects without the field boot at CLICK.

## Take lands where the countdown ends (W6d — count-in placement)

v0.2.6 founder bug this fixes: with count-in on, the recorded take's
waveform rendered at the timeline edge as if there were NO count-in (the
growing wave drew at the canvas origin while the region — and the landed
clip — sat at the countdown end). Now the growing wave, the anchor tick and
the landed clip all share ONE anchor (`takeStartSample` = press point +
count-in trim − latency offset), so live draw == landed placement,
pixel-exact.

Hardware steps (real mic; count-in 2 bars, tempo 120 unless said):

1. Playhead at 0, metronome checkbox OFF, hear CLICK. Arm + record. During
   the countdown (transport reads −2.1.1 → 1.1.1) a 2px red tick marks the
   landing spot exactly 2 bars after the press point. The tick must NOT
   move during the whole count.
2. After the countdown the growing red region AND the live waveform start
   AT the tick — never at the timeline's left edge (that edge-hugging wave
   was the bug). The wave rides the region as it grows.
3. Stop: the landed clip starts exactly on the tick's spot; the drawn
   region hands off to the clip with no jump or resize. Play it back: your
   first note sits at the spot the countdown called 1.1.1.
4. Known latency offset: Recording settings → set latency to a known value
   (e.g. 150 ms), repeat steps 1–3. Expect: tick AND landed clip both sit
   150 ms earlier than step 1 (pre-compensation) — they still agree with
   each other exactly, and the clip's LENGTH is your played time (the
   offset never cuts extra audio — one trim, no double-correct).
5. Count-in 1 bar and OFF: same laws. OFF starts at the press point with
   the full captured length (pre-W6d behavior, unchanged byte-for-byte).
6. Record from a non-zero playhead (e.g. bar 4): region + wave + clip all
   start at the playhead (the bug also hid every non-zero record point,
   count-in or not).
7. Loop + count-in: enable a loop range, record with count-in 1. The take
   lands at press point + 1 bar as usual — the loop range does not distort
   the landing.
8. If the wave ever draws detached from the red region again: report it —
   the live-draw/landing anchor contract is pinned by
   `tests/take-landing.test.ts` and the fake-mic probe
   `w6d-countin.js` (13/13 on 2026-12-30).

## Instant close on every path (W6a — laggy close, close-during-playback hang)
Background: v0.2.6 closes went through the webview event loop. A clean close
was visibly laggy; while PLAYING, the close event starved behind the ~60 Hz
push traffic and only an Alt-Tab (focus change) let the window die. Now the
Rust shell decides at close ENTRY: it pauses the transport first (sound stops
immediately, push traffic ends), reads a dirty flag the JS guard pushes, and
destroys a CLEAN project natively with zero webview round trips. A DIRTY
project keeps the Save/Discard/Cancel dialog; once it settles, ONE Rust call
takes audio fully down and destroys the window (ladder rung 0). If any close
ever hangs, the 6 s watchdog still force-exits.

1. Clean project → click X (topbar) or Alt-F4. Expect: window gone in well
   under a second — perceptually instant, no spinner, no lag.
2. Clean project, timeline PLAYING → Alt-F4. Expect: sound stops the instant
   you press the key, window gone at once. NO Alt-Tab needed. This was the
   impossible case — repeat it 5× fast (spam Alt-F4): every attempt closes.
3. Dirty project → X. Expect: the Save / Discard / Cancel dialog opens as
   before (if it was playing, playback is already paused behind it).
4. Dirty → **Cancel**. Expect: window STAYS OPEN. Playback stays paused
   (by design — the close attempt paused it); press Play to resume. Wait
   60 s: the app must not self-exit (the v0.2.3 cancel law still holds).
5. Dirty → **Discard**. Expect: window gone promptly (well under a second).
6. Dirty → **Save**. Expect: after the save dialog/write completes, the
   window goes within about a second.
7. Dirty → X, then Alt-F4 again while the dialog is open. Expect: one dialog,
   the ladder behavior of v0.2.3 unchanged.
8. Playing + dirty → X. Expect: sound stops at once (Rust pause at entry),
   dialog opens, Save/Discard/Cancel all work normally.
9. If a close EVER hangs more than a few seconds: the app self-exits within
   ~6 s (watchdog) — report it, and pull
   `%APPDATA%\dev.omnijam.studio\logs\close-diag.log`. New lines to look for:
   `ev=audio_paused_for_close` (`playing=… dirty=…`), `ev=fast_close`
   (clean path), `rung=confirm_destroy` (dirty path), `ev=close_request` /
   `ev=destroyed` bookkeeping. A gap between `close_request` and any later
   line in that log is the bug — send the whole file.
10. Single-instance sanity: launch OmniJam twice. Expect: the second launch
    only focuses the first window. Then close with X. Expect: instant close
    as in step 1 (the single-instance plugin must not slow the exit).

## v0.3 sweep (W10 — project templates + FX bus status)
Templates ship as plain v1 files in `resources/templates/` (Empty /
Drums beat / Keys sketch). The "New from template" menu is NOT wired yet —
open them through File → Open for now. Template patch hints (Drum Kit /
Grand Piano) live in the loader manifest and apply only after the menu
lands; until then pick the instrument patch manually.

1. File → Open → `resources/templates/empty.omnijam`. Expect: the
   zero-track canvas boots clean, no error, status line clean.
2. Open `drums-beat.omnijam`. Expect: one violet MIDI track "Drums" with a
   2-bar clip at 120 BPM. Select the Drum Kit patch on the track, press
   Play. Expect: a steady kick/snare/closed-hat groove with an open hat at
   the end of bar 2 (notes are on the GM percussion map, channel 10).
3. Open `keys-sketch.omnijam`. Expect: one MIDI track "Keys", a 4-chord
   clip (Am F C G, 4 bars). Select Grand Piano, press Play. Expect: one
   sustained chord per bar.
4. Save-as from a template and reopen the saved copy. Expect: identical
   project (templates are ordinary v1 files — save/load round-trips).
5. Regression guard: a pre-v0.3 project still opens unchanged (templates
   add no migration).

FX bus note (W10, updated after the hookup merge): the shared reverb room is
LIVE through the render path — every instrument patch carries a default send
(Piano 0.14, EP 0.30, Strings 0.42, Bass 0.05, Drums 0.10), so dry projects
gain subtle space with no UI at all. The explicit per-track send knob lands
with the params popover (v0.4). The room is a space/width effect, honestly
not a hardware reverb.

## MIDI hardware input (W9b)

1. Plug a MIDI keyboard in, open the topbar MIDI In picker (native only),
   pick it. Expect: status "MIDI In: <device>"; pick persists across restart.
   With nothing plugged in the picker reads Off — plug in and reopen.
2. Arm a MIDI track, set its Monitor to In (or Auto while recording), play.
   Expect: notes sound through the track's instrument (each note decays
   after ~0.35 s — live key-release is a known limit). Off = silent play.
3. Record with count-in + quantize off: count-in is not recorded; notes land
   in a "MIDI take N" clip on the armed track (velocity + CC64 included).
   Unplug mid-take: the device error surfaces in the status line — restart
   the app to re-enumerate (hot-plug re-scan is a known limit).

## v0.3 final listening sweep (W10)

1. Per-instrument listening test: new MIDI track, pick each of the 5
   patches in the track-head picker and audition the on-screen keys plus a
   short 2-bar clip. Expect: distinct Piano / Electric Piano / Strings /
   Bass character, Drum Kit rows mapped to the piano-roll drum view. Note
   the room: Strings audibly wetter than Piano (default sends), a subtle
   shared space — not a hardware reverb.
2. "New from template" end-to-end: Session ▾ → New from template → Drums
   beat → Play. Expect drums within seconds, correct Drum Kit patch, and
   Ctrl+Z restoring the previous project. Repeat with Keys sketch.
3. Keyboard recording end-to-end: plug a MIDI keyboard, arm the MIDI track,
   record with count-in, stop, play back through the synth, export WAV
   (24-bit) and listen. Expect the take to land where played, count-in
   excluded.
4. Hot-unplug: unplug the keyboard while monitoring — honest status line,
   no crash. Unplug the OUTPUT device mid-playback — the app keeps or
   switches devices honestly (never silently substitutes).
5. Sustained-pedal panic sweep: hold CC64 + several keys, then Stop, seek,
   and toggle loop. Expect every note to release within the ~8 ms sweep —
   no hangs, no stuck notes. Then close the app with notes still held:
   clean close (v0.2 close law holds).
