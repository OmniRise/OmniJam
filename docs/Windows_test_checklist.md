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
