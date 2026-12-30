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
- (wave 2+) timeline/ruler hardware checks — pending
- (wave 3+) self-monitor / count-in / latency readout on real mic + speakers — pending
