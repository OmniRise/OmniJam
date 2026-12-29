/**
 * Minimal WAV toolkit for the export dialog: parse our own RIFF output,
 * trim to a sample range, downmix to mono, and encode PCM (16/24-bit)
 * without going back through the engine.
 */

export interface WavInfo {
  channels: number;
  sampleRate: number;
  bits: number;
  /** Samples per channel in the data chunk. */
  frames: number;
  /** Interleaved data chunk bytes (a view into the input). */
  data: Uint8Array;
}

/** Parse a linear-PCM RIFF/WAVE file written by this app or the engine. */
export function parseWav(bytes: Uint8Array): WavInfo {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12) throw new Error('WAV too small');
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'RIFF') {
    throw new Error('not a RIFF file');
  }
  let pos = 12;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataLength = 0;
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const size = view.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      channels = view.getUint16(pos + 10, true);
      sampleRate = view.getUint32(pos + 12, true);
      bits = view.getUint16(pos + 22, true);
    } else if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.min(size, bytes.length - dataOffset);
    }
    pos += 8 + size + (size % 2);
  }
  if (dataOffset < 0 || channels < 1 || bits % 8 !== 0) throw new Error('unsupported WAV layout');
  return {
    channels,
    sampleRate,
    bits,
    frames: Math.floor(dataLength / channels / (bits / 8)),
    data: bytes.subarray(dataOffset, dataOffset + dataLength),
  };
}

function writeAscii(bytes: Uint8Array, pos: number, text: string): void {
  for (let i = 0; i < text.length; i++) bytes[pos + i] = text.charCodeAt(i);
}

/** Build a 16/24-bit stereo (or mono when right is null) RIFF/WAVE file. */
export function encodeWav(
  left: Float32Array,
  right: Float32Array | null,
  sampleRate: number,
  bits: 16 | 24,
): Uint8Array {
  const channels = right === null ? 1 : 2;
  const bytesPer = bits / 8;
  const frames = left.length;
  const dataLength = frames * channels * bytesPer;
  const out = new Uint8Array(44 + dataLength);
  const view = new DataView(out.buffer);
  writeAscii(out, 0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(out, 8, 'WAVE');
  writeAscii(out, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPer, true);
  view.setUint16(32, channels * bytesPer, true);
  view.setUint16(34, bits, true);
  writeAscii(out, 36, 'data');
  view.setUint32(40, dataLength, true);

  const clip = (v: number): number => Math.max(-1, Math.min(1, v));
  let pos = 44;
  if (bits === 16) {
    for (let f = 0; f < frames; f++) {
      view.setInt16(pos, Math.round(clip(left[f]) * 32767), true);
      pos += 2;
      if (right !== null) {
        view.setInt16(pos, Math.round(clip(right[f]) * 32767), true);
        pos += 2;
      }
    }
  } else {
    for (let f = 0; f < frames; f++) {
      const l = Math.round(clip(left[f]) * 8388607);
      view.setUint8(pos, l & 0xff);
      view.setUint8(pos + 1, (l >> 8) & 0xff);
      view.setUint8(pos + 2, (l >> 16) & 0xff);
      pos += 3;
      if (right !== null) {
        const r = Math.round(clip(right[f]) * 8388607);
        view.setUint8(pos, r & 0xff);
        view.setUint8(pos + 1, (r >> 8) & 0xff);
        view.setUint8(pos + 2, (r >> 16) & 0xff);
        pos += 3;
      }
    }
  }
  return out;
}

/** Cut a WAV to `[startSample, endSample)` by slicing its data chunk. */
export function trimWav(bytes: Uint8Array, startSample: number, endSample: number): Uint8Array {
  const info = parseWav(bytes);
  const bytesPer = info.bits / 8;
  const start = Math.max(0, Math.min(startSample, info.frames)) * info.channels * bytesPer;
  const end = Math.max(start / info.channels / bytesPer, Math.min(endSample, info.frames)) * info.channels * bytesPer;
  const data = info.data.subarray(start, Math.max(start + 1, end));
  const out = new Uint8Array(44 + data.length);
  const view = new DataView(out.buffer);
  writeAscii(out, 0, 'RIFF');
  view.setUint32(4, 36 + data.length, true);
  writeAscii(out, 8, 'WAVE');
  writeAscii(out, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, info.channels, true);
  view.setUint32(24, info.sampleRate, true);
  view.setUint32(28, info.sampleRate * info.channels * bytesPer, true);
  view.setUint16(32, info.channels * bytesPer, true);
  view.setUint16(34, info.bits, true);
  writeAscii(out, 36, 'data');
  view.setUint32(40, data.length, true);
  out.set(data, 44);
  return out;
}

/** Average a stereo WAV's channels into a mono WAV, keeping the bit depth. */
export function wavToMono(bytes: Uint8Array): Uint8Array {
  const info = parseWav(bytes);
  if (info.channels === 1) return bytes;
  const bytesPer = info.bits / 8;
  const left = new Float32Array(info.frames);
  const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
  for (let f = 0; f < info.frames; f++) {
    const base = f * info.channels * bytesPer;
    let sum = 0;
    for (let c = 0; c < info.channels; c++) {
      const off = base + c * bytesPer;
      if (bytesPer === 2) sum += view.getInt16(off, true) / 32767;
      else {
        const raw = view.getUint8(off) | (view.getUint8(off + 1) << 8) | (view.getUint8(off + 2) << 16);
        sum += (raw << 8) / 2147483647;
      }
    }
    left[f] = sum / info.channels;
  }
  return encodeWav(left, null, info.sampleRate, info.bits === 24 ? 24 : 16);
}
