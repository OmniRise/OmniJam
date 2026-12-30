/**
 * W3b count-in model (record ux 2): the boolean count-in becomes a bar
 * count (0|1|2) with ONE migration point (countInBarsFrom), a generalized
 * trim (countInTrim — was hardcoded to one bar), and a UI-computed negative
 * transport readout (formatCountIn — Ableton's `-2.1.1 → 1.1.1` pattern;
 * the engine clock cannot run negative, so the display is honest math over
 * the same window the trim cuts).
 */
import { describe, expect, it } from 'vitest';
import {
  countInBarsFrom,
  countInBarsRemaining,
  countInTrim,
  formatCountIn,
  makeInitialProject,
  samplesPerBar,
  type Project,
} from '../src/state/project.js';
import { parseProjectFileText, serializeProject } from '../src/io/project-file.js';
import { makeTrack } from '../src/state/project.js';

const SR = 48000;
const BAR_120 = samplesPerBar(120); // 96000 @ 120 bpm, 48 kHz
const SPB16_120 = BAR_120 / 16;

describe('countInBarsFrom (the ONE migration point)', () => {
  it('maps the legacy boolean: true → 1 bar, false → off', () => {
    expect(countInBarsFrom(true)).toBe(1);
    expect(countInBarsFrom(false)).toBe(0);
  });

  it('passes the extended bar counts through', () => {
    expect(countInBarsFrom(0)).toBe(0);
    expect(countInBarsFrom(1)).toBe(1);
    expect(countInBarsFrom(2)).toBe(2);
  });

  it('reads anything unrecognized as the boot default (1 bar)', () => {
    expect(countInBarsFrom(undefined)).toBe(1);
    expect(countInBarsFrom(null)).toBe(1);
    expect(countInBarsFrom('2')).toBe(1);
    expect(countInBarsFrom(3)).toBe(1);
    expect(countInBarsFrom(-1)).toBe(1);
    expect(countInBarsFrom(1.5)).toBe(1);
  });

  it('boots new projects at 1 bar', () => {
    expect(makeInitialProject().countInBars).toBe(1);
  });
});

describe('countInTrim (generalized — was hardcoded to one bar)', () => {
  it('off trims nothing', () => {
    expect(countInTrim(0, 120)).toBe(0);
  });

  it('trims exactly the configured count length', () => {
    expect(countInTrim(1, 120)).toBe(BAR_120);
    expect(countInTrim(2, 120)).toBe(2 * BAR_120);
    expect(countInTrim(1, 60)).toBe(samplesPerBar(60));
  });
});

describe('formatCountIn (negative transport readout during count-in)', () => {
  it('starts a 2-bar count-in at -2.1.1 and targets 1.1.1 (Ableton pattern)', () => {
    expect(formatCountIn(0, 0, 2 * BAR_120, 120)).toBe('-2.1.1 → 1.1.1');
  });

  it('advances on the sixteenth grid, counting up through -1', () => {
    expect(formatCountIn(SPB16_120, 0, 2 * BAR_120, 120)).toBe('-2.1.2 → 1.1.1');
    expect(formatCountIn(BAR_120, 0, 2 * BAR_120, 120)).toBe('-1.1.1 → 1.1.1');
    expect(formatCountIn(2 * BAR_120 - 1, 0, 2 * BAR_120, 120)).toBe('-1.4.4 → 1.1.1');
  });

  it('bar 0 does not exist — the readout never crosses into it', () => {
    for (let s = 0; s < 2 * BAR_120; s += SPB16_120 / 2) {
      const text = formatCountIn(s, 0, 2 * BAR_120, 120);
      expect(text.startsWith('-')).toBe(true);
    }
  });

  it('a 1-bar count-in reads -1.x.x', () => {
    expect(formatCountIn(0, 0, BAR_120, 120)).toBe('-1.1.1 → 1.1.1');
    expect(formatCountIn(BAR_120 - 1, 0, BAR_120, 120)).toBe('-1.4.4 → 1.1.1');
  });

  it('is relative to the record start, not sample 0', () => {
    expect(formatCountIn(48_000, 48_000, 2 * BAR_120, 120)).toBe('-2.1.1 → 1.1.1');
    expect(formatCountIn(0, 48_000, 2 * BAR_120, 120)).toBe('');
  });

  it('returns nothing outside the count-in window', () => {
    expect(formatCountIn(0, 0, 0, 120)).toBe(''); // count-in off
    expect(formatCountIn(2 * BAR_120, 0, 2 * BAR_120, 120)).toBe(''); // capture started
    expect(formatCountIn(5 * BAR_120, 0, 2 * BAR_120, 120)).toBe('');
  });
});

describe('countInBarsRemaining (the honest fallback readout)', () => {
  it('counts whole bars down to a minimum of 1', () => {
    expect(countInBarsRemaining(0, 0, 2 * BAR_120, 120)).toBe(2);
    expect(countInBarsRemaining(BAR_120, 0, 2 * BAR_120, 120)).toBe(1);
    expect(countInBarsRemaining(2 * BAR_120 - 1, 0, 2 * BAR_120, 120)).toBe(1);
    expect(countInBarsRemaining(0, 0, BAR_120, 120)).toBe(1);
  });
});

describe('countInBars round-trips through .omnijam files', () => {
  const project = (countInBars: Project['countInBars']): Project => {
    const t = makeTrack('Voice');
    t.clips = [];
    return {
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [t],
    };
  };

  it('new files write BOTH the legacy boolean and the bar count', () => {
    const text = JSON.stringify(serializeProject(project(2)));
    const raw = JSON.parse(text) as { project: { countIn: unknown; countInBars: unknown } };
    expect(raw.project.countInBars).toBe(2);
    expect(raw.project.countIn).toBe(true); // pre-W3b readers stay working
    const res = parseProjectFileText(text);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.project.countInBars).toBe(2);
  });

  it('count-in OFF writes countIn: false + countInBars: 0 and round-trips', () => {
    const text = JSON.stringify(serializeProject(project(0)));
    const res = parseProjectFileText(text);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.project.countInBars).toBe(0);
  });

  it('pre-W3b files (legacy boolean only) migrate: true → 1 bar, false → off', () => {
    const legacy = (bool: boolean): string => {
      const ser = serializeProject(project(1)) as unknown as Record<string, unknown>;
      const proj = ser.project as Record<string, unknown>;
      proj.countIn = bool;
      delete proj.countInBars;
      return JSON.stringify(ser);
    };
    const on = parseProjectFileText(legacy(true));
    const off = parseProjectFileText(legacy(false));
    expect(on.ok).toBe(true);
    expect(off.ok).toBe(true);
    if (on.ok) expect(on.project.countInBars).toBe(1);
    if (off.ok) expect(off.project.countInBars).toBe(0);
  });

  it('countInBars wins when both fields disagree (newer writer is truth)', () => {
    const ser = serializeProject(project(2)) as unknown as Record<string, unknown>;
    (ser.project as Record<string, unknown>).countIn = false; // stale legacy field
    const res = parseProjectFileText(JSON.stringify(ser));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.project.countInBars).toBe(2);
  });

  it(`keeps the ${SR / 1000} kHz trim law: 2 bars @ 120 bpm = ${2 * BAR_120} samples`, () => {
    expect(BAR_120).toBe(SR * 2); // 96000 — the documented W3a trim value
    expect(countInTrim(2, 120)).toBe(192000);
  });
});
