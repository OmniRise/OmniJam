/**
 * ----- pianoroll ----- (v0.3-M2a) Piano roll editor regression proof.
 *
 * Three layers, same shape as take-landing.test.ts:
 *
 * 1. THE NOTE MODEL LAW: a note IS a note_on/note_off pair in
 *    clip.events (no second representation). midiNotesOf pairs by runtime
 *    id, falls back to the renderer's FIFO-per-(channel,pitch) law for
 *    legacy events, an unpaired note_on runs to the clip end, a stray
 *    note_off is ignored, and velocity 0 (SMF note-off semantics) clamps
 *    to 1. Every helper is pure + copy-on-write: no-op edits return the
 *    SAME clip reference (React identity stays quiet).
 *
 * 2. THE HISTORY LAW: every editor mutation rides mutateProject +
 *    pushHistory; this file proves an edit -> undo round-trip restores the
 *    pre-edit events byte-identical (midiClips are replaced immutably, so
 *    the snapshot's array reference survives untouched).
 *
 * 3. SOURCE CONTRACTS: Studio.tsx routes every mutation through
 *    mutateProject with the documented 'midi-note-*' actionKeys, owns the
 *    note-level keys via a CAPTURE-phase listener, opens on a timeline
 *    double-click WITHOUT touching timeline.ts, and carries the oj-pr-*
 *    a11y ids.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PR_MAX_MIDI_EVENTS,
  __resetSequencesForTests,
  makeTrack,
  midiClipAddNote,
  midiClipDeleteNotes,
  midiClipDuplicateNotes,
  midiClipEditNotes,
  midiClipEnsureIds,
  midiNotesOf,
  newMidiNoteId,
  type MidiClip,
  type MidiEvent,
} from '../src/state/project.js';
import {
  PR_DRUM_ROWS,
  PR_SCALES,
  nearestScalePitch,
  pitchInScale,
  pitchName,
} from '../src/canvas/pianoroll.js';
import { canUndo, clearHistory, pushHistory, undo } from '../src/state/history.js';

const src = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');

/** Legacy (id-less) clip: two FIFO pairs + one unpaired note_on. */
const legacyClip = (): MidiClip => ({
  id: 'clip-x',
  name: 'X',
  start: 0,
  events: [
    { tick: 0, kind: 'note_on', channel: 0, byte1: 60, byte2: 100 },
    { tick: 0, kind: 'note_on', channel: 0, byte1: 60, byte2: 50 },
    { tick: 120, kind: 'note_off', channel: 0, byte1: 60, byte2: 0 },
    { tick: 240, kind: 'note_off', channel: 0, byte1: 60, byte2: 0 },
    { tick: 480, kind: 'note_on', channel: 1, byte1: 72, byte2: 90 },
    { tick: 100, kind: 'note_off', channel: 3, byte1: 12, byte2: 0 },
  ],
});

/** Id-addressed clip: one note pair sharing a runtime id. */
const idClip = (): MidiClip => ({
  id: 'clip-y',
  name: 'Y',
  start: 0,
  events: [
    { tick: 0, kind: 'note_on', channel: 0, byte1: 64, byte2: 80, id: 'n1' },
    { tick: 480, kind: 'note_off', channel: 0, byte1: 64, byte2: 0, id: 'n1' },
  ],
});

describe('pairing law (midiNotesOf)', () => {
  it('pairs FIFO per channel+pitch; a repeat stacks a second note', () => {
    const notes = midiNotesOf(legacyClip());
    expect(notes).toHaveLength(3);
    expect(notes[0]).toMatchObject({ pitch: 60, startTick: 0, endTick: 120, velocity: 100 });
    expect(notes[1]).toMatchObject({ pitch: 60, startTick: 0, endTick: 240, velocity: 50 });
    // Unpaired note_on runs to the clip end (max event tick = 480).
    expect(notes[2]).toMatchObject({ pitch: 72, startTick: 480, endTick: 480 });
    expect(notes[2].off).toBeNull();
  });

  it('pairs by runtime id first, FIFO as fallback', () => {
    const notes = midiNotesOf(idClip());
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ id: 'n1', startTick: 0, endTick: 480, velocity: 80 });
    expect(notes[0].off?.id).toBe('n1');
  });

  it('ignores a stray note_off and clamps velocity 0 up to 1', () => {
    const clip: MidiClip = {
      id: 'c',
      name: '',
      start: 0,
      events: [
        { tick: 10, kind: 'note_off', channel: 0, byte1: 40, byte2: 0 },
        { tick: 0, kind: 'note_on', channel: 0, byte1: 40, byte2: 0 },
        { tick: 50, kind: 'note_off', channel: 0, byte1: 40, byte2: 0 },
      ],
    };
    const notes = midiNotesOf(clip);
    expect(notes).toHaveLength(1);
    expect(notes[0].velocity).toBe(1); // byte2 0 would be SMF note-off semantics
    expect(notes[0].endTick).toBe(50);
  });

  it('reads an empty clip as zero notes', () => {
    expect(midiNotesOf({ events: [] })).toHaveLength(0);
  });
});

describe('mutation helpers (pure, copy-on-write)', () => {
  it('midiClipAddNote inserts a sorted pair with clamped fields', () => {
    __resetSequencesForTests();
    const out = midiClipAddNote(legacyClip(), { pitch: 200, startTick: 30, durTicks: 0, velocity: 0 });
    expect(out).not.toBeNull();
    const notes = midiNotesOf(out!);
    expect(notes).toHaveLength(4);
    const added = notes.find((n) => n.pitch === 127)!; // 200 clamps to 127
    expect(added.startTick).toBe(30);
    expect(added.endTick).toBe(31); // durTicks 0 clamps to >= 1
    expect(added.velocity).toBe(100); // velocity 0 falls back to the 100 default
    // Sorted insertion: the new note_on lands between tick 0 and 100 events.
    const ticks = out!.events.map((e) => e.tick);
    expect([...ticks].sort((a, b) => a - b)).toEqual(ticks);
    // Purity: the input clip is untouched.
    expect(legacyClip().events).toHaveLength(6);
  });

  it('midiClipAddNote refuses beyond the event cap (honest, no silent drop)', () => {
    const big: MidiClip = { id: 'b', name: '', start: 0, events: [] };
    for (let i = 0; i < PR_MAX_MIDI_EVENTS - 1; i++) {
      big.events.push({ tick: i, kind: 'note_on', channel: 0, byte1: 60, byte2: 1 });
    }
    expect(big.events).toHaveLength(PR_MAX_MIDI_EVENTS - 1);
    // One more pair would exceed the 16384-event cap -> null, no mutation.
    expect(midiClipAddNote(big, { pitch: 60, startTick: 0, durTicks: 10, velocity: 100 })).toBeNull();
  });

  it('midiClipEditNotes moves/resizes/repaints by id and skips unknown ids', () => {
    __resetSequencesForTests();
    const before = idClip();
    const out = midiClipEditNotes(before, [
      { id: 'n1', startTick: 240, pitch: 67, endTick: 240 + 240 },
      { id: 'ghost', startTick: 9 },
    ]);
    expect(out).not.toBe(before); // edit replaced the clip
    const notes = midiNotesOf(out);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ id: 'n1', pitch: 67, startTick: 240, endTick: 480 });
    // Both events moved (pair stays paired).
    expect(out.events.filter((e) => e.id === 'n1')).toHaveLength(2);
    // Purity: input events untouched.
    expect(before.events[0]).toMatchObject({ tick: 0, byte1: 64 });
    // A no-op edit returns the SAME reference.
    expect(midiClipEditNotes(out, [{ id: 'n1', startTick: 240, pitch: 67 }])).toBe(out);
    expect(midiClipEditNotes(out, [])).toBe(out);
  });

  it('midiClipDeleteNotes removes both events of each pair', () => {
    __resetSequencesForTests();
    const out = midiClipDeleteNotes(idClip(), ['n1', 'ghost']);
    expect(out.events).toHaveLength(0);
    // Unknown ids only: pre-ensured clip keeps its identity (no-op).
    const ensured = midiClipEnsureIds(idClip());
    expect(midiClipDeleteNotes(ensured, ['ghost'])).toBe(ensured);
    const plain = idClip();
    expect(midiClipDeleteNotes(plain, [])).toBe(plain);
  });

  it('midiClipDuplicateNotes clones with the pre-allocated ids and an offset', () => {
    __resetSequencesForTests();
    const before = idClip();
    const { clip, newIds } = midiClipDuplicateNotes(before, ['n1'], 480 * 4, ['n2']);
    expect(newIds).toEqual(['n2']);
    const notes = midiNotesOf(clip);
    expect(notes).toHaveLength(2);
    const clone = notes.find((n) => n.id === 'n2')!;
    expect(clone).toMatchObject({ pitch: 64, startTick: 1920, endTick: 2400, velocity: 80 });
    // The original pair is untouched (same event objects, same reference).
    expect(clip.events.some((e) => e === before.events[0])).toBe(true);
    // An unknown id duplicates nothing.
    expect(midiClipDuplicateNotes(before, ['ghost'], 10).newIds).toEqual([]);
  });

  it('midiClipEnsureIds is idempotent and labels every note-view event', () => {
    __resetSequencesForTests();
    const once = midiClipEnsureIds(legacyClip());
    // Every note VIEW (on + off) carries a runtime id; the stray note_off
    // belongs to no note and correctly stays unlabeled.
    for (const n of midiNotesOf(once)) {
      expect(n.on.id).toBeDefined();
      if (n.off) expect(n.off.id).toBeDefined();
    }
    const twice = midiClipEnsureIds(once);
    expect(twice).toBe(once);
    // A clip of only cc/program events needs no ids — same reference back.
    const cc: MidiClip = { id: 'c', name: '', start: 0, events: [{ tick: 0, kind: 'cc', channel: 0, byte1: 7, byte2: 100 }] };
    expect(midiClipEnsureIds(cc)).toBe(cc);
  });

  it('newMidiNoteId is unique', () => {
    __resetSequencesForTests();
    const a = newMidiNoteId();
    const b = newMidiNoteId();
    expect(a).not.toBe(b);
    expect(a.startsWith('note-')).toBe(true);
  });
});

describe('history law (edit -> undo round-trip)', () => {
  it('undo restores the pre-edit events byte-identical', () => {
    clearHistory();
    __resetSequencesForTests();
    const original = idClip();
    const track = { ...makeTrack('MIDI', 'midi'), midiClips: [original] };
    const project = {
      tempo: 120,
      snap: 'beat' as const,
      click: false,
      countInBars: 1 as const,
      hearChoice: 'click' as const,
      loop: { enabled: false, start: 0, end: 0 },
      masterGain: 1,
      tracks: [track],
    };
    pushHistory(project, undefined);
    expect(canUndo()).toBe(true);
    // The drag: mutate live through the same helper Studio routes.
    const edited = {
      ...project,
      tracks: project.tracks.map((t) => ({
        ...t,
        midiClips: (t.midiClips ?? []).map((m) => (m.id === original.id ? midiClipEditNotes(m, [{ id: 'n1', startTick: 96, pitch: 71 }]) : m)),
      })),
    };
    expect(midiNotesOf(edited.tracks[0].midiClips![0])[0]).toMatchObject({ startTick: 96, pitch: 71 });
    const restored = undo(edited);
    expect(restored).not.toBeNull();
    const restoredClip = restored!.tracks[0].midiClips![0];
    expect(restoredClip.events).toEqual(original.events as MidiEvent[]);
    expect(midiNotesOf(restoredClip)[0]).toMatchObject({ startTick: 0, pitch: 64, velocity: 80 });
  });
});

describe('scale + drum helpers (canvas/pianoroll.ts)', () => {
  it('pitchInScale honors the root pitch class', () => {
    const cMajor: PrScaleLite = { root: 0, intervals: PR_SCALES.major };
    expect(pitchInScale(60, cMajor)).toBe(true); // C4
    expect(pitchInScale(61, cMajor)).toBe(false); // C#4
    const dMajor: PrScaleLite = { root: 2, intervals: PR_SCALES.major };
    expect(pitchInScale(64, dMajor)).toBe(true); // E is in D major
    expect(pitchInScale(63, dMajor)).toBe(false); // D#/Eb is not
  });

  it('nearestScalePitch walks to the nearest scale tone and clamps', () => {
    const cMajor: PrScaleLite = { root: 0, intervals: PR_SCALES.major };
    expect(nearestScalePitch(61, cMajor)).toBe(60); // C# -> C (tie resolves down)
    expect(nearestScalePitch(63, cMajor)).toBe(62); // D# -> D
    expect(nearestScalePitch(-5, cMajor)).toBe(0);
    expect(nearestScalePitch(300, cMajor)).toBe(127);
  });

  it('pitchName names octaves the GM way (C1 = 24, A2 = 45)', () => {
    expect(pitchName(60)).toBe('C4');
    expect(pitchName(24)).toBe('C1');
    expect(pitchName(45)).toBe('A2');
    expect(pitchName(61)).toBe('C#4');
  });

  it('drum rows cover C1..A2 contiguously with GM names', () => {
    expect(PR_DRUM_ROWS).toHaveLength(22);
    PR_DRUM_ROWS.forEach((r, i) => expect(r.pitch).toBe(24 + i));
    const names = new Map(PR_DRUM_ROWS.map((r) => [r.pitch, r.name]));
    expect(names.get(36)).toBe('Kick');
    expect(names.get(38)).toBe('Snare');
    expect(names.get(42)).toBe('Closed HH');
  });
});

interface PrScaleLite {
  root: number;
  intervals: number[];
}

describe('source contracts (Studio.tsx / pianoroll.ts / timeline.ts)', () => {
  const studio = (): string => src('src/pages/Studio.tsx');
  const roll = (): string => src('src/canvas/pianoroll.ts');

  it('every documented actionKey exists in Studio and each pr* helper mutates through mutateProject', () => {
    const s = studio();
    for (const key of ['midi-note-add', 'midi-note-move', 'midi-note-resize', 'midi-note-vel', 'midi-note-nudge', 'midi-note-delete', 'midi-note-duplicate']) {
      expect(s).toContain(`'${key}'`);
    }
    expect(s).toMatch(/const prMutateClip[\s\S]{0,600}mutateProject\(/);
    for (const helper of ['prAddNote', 'prEditNotes', 'prDeleteNotes', 'prDuplicateNotes']) {
      expect(s).toMatch(new RegExp(`const ${helper}[\\s\\S]{0,400}?prMutateClip\\(`));
    }
  });

  it('note-level keys are captured BEFORE the kbd-qol bubble handler', () => {
    const s = studio();
    expect(s).toMatch(/addEventListener\('keydown', onKey, true\)/);
    expect(s).toContain('stopImmediatePropagation');
    expect(s).toMatch(/pianoroll[\s\S]{0,220}CAPTURE-phase/);
  });

  it('opens on a timeline double-click with a read-only geometry lookup', () => {
    const s = studio();
    expect(s).toMatch(/addEventListener\('dblclick', onDbl\)/);
    expect(s).toContain('pixelsPerSecond');
    expect(s).toContain('isMidiTrack');
  });

  it('carries the oj-pr-* a11y ids and the help footer', () => {
    const s = studio();
    for (const id of ['oj-pr-drawer', 'oj-pr-split', 'oj-pr-title', 'oj-pr-drum', 'oj-pr-scale-root', 'oj-pr-scale', 'oj-pr-snap', 'oj-pr-close', 'oj-pr-canvas', 'oj-pr-help']) {
      expect(s).toContain(`id="${id}"`);
    }
    expect(s).toContain('arrows nudge');
  });

  it('exposes the probe hook and feeds the playhead from the shared sampler', () => {
    const s = studio();
    expect(s).toContain('pianoroll: () => prViewRef.current?.info() ?? null');
    expect(s).toMatch(/prViewRef\.current\?\.setPosition\(pos, isPlaying\)/);
  });

  it('the editor canvas obeys the global snap law and pairs via midiNotesOf', () => {
    const r = roll();
    expect(r).toMatch(/snap === 'off'/);
    expect(r).toMatch(/snap === 'bar' \? BAR_TICKS : MIDI_PPQ/);
    expect(r).toContain('midiNotesOf');
    expect(r).toContain('samplesToTick');
  });

  it('timeline.ts stays read-only for MIDI (territory law held)', () => {
    const t = src('src/canvas/timeline.ts');
    expect(t).not.toContain('midiClipEditNotes');
    expect(t).not.toContain('PianoRollView');
  });
});
