/**
 * ----- templates ----- (v0.3-W10) Project templates: shipped files,
 * embedded loader copies and open-project-path validation.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseProjectFileText } from '../src/io/project-file.js';
import { TEMPLATES, loadTemplate, type TemplateDef } from '../src/io/templates.js';

const tplDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'templates');

const byId = (id: TemplateDef['id']): TemplateDef => {
  const t = TEMPLATES.find((x) => x.id === id);
  if (t === undefined) throw new Error(`missing template ${id}`);
  return t;
};

describe('project templates (v0.3-W10)', () => {
  it('ships exactly the three starter templates with unique ids', () => {
    expect(TEMPLATES.map((t) => t.id)).toEqual(['empty', 'drums-beat', 'keys-sketch']);
    expect(new Set(TEMPLATES.map((t) => t.fileName)).size).toBe(3);
  });

  it('embedded loader copies are byte-identical to the shipped files', () => {
    for (const t of TEMPLATES) {
      const disk = readFileSync(join(tplDir, t.fileName), 'utf8');
      expect(disk).toBe(t.text);
    }
  });

  it('every template parses through the open-project path', () => {
    for (const t of TEMPLATES) {
      const res = parseOf(t);
      expect(res.ok, `${t.fileName} must parse`).toBe(true);
    }
  });

  it('empty template opens zero-track', () => {
    const res = parseOf(byId('empty'));
    if (!res.ok) throw new Error(res.error.message);
    expect(res.project.tracks).toHaveLength(0);
  });

  it('drums template carries a GM-mapped kick/snare/hat pattern on the percussion channel', () => {
    const res = parseOf(byId('drums-beat'));
    if (!res.ok) throw new Error(res.error.message);
    const [track] = res.project.tracks;
    expect(track.kind).toBe('midi');
    expect(track.name).toBe('Drums');
    expect(track.midiClips).toHaveLength(1);
    const events = track.midiClips![0].events;
    expect(events.length).toBeGreaterThan(0);
    const on = events.filter((e) => e.kind === 'note_on');
    expect(on.some((e) => e.channel === 9 && e.byte1 === 36), 'kick 36').toBe(true);
    expect(on.some((e) => e.channel === 9 && e.byte1 === 38), 'snare 38').toBe(true);
    expect(on.some((e) => e.channel === 9 && e.byte1 === 42), 'closed hat 42').toBe(true);
    expect(on.some((e) => e.channel === 9 && e.byte1 === 46), 'open hat 46').toBe(true);
    for (const e of events) {
      expect(['note_on', 'note_off']).toContain(e.kind);
      expect(e.tick).toBeLessThanOrEqual(3840); // 2 bars @ 120 BPM, PPQ 480
    }
    const offs = new Set(events.filter((e) => e.kind === 'note_off').map((e) => e.byte1));
    for (const e of on) expect(offs.has(e.byte1), `note ${e.byte1} has an off`).toBe(true);
  });

  it('keys template carries the Am F C G piano chords', () => {
    const res = parseOf(byId('keys-sketch'));
    if (!res.ok) throw new Error(res.error.message);
    const [track] = res.project.tracks;
    expect(track.kind).toBe('midi');
    expect(track.name).toBe('Keys');
    const events = track.midiClips![0].events;
    const ons = events.filter((e) => e.kind === 'note_on');
    const offs = events.filter((e) => e.kind === 'note_off');
    expect(ons.length).toBe(12); // 4 bars × 3 notes
    expect(offs.length).toBe(12);
    // One chord per bar; every note lands on a bar start (tick % 1920 == 0):
    // Am 57/60/64, F 53/57/60, C 55/60/64, G 55/59/62.
    expect(
      ons
        .filter((e) => e.tick % 1920 === 0)
        .map((e) => e.byte1)
        .sort((a, b) => a - b),
    ).toEqual([53, 55, 55, 57, 57, 59, 60, 60, 60, 62, 64, 64]);
    for (const e of events) expect(e.tick).toBeLessThanOrEqual(7560);
    for (const e of events) {
      expect(e.byte1).toBeGreaterThanOrEqual(21);
      expect(e.byte1).toBeLessThanOrEqual(108);
    }
  });

  it('loadTemplate returns parsed projects and null for unknown ids', () => {
    for (const t of TEMPLATES) {
      const res = loadTemplate(t.id);
      expect(res).not.toBeNull();
      expect(res!.ok).toBe(true);
    }
    expect(loadTemplate('not-a-template')).toBeNull();
  });

  it('manifest patch hints reference real starter patches', () => {
    // Engine instruments.rs: 0 piano, 1 e-piano, 2 strings, 3 bass, 4 drums.
    for (const t of TEMPLATES) {
      for (const p of t.patches) {
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThanOrEqual(4);
      }
    }
    expect(byId('drums-beat').patches).toEqual([4]);
    expect(byId('keys-sketch').patches).toEqual([0]);
    expect(byId('empty').patches).toEqual([]);
  });
});

/** Parse through the production entry (same call the Open path makes). */
function parseOf(t: TemplateDef) {
  return parseProjectFileText(t.text, t.fileName);
}
