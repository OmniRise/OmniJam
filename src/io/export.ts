/**
 * Export orchestration: WAV via the offline engine worker, MP3 320 kbps via
 * the lamejs encoder running on the interleaved mixdown.
 */

import { BLOCK_SIZE, SAMPLE_RATE, composeTimeline, projectLength, type Project, type Track } from '../state/project.js';
import type { ExportRequest, ExportResponse } from './export-worker.js';

export type ExportFormat = 'wav16' | 'wav24' | 'mp3';

/** Render the offline mixdown in the engine worker. */
export async function renderMixdown(project: Project): Promise<Uint8Array> {
  const len = projectLength(project.tracks, project.tempo);
  const worker = new Worker(new URL('./export-worker.ts', import.meta.url), { type: 'module' });
  try {
    const request: ExportRequest = {
      type: 'export',
      sampleRate: SAMPLE_RATE,
      tracks: project.tracks.length,
      block: BLOCK_SIZE,
      pcm: project.tracks.map((t) => composeTimeline(t, len)),
      params: project.tracks.map((t) => ({ gain: t.gain, pan: t.pan, mute: t.mute, solo: t.solo })),
      fx: project.tracks.map((t) => t.fx),
      projectLen: len,
      bits: 16,
    };
    return await new Promise<Uint8Array>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<ExportResponse>) => {
        if (event.data?.type === 'export') resolve(event.data.bytes);
      };
      worker.onerror = (e) => reject(new Error(e.message ?? 'export worker failed'));
      worker.postMessage(request, request.pcm.map((p) => p.buffer));
    });
  } finally {
    worker.terminate();
  }
}

/** Parse the interleaved stereo f32 mixback out of the WAV bytes. */
export function decodeWavToInterleaved(bytes: Uint8Array): { data: Int16Array; sampleRate: number } {
  // Minimal RIFF parse for our own 16-bit PCM writer output.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let sampleRate = SAMPLE_RATE;
  let dataOffset = -1;
  let dataLength = 0;
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const size = view.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      sampleRate = view.getUint32(pos + 12, true);
    } else if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = size;
    }
    pos += 8 + size + (size % 2);
  }
  if (dataOffset < 0) throw new Error('no data chunk in WAV');
  const int16 = new Int16Array(bytes.buffer, bytes.byteOffset + dataOffset, dataLength / 2);
  return { data: int16, sampleRate };
}

/** Encode interleaved 16-bit PCM to MP3 at 320 kbps (lamejs). */
export async function encodeMp3(
  interleaved: Int16Array,
  sampleRate: number,
  onProgress?: (frac: number) => void,
): Promise<Uint8Array> {
  const lamejs = await import('@breezystack/lamejs');
  const encoder = new lamejs.Mp3Encoder(2, sampleRate, 320);
  const half = Math.floor(interleaved.length / 2);
  const left = new Int16Array(half);
  const right = new Int16Array(half);
  for (let i = 0; i < half; i++) {
    left[i] = interleaved[2 * i];
    right[i] = interleaved[2 * i + 1];
  }
  const chunk = 1152 * 20;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < half; i += chunk) {
    const end = Math.min(half, i + chunk);
    const buf = encoder.encodeBuffer(
      left.subarray(i, end),
      right.subarray(i, end),
    );
    if (buf.length > 0) parts.push(new Uint8Array(buf));
    onProgress?.(end / half);
  }
  const tail = encoder.flush();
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

/** Full export: render offline then encode per format. Returns file bytes. */
export async function exportProject(
  project: Project,
  format: ExportFormat,
  onStatus?: (s: string) => void,
): Promise<{ bytes: Uint8Array; ext: string }> {
  onStatus?.('Rendering mixdown…');
  const wav = await renderMixdown(project);
  if (format === 'wav16') return { bytes: wav, ext: 'wav' };
  onStatus?.('Converting to 24-bit…');
  if (format === 'wav24') {
    // Re-render at 24 bits through a second worker pass.
    const len = projectLength(project.tracks, project.tempo);
    const bytes = await renderWavBits(project, len, 24);
    return { bytes, ext: 'wav' };
  }
  onStatus?.('Encoding MP3 (320 kbps)…');
  const { data, sampleRate } = decodeWavToInterleaved(wav);
  const bytes = await encodeMp3(data, sampleRate);
  return { bytes, ext: 'mp3' };
}

async function renderWavBits(project: Project, len: number, bits: 16 | 24 | 32): Promise<Uint8Array> {
  const worker = new Worker(new URL('./export-worker.ts', import.meta.url), { type: 'module' });
  try {
    const request: ExportRequest = {
      type: 'export',
      sampleRate: SAMPLE_RATE,
      tracks: project.tracks.length,
      block: BLOCK_SIZE,
      pcm: project.tracks.map((t) => composeTimeline(t, len)),
      params: project.tracks.map((t) => ({ gain: t.gain, pan: t.pan, mute: t.mute, solo: t.solo })),
      fx: project.tracks.map((t) => t.fx),
      projectLen: len,
      bits,
    };
    return await new Promise<Uint8Array>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<ExportResponse>) => {
        if (event.data?.type === 'export') resolve(event.data.bytes);
      };
      worker.onerror = (e) => reject(new Error(e.message ?? 'export worker failed'));
      worker.postMessage(request, request.pcm.map((p) => p.buffer));
    });
  } finally {
    worker.terminate();
  }
}

export function downloadBytes(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export type { Track };
