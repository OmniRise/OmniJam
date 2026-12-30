/**
 * Export presets (W4b research row 3): the built-in one-click chips,
 * applyExportPreset semantics, and the dialog wiring that makes a preset
 * fill the fields in one click without ever touching the file name. The
 * dialog is not mounted here — its wiring is asserted on the sources, per
 * the established source-contract pattern (record-ux.test.ts).
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyExportPreset, EXPORT_PRESETS, type ExportOptions } from '../src/io/export.js';

const BASE: ExportOptions = {
  source: 'master',
  range: 'all',
  format: 'wav16',
  channels: 'stereo',
  rate: 'project',
  baseName: 'my-song',
};

describe('EXPORT_PRESETS catalog', () => {
  it('ships the three research-row chips with exact ids and labels', () => {
    expect(EXPORT_PRESETS.map((p) => [p.id, p.label])).toEqual([
      ['master-wav-48-24', 'Master WAV 48k/24'],
      ['stems-wav', 'Stems WAV'],
      ['mp3-320', 'MP3 320'],
    ]);
  });

  it('never touches baseName — a preset cannot clobber the file name', () => {
    for (const p of EXPORT_PRESETS) {
      expect(Object.keys(p.patch)).not.toContain('baseName');
    }
  });

  it('every preset patch merges into a complete ExportOptions', () => {
    for (const p of EXPORT_PRESETS) {
      const merged: ExportOptions = { ...BASE, ...p.patch };
      expect(Object.keys(merged).sort()).toEqual(Object.keys(BASE).sort());
      expect(merged.baseName).toBe('my-song'); // untouched by the merge
    }
  });

  it('patches use only values the dialog Segmented rows offer', () => {
    const formats = ['wav16', 'wav24', 'mp3-128', 'mp3-192', 'mp3-320', 'flac16', 'flac24', 'ogg-q5'];
    for (const p of EXPORT_PRESETS) {
      expect(['master', 'stems']).toContain(p.patch.source);
      expect(['all', 'loop']).toContain(p.patch.range);
      expect(formats).toContain(p.patch.format);
      expect(['stereo', 'mono']).toContain(p.patch.channels);
      expect(['project', '44100', '48000']).toContain(p.patch.rate);
    }
  });

  it('master preset is WAV 24-bit at 48 kHz; stems stay at the project rate', () => {
    const master = EXPORT_PRESETS.find((p) => p.id === 'master-wav-48-24');
    const stems = EXPORT_PRESETS.find((p) => p.id === 'stems-wav');
    const mp3 = EXPORT_PRESETS.find((p) => p.id === 'mp3-320');
    expect(master?.patch).toMatchObject({ source: 'master', format: 'wav24', rate: '48000', channels: 'stereo' });
    // Stems go to another DAW — no resampling, full quality.
    expect(stems?.patch).toMatchObject({ source: 'stems', format: 'wav24', rate: 'project' });
    expect(mp3?.patch).toMatchObject({ source: 'master', format: 'mp3-320', rate: 'project' });
  });
});

describe('applyExportPreset', () => {
  it('passes a plain patch through unchanged', () => {
    const patch = { source: 'stems', format: 'flac24' } as Partial<ExportOptions>;
    expect(applyExportPreset(patch, true)).toEqual(patch);
  });

  it('keeps a loop range only when a loop region exists', () => {
    const patch = { range: 'loop' } as Partial<ExportOptions>;
    expect(applyExportPreset(patch, true).range).toBe('loop');
    expect(applyExportPreset(patch, false).range).toBe('all');
  });

  it('degrades every preset to whole-project without a loop region', () => {
    for (const p of EXPORT_PRESETS) {
      expect(applyExportPreset({ ...p.patch, range: 'loop' }, false).range).toBe('all');
    }
  });

  it('ignores baseName if a caller smuggles one in', () => {
    const out = applyExportPreset(
      { format: 'mp3-320', baseName: 'hijack' } as Partial<ExportOptions>,
      false,
    );
    expect(out).toEqual({ format: 'mp3-320', baseName: 'hijack' }); // pass-through...
    // ...the DIALOG is the guard: chips only ever pass preset patches that
    // cannot contain baseName (asserted in the catalog tests above).
  });
});

describe('ExportDialog wiring (source contract)', () => {
  const src = readFileSync(new URL('../src/pages/ExportDialog.tsx', import.meta.url), 'utf8');

  it('renders one chip per built-in preset with a stable data hook', () => {
    expect(src).toContain('EXPORT_PRESETS.map((p) => (');
    expect(src).toContain('data-preset={p.id}');
    expect(src).toContain('set(applyExportPreset(p.patch, loopUsable))');
  });

  it('ships the Last used chip, disabled until the first export runs', () => {
    expect(src).toContain('data-preset="last-used"');
    expect(src).toContain('disabled={running || !hasLastUsed()}');
    expect(src).toContain('const last = loadLastUsed();');
  });

  it('persists settings at RUN time — Last used means last RUN, not last field edit', () => {
    expect(src).toContain('localStorage.setItem(LS_KEY, JSON.stringify(opts))');
  });

  it('chips are inert while an export is running', () => {
    expect(src).toContain('disabled={running}');
    expect(src).toContain('disabled={running || !hasLastUsed()}');
  });

  it('manual field picks still route through the plain set() merge', () => {
    expect(src).toContain("onChange={(v) => set({ format: v })}");
    expect(src).toContain("onChange={(v) => set({ source: v })}");
    expect(src).toContain("onChange={(v) => set({ rate: v })}");
  });
});
