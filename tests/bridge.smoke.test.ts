/**
 * Bridge smoke test (spec P1): the compiled engine loads in WASM and renders
 * deterministic blocks from Node via the generated wasm-bindgen bindings.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import init, { Engine } from '../src/wasm/engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_PATH = path.join(ROOT, 'src', 'wasm', 'engine_bg.wasm');

const SR = 48_000;
const TRACKS = 4;
const BLOCK = 128;

async function freshEngine(): Promise<Engine> {
  // wasm-bindgen's init() accepts raw bytes, so the same module runs in Node.
  const bytes = readFileSync(WASM_PATH);
  await init(bytes);
  return new Engine(SR, TRACKS, BLOCK);
}

describe('engine bridge (wasm)', () => {
  it('constructs a graph with the requested topology', async () => {
    const engine = await freshEngine();
    expect(engine.num_tracks()).toBe(TRACKS);
    expect(engine.block_size()).toBe(BLOCK);
    expect(engine.sample_rate()).toBe(SR);
    engine.free();
  });

  it('renders a silent block to silence, all finite', async () => {
    const engine = await freshEngine();
    const out = new Float32Array(BLOCK * 2);
    engine.render_block(out);
    for (const v of out) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBe(0);
    }
    engine.free();
  });

  it('renders an audible block from a mono input through the graph', async () => {
    const engine = await freshEngine();
    engine.set_track_params(0, 1.0, 0.0, false, false);
    const input = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / SR) * 0.5;
    }
    // The master limiter has a ~5 ms lookahead, so render past the latency.
    let peak = 0;
    const out = new Float32Array(BLOCK * 2);
    for (let b = 0; b < 8; b++) {
      engine.render_block_mono(out, input);
      for (const v of out) {
        expect(Number.isFinite(v)).toBe(true);
        peak = Math.max(peak, Math.abs(v));
      }
    }
    expect(peak).toBeGreaterThan(0.01);
    expect(peak).toBeLessThanOrEqual(1.02); // limiter ceiling
    engine.free();
  });

  it('renders bit-identical blocks across fresh engine instances', async () => {
    const input = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      input[i] = Math.sin((2 * Math.PI * 330 * i) / SR) * 0.5;
    }
    const render = async (): Promise<Float32Array> => {
      const engine = await freshEngine();
      engine.set_track_delay(0, 0.25, 0.35, 0.3, 1.0, true);
      engine.set_track_reverb(1, 1.2, 0.25, 1.0, true);
      const out = new Float32Array(BLOCK * 2 * 8);
      const chunk = new Float32Array(BLOCK * 2);
      for (let b = 0; b < 8; b++) {
        engine.render_block_mono(chunk, input);
        out.set(chunk, b * BLOCK * 2);
      }
      engine.free();
      return out;
    };
    const a = await render();
    const b = await render();
    expect([...a]).toEqual([...b]);
  });

  it('mutes a track through the parameter bridge', async () => {
    const engine = await freshEngine();
    engine.set_track_params(0, 1.0, 0.0, true, false);
    const input = new Float32Array(BLOCK);
    input[0] = 1;
    const out = new Float32Array(BLOCK * 2);
    engine.render_block_mono(out, input);
    expect([...out].every((v) => v === 0)).toBe(true);
    engine.free();
  });
});
