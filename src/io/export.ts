/**
 * Export orchestration: WAV via the offline engine worker, MP3 320 kbps via
 * the lamejs encoder running on the interleaved mixdown.
 */

import { BLOCK_SIZE, SAMPLE_RATE, engineClipsOf, projectLength, type Project, type Track } from '../state/project.js';
import { parseWav, trimWav, wavToMono } from './wav.js';
import { encodeFlac } from './flac.js';
import { exportSmfFormat1 } from './midi.js';
import type { ExportRequest, ExportResponse } from './export-worker.js';

export type ExportFormat = 'wav16' | 'wav24' | 'mp3';

/** Render the offline mixdown in the engine worker. */
export async function renderMixdown(project: Project): Promise<Uint8Array> {
  return renderWav(project, projectLength(project.tracks, project.tempo), 16, SAMPLE_RATE);
}

/** Parse our WAV output into interleaved 16-bit stereo for the MP3 encoder. */
export function decodeWavToInterleaved(bytes: Uint8Array): { data: Int16Array; sampleRate: number } {
  const info = parseWav(bytes);
  if (info.bits !== 16) throw new Error('MP3 encode needs 16-bit source audio');
  const src = new Int16Array(info.data.buffer, info.data.byteOffset, Math.floor(info.data.length / 2));
  if (info.channels === 2) return { data: new Int16Array(src), sampleRate: info.sampleRate };
  // Mono source: duplicate the channel for the stereo MP3 encoder.
  const half = src.length;
  const out = new Int16Array(half * 2);
  for (let i = 0; i < half; i++) {
    out[2 * i] = src[i];
    out[2 * i + 1] = src[i];
  }
  return { data: out, sampleRate: info.sampleRate };
}

/** Parse our WAV output into planar float channels for the FLAC encoder. */
export function decodeWavToPlanarFloat(bytes: Uint8Array): { left: Float32Array; right: Float32Array } {
  const info = parseWav(bytes);
  if (info.channels !== 1 && info.channels !== 2) throw new Error('FLAC encode needs mono/stereo source audio');
  const bytesPer = info.bits / 8;
  const frames = info.frames;
  const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
  const scale = info.bits === 24 ? 8388607 : 32767;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const base = i * info.channels * bytesPer;
    left[i] = readSigned(view, base, bytesPer) / scale;
    right[i] = info.channels === 2 ? readSigned(view, base + bytesPer, bytesPer) / scale : left[i];
  }
  return { left, right };
}

/** Signed little-endian sample read at byte offset (16- or 24-bit). */
function readSigned(view: DataView, off: number, bytesPer: number): number {
  if (bytesPer === 2) return view.getInt16(off, true);
  const v = view.getUint8(off) | (view.getUint8(off + 1) << 8) | (view.getUint8(off + 2) << 16);
  return v << 8 >> 8;
}

/** Encode interleaved 16-bit PCM to MP3 (lamejs). */
export async function encodeMp3(
  interleaved: Int16Array,
  sampleRate: number,
  onProgress?: (frac: number) => void,
  kbps = 320,
): Promise<Uint8Array> {
  const lamejs = await import('@breezystack/lamejs');
  const encoder = new lamejs.Mp3Encoder(2, sampleRate, kbps);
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
  return renderWav(project, len, bits, SAMPLE_RATE);
}

/**
 * Render `len` samples through the engine worker as WAV bytes. The engine
 * renders at the project rate; when `targetRate` differs it performs REAL
 * sample-rate conversion (windowed-sinc) before writing the WAV, so the
 * header rate and frame count match the target exactly.
 * `soloTrack` renders one track in isolation (its own params, all others
 * muted, mute/solo flags ignored) — the stems export path.
 */
async function renderWav(
  project: Project,
  len: number,
  bits: 16 | 24 | 32,
  targetRate: number,
  soloTrack?: number,
): Promise<Uint8Array> {
  const worker = new Worker(new URL('./export-worker.ts', import.meta.url), { type: 'module' });
  try {
    const request: ExportRequest = {
      type: 'export',
      sampleRate: SAMPLE_RATE,
      targetRate,
      tracks: project.tracks.length,
      block: BLOCK_SIZE,
      // Clips, not composed PCM: fades/trim/crossfades are baked per clip by
      // engineClipsOf (the same helper the realtime push uses) and the
      // worker's engine applies per-clip gain itself (add_track_clip), so
      // exports share the realtime audio truth. No transfer list —
      // structured clone copies the buffers, keeping the live project's PCM
      // (and every history snapshot sharing it) intact.
      clips: project.tracks.map((t) => engineClipsOf(t)),
      params: project.tracks.map((t, i) => ({
        gain: t.gain,
        pan: t.pan,
        mute: soloTrack === undefined ? t.mute : i !== soloTrack,
        solo: soloTrack === undefined ? t.solo : false,
      })),
      fx: project.tracks.map((t) => t.fx),
      projectLen: len,
      bits,
    };
    return await new Promise<Uint8Array>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<ExportResponse>) => {
        if (event.data?.type === 'export') resolve(event.data.bytes);
      };
      worker.onerror = (e) => reject(new Error(e.message ?? 'export worker failed'));
      worker.postMessage(request);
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

// ----- export dialog pipeline -----

export type ExportSource = 'master' | 'stems';
export type ExportRange = 'all' | 'loop';
export type DialogFormat = 'wav16' | 'wav24' | 'mp3-128' | 'mp3-192' | 'mp3-320' | 'flac16' | 'flac24' | 'ogg-q5' | 'midi';
export type ExportChannels = 'stereo' | 'mono';
/** Export sample rate: the project rate as-is, or a real SRC to a fixed rate. */
export type ExportRate = 'project' | '44100' | '48000';

/** Numeric target rate for an export: 'project' keeps the live project rate. */
export function resolveExportRate(rate: ExportRate, projectRate: number): number {
  if (rate === 'project') return projectRate;
  return Number(rate);
}

export interface ExportOptions {
  source: ExportSource;
  range: ExportRange;
  format: DialogFormat;
  channels: ExportChannels;
  rate: ExportRate;
  baseName: string;
}

// ----- export presets -----
/** One-click settings bundle for the dialog's preset chips. `patch` never
 * touches `baseName` — a preset must not clobber the user's file name. */
export interface ExportPreset {
  id: string;
  label: string;
  patch: Omit<ExportOptions, 'baseName'>;
}

/** The built-in chips (research doc row 3). The 'Last used' chip is NOT a
 * constant — it reads the persisted last-run settings in the dialog. */
export const EXPORT_PRESETS: ExportPreset[] = [
  {
    id: 'master-wav-48-24',
    label: 'Master WAV 48k/24',
    patch: { source: 'master', range: 'all', format: 'wav24', channels: 'stereo', rate: '48000' },
  },
  {
    id: 'stems-wav',
    label: 'Stems WAV',
    // Project rate: stems go to another DAW — no resampling, full quality.
    patch: { source: 'stems', range: 'all', format: 'wav24', channels: 'stereo', rate: 'project' },
  },
  {
    id: 'mp3-320',
    label: 'MP3 320',
    patch: { source: 'master', range: 'all', format: 'mp3-320', channels: 'stereo', rate: 'project' },
  },
];

/** Fill the dialog fields from a preset patch in one click. A preset cannot
 * select the loop range without a usable loop region — it degrades to the
 * whole project (same rule the Time-range Segmented already enforces).
 * Manual field picks after this keep working unchanged: this returns a plain
 * patch the dialog merges through its existing `set`. */
export function applyExportPreset(
  patch: Partial<Omit<ExportOptions, 'baseName'>>,
  loopUsable: boolean,
): Partial<ExportOptions> {
  const out: Partial<ExportOptions> = { ...patch };
  if (out.range === 'loop' && !loopUsable) out.range = 'all';
  return out;
}

export interface ExportedFile {
  name: string;
  bytes: Uint8Array;
}

export interface ExportProgress {
  /** 0..1, or -1 while indeterminate (single offline render). */
  frac: number;
  label: string;
}

const slug = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || 'track';

export const FORMAT_META: Record<DialogFormat, { ext: string; bits: 16 | 24; kbps: number }> = {
  'wav16': { ext: 'wav', bits: 16, kbps: 0 },
  'wav24': { ext: 'wav', bits: 24, kbps: 0 },
  'mp3-128': { ext: 'mp3', bits: 16, kbps: 128 },
  'mp3-192': { ext: 'mp3', bits: 16, kbps: 192 },
  'mp3-320': { ext: 'mp3', bits: 16, kbps: 320 },
  'flac16': { ext: 'flac', bits: 16, kbps: 0 },
  'flac24': { ext: 'flac', bits: 24, kbps: 0 },
  'ogg-q5': { ext: 'ogg', bits: 16, kbps: 160 },
  // ----- midi -----: a .mid carries events, not audio — the audio fields
  // (channels/rate/loop trim) do not apply; exportProjectEx routes the branch.
  'midi': { ext: 'mid', bits: 16, kbps: 0 },
};

/** Rough output size for the dialog footer. */
export function estimateExportBytes(opts: ExportOptions, durationSec: number): number {
  if (opts.format === 'midi') {
    // Events, not samples: ~100 bytes per second of music is a safe ceiling
    // for the footer estimate (real files are usually smaller).
    return Math.ceil(200 + durationSec * 100);
  }
  const rate = resolveExportRate(opts.rate, SAMPLE_RATE);
  const ch = opts.channels === 'mono' ? 1 : 2;
  if (opts.format.startsWith('mp3')) {
    return Math.ceil((FORMAT_META[opts.format].kbps * 1000 * durationSec) / 8);
  }
  if (opts.format === 'ogg-q5') {
    // Vorbis q5 VBR: ~160 kbps per stereo pair, roughly halved for mono.
    const kbps = ch === 1 ? 80 : 160;
    return Math.ceil((kbps * 1000 * durationSec) / 8);
  }
  const bits = opts.format === 'wav24' || opts.format === 'flac24' ? 24 : 16;
  // FLAC is lossless compressed; ~60% of raw PCM is a decent ballpark.
  const flacFactor = opts.format.startsWith('flac') ? 0.6 : 1;
  return Math.ceil((durationSec * rate * ch * (bits / 8) + 44) * flacFactor);
}

/**
 * Full export for the dialog: master mixdown or per-track stems, optional
 * loop-range trim, stereo/mono, WAV 16/24, MP3 at the chosen bitrate, FLAC
 * 16/24 or OGG Vorbis q5 — at the project rate or REAL-converted to 44.1k.
 * Non-destructive: renders copies through the engine, never touches the
 * project. Reports progress; checks `aborted` between files.
 */
export async function exportProjectEx(
  project: Project,
  opts: ExportOptions,
  onProgress: (p: ExportProgress) => void,
  aborted: () => boolean,
): Promise<{ files: ExportedFile[]; skipped: string[] }> {
  // ----- midi ----- (v0.3-M1): MIDI export renders EVENTS, not audio. One
  // .mid from the MIDI tracks only; audio tracks are NOT converted (their
  // names come back in `skipped` so the dialog states it plainly). Range,
  // channels and sample rate do not apply — the whole project exports.
  if (opts.format === 'midi') {
    if (aborted()) throw new Error('Export cancelled');
    onProgress({ frac: -1, label: 'Rendering MIDI file…' });
    const result = exportSmfFormat1(project);
    if (!result.ok) throw new Error(result.message);
    return {
      files: [{ name: `${opts.baseName}.mid`, bytes: result.bytes }],
      skipped: project.tracks
        .filter((t) => t.kind !== 'midi' && t.clips.length > 0)
        .map((t) => t.name),
    };
  }
  const meta = FORMAT_META[opts.format];
  const projRate = SAMPLE_RATE;
  const targetRate = resolveExportRate(opts.rate, projRate);
  const len = projectLength(project.tracks, project.tempo);
  const useLoop = opts.range === 'loop' && project.loop.end > project.loop.start;
  const rangeEnd = useLoop ? project.loop.end : len;
  const rangeStart = useLoop ? project.loop.start : 0;
  // Loop bounds are project-rate samples; the engine renders/converts to
  // targetRate first, so the trim window converts with them.
  const trimStart = Math.round(rangeStart * targetRate / projRate);
  const trimEnd = Math.round(rangeEnd * targetRate / projRate);
  const targets =
    opts.source === 'stems'
      ? project.tracks.map((t, i) => ({ i, name: t.name })).filter(({ i }) => project.tracks[i].clips.length > 0)
      : [{ i: -1, name: 'mixdown' }];
  const skipped =
    opts.source === 'stems'
      ? project.tracks.filter((t) => t.clips.length === 0).map((t) => t.name)
      : [];
  const files: ExportedFile[] = [];

  for (let n = 0; n < targets.length; n++) {
    if (aborted()) throw new Error('Export cancelled');
    const target = targets[n];
    const label =
      target.i === -1 ? 'Rendering mixdown…' : `Rendering ${target.name} (${n + 1}/${targets.length})…`;
    onProgress({ frac: targets.length === 1 ? -1 : n / targets.length, label });
    let bytes = await renderWav(project, rangeEnd, meta.bits, targetRate, target.i === -1 ? undefined : target.i);
    if (useLoop) {
      onProgress({ frac: targets.length === 1 ? -1 : (n + 0.35) / targets.length, label: 'Trimming to loop range…' });
      bytes = trimWav(bytes, trimStart, trimEnd);
    }
    if (opts.channels === 'mono') {
      onProgress({ frac: targets.length === 1 ? -1 : (n + 0.6) / targets.length, label: 'Downmixing to mono…' });
      bytes = wavToMono(bytes);
    }
    if (aborted()) throw new Error('Export cancelled');
    const name =
      target.i === -1 ? `${opts.baseName}.${meta.ext}` : `${opts.baseName}-${slug(target.name)}.${meta.ext}`;
    if (meta.ext === 'mp3') {
      onProgress({ frac: targets.length === 1 ? 0 : (n + 0.7) / targets.length, label: `Encoding MP3 (${meta.kbps} kbps)…` });
      const { data, sampleRate } = decodeWavToInterleaved(bytes);
      bytes = await encodeMp3(data, sampleRate, (f) => {
        const base = targets.length === 1 ? 0 : (n + 0.7) / targets.length;
        const span = targets.length === 1 ? 1 : 0.3 / targets.length;
        onProgress({ frac: base + f * span, label: `Encoding MP3 (${meta.kbps} kbps)…` });
      }, meta.kbps);
    }
    if (meta.ext === 'flac') {
      onProgress({ frac: targets.length === 1 ? 0 : (n + 0.7) / targets.length, label: `Encoding FLAC (${meta.bits}-bit)…` });
      const planar = decodeWavToPlanarFloat(bytes);
      bytes = await encodeFlac(planar, {
        bitsPerSample: meta.bits,
        level: 5,
        sampleRate: targetRate,
        onProgress: (f) => {
          const base = targets.length === 1 ? 0 : (n + 0.7) / targets.length;
          const span = targets.length === 1 ? 1 : 0.3 / targets.length;
          onProgress({ frac: base + f * span, label: `Encoding FLAC (${meta.bits}-bit)…` });
        },
      });
    }
    if (meta.ext === 'ogg') {
      const mono = opts.channels === 'mono';
      const qLabel = `Encoding OGG (Vorbis q5${mono ? ', mono' : ', ≈160 kbps'})…`;
      onProgress({ frac: targets.length === 1 ? 0 : (n + 0.7) / targets.length, label: qLabel });
      // Dynamic import of the WRAPPER (not the package): ogg.ts statically
      // imports the encoder, which tree-shakes the mp3 blob — this chunk
      // loads once, on the first OGG export, never at boot.
      const planar = decodeWavToPlanarFloat(bytes);
      const { encodeOgg } = await import('./ogg.js');
      // Mono exports become REAL 1-channel Vorbis files (honest mono),
      // stereo keeps the usual two channels.
      bytes = await encodeOgg(mono ? [planar.left] : [planar.left, planar.right], {
        channels: mono ? 1 : 2,
        sampleRate: targetRate,
        vbrQuality: 5,
        onProgress: (f) => {
          const base = targets.length === 1 ? 0 : (n + 0.7) / targets.length;
          const span = targets.length === 1 ? 1 : 0.3 / targets.length;
          onProgress({ frac: base + f * span, label: qLabel });
        },
      });
    }
    if (aborted()) throw new Error('Export cancelled');
    files.push({ name, bytes });
  }
  onProgress({ frac: 1, label: `Done — ${files.length} file${files.length === 1 ? '' : 's'}` });
  return { files, skipped };
}

export type { Track };
