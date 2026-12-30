/**
 * ----- kbd qol ----- Keyboard QoL wave (research doc §5 rows 5–8):
 * Ctrl+D duplicate, G snap toggle, L loop toggle, H/Shift+H (+/−) zoom.
 *
 * Layers proven here:
 * - `duplicateClipAt` — the pure duplicate law: fresh id, LEFT edge at the
 *   snapped right edge the caller computed, SAME pcm array by reference
 *   (copy-on-write law — a duplicate must never copy or mutate audio);
 * - duplicate placement — snapToGrid(clipEnd(clip)) lands the copy on the
 *   grid in every snap mode ('bar'/'beat'/'off');
 * - `toggleSnapMode` — the G-key state machine: OFF remembers where we
 *   were, ON restores it, and junk never restores OFF onto OFF;
 * - source contracts — the wiring that cannot run headless (keydown
 *   branches, actionKeys, the ONE zoom path, the selection-validity guard)
 *   is pinned by code-shaped assertions on Studio.tsx, per the established
 *   source-contract pattern.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  duplicateClipAt,
  makeInitialProject,
  SAMPLE_RATE,
  samplesPerBar,
  samplesPerBeat,
  snapToGrid,
  toggleSnapMode,
  clipEnd,
} from '../src/state/project.js';
import type { Clip } from '../src/state/project.js';

const studioSrc = readFileSync(new URL('../src/pages/Studio.tsx', import.meta.url), 'utf8');

const makeClip = (over: Partial<Clip> = {}): Clip => ({
  id: 'clip-src',
  name: 'take.wav',
  start: 24_000,
  pcm: new Float32Array([0.1, -0.2, 0.3]),
  gain: 1.25,
  trimStart: 480,
  trimEnd: 960,
  fadeInMs: 40,
  fadeOutMs: 120,
  ...over,
});

// ---------------------------------------------------------------------------
// duplicateClipAt (pure model helper)
// ---------------------------------------------------------------------------

describe('duplicateClipAt — the Ctrl+D duplicate law', () => {
  it('gives a FRESH id and lands the LEFT edge at `at`', () => {
    const copy = duplicateClipAt(makeClip(), 120_000);
    expect(copy.id).not.toBe('clip-src');
    expect(copy.start).toBe(120_000);
  });

  it('shares the SAME pcm array by reference (copy-on-write law)', () => {
    const src = makeClip();
    const copy = duplicateClipAt(src, 96_000);
    expect(copy.pcm).toBe(src.pcm);
  });

  it('carries name, gain, trims and fades unchanged', () => {
    const src = makeClip();
    const copy = duplicateClipAt(src, 96_000);
    expect(copy.name).toBe(src.name);
    expect(copy.gain).toBe(src.gain);
    expect(copy.trimStart).toBe(src.trimStart);
    expect(copy.trimEnd).toBe(src.trimEnd);
    expect(copy.fadeInMs).toBe(src.fadeInMs);
    expect(copy.fadeOutMs).toBe(src.fadeOutMs);
  });

  it('clamps negative anchors to 0 and rounds fractional samples', () => {
    expect(duplicateClipAt(makeClip(), -5).start).toBe(0);
    expect(duplicateClipAt(makeClip(), 96_000.6).start).toBe(96_001);
  });

  it('never mutates the source clip', () => {
    const src = makeClip();
    duplicateClipAt(src, 96_000);
    expect(src.start).toBe(24_000);
    expect(src.id).toBe('clip-src');
  });
});

describe('duplicate placement — snapped right edge (FL/Reaper law)', () => {
  const tempo = 120; // 24_000 samples/beat, 96_000/bar @ 48 kHz

  it('beat snap: clip ending at 124_000 lands the copy at 120_000', () => {
    const src = makeClip({ start: 24_000, trimStart: 0, trimEnd: 0, pcm: new Float32Array(100_000) });
    const at = snapToGrid(clipEnd(src), tempo, 'beat');
    expect(at).toBe(120_000);
    expect(duplicateClipAt(src, at).start).toBe(120_000);
  });

  it('bar snap: the copy lands on the bar boundary at/below the source end', () => {
    const src = makeClip({ start: 24_000, trimStart: 0, trimEnd: 0, pcm: new Float32Array(100_000) });
    expect(snapToGrid(clipEnd(src), tempo, 'bar')).toBe(96_000);
  });

  it("snap 'off': the copy lands EXACTLY at the source's right edge", () => {
    const src = makeClip({ start: 24_000, trimStart: 0, trimEnd: 0, pcm: new Float32Array(100_000) });
    expect(snapToGrid(clipEnd(src), tempo, 'off')).toBe(124_000);
  });

  it('grid sanity: bar = 4 beats', () => {
    expect(samplesPerBar(tempo)).toBe(4 * samplesPerBeat(tempo));
    expect(samplesPerBeat(tempo)).toBe(24_000);
    expect(SAMPLE_RATE).toBe(48_000);
  });
});

// ---------------------------------------------------------------------------
// toggleSnapMode (pure G-key state machine)
// ---------------------------------------------------------------------------

describe('toggleSnapMode — the G key flip', () => {
  it("a non-off mode switches OFF and remembers itself", () => {
    expect(toggleSnapMode('bar', 'beat')).toEqual({ next: 'off', remember: 'bar' });
    expect(toggleSnapMode('beat', 'bar')).toEqual({ next: 'off', remember: 'beat' });
  });

  it("OFF restores the last non-off value and re-remembers it", () => {
    expect(toggleSnapMode('off', 'bar')).toEqual({ next: 'bar', remember: 'bar' });
    expect(toggleSnapMode('off', 'beat')).toEqual({ next: 'beat', remember: 'beat' });
  });

  it("junk ('off' in the memory slot) falls back to the default, never OFF onto OFF", () => {
    expect(toggleSnapMode('off', 'off')).toEqual({ next: 'beat', remember: 'beat' });
  });

  it("fresh projects default to 'beat' (the memory's init value)", () => {
    expect(makeInitialProject().snap).toBe('beat');
  });
});

describe('loop toggle math (L key flips project.loop.enabled)', () => {
  it('toggles and round-trips', () => {
    const p = makeInitialProject();
    expect(p.loop.enabled).toBe(false);
    const on = { ...p.loop, enabled: !p.loop.enabled };
    expect(on.enabled).toBe(true);
    expect({ ...on, enabled: !on.enabled }.enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Source contracts — Studio.tsx wiring that cannot run headless
// ---------------------------------------------------------------------------

describe('kbd qol source contracts (Studio.tsx)', () => {
  const block = (start: string, end: string): string => {
    const a = studioSrc.indexOf(start);
    const b = studioSrc.indexOf(end, a);
    expect(a, `marker ${start} found`).toBeGreaterThanOrEqual(0);
    expect(b, `marker ${end} found`).toBeGreaterThan(a);
    return studioSrc.slice(a, b);
  };

  // Anchor the MAIN key handler (the confirm-dialog Escape handler also
  // declares a `const onKey`) and the kbd block by their unique headers.
  const mainOnKey = (): string =>
    studioSrc.slice(
      studioSrc.indexOf('const onKey', studioSrc.indexOf('// Keyboard: space')),
      studioSrc.indexOf("window.addEventListener('keydown'", studioSrc.indexOf('// Keyboard: space')),
    );
  const kbdBlock = block('// Keyboard QoL keys', 'const togglePlay');

  it('Ctrl+D routes to duplicateSelectedClip with preventDefault (browser bookmark guard)', () => {
    const onKey = mainOnKey();
    const cond = "(e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')";
    const at = onKey.indexOf(cond);
    expect(at).toBeGreaterThanOrEqual(0);
    const branch = onKey.slice(at, onKey.indexOf('} else if', at));
    expect(branch).toContain('preventDefault()');
    expect(branch).toContain('duplicateSelectedClip()');
  });

  it("duplicate rides mutateProject with the 'clip-duplicate' actionKey (undo law)", () => {
    expect(kbdBlock).toContain("'clip-duplicate'");
  });

  it('duplicate lands the copy at the SNAPPED right edge of the source', () => {
    expect(kbdBlock).toContain('snapToGrid(clipEnd(clip)');
  });

  it('duplicating a pooled take GRADUATES it (same eviction law as split)', () => {
    expect(kbdBlock).toContain('evictTakeByClipId(t, clip.id)');
  });

  it('the duplicate becomes the selection (chaining law), via timeline + state', () => {
    expect(kbdBlock).toContain('selectClip(copy.id)');
    expect(kbdBlock).toContain('setSelectedClipId(copy.id)');
  });

  it('no-selection duplicate is a status hint, never a mutation', () => {
    expect(kbdBlock).toContain("Select a clip first, then Ctrl+D duplicates it");
  });

  it('G routes to toggleSnapKey, which uses the pure flip and the existing snap actionKey', () => {
    const onKey = mainOnKey();
    expect(onKey).toContain("e.key === 'g' || e.key === 'G'");
    expect(onKey).toContain('toggleSnapKey()');
    expect(kbdBlock).toContain('toggleSnapMode(cur, lastSnapRef.current)');
    expect(kbdBlock).toContain("'snap'");
  });

  it('the snap selector shares the ONE snap setter (memory tracks selector picks too)', () => {
    expect(studioSrc).toContain('onChange={changeSnap}');
    expect(studioSrc).not.toContain('onChange={(v) => mutateProject');
  });

  it('the snap selector UI derives from project.snap (G toggles must be visible)', () => {
    expect(studioSrc).toContain('value={project.snap}');
  });

  it('L routes to toggleLoopKey with the existing loop actionKey', () => {
    const onKey = mainOnKey();
    expect(onKey).toContain("e.key === 'l' || e.key === 'L'");
    expect(onKey).toContain('toggleLoopKey()');
    const loopFn = kbdBlock.slice(kbdBlock.indexOf('const toggleLoopKey'));
    expect(loopFn).toContain("!p.loop.enabled");
    expect(loopFn).toContain("'loop'");
  });

  it('the loop checkbox derives from project.loop.enabled (L must be visible there)', () => {
    expect(studioSrc).toContain('checked={project.loop.enabled}');
  });

  it('H zooms IN, Shift+H zooms OUT, both through zoomAtPlayhead', () => {
    const onKey = mainOnKey();
    expect(onKey).toContain("e.key === 'h' || e.key === 'H'");
    expect(onKey).toContain('zoomAtPlayhead(e.shiftKey ? 1 / ZOOM_STEP : ZOOM_STEP)');
    expect(onKey).toContain("e.key === '+' || e.key === '='");
    expect(onKey).toContain("e.key === '-' || e.key === '_'");
  });

  it('ONE zoom path: zoomAtPlayhead is the only Studio setPixelsPerSecond call site', () => {
    const callSites = studioSrc.match(/setPixelsPerSecond\(/g)?.length ?? 0;
    expect(callSites).toBe(1);
    const zoomFn = kbdBlock.slice(kbdBlock.indexOf('const zoomAtPlayhead'));
    expect(zoomFn).toContain('setPixelsPerSecond');
    expect(zoomFn).toContain('scrollLeft'); // playhead re-anchor
    expect(zoomFn).toContain('posRef.current'); // playhead-anchored
  });

  it('the toolbar zoom buttons share zoomAtPlayhead (no forked transform)', () => {
    expect(studioSrc).toContain('onClick={() => zoomAtPlayhead(ZOOM_STEP)}');
    expect(studioSrc).toContain('onClick={() => zoomAtPlayhead(1 / ZOOM_STEP)}');
  });

  it('a selection-validity guard clears a dangling selection after undo', () => {
    expect(studioSrc).toContain('selection validity');
    expect(studioSrc).toContain('project.tracks.some((t) => t.clips.some((c) => c.id === id))');
  });

  it('the keys sit BEHIND the input-target filter (typing in inputs never fires them)', () => {
    const onKey = mainOnKey();
    const filter = onKey.indexOf("el.tagName === 'INPUT'");
    const g = onKey.indexOf("e.key === 'g'");
    expect(filter).toBeGreaterThanOrEqual(0);
    expect(g).toBeGreaterThan(filter);
  });

  it('__oj exposes the read-only playhead sample for probes', () => {
    expect(studioSrc).toContain('pos: () => posRef.current');
  });
});
