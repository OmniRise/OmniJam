/**
 * ----- rec depth ----- (wave 5) Self-monitor Auto/In/Off + latency
 * compensation panel unit coverage.
 *
 * Layers proven here:
 * - `monitorFrom` — the ONE migration point (W3a boolean → Auto/In/Off);
 * - `anyMonitorAlways` — the armed-INDEPENDENT 'In' flag the native host
 *   maps to `always` (and its interaction with anyArmedMonitor);
 * - offset math — `latencyOffsetSamples` ±500 rules (web parity) and
 *   `takeStartSample`'s negative-offset clamp (an over-correction can never
 *   move a clip before its start);
 * - serialization — dual-write (legacy boolean + monitorMode) on BOTH the
 *   .omnijam file path and the IndexedDB slot path, 'in' surviving the
 *   round trip;
 * - source contracts — the UI/host wiring that cannot run headless (native
 *   panel ids, warning chip, cycle buttons, Rust command + gate) is pinned
 *   by code-shaped assertions per the established source-contract pattern.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  anyArmedMonitor,
  anyMonitorAlways,
  makeTrack,
  monitorFrom,
  takeStartSample,
} from '../src/state/project.js';
import { latencyOffsetSamples } from '../src/audio/native-host.js';
import { SAMPLE_RATE } from '../src/state/project.js';
import { parseProjectFileText, serializeProject } from '../src/io/project-file.js';
import { serializeProject as storageSerialize } from '../src/io/storage.js';

const SRC = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// monitorFrom — the ONE migration point
// ---------------------------------------------------------------------------

describe('monitorFrom — legacy boolean → Auto/In/Off', () => {
  it('passes the three valid modes through', () => {
    expect(monitorFrom('auto')).toBe('auto');
    expect(monitorFrom('in')).toBe('in');
    expect(monitorFrom('off')).toBe('off');
  });

  it('migrates the W3a boolean (true → auto, false → off)', () => {
    expect(monitorFrom(true)).toBe('auto');
    expect(monitorFrom(false)).toBe('off');
  });

  it('reads absent and junk values as OFF (feedback-safe)', () => {
    expect(monitorFrom(undefined)).toBe('off');
    expect(monitorFrom(null)).toBe('off');
    expect(monitorFrom('ON')).toBe('off');
    expect(monitorFrom(1)).toBe('off');
    expect(monitorFrom({ mode: 'in' })).toBe('off');
  });
});

// ---------------------------------------------------------------------------
// The two effective-state helpers
// ---------------------------------------------------------------------------

describe('anyArmedMonitor + anyMonitorAlways (wave 5 semantics)', () => {
  it('Auto counts only while armed; Off never counts', () => {
    const a = makeTrack('A');
    a.armed = true;
    a.monitor = 'auto';
    expect(anyArmedMonitor([a])).toBe(true);
    a.monitor = 'off';
    expect(anyArmedMonitor([a])).toBe(false);
  });

  it("'In' wants monitoring even DISARMED (always mode)", () => {
    const t = makeTrack('A');
    t.monitor = 'in';
    expect(anyMonitorAlways([t])).toBe(true);
    expect(anyArmedMonitor([t])).toBe(false); // unarmed Auto rules do not apply
    // …but 'In' ALSO satisfies the armed want when armed.
    t.armed = true;
    expect(anyArmedMonitor([t])).toBe(true);
  });

  it("an 'In' track keeps the bus wanted through an exclusive disarm", () => {
    const inTrack = makeTrack('A');
    inTrack.monitor = 'in';
    const other = makeTrack('B');
    // Plain-click arm of `other`: inTrack disarms, other arms (no monitor).
    const after = [inTrack, other].map((t) => ({ ...t, armed: t === other }));
    expect(anyArmedMonitor(after)).toBe(false);
    expect(anyMonitorAlways(after)).toBe(true); // native bus stays live
  });

  it('defaults are silent: fresh tracks never monitor', () => {
    const fresh = [makeTrack('A'), makeTrack('B')];
    expect(anyArmedMonitor(fresh)).toBe(false);
    expect(anyMonitorAlways(fresh)).toBe(false);
    expect(makeTrack('C').monitor).toBe('off');
  });
});

// ---------------------------------------------------------------------------
// Offset math (±500 rules + negative clamping)
// ---------------------------------------------------------------------------

describe('latencyOffsetSamples — ±500 web parity rules', () => {
  it('pins positive offsets exactly as before (back-compat)', () => {
    expect(latencyOffsetSamples(999, '40')).toBe(Math.round((0.04 * SAMPLE_RATE)));
    expect(latencyOffsetSamples(999, '0')).toBe(0);
    expect(latencyOffsetSamples(999, '500')).toBe(Math.round((0.5 * SAMPLE_RATE)));
  });

  it('now accepts NEGATIVE offsets (research doc §3 ±ms)', () => {
    expect(latencyOffsetSamples(999, '-100')).toBe(Math.round((-0.1 * SAMPLE_RATE)));
    expect(latencyOffsetSamples(999, '-500')).toBe(Math.round((-0.5 * SAMPLE_RATE)));
  });

  it('falls back to auto outside −500..500 or on junk', () => {
    expect(latencyOffsetSamples(480, '501')).toBe(480);
    expect(latencyOffsetSamples(480, '-501')).toBe(480);
    expect(latencyOffsetSamples(480, 'abc')).toBe(480);
    expect(latencyOffsetSamples(480, 'auto')).toBe(480);
    expect(latencyOffsetSamples(480, null)).toBe(480);
  });
});

describe('takeStartSample — negative offsets land later, never before startPos', () => {
  it('positive offset shifts the anchor EARLIER than the trim window', () => {
    // The audit's P11e law: start = startPos + trim − offset.
    expect(takeStartSample(0, 96_000, 12_000)).toBe(84_000);
  });

  it('a negative offset lands LATER (cuts more capture head)', () => {
    expect(takeStartSample(0, 96_000, -24_000)).toBe(120_000);
  });

  it('the anchor clamps at startPos (over-correction can never precede it)', () => {
    expect(takeStartSample(1_000, 0, 2_000)).toBe(1_000);
  });
});

// ---------------------------------------------------------------------------
// Serialization: dual-write survives both persistence paths
// ---------------------------------------------------------------------------

describe('monitor dual-write through .omnijam + IndexedDB shapes', () => {
  const project = (tracks: ReturnType<typeof makeTrack>[]) => ({
    tempo: 120,
    snap: 'beat' as const,
    click: false,
    countInBars: 1 as const,
    hearChoice: 'click' as const,
    loop: { enabled: false, start: 0, end: 0 },
    masterGain: 1,
    tracks,
  });

  it("'in' survives the file round trip (mode wins over the legacy boolean)", () => {
    const t = makeTrack('Guitar');
    t.monitor = 'in';
    const file = serializeProject(project([t]));
    expect(file.project.tracks[0].monitor).toBe(true); // legacy: not off
    expect(file.project.tracks[0].monitorMode).toBe('in');
    const res = parseProjectFileText(JSON.stringify(file));
    if (!res.ok) throw new Error(`parse failed: ${res.error.message}`);
    expect(res.project.tracks[0].monitor).toBe('in');
  });

  it('a W3a boolean-only file migrates true → auto on load', () => {
    const t = makeTrack('Vocals');
    t.monitor = 'auto';
    const file = serializeProject(project([t])) as unknown as {
      project: { tracks: Array<Record<string, unknown>> };
    };
    // Strip the wave-5 field the way a W3a writer would have left it.
    delete file.project.tracks[0].monitorMode;
    const res = parseProjectFileText(JSON.stringify(file));
    if (!res.ok) throw new Error(`parse failed: ${res.error.message}`);
    expect(res.project.tracks[0].monitor).toBe('auto');
  });

  it('junk monitorMode reads OFF (hostile-file law)', () => {
    const file = serializeProject(project([makeTrack('Vocals')])) as unknown as {
      project: { tracks: Array<Record<string, unknown>> };
    };
    file.project.tracks[0].monitorMode = 'ALWAYS';
    const res = parseProjectFileText(JSON.stringify(file));
    if (!res.ok) throw new Error(`parse failed: ${res.error.message}`);
    expect(res.project.tracks[0].monitor).toBe('off');
  });

  it('slot records dual-write the mode', () => {
    const a = makeTrack('A');
    a.monitor = 'in';
    const rec = storageSerialize(project([a, makeTrack('B')]));
    expect(rec.tracks[0].monitorMode).toBe('in');
    expect(rec.tracks[0].monitor).toBe(true);
    expect(rec.tracks[1].monitorMode).toBe('off');
    expect(rec.tracks[1].monitor).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Source contracts (headless-proof for native-only UI + Rust plumbing)
// ---------------------------------------------------------------------------

describe('rec-depth source contracts', () => {
  it('Studio renders the latency panel ONLY on native and keeps the web select', () => {
    const s = SRC('src/pages/Studio.tsx');
    // Panel behind isNative; the web select stays the audit-driven control.
    expect(s).toContain('{!isNative && (');
    expect(s).toContain('className="oj-latpanel"');
    expect(s).toContain('id="oj-lat-offset"');
    expect(s).toContain('id="oj-lat-loopback"');
    expect(s).toContain('id="oj-lat-apply"');
    // The engine contract the card demands on the panel: NEXT take.
    expect(s).toContain('applies to the NEXT take');
  });

  it('Studio keeps the audit-pinned web monitor title verbatim', () => {
    const s = SRC('src/pages/Studio.tsx');
    expect(s).toContain('hear the armed input - headphones required, speakers will feedback');
    // …and the native three-way cycle exists beside it.
    expect(s).toContain('MON IN');
    expect(s).toContain('oj-mon-cycle');
  });

  it('Studio ships the dismissible first-run headphones warning', () => {
    const s = SRC('src/pages/Studio.tsx');
    expect(s).toContain("localStorage.getItem('omnijam-monitor-warn-acked')");
    expect(s).toContain("localStorage.setItem('omnijam-monitor-warn-acked', '1')");
    expect(s).toContain('oj-monwarn');
  });

  it('the monitor push carries BOTH flags (wanted + always) to the host', () => {
    const s = SRC('src/pages/Studio.tsx');
    // ----- hear choice ----- (wave 6): the push is the MASKED pair — the
    // record flow's 'click'/'nothing' choices silence the self feed inside
    // the ONE choke point, so no caller can leak sound past the mask.
    expect(s).toContain('setMonitorState(effOn, effAlways)');
    expect(s).toContain('anyMonitorAlways');
    expect(s).toContain('monitorMasked');
  });

  it('native-host exposes the loopback rpc behind the optional rpc member', () => {
    const h = SRC('src/audio/native-host.ts');
    expect(h).toContain("call<LoopbackJson>('audio_loopback_test', { durationMs })");
    expect(h).toContain('setMonitor(on: boolean, always?: boolean)');
    // recorderState stays honest: 'In' is connected without a take too.
    expect(h).toContain('this.monitorLive && (this.armed || this.monitorAlways)');
  });

  it('Rust: the gate widens for In and the loopback command exists', () => {
    const a = SRC('src-tauri/src/audio.rs');
    expect(a).toContain('monitor_always');
    expect(a).toContain('(self.monitor_wanted && capturing) || self.monitor_always');
    expect(a).toContain('pub async fn audio_loopback_test');
    const lib = SRC('src-tauri/src/lib.rs');
    expect(lib).toContain('audio::audio_loopback_test');
  });

  it('engine: feeds run at BLOCK ENTRY (armed-independent) and the probe is shared', () => {
    const input = SRC('engine/src/native/input.rs');
    expect(input).toContain('bus.is_active()');
    expect(input).toContain('attach_loopback');
    const out = SRC('engine/src/native/output.rs');
    expect(out).toContain('pb.mix_click');
    expect(out).toContain('attach_loopback');
  });
});
