/**
 * OGG/Vorbis export via wasm-media-encoders 0.7 (MIT; the bundled libogg and
 * libvorbis are BSD). Same lazy pattern as the FLAC wrapper: the encoder is
 * a dynamic import (its own chunk, never touched at boot) and loads once on
 * the first OGG export. Unlike libflacjs, this package EMBEDS its wasm as a
 * base64 const inside the JS module — `createOggEncoder()` uses the embedded
 * binary and takes no argument, so there is no separate public/ fetch and
 * no duplicated bytes (the mp3 blob tree-shakes away; chunk ≈ 600 KB).
 *
 * This module is the ONLY place in src/ that knows the upstream encoder
 * API. Everything else calls encodeOgg. The encoder import is STATIC here
 * on purpose: src/io/export.ts dynamically imports THIS module on the OGG
 * branch, and a static import tree-shakes (sideEffects:false) — the mp3
 * base64 blob drops. A dynamic import of the package would ship both blobs.
 */

import { createOggEncoder } from 'wasm-media-encoders';

type OggEncoder = Awaited<ReturnType<typeof createOggEncoder>>;

let oggPromise: Promise<OggEncoder> | null = null;

/** Load the encoder chunk once, on first use (zero requests before that). */
function loadOggEncoder(): Promise<OggEncoder> {
  oggPromise ??= createOggEncoder().catch((err: unknown) => {
    oggPromise = null; // allow a retry on the next export attempt
    throw err;
  });
  return oggPromise;
}

export interface OggEncodeOptions {
  /** 1 = real mono file, 2 = stereo. */
  channels: 1 | 2;
  sampleRate: number;
  /** libvorbis VBR quality switch (-1..10). q5 ≈ 160 kbps stereo. */
  vbrQuality: number;
  onProgress?: (p: number) => void;
}

/**
 * Encode planar float channels (−1..1) to an Ogg Vorbis stream. The encoder
 * keeps its DSP state between chunk calls; the per-chunk output views alias
 * wasm memory, so each chunk is copied before the next encode.
 */
export async function encodeOgg(
  planar: readonly Float32Array[],
  opts: OggEncodeOptions,
): Promise<Uint8Array> {
  if (planar.length !== opts.channels) throw new Error('OGG encode: channel count mismatch');
  const frames = planar[0]?.length ?? 0;
  const encoder = await loadOggEncoder();
  encoder.configure({
    channels: opts.channels,
    sampleRate: opts.sampleRate,
    vbrQuality: opts.vbrQuality,
  });
  const parts: Uint8Array[] = [];
  const chunk = 65536;
  for (let i = 0; i < frames; i += chunk) {
    const end = Math.min(frames, i + chunk);
    const view = planar.map((c) => c.subarray(i, end));
    const out = encoder.encode(view);
    if (out.length > 0) parts.push(new Uint8Array(out));
    opts.onProgress?.(end / frames);
    // Yield so the progress UI repaints between chunks.
    await new Promise((r) => setTimeout(r, 0));
  }
  const tail = encoder.finalize();
  if (tail.length > 0) parts.push(new Uint8Array(tail));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
