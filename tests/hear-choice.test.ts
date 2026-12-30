/**
 * ----- hear choice ----- (wave 6) W6c: the user picks what they hear while
 * recording — self / click / both / nothing — and monitoring becomes
 * VISIBLE (founder verdict on v0.2.6 hardware: the forced metronome was
 * unusable; the v0.2.5 "count-in click always sounds" design is rejected).
 *
 * Layers proven here:
 * - hearChoiceFrom — the ONE migration point (recognized values pass,
 *   anything else reads the boot default 'click');
 * - hearChipLabel — the pure transport "hearing:" mix (click windowed to
 *   the count-in unless the playback metronome is on; self per the track
 *   Monitor control);
 * - persistence — hearChoice round-trips through .omnijam files; files
 *   without the field migrate to 'click';
 * - NativeAudioHost.setClickWindow — scripted rpc (no Tauri): the record
 *   flow's count-in boundary rides audio_set_click_window;
 * - source contracts — the record-flow windowing, the monitor mask (one
 *   choke point), the visible hear-while-rec control, the labeled monitor
 *   button and the hearing chip, plus the Rust/wasm plumbing the window
 *   needs (Snapshot field, apply_snapshot, command, mixdown clone).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  hearChipLabel,
  hearChoiceFrom,
  hearWantsClick,
  hearWantsSelf,
  makeInitialProject,
  makeTrack,
  type HearChoice,
  type Project,
} from '../src/state/project.js';
import { parseProjectFileText, serializeProject } from '../src/io/project-file.js';
import { NativeAudioHost, type NativeRpc } from '../src/audio/native-host.js';

const SRC = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// hearChoiceFrom — the ONE migration point
// ---------------------------------------------------------------------------

describe('hearChoiceFrom (the ONE migration point)', () => {
  it('passes the four recognized values through', () => {
    expect(hearChoiceFrom('click')).toBe('click');
    expect(hearChoiceFrom('self')).toBe('self');
    expect(hearChoiceFrom('both')).toBe('both');
    expect(hearChoiceFrom('nothing')).toBe('nothing');
  });

  it('reads anything unrecognized as the boot default (click)', () => {
    expect(hearChoiceFrom(undefined)).toBe('click');
    expect(hearChoiceFrom(null)).toBe('click');
    expect(hearChoiceFrom(true)).toBe('click');
    expect(hearChoiceFrom('BOTH')).toBe('click');
    expect(hearChoiceFrom(42)).toBe('click');
  });

  it('boots new projects at click (count-in click only)', () => {
    expect(makeInitialProject().hearChoice).toBe('click');
  });
});

// ---------------------------------------------------------------------------
// hearWantsClick / hearWantsSelf — the source masks
// ---------------------------------------------------------------------------

describe('hear masks', () => {
  it('click sources: click + both only', () => {
    expect(hearWantsClick('click')).toBe(true);
    expect(hearWantsClick('both')).toBe(true);
    expect(hearWantsClick('self')).toBe(false);
    expect(hearWantsClick('nothing')).toBe(false);
  });

  it('self sources: self + both only', () => {
    expect(hearWantsSelf('self')).toBe(true);
    expect(hearWantsSelf('both')).toBe(true);
    expect(hearWantsSelf('click')).toBe(false);
    expect(hearWantsSelf('nothing')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// hearChipLabel — the pure transport mix
// ---------------------------------------------------------------------------

describe('hearChipLabel — what is audible RIGHT NOW', () => {
  const L = (
    choice: HearChoice,
    inCountIn: boolean,
    clickOn: boolean,
    selfLive: boolean,
  ): string => hearChipLabel(choice, { inCountIn, clickOn, selfLive });

  it('click: sounds in the count-in, silent after (unless playback metronome on)', () => {
    expect(L('click', true, false, false)).toBe('hearing: click');
    expect(L('click', false, false, false)).toBe('hearing: nothing');
    expect(L('click', false, true, false)).toBe('hearing: click');
  });

  it('self + monitor ON: yourself during count-in AND take', () => {
    expect(L('self', true, false, true)).toBe('hearing: yourself');
    expect(L('self', false, false, true)).toBe('hearing: yourself');
  });

  it('self + monitor OFF is honest: nothing (the composition is visible)', () => {
    expect(L('self', true, false, false)).toBe('hearing: nothing');
    expect(L('self', false, false, false)).toBe('hearing: nothing');
  });

  it('both: click + you in the count-in; take follows the metronome toggle', () => {
    expect(L('both', true, false, true)).toBe('hearing: click + you');
    expect(L('both', false, false, true)).toBe('hearing: yourself');
    expect(L('both', false, true, true)).toBe('hearing: click + you');
  });

  it('nothing: silent count-in, silent take — even with click and monitor on', () => {
    expect(L('nothing', true, true, true)).toBe('hearing: nothing');
    expect(L('nothing', false, true, true)).toBe('hearing: nothing');
  });
});

// ---------------------------------------------------------------------------
// Persistence — additive, migration-safe
// ---------------------------------------------------------------------------

describe('hearChoice persistence (.omnijam)', () => {
  const baseProject = (): Project => {
    const p = makeInitialProject();
    const t = makeTrack('A');
    t.clips = [];
    p.tracks = [t];
    return p;
  };

  it('round-trips every choice', () => {
    for (const choice of ['click', 'self', 'both', 'nothing'] as const) {
      const p = baseProject();
      p.hearChoice = choice;
      const text = JSON.stringify(serializeProject(p));
      const back = parseProjectFileText(text);
      expect(back.ok).toBe(true);
      if (back.ok) expect(back.project.hearChoice).toBe(choice);
    }
  });

  it('migrates a pre-W6c file (no field) to click', () => {
    const p = baseProject();
    const file = serializeProject(p) as unknown as Record<string, unknown>;
    const proj = file.project as Record<string, unknown>;
    delete proj.hearChoice;
    const back = parseProjectFileText(JSON.stringify(file));
    expect(back.ok).toBe(true);
    if (back.ok) expect(back.project.hearChoice).toBe('click');
  });

  it('migrates a garbage hearChoice to click (never throws)', () => {
    const p = baseProject();
    const file = serializeProject(p) as unknown as Record<string, unknown>;
    (file.project as Record<string, unknown>).hearChoice = 7;
    const back = parseProjectFileText(JSON.stringify(file));
    expect(back.ok).toBe(true);
    if (back.ok) expect(back.project.hearChoice).toBe('click');
  });
});

// ---------------------------------------------------------------------------
// NativeAudioHost.setClickWindow — the rpc passthrough (scripted, no Tauri)
// ---------------------------------------------------------------------------

describe('NativeAudioHost setClickWindow (scripted rpc)', () => {
  function fakeRpc(): { rpc: NativeRpc; calls: Array<[string, Record<string, unknown>]> } {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const rpc: Partial<NativeRpc> = {
      enumerate: () =>
        Promise.resolve({
          outputs: [{ name: 'Speakers', isDefault: true }],
          inputs: [{ name: 'Mic', isDefault: true }],
        }),
      openOutput: (rate, device, buffer) =>
        Promise.resolve({
          device: device === '' ? 'Speakers' : device,
          rate,
          bufferFrames: buffer ?? 512,
          estimateMs: 13,
          playing: false,
          position: 0,
        }),
      setClick: async () => undefined,
      setClickWindow: (until) => {
        calls.push(['setClickWindow', { until }]);
        return Promise.resolve();
      },
    };
    return { rpc: rpc as NativeRpc, calls };
  }

  it('passes the count-in boundary through as audio_set_click_window', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    host.setClickWindow(480_000);
    expect(calls).toEqual([['setClickWindow', { until: 480_000 }]]);
  });

  it('passes null (unrestricted playback metronome) through verbatim', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    host.setClickWindow(null);
    expect(calls).toEqual([['setClickWindow', { until: null }]]);
  });

  it('clamps negatives to 0 at the rpc boundary', async () => {
    const { rpc, calls } = fakeRpc();
    const host = new NativeAudioHost(rpc);
    await host.start();
    host.setClickWindow(-5);
    expect(calls).toEqual([['setClickWindow', { until: 0 }]]);
  });
});

// ---------------------------------------------------------------------------
// Source contracts — the record flow, the mask, the visible controls
// ---------------------------------------------------------------------------

describe('hear-choice source contracts (Studio record flow)', () => {
  const s = SRC('src/pages/Studio.tsx');

  it('the record flow WINDOWS the click to the capture downbeat when the metronome is off', () => {
    // The rejected design is gone: no unconditional forced setClick(true).
    expect(s).not.toContain('host.setClick(true, 0.7);\n    host.play');
    expect(s).toContain('host.setClickWindow?.(startPos + trim)');
    // Metronome ON keeps the click unrestricted for the whole take.
    expect(s).toContain('host.setClickWindow?.(null)');
    // self/nothing get no click at all.
    expect(s).toContain('host.setClick(false, clickGain)');
    // stopRec restores BOTH the toggle and an unrestricted window.
    expect(s).toContain('host.setClickWindow?.(null);\n    host.setSuppressAutoStop(false)');
  });

  it('the chip reports the RECORD FLOW click state, not the raw toggle', () => {
    expect(s).toContain('hearFlowRef');
    expect(s).toContain('clickOn: flow.clickEnabled && !flow.clickWindowed');
  });

  it('the monitor mask is ONE choke point inside pushMonitor and the effect re-runs on take edges', () => {
    expect(s).toContain('const monitorMasked =');
    expect(s).toContain('const effOn = !monitorMasked() && on;');
    expect(s).toContain('}, [project.tracks, recording, project.hearChoice]);');
  });

  it('the status line says the count-in is silent when the choice mutes it', () => {
    expect(s).toContain("hearWantsClick(choice) ? ' of click' : ', silent'");
  });

  it('the record tooltip no longer claims the click always sounds', () => {
    expect(s).not.toContain('The count-in click always sounds');
    expect(s).toContain("the count-in click obeys it too, it is never forced");
  });

  it('the hear-while-rec control is visible with all four options', () => {
    expect(s).toContain('<span>hear while rec</span>');
    expect(s).toContain('ariaLabel="What you hear while recording"');
    for (const label of ['CLICK', 'SELF', 'BOTH', 'NOTHING']) {
      expect(s).toContain(`label: '${label}'`);
    }
  });

  it('the hearing chip renders at the transport and updates per frame', () => {
    expect(s).toContain('<span ref={hearChipRef} className="oj-rec-readout" aria-live="off">');
    expect(s).toContain('hearChipRef.current.textContent = hearChipLabel(p.hearChoice');
    expect(s).toContain("inCountIn: info.trim > 0 && pos < info.startPos + info.trim,");
  });

  it('the armed-head monitor control is labeled icon + text (never tooltip-only)', () => {
    // Web keeps the audit-pinned title verbatim (rec-depth contract).
    expect(s).toContain('hear the armed input - headphones required, speakers will feedback');
    // Both branches carry the headphones icon + explicit text state.
    expect(s).toMatch(/🎧<\/span> \{t\.monitor === 'off' \? 'MON OFF' : 'MON AUTO'\}/);
    expect(s).toContain("t.monitor === 'off' ? 'MON OFF' : t.monitor === 'auto' ? 'MON AUTO' : 'MON IN'");
    // Colored when active rides the existing .oj-mini.is-on teal treatment.
    expect(s).toContain("oj-mon-cycle${t.monitor !== 'off' ? ' is-on' : ''}");
  });
});

describe('hear-choice source contracts (plumbing)', () => {
  it('the StudioHost window is optional and both hosts implement it', () => {
    const f = SRC('src/audio/host-factory.ts');
    expect(f).toContain('setClickWindow?(until: number | null): void;');
    const pb = SRC('src/audio/playback.ts');
    expect(pb).toContain('set_click_window(until === null ? null : BigInt');
    const nh = SRC('src/audio/native-host.ts');
    expect(nh).toContain("call<void>('audio_set_click_window', { until");
  });

  it('persistence migrates hearChoice at the ONE point in both loaders', () => {
    const pf = SRC('src/io/project-file.ts');
    expect(pf).toContain('hearChoice: hearChoiceFrom(proj.hearChoice),');
    expect(pf).toContain('hearChoice: project.hearChoice,');
    const st = SRC('src/io/storage.ts');
    expect(st).toContain('hearChoice: hearChoiceFrom(rec.hearChoice),');
    expect(st).toContain('hearChoice: p.hearChoice,');
  });

  it('wasm + tauri expose the click window end-to-end', () => {
    const wasm = SRC('engine/src/wasm_api.rs');
    expect(wasm).toContain('pub fn set_click_window(&mut self, until: Option<u64>)');
    // The offline mixdown carries the window too — state consistency.
    expect(wasm).toContain('clone.clock.set_click_window(self.clock.click_until());');
    const audio = SRC('src-tauri/src/audio.rs');
    expect(audio).toContain('pub click_until: Option<u64>,');
    expect(audio).toContain('e.set_click_window(snap.click_until);');
    expect(audio).toContain('pub fn audio_set_click_window(');
    const lib = SRC('src-tauri/src/lib.rs');
    expect(lib).toContain('audio::audio_set_click_window');
  });

  it('the Clock gates beats at/after the window end (ascending scan break)', () => {
    const clock = SRC('engine/src/clock.rs');
    expect(clock).toContain('pub fn set_click_window(&mut self, until: Option<u64>)');
    expect(clock).toContain('if let Some(until) = self.click_until {');
    expect(clock).toContain('click_until: Option<u64>,');
  });
});
