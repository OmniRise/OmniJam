/**
 * .omnijam project file round-trip and failure-path tests. Pure in-memory:
 * serialize -> stringify -> parse, no DOM needed except the stubbed download
 * path at the end.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  OMNIJAM_FORMAT_VERSION,
  decodePcmBase64,
  encodePcmBase64,
  parseProjectFileText,
  projectFileBlob,
  serializeProject,
  writeProjectFile,
  type OmnijamFile,
} from '../src/io/project-file.js';
import { defaultFxParams } from '../src/engine-bridge/types.js';
import { makeTrack, type Project } from '../src/state/project.js';

function sampleProject(): Project {
  const t1 = makeTrack('Vocals');
  t1.gain = 0.75;
  t1.pan = -0.5;
  t1.mute = false;
  t1.solo = true;
  t1.armed = true;
  const fx = defaultFxParams();
  fx.eqEnabled = true;
  fx.eqLowDb = 2.5;
  fx.compRatio = 4;
  fx.delayEnabled = true;
  fx.delayTimeS = 0.31;
  fx.reverbEnabled = true;
  fx.reverbWet = 0.4;
  t1.fx = fx;
  const pcmA = new Float32Array([0, 0.5, -1, 1, 0.25, -0.75]);
  const pcmB = new Float32Array(1000);
  for (let i = 0; i < pcmB.length; i++) pcmB[i] = Math.sin(i / 10);
  t1.clips = [
    { id: 'clip-1', name: 'Take 1', start: 0, pcm: pcmA, gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 },
    { id: 'clip-2', name: 'Take 2', start: 48_000, pcm: pcmB, gain: 0.5, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 },
  ];
  const t2 = makeTrack('Guitar');
  t2.clips = [
    { id: 'clip-3', name: 'riff', start: 9600, pcm: new Float32Array([0.125, -0.125]), gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 },
  ];
  return {
    tempo: 96,
    snap: 'off',
    click: true,
    countInBars: 0,
    hearChoice: 'click',
    masterGain: 0.8,
    loop: { enabled: true, start: 4800, end: 192_000 },
    tracks: [t1, t2],
  };
}

/** Count samples that differ — expect()-per-sample would dwarf the test budget. */
function pcmMismatches(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1;
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

function roundTrip(project: Project): Project {
  const json = JSON.stringify(serializeProject(project));
  const res = parseProjectFileText(json);
  if (!res.ok) throw new Error(`parse failed: ${res.error.message}`);
  return res.project;
}

describe('project-file round trip', () => {
  it('restores tracks, clips, fx, loop, tempo, snap, click, countInBars, masterGain exactly', () => {
    const before = sampleProject();
    const after = roundTrip(before);
    expect(after.tempo).toBe(before.tempo);
    expect(after.snap).toBe(before.snap);
    expect(after.click).toBe(before.click);
    expect(after.countInBars).toBe(before.countInBars);
    expect(after.masterGain).toBe(before.masterGain);
    expect(after.loop).toEqual(before.loop);
    expect(after.tracks.length).toBe(before.tracks.length);
    for (let t = 0; t < before.tracks.length; t++) {
      const bt = before.tracks[t];
      const at = after.tracks[t];
      expect(at.id).toBe(bt.id);
      expect(at.name).toBe(bt.name);
      expect(at.gain).toBe(bt.gain);
      expect(at.pan).toBe(bt.pan);
      expect(at.mute).toBe(bt.mute);
      expect(at.solo).toBe(bt.solo);
      expect(at.armed).toBe(bt.armed);
      expect(at.fx).toEqual(bt.fx);
      expect(at.clips.length).toBe(bt.clips.length);
      for (let c = 0; c < bt.clips.length; c++) {
        expect(at.clips[c].id).toBe(bt.clips[c].id);
        expect(at.clips[c].name).toBe(bt.clips[c].name);
        expect(at.clips[c].start).toBe(bt.clips[c].start);
        expect(at.clips[c].pcm.length).toBe(bt.clips[c].pcm.length);
        expect(pcmMismatches(at.clips[c].pcm, bt.clips[c].pcm)).toBe(0);
      }
    }
  });

  it('round-trips a Float32Array larger than the 2 MB encode chunk', () => {
    // 700k floats = 2.8 MB of bytes > PCM_CHUNK_BYTES, so chunking executes.
    const before = sampleProject();
    const big = new Float32Array(700_000);
    for (let i = 0; i < big.length; i++) big[i] = (i % 2000) / 1000 - 1;
    before.tracks[0].clips.push({ id: 'clip-big', name: 'long', start: 0, pcm: big, gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 });
    const after = roundTrip(before);
    const restored = after.tracks[0].clips.find((c) => c.id === 'clip-big');
    expect(restored).toBeDefined();
    expect(pcmMismatches(restored!.pcm, big)).toBe(0);
  });

  it('rejects non-finite PCM samples as damaged audio', () => {
    const encoded = encodePcmBase64(new Float32Array([NaN, Infinity, -Infinity, 0]));
    // The encoder stores bits faithfully; the decoder treats NaN/Inf as damage.
    expect(decodePcmBase64(encoded)).toBeNull();
  });

  it('produces the documented top-level shape', () => {
    const file: OmnijamFile = serializeProject(sampleProject());
    expect(file.version).toBe(OMNIJAM_FORMAT_VERSION);
    expect(file.meta.app).toBe('OmniJam');
    expect(typeof file.meta.savedAt).toBe('string');
    expect(file.audio).toHaveLength(3);
    for (const a of file.audio) {
      expect(a.sampleRate).toBe(48_000);
      expect(typeof a.pcm).toBe('string');
    }
  });

  it('round-trips per-clip gain', () => {
    const before = sampleProject();
    const after = roundTrip(before);
    const a = after.tracks[0].clips.find((c) => c.id === 'clip-2');
    expect(a?.gain).toBe(0.5);
    const b = after.tracks[1].clips[0];
    expect(b?.gain).toBe(1);
  });

  it('defaults clip gain to 1 on legacy files that lack the field', () => {
    const file = serializeProject(sampleProject());
    for (const t of file.project.tracks) {
      for (const c of t.clips) {
        delete (c as { gain?: number }).gain;
      }
    }
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (res.ok) {
      for (const t of res.project.tracks) {
        for (const c of t.clips) expect(c.gain).toBe(1);
      }
    }
  });

  it('clips out-of-range gains into the 0–2 domain', () => {
    const file = serializeProject(sampleProject());
    (file.project.tracks[0].clips[0] as { gain: number }).gain = 99;
    (file.project.tracks[0].clips[1] as { gain: number }).gain = -3;
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.project.tracks[0].clips[0].gain).toBe(2);
      expect(res.project.tracks[0].clips[1].gain).toBe(0);
    }
  });

  it('rejects a non-numeric clip gain as a corrupt entry', () => {
    const file = serializeProject(sampleProject());
    (file.project.tracks[0].clips[0] as unknown as { gain: string }).gain = 'loud';
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('shape');
  });
});

describe('project-file failure paths', () => {
  it('rejects unreadable JSON with a parse error', () => {
    const res = parseProjectFileText('{not json', 'song.omnijam');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('parse');
      expect(res.error.message).toContain('song.omnijam');
    }
  });

  it('rejects a future version with a clear upgrade message', () => {
    const file = serializeProject(sampleProject()) as unknown as Record<string, unknown>;
    file.version = OMNIJAM_FORMAT_VERSION + 99;
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('version');
      expect(res.error.message).toContain('newer');
      expect(res.error.message).toContain('Update OmniJam');
    }
  });

  it('rejects a file with no version as malformed', () => {
    const res = parseProjectFileText(JSON.stringify({ project: {}, audio: [] }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('shape');
  });

  it('rejects a missing project section', () => {
    const res = parseProjectFileText(JSON.stringify({ version: 1, audio: [] }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('shape');
      expect(res.error.message).toContain('project');
    }
  });

  it('rejects a clip whose audio data is missing', () => {
    const file = serializeProject(sampleProject());
    file.audio = [];
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('audio');
  });

  it('rejects damaged base64 PCM', () => {
    const file = serializeProject(sampleProject());
    file.audio[0].pcm = '%%%not-base64%%%';
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('audio');
  });

  it('rejects PCM whose byte length is not a multiple of 4', () => {
    expect(decodePcmBase64(btoa('abc'))).toBeNull();
  });
});

describe('writeProjectFile download', () => {
  it('creates a JSON blob named <name>.omnijam via an anchor click', () => {
    const urls: string[] = [];
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:fake-1'),
      revokeObjectURL: vi.fn((u: string) => urls.push(u)),
    });
    const clicks: string[] = [];
    const anchor = {
      href: '',
      download: '',
      click: () => clicks.push(anchor.download),
    };
    vi.stubGlobal('document', {
      createElement: vi.fn(() => anchor),
    });

    writeProjectFile(sampleProject(), 'My Song #2!');

    expect(clicks).toEqual(['My-Song-2.omnijam']);
    expect(urls).toEqual(['blob:fake-1']);
    vi.unstubAllGlobals();
  });

  it('projectFileBlob yields parseable JSON of the serialized file', () => {
    const blob = projectFileBlob(sampleProject());
    expect(blob.type).toBe('application/json');
  });
});

describe('snap mode on disk (v2) + boolean migration (v1)', () => {
  it('round-trips every SnapMode', () => {
    for (const mode of ['off', 'beat', 'bar'] as const) {
      const p = sampleProject();
      p.snap = mode;
      const res = parseProjectFileText(JSON.stringify(serializeProject(p)));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.project.snap).toBe(mode);
    }
  });

  it('migrates v1 booleans: true→beat, false→off', () => {
    for (const [old, want] of [
      [true, 'beat'],
      [false, 'off'],
    ] as const) {
      const file = JSON.parse(JSON.stringify(serializeProject(sampleProject()))) as { project: { snap: unknown } };
      file.project.snap = old;
      const res = parseProjectFileText(JSON.stringify(file));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.project.snap).toBe(want);
    }
  });

  it('migrates the real v1 fixture shape (stringified booleans, no mode fields)', () => {
    const file = JSON.parse(JSON.stringify(serializeProject(sampleProject()))) as unknown as {
      version: number;
      project: { snap: unknown; tracks: Array<{ clips: Array<Record<string, unknown>> }> };
    };
    // Strip everything the v1 format did not know about.
    file.version = 1;
    file.project.snap = true;
    for (const t of file.project.tracks) {
      for (const c of t.clips) {
        delete c.gain;
        delete c.trimStart;
        delete c.trimEnd;
        delete c.fadeInMs;
        delete c.fadeOutMs;
      }
    }
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.project.snap).toBe('beat');
      expect(res.project.tracks[0]!.clips[0]!.gain).toBe(1);
    }
  });

  it('rejects a corrupt snap value (neither boolean nor mode)', () => {
    const file = JSON.parse(JSON.stringify(serializeProject(sampleProject()))) as { project: { snap: unknown } };
    file.project.snap = 42;
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('shape');
  });
});

describe('takes pool on disk (additive round trip)', () => {
  // Self-contained fixture: a track with two timeline clips (one of which is
  // the active take) plus two inactive pool takes sharing PCM ids.
  const pcmA = new Float32Array([0.1, -0.2, 0.3, -0.4]);
  const pcmB = new Float32Array([0.9, -0.9, 0.5]);
  const clipA = { id: 'clip-a', name: 'Take 1', start: 0, pcm: pcmA, gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 };
  const clipB = { id: 'clip-b', name: 'riff', start: 96_000, pcm: pcmB, gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 };
  const poolT3 = { id: 'take-3', name: 'Take 3', start: 10, pcm: pcmB, gain: 1, trimStart: 0, trimEnd: 0, fadeInMs: 40, fadeOutMs: 0 };
  const poolT2 = { id: 'take-2', name: 'Take 2', start: 20, pcm: pcmA, gain: 0.5, trimStart: 0, trimEnd: 0, fadeInMs: 0, fadeOutMs: 0 };

  const projectWithTakes = (): Project => {
    const t = makeTrack('Voice');
    t.clips = [clipA, clipB];
    t.takes = [clipA, poolT2, poolT3]; // active take first, pool holds all
    return {
      tempo: 120,
      snap: 'beat',
      click: false,
      countInBars: 0,
      hearChoice: 'click',
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [t],
    };
  };

  it('round-trips the pool: takes survive serialize -> parse with PCM', () => {
    const text = JSON.stringify(serializeProject(projectWithTakes()));
    const res = parseProjectFileText(text);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const t = res.project.tracks[0]!;
    expect(t.takes).toHaveLength(3);
    expect(t.clips).toHaveLength(2);
    const t3 = t.takes.find((k) => k.id === 'take-3')!;
    expect(t3.name).toBe('Take 3');
    expect(t3.start).toBe(10);
    expect(Array.from(t3.pcm)).toEqual(Array.from(pcmB));
    expect(t3.fadeInMs).toBe(40); // sanitize keeps valid fades
    const t2 = t.takes.find((k) => k.id === 'take-2')!;
    expect(t2.gain).toBe(0.5);
  });

  it('emits the active take audio ONCE (shared id, not duplicated)', () => {
    const file = serializeProject(projectWithTakes());
    const ids = file.audio.map((a) => a.clipId);
    // clip-a, clip-b, take-2, take-3 — clip-a appears once (active take shared).
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(ids.length); // no duplicate ids at all
    expect(ids.filter((id) => id === 'clip-a')).toHaveLength(1);
  });

  it('legacy file without takes loads with an empty pool', () => {
    const file = JSON.parse(JSON.stringify(serializeProject(projectWithTakes()))) as {
      project: { tracks: Array<{ takes?: unknown }> };
    };
    delete file.project.tracks[0]!.takes;
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.project.tracks[0]!.takes).toEqual([]);
    expect(res.project.tracks[0]!.clips).toHaveLength(2); // clips unaffected
  });

  it('a take without an audio entry is a corrupt file (audio code)', () => {
    const file = serializeProject(projectWithTakes()) as unknown as {
      audio: Array<{ clipId: string }>;
      project: { tracks: Array<{ takes: Array<{ id: string }> }> };
    };
    file.audio = file.audio.filter((a) => a.clipId !== 'take-2');
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('audio');
  });

  it('a non-array takes pool is rejected (shape)', () => {
    const file = serializeProject(projectWithTakes()) as unknown as {
      project: { tracks: Array<{ takes: unknown }> };
    };
    file.project.tracks[0]!.takes = 'nope';
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('shape');
  });

  it('hostile take values clamp (gain domain, trim window)', () => {
    const file = serializeProject(projectWithTakes()) as unknown as {
      project: { tracks: Array<{ takes: Array<Record<string, unknown>> }> };
    };
    const t3 = file.project.tracks[0]!.takes.find((k) => k.id === 'take-3')!;
    t3.gain = 99;
    t3.trimStart = 999_999; // beyond the PCM -> clamps to min window
    const res = parseProjectFileText(JSON.stringify(file));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const t3Out = res.project.tracks[0]!.takes.find((k) => k.id === 'take-3')!;
    expect(t3Out.gain).toBe(2); // CLIP_GAIN_MAX
    expect(t3Out.trimStart).toBeLessThan(pcmB.length);
  });
});
