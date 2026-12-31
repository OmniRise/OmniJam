/**
 * ----- templates ----- (v0.3-W10)
 * Three starter .omnijam projects shipped in resources/templates/ and
 * embedded here verbatim. The duplication is deliberate: the app must not
 * touch the disk to load a template in a browser, while the shipped files
 * stay the canonical copies a user can open directly. Both sides are
 * pinned byte-for-byte by tests/templates.test.ts, so they cannot drift.
 *
 * The UI "New from template" menu is DEFERRED; the loader below is the API.
 * `patches` mirrors the engine patch ids (engine/src/synth/instruments.rs:
 * 0 Grand Piano, 1 Electric Piano, 2 Strings, 3 Bass, 4 Drum Kit) and is
 * applied by the future menu hookup — until then a template opens with the
 * engine's default patch per track (pick the instrument manually).
 */
import { parseProjectFileText, type ProjectReadResult } from './project-file.js';

export interface TemplateDef {
  id: 'empty' | 'drums-beat' | 'keys-sketch';
  label: string;
  description: string;
  fileName: string;
  /** Per-track instrument patch id (engine instruments.rs order). */
  patches: number[];
  /** The .omnijam file contents, embedded verbatim. */
  text: string;
}

const EMPTY_TEXT = `{
  "version": 1,
  "meta": { "app": "OmniJam", "savedAt": "2026-12-31T00:00:00.000Z" },
  "project": {
    "tempo": 120,
    "snap": "beat",
    "click": false,
    "countIn": false,
    "countInBars": 0,
    "hearChoice": "click",
    "masterGain": 1,
    "loop": { "enabled": false, "start": 0, "end": 0 },
    "tracks": []
  },
  "audio": []
}
`;
const DRUMS_TEXT = `{
  "version": 1,
  "meta": { "app": "OmniJam", "savedAt": "2026-12-31T00:00:00.000Z" },
  "project": {
    "tempo": 120,
    "snap": "beat",
    "click": false,
    "countIn": false,
    "countInBars": 0,
    "hearChoice": "click",
    "masterGain": 1,
    "loop": { "enabled": false, "start": 0, "end": 0 },
    "tracks": [
      {
        "id": "t-drums",
        "name": "Drums",
        "gain": 1,
        "pan": 0,
        "mute": false,
        "solo": false,
        "armed": false,
        "kind": "midi",
        "fx": {},
        "clips": [],
        "takes": [],
        "midiClips": [
          {
            "id": "mc-beat",
            "name": "Beat",
            "start": 0,
            "events": [
              {"tick": 0, "kind": "note_on", "channel": 9, "byte1": 36, "byte2": 100},
              {"tick": 0, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 100, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 120, "kind": "note_off", "channel": 9, "byte1": 36, "byte2": 0},
              {"tick": 240, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 340, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 480, "kind": "note_on", "channel": 9, "byte1": 38, "byte2": 96},
              {"tick": 480, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 580, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 600, "kind": "note_off", "channel": 9, "byte1": 38, "byte2": 0},
              {"tick": 720, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 820, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 960, "kind": "note_on", "channel": 9, "byte1": 36, "byte2": 100},
              {"tick": 960, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 1060, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 1080, "kind": "note_off", "channel": 9, "byte1": 36, "byte2": 0},
              {"tick": 1200, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 1300, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 1440, "kind": "note_on", "channel": 9, "byte1": 38, "byte2": 96},
              {"tick": 1440, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 1540, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 1560, "kind": "note_off", "channel": 9, "byte1": 38, "byte2": 0},
              {"tick": 1680, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 1780, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 1920, "kind": "note_on", "channel": 9, "byte1": 36, "byte2": 100},
              {"tick": 1920, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 2020, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 2040, "kind": "note_off", "channel": 9, "byte1": 36, "byte2": 0},
              {"tick": 2160, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 2260, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 2400, "kind": "note_on", "channel": 9, "byte1": 38, "byte2": 96},
              {"tick": 2400, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 2500, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 2520, "kind": "note_off", "channel": 9, "byte1": 38, "byte2": 0},
              {"tick": 2640, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 2740, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 2880, "kind": "note_on", "channel": 9, "byte1": 36, "byte2": 100},
              {"tick": 2880, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 2980, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 3000, "kind": "note_off", "channel": 9, "byte1": 36, "byte2": 0},
              {"tick": 3120, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 3220, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0},
              {"tick": 3360, "kind": "note_on", "channel": 9, "byte1": 38, "byte2": 96},
              {"tick": 3360, "kind": "note_on", "channel": 9, "byte1": 46, "byte2": 80},
              {"tick": 3460, "kind": "note_off", "channel": 9, "byte1": 46, "byte2": 0},
              {"tick": 3480, "kind": "note_off", "channel": 9, "byte1": 38, "byte2": 0},
              {"tick": 3600, "kind": "note_on", "channel": 9, "byte1": 42, "byte2": 70},
              {"tick": 3700, "kind": "note_off", "channel": 9, "byte1": 42, "byte2": 0}
            ]
          }
        ]
      }
    ]
  },
  "audio": []
}
`;
const KEYS_TEXT = `{
  "version": 1,
  "meta": { "app": "OmniJam", "savedAt": "2026-12-31T00:00:00.000Z" },
  "project": {
    "tempo": 120,
    "snap": "beat",
    "click": false,
    "countIn": false,
    "countInBars": 0,
    "hearChoice": "click",
    "masterGain": 1,
    "loop": { "enabled": false, "start": 0, "end": 0 },
    "tracks": [
      {
        "id": "t-keys",
        "name": "Keys",
        "gain": 1,
        "pan": 0,
        "mute": false,
        "solo": false,
        "armed": false,
        "kind": "midi",
        "fx": {},
        "clips": [],
        "takes": [],
        "midiClips": [
          {
            "id": "mc-chords",
            "name": "Chords",
            "start": 0,
            "events": [
              {"tick": 0, "kind": "note_on", "channel": 0, "byte1": 57, "byte2": 90},
              {"tick": 0, "kind": "note_on", "channel": 0, "byte1": 60, "byte2": 90},
              {"tick": 0, "kind": "note_on", "channel": 0, "byte1": 64, "byte2": 90},
              {"tick": 1800, "kind": "note_off", "channel": 0, "byte1": 57, "byte2": 0},
              {"tick": 1800, "kind": "note_off", "channel": 0, "byte1": 60, "byte2": 0},
              {"tick": 1800, "kind": "note_off", "channel": 0, "byte1": 64, "byte2": 0},
              {"tick": 1920, "kind": "note_on", "channel": 0, "byte1": 53, "byte2": 90},
              {"tick": 1920, "kind": "note_on", "channel": 0, "byte1": 57, "byte2": 90},
              {"tick": 1920, "kind": "note_on", "channel": 0, "byte1": 60, "byte2": 90},
              {"tick": 3720, "kind": "note_off", "channel": 0, "byte1": 53, "byte2": 0},
              {"tick": 3720, "kind": "note_off", "channel": 0, "byte1": 57, "byte2": 0},
              {"tick": 3720, "kind": "note_off", "channel": 0, "byte1": 60, "byte2": 0},
              {"tick": 3840, "kind": "note_on", "channel": 0, "byte1": 55, "byte2": 90},
              {"tick": 3840, "kind": "note_on", "channel": 0, "byte1": 60, "byte2": 90},
              {"tick": 3840, "kind": "note_on", "channel": 0, "byte1": 64, "byte2": 90},
              {"tick": 5640, "kind": "note_off", "channel": 0, "byte1": 55, "byte2": 0},
              {"tick": 5640, "kind": "note_off", "channel": 0, "byte1": 60, "byte2": 0},
              {"tick": 5640, "kind": "note_off", "channel": 0, "byte1": 64, "byte2": 0},
              {"tick": 5760, "kind": "note_on", "channel": 0, "byte1": 55, "byte2": 90},
              {"tick": 5760, "kind": "note_on", "channel": 0, "byte1": 59, "byte2": 90},
              {"tick": 5760, "kind": "note_on", "channel": 0, "byte1": 62, "byte2": 90},
              {"tick": 7560, "kind": "note_off", "channel": 0, "byte1": 55, "byte2": 0},
              {"tick": 7560, "kind": "note_off", "channel": 0, "byte1": 59, "byte2": 0},
              {"tick": 7560, "kind": "note_off", "channel": 0, "byte1": 62, "byte2": 0}
            ]
          }
        ]
      }
    ]
  },
  "audio": []
}
`;

export const TEMPLATES: TemplateDef[] = [
  {
    id: 'empty',
    label: 'Empty',
    description: 'Zero tracks — a clean canvas.',
    fileName: 'empty.omnijam',
    patches: [],
    text: EMPTY_TEXT,
  },
  {
    id: 'drums-beat',
    label: 'Drums beat',
    description: 'GM drum kit groove — kick, snare, hats (2 bars, 120 BPM).',
    fileName: 'drums-beat.omnijam',
    patches: [4],
    text: DRUMS_TEXT,
  },
  {
    id: 'keys-sketch',
    label: 'Keys sketch',
    description: 'Piano chords — Am F C G (4 bars, 120 BPM).',
    fileName: 'keys-sketch.omnijam',
    patches: [0],
    text: KEYS_TEXT,
  },
];

/** Load a template through the SAME open-project path as File → Open. */
export function loadTemplate(id: string): ProjectReadResult | null {
  const t = TEMPLATES.find((x) => x.id === id);
  if (t === undefined) return null;
  return parseProjectFileText(t.text, t.fileName);
}
