/**
 * Export dialog: source (master/stems), time range (project/loop), format
 * (WAV 16/24, MP3 128/192/320), channels, file name — with progress and
 * cancel. Themed after the studio chrome; bottom sheet under 520px.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  applyExportPreset,
  downloadBytes,
  estimateExportBytes,
  exportProjectEx,
  EXPORT_PRESETS,
  resolveExportRate,
  type DialogFormat,
  type ExportChannels,
  type ExportOptions,
  type ExportProgress,
  type ExportRange,
  type ExportRate,
  type ExportSource,
} from '../io/export.js';
import { projectLength, SAMPLE_RATE, type Project } from '../state/project.js';
import { Segmented } from '../ui/Segmented.js';
import { isNative, writeExportFilesNative } from '../native/tauri.js';

const LS_KEY = 'omnijam-export-settings';

const DEFAULTS: ExportOptions = {
  source: 'master',
  range: 'all',
  format: 'wav16',
  channels: 'stereo',
  rate: 'project',
  baseName: 'omnijam-mixdown',
};

const loadSaved = (): ExportOptions => {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return DEFAULTS;
    return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<ExportOptions>) };
  } catch {
    return DEFAULTS;
  }
};

// ----- export presets -----
/** 'Last used' preset source: the settings persisted at the last RUN. Absent
 * until the first export runs; the chip then re-applies them (minus the file
 * name — a preset never clobbers it) any time the fields have drifted. */
const hasLastUsed = (): boolean => localStorage.getItem(LS_KEY) !== null;
const loadLastUsed = (): Partial<ExportOptions> | null => {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<ExportOptions>;
    const { baseName: _ignored, ...patch } = saved;
    void _ignored;
    return patch;
  } catch {
    return null;
  }
};

const fmtBytes = (n: number): string =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

export function ExportDialog(props: {
  open: boolean;
  project: Project;
  onClose: () => void;
  onDone: (status: string) => void;
}): ReactElement | null {
  const [opts, setOpts] = useState<ExportOptions>(loadSaved);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const abortRef = useRef(false);

  const loopUsable = props.project.loop.end > props.project.loop.start;
  // ----- midi ----- (v0.3-M1): the MIDI format renders events, not audio —
  // the audio-only fields disable and the note states the limitation.
  const isMidi = opts.format === 'midi';
  const audioNote = props.project.tracks
    .filter((t) => t.kind !== 'midi' && t.clips.length > 0)
    .map((t) => t.name)
    .join(', ');
  const durationSec =
    (opts.range === 'loop' && loopUsable
      ? props.project.loop.end - props.project.loop.start
      : projectLength(props.project.tracks, props.project.tempo)) / SAMPLE_RATE;
  const estimate = estimateExportBytes(opts, durationSec);
  const rateKhz = (resolveExportRate(opts.rate, SAMPLE_RATE) / 1000).toFixed(1).replace(/\.0$/, '');
  const fileCount = opts.source === 'stems'
    ? Math.max(1, props.project.tracks.filter((t) => t.clips.length > 0).length)
    : 1;

  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !running) props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props, running]);

  if (!props.open) return null;

  const set = (patch: Partial<ExportOptions>): void => setOpts((o) => ({ ...o, ...patch }));

  const run = async (): Promise<void> => {
    setRunning(true);
    setError(null);
    setDone(null);
    abortRef.current = false;
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(opts));
      const { files, skipped } = await exportProjectEx(
        props.project,
        opts,
        (p) => setProgress(p),
        () => abortRef.current,
      );
      // Stagger so multi-file downloads are not swallowed by the browser.
      const note =
        skipped.length > 0
          ? opts.format === 'midi'
            ? ` (audio tracks not converted: ${skipped.join(', ')})`
            : ` (skipped empty tracks: ${skipped.join(', ')})`
          : '';
      if (isNative) {
        // Desktop: real files — one save dialog (single file) or a folder pick (stems).
        const target = await writeExportFilesNative(files);
        if (!target) {
          props.onDone('Export cancelled');
          props.onClose();
          return;
        }
        props.onDone(`Exported ${files.map((f) => f.name).join(', ')}${note} to ${target}`);
        setDone(`✓ ${files.length} file${files.length === 1 ? '' : 's'} saved to ${target}`);
      } else {
        files.forEach((f, i) => setTimeout(() => downloadBytes(f.bytes, f.name), i * 350));
        props.onDone(`Exported ${files.map((f) => f.name).join(', ')}${note}`);
        setDone(`✓ ${files.length} file${files.length === 1 ? '' : 's'} downloaded`);
      }
    } catch (e: unknown) {
      const msg = String(e);
      if (msg.includes('cancelled')) {
        props.onDone('Export cancelled');
        props.onClose();
        return;
      }
      setError(msg);
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };

  return (
    <div
      className="oj-modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) props.onClose();
      }}
    >
      <div className="oj-modal" role="dialog" aria-label="Export">
        <div className="oj-modal-head">
          <h2>Export</h2>
          <button className="oj-x" onClick={() => !running && props.onClose()} aria-label="Close">
            ✕
          </button>
        </div>

        {/* ----- export presets ----- one-click field bundles (research doc
            row 3). A preset fills format/rate/source/channels/range and never
            touches the file name; picking any field afterwards works exactly
            as before. 'Last used' re-applies the settings persisted at the
            last run (disabled until the first export). */}
        <div className="oj-preset-row" role="group" aria-label="Export presets">
          {EXPORT_PRESETS.map((p) => (
            <button
              key={p.id}
              className="oj-btn oj-btn-sm oj-preset-chip"
              data-preset={p.id}
              disabled={running}
              onClick={() => set(applyExportPreset(p.patch, loopUsable))}
              title={`Fill the dialog fields: ${p.label}`}
            >
              {p.label}
            </button>
          ))}
          <button
            className="oj-btn oj-btn-sm oj-preset-chip"
            data-preset="last-used"
            disabled={running || !hasLastUsed()}
            onClick={() => {
              const last = loadLastUsed();
              if (last) set(applyExportPreset(last, loopUsable));
            }}
            title={hasLastUsed() ? 'Re-apply the settings of your last export' : 'Run an export once — this chip remembers its settings'}
          >
            Last used
          </button>
        </div>

        <div className="oj-sec">Source</div>
        <Segmented<ExportSource>
          ariaLabel="Export source"
          value={opts.source}
          onChange={(v) => set({ source: v })}
          options={[
            { value: 'master', label: 'Master mix', disabled: isMidi, hint: isMidi ? 'MIDI export renders the MIDI tracks as a .mid' : undefined },
            { value: 'stems', label: `Stems (${fileCount})`, hint: 'One file per track with content, FX applied', disabled: isMidi },
          ]}
        />

        <div className="oj-sec">Time range</div>
        <Segmented<ExportRange>
          ariaLabel="Export time range"
          value={opts.range === 'loop' && !loopUsable ? 'all' : opts.range}
          onChange={(v) => set({ range: v })}
          options={[
            { value: 'all', label: 'Entire project' },
            {
              value: 'loop',
              label: 'Loop region',
              disabled: !loopUsable || isMidi,
              hint: isMidi ? 'MIDI export writes the entire project' : loopUsable ? undefined : 'Set a loop region first: shift-drag on the timeline',
            },
          ]}
        />

        <div className="oj-sec">Format</div>
        <Segmented<DialogFormat>
          className="oj-fmt-seg"
          ariaLabel="Export format"
          value={opts.format}
          onChange={(v) => set({ format: v })}
          options={[
            { value: 'wav16', label: 'WAV 16' },
            { value: 'wav24', label: 'WAV 24' },
            { value: 'mp3-128', label: 'MP3 128' },
            { value: 'mp3-192', label: 'MP3 192' },
            { value: 'mp3-320', label: 'MP3 320' },
            { value: 'flac16', label: 'FLAC 16' },
            { value: 'flac24', label: 'FLAC 24' },
            { value: 'ogg-q5', label: 'OGG q5', hint: 'Vorbis q5 VBR ≈ 160 kbps stereo — lossy, much smaller than FLAC' },
            { value: 'midi', label: 'MIDI', hint: 'Standard MIDI File (format 1) — the MIDI tracks only, audio is not converted' },
          ]}
        />
        {isMidi && (
          <div className="oj-midi-note" role="note">
            MIDI export writes the MIDI tracks to a .mid (tempo {props.project.tempo}, 480 PPQ). Audio
            tracks are NOT converted{audioNote.length > 0 ? ` (staying behind: ${audioNote})` : ''}. MIDI
            plays no audio yet — instruments arrive in v0.3-M2.
          </div>
        )}

        <div className="oj-sec">Channels</div>
        <Segmented<ExportChannels>
          ariaLabel="Export channels"
          value={opts.channels}
          onChange={(v) => set({ channels: v })}
          options={[
            { value: 'stereo', label: 'Stereo', disabled: isMidi },
            { value: 'mono', label: 'Mono', disabled: isMidi },
          ]}
        />

        <div className="oj-sec">Sample rate</div>
        <Segmented<ExportRate>
          ariaLabel="Export sample rate"
          value={opts.rate}
          onChange={(v) => set({ rate: v })}
          options={[
            { value: 'project', label: `Project (${rateKhz} kHz)`, hint: 'No conversion — files come out at the project rate', disabled: isMidi },
            { value: '44100', label: '44.1 kHz', hint: 'Real resampling (windowed-sinc) to CD rate', disabled: isMidi },
            { value: '48000', label: '48 kHz', hint: 'Real resampling (windowed-sinc) to video rate', disabled: isMidi },
          ]}
        />

        <div className="oj-sec">File name</div>
        <div className="oj-name-row">
          <input
            value={opts.baseName}
            onChange={(e) => set({ baseName: e.target.value.replace(/[\\/:*?"<>|]/g, '') })}
            spellCheck={false}
            aria-label="File name"
          />
          <span className="oj-ext-chip">
            {opts.format === 'midi' ? '.mid' : opts.format.startsWith('wav') ? '.wav' : opts.format.startsWith('flac') ? '.flac' : opts.format.startsWith('ogg') ? '.ogg' : '.mp3'}
          </span>
        </div>

        {progress && (
          <div className="oj-progress">
            <div className="oj-progress-bar">
              <div
                className={`oj-progress-fill${progress.frac < 0 ? ' ind' : ''}`}
                style={{ width: progress.frac < 0 ? '40%' : `${Math.round(progress.frac * 100)}%` }}
              />
            </div>
            <div className="oj-progress-label">{progress.label}</div>
          </div>
        )}
        {error && <div className="oj-modal-error">Export failed — {error}</div>}
        {done && <div className="oj-progress-label oj-done">{done}</div>}

        <div className="oj-modal-foot">
          <span className="oj-est">
            ≈ {fmtBytes(estimate)} · {fileCount} file{fileCount === 1 ? '' : 's'} ·{' '}
            {opts.rate === 'project' ? `${rateKhz} kHz (project)` : `${rateKhz} kHz`}
          </span>
          <div className="oj-foot-btns">
            {running ? (
              <button className="oj-btn" onClick={() => (abortRef.current = true)}>
                Stop
              </button>
            ) : (
              <button className="oj-btn" onClick={props.onClose}>
                Cancel
              </button>
            )}
            <button
              className="oj-btn oj-btn-accent"
              onClick={() => void run()}
              disabled={running || opts.baseName.trim().length === 0}
            >
              {running ? 'Exporting…' : 'Export'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
