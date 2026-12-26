<div align="center">

<img src="public/favicon.svg" alt="OmniJam" width="72" />

# OmniJam Studio

---

[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)
[![OmniRise](https://img.shields.io/badge/omnirise-06B6D4?style=for-the-badge&logo=rocket&logoColor=white)](https://omnirise.dev)

</div>

---

> **A studio should be free.** OmniJam is a local-first multi-track DAW: record, arrange, mix and export — no account, no cloud, no subscription. Your project files never leave your machine.

## ✨ Features

| | |
|---|---|
| 🎛️ **Multi-track timeline** | Drag, move, split and arrange clips on a canvas timeline with snap-to-grid and loop regions |
| 🎚️ **Per-track FX chain** | 3-band EQ, compressor, delay and reverb on every track — plus a master limiter |
| 🎙️ **Built for recording** | Metronome, count-in and sample-accurate transport (recording lands in v0.2) |
| 🦀 **Rust audio core** | The DSP engine compiles to WebAssembly — bit-identical renders, verified by deterministic tests |
| 💾 **Local-first** | Projects live on your disk. WAV import, WAV export. Zero telemetry |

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

## 🗺️ Roadmap

| Version | Scope |
|---------|-------|
| **v0.1** | Multi-track timeline, FX chains, WAV/MP3 import + export, local projects |
| **v0.2** | Microphone recording, takes comping, fades + crossfades |
| **v0.3** | Piano roll, MIDI import/export, starter instruments |
| **v0.4** | Drum machine, loop slicer, looper |
| **v0.5+** | Vocal tools, mastering presets, stem separation |

## 📄 License

[MIT](LICENSE) — © 2026 Manak-hash / OmniRise
