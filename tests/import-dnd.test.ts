/**
 * Drag & drop split model (desktop wave B): dropped files route to the
 * project OPEN path (.omnijam) or the audio IMPORT path — the same paths the
 * Open menu and the Import button use. Pure helper; the React drop handlers
 * consume its two groups.
 */
import { describe, expect, it } from 'vitest';
import { isAudioFile, isProjectFile, splitDroppedFiles } from '../src/io/import.js';

const f = (name: string, type = ''): File => new File([new Uint8Array(4)], name, { type });

describe('isProjectFile', () => {
  it('matches the .omnijam extension, case-insensitive', () => {
    expect(isProjectFile(f('song.omnijam'))).toBe(true);
    expect(isProjectFile(f('SONG.OMNIJAM'))).toBe(true);
    expect(isProjectFile(f('song.omnijam.bak'))).toBe(false);
    expect(isProjectFile(f('song.wav'))).toBe(false);
  });
});

describe('isAudioFile', () => {
  it('keeps browser-decodable audio extensions', () => {
    expect(isAudioFile(f('a.wav'))).toBe(true);
    expect(isAudioFile(f('a.mp3'))).toBe(true);
    expect(isAudioFile(f('a.ogg'))).toBe(true);
    expect(isAudioFile(f('a.flac'))).toBe(true);
    expect(isAudioFile(f('a.txt'))).toBe(false);
  });

  it('accepts audio MIME even with an odd extension', () => {
    expect(isAudioFile(f('a.bin', 'audio/mpeg'))).toBe(true);
  });
});

describe('splitDroppedFiles', () => {
  it('routes audio to the import group and projects to the open group', () => {
    const drop = splitDroppedFiles([f('a.wav'), f('song.omnijam'), f('b.mp3')]);
    expect(drop.projects.map((x) => x.name)).toEqual(['song.omnijam']);
    expect(drop.audio.map((x) => x.name)).toEqual(['a.wav', 'b.mp3']);
  });

  it('audio-only drop opens nothing (browser flow: imports only)', () => {
    const drop = splitDroppedFiles([f('a.wav'), f('b.ogg')]);
    expect(drop.projects).toHaveLength(0);
    expect(drop.audio).toHaveLength(2);
  });

  it('project-only drop imports nothing (native: opens the project)', () => {
    const drop = splitDroppedFiles([f('song.omnijam')]);
    expect(drop.audio).toHaveLength(0);
    expect(drop.projects).toHaveLength(1);
  });

  it('keeps order inside each group and takes the first project first', () => {
    const drop = splitDroppedFiles([f('z.omnijam'), f('a.mp3'), f('a.omnijam'), f('b.flac')]);
    expect(drop.projects.map((x) => x.name)).toEqual(['z.omnijam', 'a.omnijam']);
    expect(drop.audio.map((x) => x.name)).toEqual(['a.mp3', 'b.flac']);
  });

  it('unknown files land in neither group (status message, no crash)', () => {
    const drop = splitDroppedFiles([f('notes.txt'), f('song.omnijam.bak')]);
    expect(drop.projects).toHaveLength(0);
    expect(drop.audio).toHaveLength(0);
  });
});
