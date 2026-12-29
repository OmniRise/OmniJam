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
