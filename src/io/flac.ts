/**
 * FLAC export via libflacjs (libflac.js v5.x, MIT). The encoder is an
 * emscripten wasm build loaded lazily on the first FLAC export — nothing
 * FLAC touches the main bundle. The `.wasm` binary lives in `public/flac/`;
 * the emscripten loader resolves the binary relative to the page (not the
 * bundled chunk), so we point it there via `FLAC_SCRIPT_LOCATION` before
 * the module evaluates.
 *
 * This module is the ONLY place in src/ that knows the upstream libflacjs
 * API. Everything else calls encodeFlac/decodeFlac.
 */

type CoderPtr = number;

interface FlacFrameInfo {
  blocksize: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

interface FlacStreamInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  total_samples: number;
}

interface FlacReadResult {
  buffer: Uint8Array;
  readDataLength: number;
  error?: boolean;
}

/** The slice of the libflacjs UMD build this wrapper uses. */
interface FlacApi {
  isReady(): boolean;
  create_libflac_encoder(
    sampleRate: number,
    channels: number,
    bitsPerSample: number,
    compressionLevel: number,
    totalSamples: number,
    isVerify: number,
    blockSize: number,
  ): CoderPtr;
  init_encoder_stream(
    encoder: CoderPtr,
    write: (data: Uint8Array, bytes: number, samples: number, currentFrame: number) => number,
    metadata?: (info: FlacStreamInfo) => void,
  ): number;
  FLAC__stream_encoder_process_interleaved(encoder: CoderPtr, buffer: Int32Array, frames: number): number;
  FLAC__stream_encoder_get_state(encoder: CoderPtr): number;
  FLAC__stream_encoder_finish(encoder: CoderPtr): number;
  FLAC__stream_encoder_delete(encoder: CoderPtr): void;
  create_libflac_decoder(md5Check: number): CoderPtr;
  init_decoder_stream(
    decoder: CoderPtr,
    read: (maxBytes: number) => FlacReadResult,
    write: (data: Uint8Array[], frame: FlacFrameInfo) => number,
    error: (err: number, message: string) => void,
    metadata?: (info: FlacStreamInfo) => void,
  ): number;
  FLAC__stream_decoder_process_until_end_of_stream(decoder: CoderPtr): number;
  FLAC__stream_decoder_get_state(decoder: CoderPtr): number;
  FLAC__stream_decoder_finish(decoder: CoderPtr): number;
  FLAC__stream_decoder_delete(decoder: CoderPtr): void;
}

const FLAC_ENCODER_OK = 0;
const FLAC_WRITE_OK = 0;

let flacPromise: Promise<FlacApi> | null = null;

/** Load the wasm encoder build once; the JS chunk stays out of the main bundle. */
function loadFlac(): Promise<FlacApi> {
  flacPromise ??= (async () => {
    const win = window as unknown as { FLAC_SCRIPT_LOCATION?: string };
    win.FLAC_SCRIPT_LOCATION = new URL('flac/', document.baseURI).href;
    try {
      const ns = (await import('libflacjs/dist/libflac.min.wasm.js')) as unknown as Record<string, unknown>;
      const flac = pickFlac(ns);
      // The frozen interop copy of the UMD object can drop the `onready`
      // setter, so poll isReady() instead of relying on the event hook.
      if (!flac.isReady()) {
        await new Promise<void>((resolve, reject) => {
          const t0 = Date.now();
          const timer = setInterval(() => {
            if (flac.isReady()) {
              clearInterval(timer);
              resolve();
            } else if (Date.now() - t0 > 15000) {
              clearInterval(timer);
              reject(new Error('libflacjs: wasm init timed out'));
            }
          }, 50);
        });
      }
      return flac;
    } catch (err) {
      flacPromise = null; // allow a retry on the next export attempt
      throw err;
    }
  })();
  return flacPromise;
}

/**
 * Vite's cjs interop wraps the emscripten UMD factory; the Flac object
 * surfaces at ns.default or nested under a generated named export. Scan the
 * small namespace breadth-first instead of pinning the bundler's naming.
 */
function pickFlac(ns: Record<string, unknown>): FlacApi {
  const queue: unknown[] = [ns, ...Object.values(ns)];
  while (queue.length) {
    const c = queue.shift();
    if (c && typeof (c as FlacApi).isReady === 'function') return c as FlacApi;
    if (c && typeof c === 'object') queue.push(...Object.values(c as Record<string, unknown>));
  }
  throw new Error('libflacjs: Flac export not found in module namespace');
}

export interface FlacEncodeOptions {
  bitsPerSample: 16 | 24;
  level: 5;
  /** Stream sample rate — the export dialog may pick 44.1 kHz. */
  sampleRate: number;
  onProgress?: (p: number) => void;
}

/**
 * Encode planar float stereo (−1..1) to a FLAC stream. The built-in verify
 * decoder cross-checks every frame during encoding.
 */
export async function encodeFlac(
  planarFloat32: { left: Float32Array; right: Float32Array },
  opts: FlacEncodeOptions,
): Promise<Uint8Array> {
  const flac = await loadFlac();
  const { left, right } = planarFloat32;
  if (left.length !== right.length) throw new Error('FLAC encode: channel length mismatch');
  const frames = left.length;
  const scale = opts.bitsPerSample === 16 ? 32767 : 8388607;
  const interleaved = new Int32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    interleaved[2 * i] = Math.max(-scale, Math.min(scale, Math.round(left[i] * scale)));
    interleaved[2 * i + 1] = Math.max(-scale, Math.min(scale, Math.round(right[i] * scale)));
  }

  const parts: Uint8Array[] = [];
  const encoder = flac.create_libflac_encoder(
    opts.sampleRate, 2, opts.bitsPerSample, opts.level, frames, 1, 0,
  );
  if (!encoder) throw new Error('FLAC encode: encoder allocation failed');
  try {
    const initStatus = flac.init_encoder_stream(encoder, (data) => {
      parts.push(new Uint8Array(data));
      return FLAC_WRITE_OK;
    });
    if (initStatus !== FLAC_ENCODER_OK) {
      throw new Error(`FLAC encode: stream init failed (status ${initStatus})`);
    }
    const chunk = 65536;
    for (let i = 0; i < frames; i += chunk) {
      const end = Math.min(frames, i + chunk);
      const view = interleaved.subarray(2 * i, 2 * end);
      flac.FLAC__stream_encoder_process_interleaved(encoder, view, end - i);
      const state = flac.FLAC__stream_encoder_get_state(encoder);
      if (state !== FLAC_ENCODER_OK) throw new Error(`FLAC encode failed (encoder state ${state})`);
      opts.onProgress?.(end / frames);
      // Yield so the progress UI repaints between chunks.
      await new Promise((r) => setTimeout(r, 0));
    }
    if (flac.FLAC__stream_encoder_finish(encoder) === 0) {
      throw new Error(`FLAC encode failed on finish (encoder state ${flac.FLAC__stream_encoder_get_state(encoder)})`);
    }
  } finally {
    flac.FLAC__stream_encoder_delete(encoder);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export interface FlacDecodeResult {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  totalSamples: number;
  /** Deinterleaved integer samples at the stream's native depth. */
  left: Int32Array;
  right: Int32Array;
}

/**
 * Decode a FLAC stream back to integer PCM. Round-trip helper: encodeFlac
 * output fed through here must reproduce the quantized input exactly.
 */
export async function decodeFlac(bytes: Uint8Array): Promise<FlacDecodeResult> {
  const flac = await loadFlac();
  let pos = 0;
  let streamInfo: FlacStreamInfo | null = null;
  const leftChunks: Int32Array[] = [];
  const rightChunks: Int32Array[] = [];
  let decodeError: Error | null = null;

  const decoder = flac.create_libflac_decoder(1);
  if (!decoder) throw new Error('FLAC decode: decoder allocation failed');
  try {
    const initStatus = flac.init_decoder_stream(
      decoder,
      (maxBytes) => {
        const end = Math.min(bytes.length, pos + maxBytes);
        const buffer = bytes.subarray(pos, end);
        pos = end;
        return { buffer, readDataLength: buffer.length, error: false };
      },
      (data, frame) => {
        const blocksize = frame.blocksize;
        const l = new Int32Array(blocksize);
        const r = new Int32Array(blocksize);
        readChannel(data[0], l, frame.bitsPerSample);
        readChannel(data[1], r, frame.bitsPerSample);
        leftChunks.push(l);
        rightChunks.push(r);
        return FLAC_WRITE_OK;
      },
      (err, message) => {
        decodeError = new Error(`FLAC decode error ${err}: ${message}`);
      },
      (info) => { streamInfo = info; },
    );
    if (initStatus !== FLAC_ENCODER_OK) {
      throw new Error(`FLAC decode: stream init failed (status ${initStatus})`);
    }
    if (flac.FLAC__stream_decoder_process_until_end_of_stream(decoder) === 0) {
      throw new Error(`FLAC decode failed (decoder state ${flac.FLAC__stream_decoder_get_state(decoder)})`);
    }
  } finally {
    flac.FLAC__stream_decoder_finish(decoder);
    flac.FLAC__stream_decoder_delete(decoder);
  }
  if (decodeError) throw decodeError;
  if (!streamInfo) throw new Error('FLAC decode: missing STREAMINFO');

  const totalSamples = leftChunks.reduce((n, c) => n + c.length, 0);
  const left = new Int32Array(totalSamples);
  const right = new Int32Array(totalSamples);
  let off = 0;
  for (let i = 0; i < leftChunks.length; i++) {
    left.set(leftChunks[i], off);
    right.set(rightChunks[i], off);
    off += leftChunks[i].length;
  }
  const info: FlacStreamInfo = streamInfo;
  return {
    sampleRate: info.sampleRate,
    channels: info.channels,
    bitsPerSample: info.bitsPerSample,
    totalSamples,
    left,
    right,
  };
}

/**
 * Read little-endian signed samples into `out`. libflacjs hands the decoder
 * callback 2-byte words for 16-bit streams and 4-byte (int32, sign-extended)
 * words for 24-bit — not packed 3-byte.
 */
function readChannel(data: Uint8Array, out: Int32Array, bitsPerSample: number): void {
  if (bitsPerSample === 24) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let i = 0; i < out.length; i++) out[i] = view.getInt32(i * 4, true);
  } else {
    for (let i = 0; i < out.length; i++) {
      const v = data[i * 2] | (data[i * 2 + 1] << 8);
      out[i] = v << 16 >> 16;
    }
  }
}
