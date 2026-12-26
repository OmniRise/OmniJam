/**
 * WASM engine loader: initialises the wasm-bindgen module and constructs the
 * `Engine` handle.
 */
import init, { Engine } from '../wasm/engine.js';

export { Engine };

export interface EngineOptions {
  sampleRate: number;
  numTracks: number;
  blockSize: number;
}

/**
 * Load and instantiate the engine WASM. `wasmUrl` overrides the default
 * (bundled) location of engine_bg.wasm; pass a URL when serving the module
 * from a nonstandard path.
 */
export async function loadEngine(options: EngineOptions, wasmUrl?: string): Promise<Engine> {
  if (wasmUrl !== undefined) {
    const response = await fetch(wasmUrl);
    if (!response.ok) {
      throw new Error(`failed to fetch engine WASM: ${response.status}`);
    }
    await init(await response.arrayBuffer());
  } else {
    await init();
  }
  return new Engine(options.sampleRate, options.numTracks, options.blockSize);
}
