/**
 * ----- take landing ----- (W6d founder bug: the take waveform ignored the
 * count-in). Three layers of regression proof:
 *
 * 1. THE LANDING LAW: with countInBars=N a completed take lands at
 *    startPos + N·bar − latencyOffset (the transport position the countdown
 *    ended on), for N=0/1/2 — and N=0 is bit-identical to the pre-W6d
 *    placement (startPos, no trim). The E2E pixel/landing proof lives in
 *    /tmp/oj-cdp/w6d-countin.js (fake-mic probe, 13 assertions); this file
 *    pins the pure math + the source contracts that bind draw and landing.
 *
 * 2. NO DOUBLE-TRIM: latency compensation moves the ANCHOR only. The head
 *    cut is exactly the count-in trim (one cut), and the landed LENGTH is
 *    captured − trim regardless of the offset — trim and latency compose
 *    without ever cutting the count-in twice.
 *
 * 3. LIVE DRAW == FINALIZE (the W6d bug class): timeline.ts's drawLiveWave
 *    anchored its wave columns at the CANVAS ORIGIN, so with count-in ≥ 1
 *    the growing wave rendered where a zero-count take would land while the
 *    region (and later the clip) sat at startPos + trim. The contract: the
 *    wave column anchor is x0 = sampleToX(live.start) — the SAME
 *    takeStartSample anchor the finalize path places the clip at.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SAMPLE_RATE, takeLandedLength, takeStartSample } from '../src/state/project.js';

const BAR_120 = 96000; // samplesPerBar @ 120 bpm, 48 kHz (2 s)
const src = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');

describe('landing law — clip.start == startPos + N·bar − latency', () => {
  it('N=0/1/2 land exactly on the countdown end with zero latency', () => {
    expect(takeStartSample(0, 0, 0)).toBe(0);
    expect(takeStartSample(0, BAR_120, 0)).toBe(BAR_120);
    expect(takeStartSample(0, 2 * BAR_120, 0)).toBe(2 * BAR_120);
    // A mid-timeline record point shifts the whole window, same law.
    expect(takeStartSample(5 * BAR_120, 2 * BAR_120, 0)).toBe(7 * BAR_120);
  });

  it('latency compensation composes: anchor shifts earlier, never before the record start', () => {
    const lat = Math.round(0.128 * SAMPLE_RATE); // real-device-scale offset
    expect(takeStartSample(0, 2 * BAR_120, lat)).toBe(2 * BAR_120 - lat);
    // Over-correction clamps at the record start (a take can never land in
    // the negative-transport region).
    expect(takeStartSample(0, BAR_120, 5 * BAR_120)).toBe(0);
    expect(takeStartSample(3 * BAR_120, BAR_120, 9 * BAR_120)).toBe(3 * BAR_120);
    // A NEGATIVE offset (engine reports early) lands the take later.
    expect(takeStartSample(0, BAR_120, -BAR_120)).toBe(2 * BAR_120);
  });

  it('N=0 is bit-identical to the pre-W6d placement (regression law)', () => {
    // trim 0: the anchor is exactly the record start whatever the offset
    // does to the (zero-length) count window — placement unchanged.
    expect(takeStartSample(123_456, 0, 12_345)).toBe(123_456);
    expect(takeStartSample(0, 0, 0)).toBe(0);
  });
});

describe('no double-trim — one head cut, latency moves the anchor only', () => {
  it('landed length is captured − trim exactly once, independent of latency', () => {
    const captured = 2 * BAR_120 + Math.round(1.5 * SAMPLE_RATE);
    expect(takeLandedLength(captured, 2 * BAR_120)).toBe(Math.round(1.5 * SAMPLE_RATE));
    // A doubled cut (captured − trim − lat) is the failure mode this law
    // forbids: the helper has NO latency input, so the length cannot drift
    // with the offset — a future signature change fails this import shape.
    expect(takeLandedLength.length).toBe(2);
    // Partial count-in (stopped mid-count): clamps to zero, never negative.
    expect(takeLandedLength(BAR_120, 2 * BAR_120)).toBe(0);
  });

  it('Studio finalize cuts exactly info.trim (source contract)', () => {
    const studio = src('src/pages/Studio.tsx');
    // The one cut — trim alone, clamped to what arrived; latency is NOT a
    // cut input (takeStartSample handles the anchor).
    expect(studio).toContain('const cut = Math.min(info.trim, pcm.length);');
    // The one anchor — the shared helper with the live region.
    expect(studio).toMatch(/const start = takeStartSample\(info\.startPos, info\.trim, host\.latencyOffsetSamples\)/);
  });
});

describe('live draw == finalize — the W6d bug class (source contracts)', () => {
  it('drawLiveWave receives the region anchor and anchors every column at x0', () => {
    const timeline = src('src/canvas/timeline.ts');
    // The call site hands the wave the region start (sampleToX(live.start)).
    expect(timeline).toMatch(/this\.drawLiveWave\(live, live\.peaks, top, bodyH, x1 - x0, x0\)/);
    // The drawn column anchor includes x0 — never the bare canvas origin.
    expect(timeline).toMatch(/const bx = x0 \+ innerX \+ \(\(col \+ 0\.5\) \/ cols\) \* innerW;/);
  });

  it('the live region anchor and the landing share takeStartSample (one computation)', () => {
    const studio = src('src/pages/Studio.tsx');
    // Sampler (live draw) — same helper, same argument shapes as the landing.
    expect(studio).toMatch(/start: takeStartSample\(info\.startPos, info\.trim, host\.latencyOffsetSamples\)/);
    expect(studio.match(/takeStartSample\(info\.startPos, info\.trim, host\.latencyOffsetSamples\)/g)?.length).toBe(2);
  });

  it('the take-landing territory markers exist on both edited files', () => {
    expect(src('src/canvas/timeline.ts')).toContain('// ----- take landing -----');
    expect(src('src/pages/Studio.tsx')).toContain('// ----- take landing -----');
  });
});
