/**
 * OmniJam v0.1 (P1): boots the WASM engine and runs a render self-test in the
 * page so the built bundle proves the engine is live.
 */
import { Engine, loadEngine } from './engine-bridge/index.js';

const SAMPLE_RATE = 48_000;
const NUM_TRACKS = 4;
const BLOCK_SIZE = 128;

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`missing #${id}`);
  return node;
}

/** Render 10 blocks of a 440 Hz tone through track 1 and report the result. */
function runSelfTest(engine: Engine): string {
  const lines: string[] = [];
  const block = new Float32Array(BLOCK_SIZE * 2);
  const input = new Float32Array(BLOCK_SIZE);
  for (let i = 0; i < BLOCK_SIZE; i++) {
    input[i] = Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) * 0.5;
  }

  engine.render_block_mono(block, input);
  let peak = 0;
  let finite = true;
  for (const v of block) {
    if (!Number.isFinite(v)) finite = false;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  lines.push(`block render: finite=${finite ? 'ok' : 'FAIL'} peak=${peak.toFixed(4)}`);
  if (!finite || peak <= 0.01) lines.push('selftest: FAIL');
  else lines.push('selftest: OK');

  // Determinism: two fresh engines must render bit-identical output.
  const first = block.slice();
  const again = new Engine(SAMPLE_RATE, NUM_TRACKS, BLOCK_SIZE);
  const block2 = new Float32Array(BLOCK_SIZE * 2);
  again.render_block_mono(block2, input);
  lines.push(`determinism: ${blocksEqual(first, block2) ? 'OK (bit-identical)' : 'FAIL'}`);
  again.free();
  engine.free();
  return lines.join('\n');
}

function blocksEqual(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function main(): Promise<void> {
  const status = el('status');
  const pre = el('selftest');
  try {
    const engine = await loadEngine({
      sampleRate: SAMPLE_RATE,
      numTracks: NUM_TRACKS,
      blockSize: BLOCK_SIZE,
    });
    status.textContent = `Engine online — ${engine.sample_rate()} Hz, ${engine.num_tracks()} tracks, ${engine.block_size()}-sample blocks`;
    status.classList.add('ok');
    pre.hidden = false;
    pre.textContent = runSelfTest(engine);
  } catch (err) {
    status.textContent = `Engine failed to start: ${String(err)}`;
    status.classList.add('fail');
  }
}

void main();
