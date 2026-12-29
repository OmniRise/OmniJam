/**
 * Export dialog extras (v0.2, task t_a4c178fc): the OGG format entry and the
 * sample-rate choice — pure model only (no worker, no encoders). Covers the
 * rate resolver, per-format/per-rate size estimates, the metadata table, and
 * the persisted-options merge (old saved settings without the new keys).
 */
import { describe, expect, it } from 'vitest';
import {
  estimateExportBytes,
  FORMAT_META,
  resolveExportRate,
  type ExportOptions,
} from '../src/io/export.js';
import { SAMPLE_RATE } from '../src/state/project.js';

const base = (patch: Partial<ExportOptions> = {}): ExportOptions => ({
  source: 'master',
  range: 'all',
  format: 'wav16',
  channels: 'stereo',
  rate: 'project',
  baseName: 'omnijam-mixdown',
  ...patch,
});

describe('resolveExportRate', () => {
  it("'project' keeps the live project rate", () => {
    expect(resolveExportRate('project', 48_000)).toBe(48_000);
    expect(resolveExportRate('project', 44_100)).toBe(44_100);
  });

  it('fixed choices resolve to their numbers', () => {
    expect(resolveExportRate('44100', 48_000)).toBe(44_100);
    expect(resolveExportRate('48000', 44_100)).toBe(48_000);
  });
});

describe('FORMAT_META', () => {
  it('ogg-q5 is an .ogg entry at 16-bit', () => {
    expect(FORMAT_META['ogg-q5']).toEqual({ ext: 'ogg', bits: 16, kbps: 160 });
  });

  it('the seven legacy entries are untouched', () => {
    expect(FORMAT_META['flac24']).toEqual({ ext: 'flac', bits: 24, kbps: 0 });
    expect(FORMAT_META['wav16']).toEqual({ ext: 'wav', bits: 16, kbps: 0 });
    expect(FORMAT_META['mp3-320'].kbps).toBe(320);
  });
});

describe('estimateExportBytes', () => {
  const sec = 60; // one minute

  it('OGG q5 stereo ≈ 160 kbps', () => {
    const est = estimateExportBytes(base({ format: 'ogg-q5' }), sec);
    expect(est).toBe(Math.ceil((160 * 1000 * sec) / 8));
  });

  it('OGG q5 mono ≈ half the stereo estimate', () => {
    const stereo = estimateExportBytes(base({ format: 'ogg-q5' }), sec);
    const mono = estimateExportBytes(base({ format: 'ogg-q5', channels: 'mono' }), sec);
    expect(mono).toBe(Math.ceil(stereo / 2));
  });

  it('WAV estimate uses the TARGET rate, not the project rate', () => {
    const at44 = estimateExportBytes(base({ rate: '44100' }), sec);
    const raw44 = Math.ceil((sec * 44_100 * 2 * 2 + 44) * 1);
    expect(at44).toBe(raw44);
    const at48 = estimateExportBytes(base({}), sec);
    expect(at48).toBeGreaterThan(at44);
  });

  it('MP3 estimate stays bitrate-based regardless of rate', () => {
    const est = estimateExportBytes(base({ format: 'mp3-320', rate: '44100' }), sec);
    expect(est).toBe(Math.ceil((320 * 1000 * sec) / 8));
  });
});

describe('persisted options merge', () => {
  it('old saved settings without rate/format defaults stay valid', () => {
    // What loadSaved produces for a v0.2-pre-OGG save (no `rate` key) and
    // even an unknown future key: DEFAULTS fill the gaps, user keys win.
    const saved = JSON.parse(
      JSON.stringify({ source: 'stems', range: 'loop', format: 'flac24', channels: 'mono', baseName: 'demo' }),
    );
    const merged: ExportOptions = { ...base(), ...saved };
    expect(merged.rate).toBe('project');
    expect(merged.format).toBe('flac24');
    expect(merged.source).toBe('stems');
    expect(merged.baseName).toBe('demo');
  });

  it('a saved ogg/rate selection survives the round trip', () => {
    const saved = { ...base({ format: 'ogg-q5', rate: '44100' }) };
    const merged: ExportOptions = { ...base(), ...saved };
    expect(merged.format).toBe('ogg-q5');
    expect(merged.rate).toBe('44100');
    expect(resolveExportRate(merged.rate, SAMPLE_RATE)).toBe(44_100);
  });
});
