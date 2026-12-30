<div align="center">

<img src="public/favicon.svg" alt="OmniJam" width="72" />

# OmniJam Studio

---

[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)
[![OmniRise](https://img.shields.io/badge/omnirise-06B6D4?style=for-the-badge&logo=rocket&logoColor=white)](https://omnirise.dev)

</div>

---

> **Make music. Keep your rights.** OmniJam is a free multi-track DAW with a Rust audio core. The studio runs on your machine today, local-first, no subscription. The same engine powers the next step: a web platform with a real feed, artist profiles and collaboration.

## ✨ Features

| | |
|---|---|
| 🎛️ **Multi-track timeline** | Drag, move, split and arrange clips on a canvas timeline with snap-to-grid and loop regions |
| 🎚️ **Per-track FX chain** | 3-band EQ, compressor, delay and reverb on every track, plus a master limiter |
| 🎙️ **Built for recording** | Metronome, count-in, latency-compensated takes — record multiple passes and comp them: stacked takes per track with a whole-take picker (v0.2) |
| 🦀 **Rust audio core** | The DSP engine compiles to WebAssembly with bit-identical renders, verified by deterministic tests |
| 💾 **Local first** | Projects live on your disk. WAV import, WAV export. Zero telemetry |
| 🌐 **Web platform (next)** | The same engine in the browser, with a real feed, artist profiles and collaboration |

## 🏗️ Build

```bash
# 1. Build the audio engine (Rust -> WebAssembly)
cd engine && npx wasm-pack build --target web --out-dir ../src/wasm && cd ..

# 2. Run the studio
npm install
npm run dev        # dev server
npm run build      # production build (tsc + vite)
npm test           # vitest
cd engine && cargo test
```

## 🖥️ Desktop builds (Tauri shell R1)

The desktop app is the unchanged web build inside a Tauri v2 window — audio still runs in the WebView (WebAssembly). The shell adds native dialogs + disk IO, self-update, and window QoL, all gated behind an `isNative` check so the web build behaves byte-identically.

```bash
npm run tauri:dev        # dev: vite dev server inside the native window
npm run tauri:build      # production installers (beforeBuildCommand runs npm run build)
npm run tauri:build -- --bundles deb   # single target
```

- **Identifier / product**: `com.omnirise.omnijam`, window 1280x800 (min 400x600), title "OmniJam Studio".
- **Plugins**: dialog + fs (save/open/export to real files — dialog-picked paths are fs-scoped at runtime), window-state (size/position restore), single-instance (second launch focuses the app and forwards its `.omnijam` argv), updater + process (self-update from GitHub Releases latest `latest.json`, relaunch).
- **QoL**: `.omnijam` file association (double-click / CLI arg opens on launch), recent files in the Open menu, close-confirm when the project has unsaved changes, "Update available — Restart to update" chip in the topbar.
- **CI**: `.github/workflows/desktop.yml` — `workflow_dispatch` (artifact uploads) and tags `v*-desktop` (draft/attach release). Linux deb + AppImage on ubuntu-22.04, Windows NSIS on windows-latest.

### Signing & updates (founder decision pending)

Tauri updaters require minisign signatures. The keypair lives OUTSIDE the repo:

- Private: `~/.tauri/omnijam-updater.key` — **never commit; never lose it** (updates stop working).
- Public: `~/.tauri/omnijam-updater.key.pub` — already wired into `src-tauri/tauri.conf.json`.

`npm run tauri:build` produces `.sig` files next to the installers **only when** the signing env is set:

```bash
export TAURI_SIGNING_PRIVATE_KEY=~/.tauri/omnijam-updater.key   # path or literal content
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""                     # key was generated with no password
npm run tauri:build -- --bundles appimage
```

Before ANY public installer ships: add GitHub Actions secrets `TAURI_SIGNING_PRIVATE_KEY` (private key content) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to OmniRise/OmniJam. CI then signs bundles and publishes `latest.json` (the updater manifest) on `v*-desktop` tags; users' apps self-update from `https://github.com/OmniRise/OmniJam/releases/latest/download/latest.json`. Until then, installers are UNSIGNED — expected and documented.

## 🗺️ Roadmap

| Version | Scope |
|---------|-------|
| **v0.1** | Multi-track timeline, FX chains, WAV/MP3 import + export, local projects |
| **v0.2** | Microphone recording, takes comping, fades + crossfades |
| **v0.3** | Piano roll, MIDI import/export, starter instruments |
| **v0.4** | Drum machine, loop slicer, looper |
| **v0.5+** | Vocal tools, mastering presets, stem separation |
| **Web** | Hosted OmniJam: accounts, sync, a real feed, artist profiles, collaboration. The engine is already WASM, so the studio code is the platform code |

## 🪟 Windows shell notes (desktop hardening, punch-list C)

- **WebView2 GPU flags are environment-only — never code.** If a machine shows
  rendering artifacts (black webview, stutter), set
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` before launching, e.g.
  `--disable-gpu` (software rendering), `--disable-gpu-vsync`, or
  `--use-angle=gl`. Nothing in the app source sets WebView2 flags; the shell
  code must stay flag-free.
- **Updater install on Windows exits the app by design.** `downloadAndInstall`
  spawns the NSIS installer (`/UPDATE`, restart-after-install with the
  original arguments) and then the process exits — the installer replaces the
  files and relaunches OmniJam. The JS `relaunch()` after it is unreachable on
  Windows (it matters only on Linux/AppImage). A failed install (offline
  download, signature mismatch, antivirus locking the exe) surfaces on the
  updater chip as "Update failed — click to retry". If antivirus blocks the
  replacement mid-install, the app may already have exited — re-run the
  downloaded installer from `%TEMP%` or retry the update after adding an
  antivirus exception.
- **Single-instance × restart is safe on Windows**: the old process has fully
  exited before the NSIS installer relaunches the app, so the relaunched
  instance becomes the primary (no second-instance handoff to a dying
  process). Residual (Linux/AppImage only): `relaunch()` spawns the new
  process, then exits; in the rare case the new instance reaches its
  single-instance check before the old process released its DBus name, the
  new instance forwards and exits — starting the app again manually recovers.
- **Close ladder (v0.2.1 hardening)**: every close trigger funnels into one JS
  guard. Dirty project → in-page Save/Discard/Cancel; the confirm promise can
  never wedge the close (15s watchdog, throw → close anyway). If `destroy()`
  hangs or fails, the guard stops swallowing closes entirely (a further close
  is a REAL retry, not "already terminating"), retries destroy, falls back to
  close, then calls the Rust `force_exit` command (`std::process::exit(0)`).
  A Rust-side watchdog backs all of this up: the guard pings while it owns a
  held close; if a close was requested and the guard goes silent >6s, the
  shell exits itself. Dirty state is protected by the 5s rolling autosave.
- **Output device switch cannot kill the UI**: the selector reports
  `roundTripEstMs()` by CALLING it (a bare method reference landed in
  setState, React ran it as a lazy updater with no `this`, and the window
  whitescreened — v0.2.1, fixed + pinned by a source-contract test). The
  Rust reopen is an atomic swap: the new stream opens before the old one
  drops, and the playhead is parked from the live stream first — a refused
  device keeps the current output playing (status line, no silent window).
- **Install paths**: NSIS installs to `%LOCALAPPDATA%\Programs\OmniJam`
  (short, ASCII-safe, under the 260-char MAX_PATH budget even with long-path
  support off). Non-ASCII Windows usernames work — the installer is Unicode
  and all paths flow through Rust string handling. Webview2 user data lives
  in `%LOCALAPPDATA%\com.omnirise.omnijam`.
- **Crash reports**: a Rust panic writes a timestamped entry to the app log
  dir (`%APPDATA%\OmniJam\logs\panic.log`; `%TEMP%\omnijam\panic.log` for
  panics before setup) — release builds have no console, so the file is the
  only trace. Send it with bug reports.
- **File association**: `.omnijam` opens cold (launch argv), warm (second
  instance forwards the path to the running app), and from a minimized window
  (the running instance unminimizes + focuses itself). All three load the
  project; opening is undoable (Ctrl+Z restores the previous project).

## 🔊 Audio notes

- **Output device switching is a live swap.** `setSinkId` (Chromium 110+) reroutes playback on a running `AudioContext` — no transport restart, no context recreation. See `src/audio/sink.ts`.
- **Export encoders load lazily, never at boot.** MP3 via `@breezystack/lamejs` (bundled chunk), FLAC via libflacjs (chunk + `public/flac/` wasm, MIT) on first use, OGG/Vorbis via `wasm-media-encoders` 0.7 (dedicated `ogg-*.js` chunk, 607 kB / 208 kB gzip — the package embeds its wasm, so no separate `public/` fetch; MIT; libogg/libvorbis BSD) on first use. Export sample-rate conversion is REAL resampling — Kaiser-windowed sinc, alias-safe — in the Rust engine (`engine/src/dsp/resampler.rs`), applied to every format.

## 📄 License

[MIT](LICENSE). © 2026 Manak-hash / OmniRise
