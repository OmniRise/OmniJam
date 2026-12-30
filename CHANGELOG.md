# OmniJam changelog

## v0.2.3-desktop (2026-12-30)
- Close path: Cancel now releases the Rust close latch — the app no longer self-exits seconds after a cancelled close; new `oj-close-diag` diagnostic log (console + persistent close-diag.log) makes every close-path decision (state, ladder rung, held-time, failures) diagnosable from logs alone.
- Output device: swap is atomic — a failed device open restores the old stream and reports the real error; the selector follows the device actually opened, and failure shows `Output device <label> failed to open (<reason>) — keeping <current label>`. Selection and sound can no longer disagree.
- Top bar: Native/WebAudio backend chip removed — audio backend info lives in the status line only.

## v0.2.2-desktop (2026-12-29)
- Release engineering: desktop.yml builds all signed bundles (NSIS + deb + AppImage + .sig + latest.json); duplicate release workflow removed.
