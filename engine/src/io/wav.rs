//! WAV read/write (16/24-bit PCM and 32-bit IEEE float) per spec.

#[derive(Debug, Clone, PartialEq)]
pub enum WavError {
    NotRiff,
    NotWave,
    MissingFmt,
    MissingData,
    UnsupportedFormat(u16),
    UnsupportedBits(u16),
    Truncated,
}

/// Decoded WAV: interleaved samples, one `num_channels`-sized frame per
/// sample period.
#[derive(Clone, Debug, PartialEq)]
pub struct WavData {
    pub sample_rate: u32,
    pub num_channels: usize,
    pub samples: Vec<f32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WavBits {
    I16,
    I24,
    F32,
}

impl WavBits {
    fn bytes_per_sample(self) -> usize {
        match self {
            WavBits::I16 => 2,
            WavBits::I24 => 3,
            WavBits::F32 => 4,
        }
    }
}

fn le_u16(b: &[u8]) -> u16 {
    u16::from_le_bytes([b[0], b[1]])
}

fn le_u32(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

/// Parse a RIFF/WAVE file supporting PCM 16/24-bit and IEEE float 32-bit.
pub fn read_wav(data: &[u8]) -> Result<WavData, WavError> {
    if data.len() < 12 || &data[0..4] != b"RIFF" {
        return Err(WavError::NotRiff);
    }
    if &data[8..12] != b"WAVE" {
        return Err(WavError::NotWave);
    }
    let mut fmt: Option<(u16, u32, u16, u16)> = None; // (format, rate, channels, bits)
    let mut data_chunk: Option<&[u8]> = None;
    let mut pos = 12usize;
    while pos + 8 <= data.len() {
        let id = &data[pos..pos + 4];
        let size = le_u32(&data[pos + 4..pos + 8]) as usize;
        let body_start = pos + 8;
        if body_start + size > data.len() {
            return Err(WavError::Truncated);
        }
        let body = &data[body_start..body_start + size];
        match id {
            b"fmt " => {
                if body.len() < 16 {
                    return Err(WavError::Truncated);
                }
                fmt = Some((
                    le_u16(&body[0..2]),
                    le_u32(&body[4..8]),
                    le_u16(&body[2..4]),
                    le_u16(&body[14..16]),
                ));
            }
            b"data" => data_chunk = Some(body),
            _ => {}
        }
        pos = body_start + size + (size & 1); // chunks are word-aligned
    }
    let (code, sample_rate, channels, bits) = fmt.ok_or(WavError::MissingFmt)?;
    let bytes = data_chunk.ok_or(WavError::MissingData)?;
    let channels = channels.max(1) as usize;
    let bps = match (code, bits) {
        (1, 16) | (3, 32) => bits as usize / 8,
        (1, 24) => 3,
        (1, other) => return Err(WavError::UnsupportedBits(other)),
        (c, _) => return Err(WavError::UnsupportedFormat(c)),
    };
    let frame_bytes = bps * channels;
    let frames = bytes.len() / frame_bytes;
    let mut samples = Vec::with_capacity(frames * channels);
    for f in 0..frames {
        for c in 0..channels {
            let o = f * frame_bytes + c * bps;
            let v = match (code, bits) {
                (1, 16) => i16::from_le_bytes([bytes[o], bytes[o + 1]]) as f32 / 32768.0,
                (1, 24) => {
                    let raw = (bytes[o] as i32)
                        | ((bytes[o + 1] as i32) << 8)
                        | ((bytes[o + 2] as i32) << 16);
                    let signed = if raw & 0x0080_0000 != 0 {
                        raw - 0x0100_0000
                    } else {
                        raw
                    };
                    signed as f32 / 8_388_608.0
                }
                (_, 32) => f32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]),
                _ => unreachable!("bps matched above"),
            };
            samples.push(v);
        }
    }
    Ok(WavData {
        sample_rate,
        num_channels: channels,
        samples,
    })
}

/// Encode interleaved samples to a WAV byte buffer. Integer formats clamp to
/// [-1, 1].
pub fn write_wav(samples: &[f32], sample_rate: u32, num_channels: usize, bits: WavBits) -> Vec<u8> {
    let channels = num_channels.max(1);
    let bps = bits.bytes_per_sample();
    let data_size = samples.len() * bps;
    let audio_format: u16 = match bits {
        WavBits::F32 => 3,
        _ => 1,
    };
    let block_align = (channels * bps) as u16;
    let byte_rate = sample_rate * block_align as u32;
    let mut out = Vec::with_capacity(44 + data_size);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_size) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&audio_format.to_le_bytes());
    out.extend_from_slice(&(channels as u16).to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&(bps as u16 * 8).to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_size as u32).to_le_bytes());
    match bits {
        WavBits::I16 => {
            for v in samples {
                let c = v.clamp(-1.0, 1.0);
                out.extend_from_slice(&((c * 32767.0).round() as i16).to_le_bytes());
            }
        }
        WavBits::I24 => {
            for v in samples {
                let c = v.clamp(-1.0, 1.0);
                let q = (c * 8_388_607.0).round() as i32;
                out.push(q as u8);
                out.push((q >> 8) as u8);
                out.push((q >> 16) as u8);
            }
        }
        WavBits::F32 => {
            for v in samples {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
    }
    out
}
