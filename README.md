# OmniJam v0.1 (phase P1)

A Rust-DSP-core multi-track DAW web app. This is **phase P1 only**: the engine
crate, its DSP test suite, the WASM build, and the TypeScript bridge with smoke
tests. UI shell, timeline, recording, import/export arrive in later phases.

## Build

```
npm install
npm run build        # tsc --noEmit && vite build -> dist/
npm test             # vitest (bridge + ring-buffer smoke tests)
npm run lint         # eslint (flat config, zero warnings)
cd engine && cargo test   # engine DSP tests (native)
npx wasm-pack build engine --target web --out-dir ../src/wasm   # engine -> WASM
```

`npm run build` requires `src/wasm/` to exist — run the `wasm-pack` command
above once first (Rust + the `wasm32-unknown-unknown` target required).

## Run

Serve the static build with any web server, e.g.:

```
npx serve dist
```

(Opening `dist/index.html` straight from disk will not work — the engine loads
the WASM module over HTTP.)

The page boots the engine and prints a render self-test (finite output, peak
level, bit-identical determinism across fresh engine instances).

## Layout

```
engine/src/         Rust crate: dsp modules, mix graph, wav io, clock
engine/tests/       golden DSP tests + wav/clock tests
src/engine-bridge/  TS types, WASM loader, SharedArrayBuffer ring buffers
src/audio/          AudioWorklet shim + AudioContext lifecycle
index.html          P1 boot page (engine self-test)
```

No network calls at runtime; no accounts, no telemetry.
