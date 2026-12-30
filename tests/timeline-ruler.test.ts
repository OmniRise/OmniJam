/**
 * ----- time ruler ----- (W2b) pure math: zoom-adaptive density picker,
 * secondary min:sec step, brace hit zones, bars·beats label formatting and
 * the ruler-offset drop clamp. No DOM — the browser probe proves rendering
 * and the pointer gestures; these tests pin the math both use.
 */
import { describe, expect, it } from 'vitest';
import {
  RULER_H,
  TRACK_HEIGHT,
  formatSecLabel,
  pickRulerDivision,
  pickSecondaryStepSec,
  rulerHitKind,
  rulerTickLabel,
} from '../src/canvas/timeline.js';
import { samplesPerBeat } from '../src/state/project.js';

// Tempo 120 at the fixed 48 kHz project rate: one beat = 24000 samples = 0.5 s,
// so at pxPerSec p the pixel spacings are: quarter-beat p/8, beat p/2, bar 2p.
const BEAT = 24_000;

describe('pickRulerDivision (zoom-adaptive density)', () => {
  it('zoomed out: bar labels only, beat ticks when they fit', () => {
    // pps 77 → beat 38.5 px (<44), bar 154 px (≥44).
    const d = pickRulerDivision(77, 120);
    expect(d.label).toBe('bar');
    expect(d.labelBeats).toBe(4);
    expect(d.tickBeats).toBe(1); // beat ticks at 38.5 px ≥ 12
  });

  it('mid zoom: beat labels (bars·beats), quarter-beat ticks', () => {
    // pps 100 → beat 50 px (≥44), quarter 12.5 px (≥12).
    const d = pickRulerDivision(100, 120);
    expect(d.label).toBe('beat');
    expect(d.labelBeats).toBe(1);
    expect(d.tickBeats).toBe(0.25);
  });

  it('zoomed in: quarter-beat subdivisions, no finer ticks', () => {
    // pps 372 → quarter 46.5 px (≥44).
    const d = pickRulerDivision(372, 120);
    expect(d.label).toBe('quarter');
    expect(d.labelBeats).toBe(0.25);
    expect(d.tickBeats).toBe(0);
  });

  it('sub ticks drop out below the tick floor (bar labels only = truly only)', () => {
    // beat spacing 11 px < 12 tick floor → no ticks under the bar labels.
    const d = pickRulerDivision(22, 120);
    expect(d.label).toBe('bar');
    expect(d.tickBeats).toBe(0);
  });

  it('label boundary is inclusive at minLabelPx', () => {
    // beat exactly 44 px at pps 88 → beat labels win.
    expect(pickRulerDivision(88, 120).label).toBe('beat');
    // beat 43.9 px at pps 87.8 → still bars.
    expect(pickRulerDivision(87.8, 120).label).toBe('bar');
  });

  it('gets coarser monotonically as zoom decreases', () => {
    const seq = [400, 372, 300, 150, 100, 77, 40, 25].map((p) => pickRulerDivision(p, 120).label);
    expect(seq).toEqual(['quarter', 'quarter', 'beat', 'beat', 'beat', 'bar', 'bar', 'bar']);
  });

  it('follows tempo (faster tempo = wider spacing at the same zoom)', () => {
    // beat 0.25 s: at pps 100 a beat is 25 px <44 → bars; quarter 6.25.
    expect(pickRulerDivision(100, 240).label).toBe('bar');
    // beat 1 s (tempo 60): at pps 100 a beat is 100 px → beat labels.
    expect(pickRulerDivision(100, 60).label).toBe('beat');
  });

  it('degrades to bar labels when nothing fits the requested floor', () => {
    const d = pickRulerDivision(400, 120, 10_000, 0);
    expect(d.label).toBe('bar');
    // Only the LABEL floor forced the fallback; with minTickPx 0 the
    // one-level-finer beat ticks (200 px spacing here) are still allowed.
    expect(d.tickBeats).toBe(1);
  });
});

describe('pickSecondaryStepSec (min:sec secondary density)', () => {
  it('picks the finest step whose spacing reaches the label floor', () => {
    expect(pickSecondaryStepSec(100)).toBe(1); // 1 s = 100 px
    expect(pickSecondaryStepSec(25)).toBe(2); // 1 s = 25 px, 2 s = 50 px
    expect(pickSecondaryStepSec(10)).toBe(5); // 5 s = 50 px
    expect(pickSecondaryStepSec(1)).toBe(60); // 60 s = 60 px ≥ 44; 120 s never needed
    expect(pickSecondaryStepSec(0.3)).toBe(120); // below every rung → clamp
  });

  it('matches the RULER_MIN_LABEL_PX floor used by the primary labels', () => {
    // 1 s spacing hits 44 px exactly at pps 44.
    expect(pickSecondaryStepSec(44)).toBe(1);
    expect(pickSecondaryStepSec(43.9)).toBe(2);
  });
});

describe('rulerHitKind (brace hit zones)', () => {
  it('no brace → everything is a new-brace/scrub zone', () => {
    expect(rulerHitKind(50, 100, 100)).toBe('new');
    expect(rulerHitKind(150, 300, 100)).toBe('new');
    expect(rulerHitKind(150, 100, 100)).toBe('new');
  });

  it('edges resize within the grab zone; outside is new or middle', () => {
    // Brace drawn from px 100 to 300.
    expect(rulerHitKind(96, 100, 300)).toBe('brace-l');
    expect(rulerHitKind(92, 100, 300)).toBe('brace-l'); // exactly 8 px
    expect(rulerHitKind(91, 100, 300)).toBe('new'); // 9 px → outside
    expect(rulerHitKind(304, 100, 300)).toBe('brace-r');
    expect(rulerHitKind(308, 100, 300)).toBe('brace-r');
    expect(rulerHitKind(309, 100, 300)).toBe('new');
    expect(rulerHitKind(150, 100, 300)).toBe('brace-mid');
    expect(rulerHitKind(40, 100, 300)).toBe('new');
    expect(rulerHitKind(350, 100, 300)).toBe('new');
  });

  it('a brace narrower than the grab zone is edge-first (resize wins ties)', () => {
    expect(rulerHitKind(99, 100, 104)).toBe('brace-l');
    expect(rulerHitKind(103, 100, 104)).toBe('brace-l'); // within 8 px of BOTH edges — l wins
    expect(rulerHitKind(105, 100, 104)).toBe('brace-l'); // still within 8 px of x0
    expect(rulerHitKind(112, 100, 104)).toBe('brace-r'); // 8 px off the right edge exactly
    expect(rulerHitKind(113, 100, 104)).toBe('new'); // outside both grab zones
  });
});

describe('rulerTickLabel (bars·beats primary format)', () => {
  it('bar unit: bare bar numbers, 1-based', () => {
    expect(rulerTickLabel(0, 120, 'bar')).toBe('1');
    expect(rulerTickLabel(4 * 4 * BEAT, 120, 'bar')).toBe('5'); // 384000
  });

  it('beat unit: bars·beats ("5.3" from the card)', () => {
    expect(rulerTickLabel(0, 120, 'beat')).toBe('1.1');
    expect(rulerTickLabel(6 * BEAT, 120, 'beat')).toBe('2.3'); // beat 6 = bar 2 beat 3
    expect(rulerTickLabel(7 * BEAT, 120, 'beat')).toBe('2.4');
    expect(rulerTickLabel(8 * BEAT, 120, 'beat')).toBe('3.1');
  });

  it('quarter unit: bars·beats·sixteenth ("5.3.2")', () => {
    expect(rulerTickLabel(0, 120, 'quarter')).toBe('1.1.1');
    expect(rulerTickLabel(6 * BEAT, 120, 'quarter')).toBe('2.3.1');
    expect(rulerTickLabel(6.25 * BEAT, 120, 'quarter')).toBe('2.3.2');
    expect(rulerTickLabel(6.5 * BEAT, 120, 'quarter')).toBe('2.3.3');
    expect(rulerTickLabel(6.75 * BEAT, 120, 'quarter')).toBe('2.3.4');
    expect(rulerTickLabel(7 * BEAT, 120, 'quarter')).toBe('2.4.1');
  });

  it('respects tempo and clamps negative samples to 1.1.1', () => {
    expect(rulerTickLabel(samplesPerBeat(60) * 2, 60, 'beat')).toBe('1.3');
    expect(rulerTickLabel(-12345, 120, 'quarter')).toBe('1.1.1');
  });
});

describe('formatSecLabel (secondary min:sec)', () => {
  it('renders m:ss with zero padding and floors', () => {
    expect(formatSecLabel(0)).toBe('0:00');
    expect(formatSecLabel(7)).toBe('0:07');
    expect(formatSecLabel(65)).toBe('1:05');
    expect(formatSecLabel(600)).toBe('10:00');
    expect(formatSecLabel(75.9)).toBe('1:15');
  });

  it('clamps negatives to 0:00', () => {
    expect(formatSecLabel(-3)).toBe('0:00');
  });
});

describe('RULER_H contract (the one ruler constant)', () => {
  it('lanes begin at a positive, sub-lane offset (W2a alignment preserved + strip)', () => {
    expect(RULER_H).toBeGreaterThan(0);
    expect(RULER_H).toBeLessThan(TRACK_HEIGHT);
  });
});
