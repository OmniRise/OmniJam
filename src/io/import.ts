/**
 * Audio import: decode any browser-supported format (WAV/MP3/OGG/FLAC) via
 * decodeAudioData and downmix to mono PCM for a timeline clip.
 */

import { SAMPLE_RATE, newClipId, type Clip } from '../state/project.js';

/** Decode a file to mono PCM at the project sample rate. */
export async function decodeToClip(file: File, name?: string): Promise<Clip> {
  const bytes = await file.arrayBuffer();
  // OfflineAudioContext at the project rate: decodeAudioData resamples to the
  // context rate, so clips always land at 48 kHz.
  const offline = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const buffer = await offline.decodeAudioData(bytes);
  const mono = downmix(buffer);
  const base = name ?? file.name.replace(/\.[^.]+$/, '');
  return {
    id: newClipId(),
    name: base.slice(0, 40) || 'Imported',
    start: 0,
    pcm: mono,
    gain: 1,
    trimStart: 0,
    trimEnd: 0,
    fadeInMs: 0,
    fadeOutMs: 0,
  };
}

/** True when a dropped/selected file looks like audio the browser can decode. */
export function isAudioFile(file: { name: string; type: string }): boolean {
  if (file.type.startsWith('audio/')) return true;
  return /\.(wav|mp3|ogg|oga|flac|m4a|aac|opus|webm)$/i.test(file.name);
}

// ----- midi -----
/** True when a dropped/selected file is a Standard MIDI File (.mid/.midi). */
export function isMidiFile(file: { name: string; type: string }): boolean {
  return /\.(mid|midi)$/i.test(file.name);
}

// ----- timeline grid -----
/**
 * Track name derived from a dropped audio file (the clip keeps the full
 * name WITH extension — decodeFile law; the track drops the extension).
 * Falls back when the base is empty (a '.wav' drop) and caps the length.
 */
export function trackNameFromFile(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').trim();
  if (base === '') return 'Imported';
  return base.slice(0, 32);
}

/** True when a dropped file is a saved OmniJam project (open path, not import). */
export function isProjectFile(file: { name: string; type: string }): boolean {
  return /\.omnijam$/i.test(file.name);
}

/**
 * Split a dropped FileList into project files (open path), MIDI files
 * (import-as-MIDI-tracks path) and audio files (import path), order
 * preserved within each group. The first project file wins when several are
 * dropped at once — a window drop opens ONE project.
 */
export function splitDroppedFiles(files: ArrayLike<File>): { projects: File[]; audio: File[]; midi: File[] } {
  const list = Array.from(files);
  return {
    projects: list.filter(isProjectFile),
    audio: list.filter((f) => !isProjectFile(f) && !isMidiFile(f) && isAudioFile(f)),
    midi: list.filter((f) => !isProjectFile(f) && isMidiFile(f)),
  };
}

/** Average all channels of an AudioBuffer into one mono Float32Array. */
export function downmix(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels;
  if (channels === 1) return buffer.getChannelData(0).slice();
  const out = new Float32Array(buffer.length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < out.length; i++) {
      out[i] += data[i] / channels;
    }
  }
  return out;
}
