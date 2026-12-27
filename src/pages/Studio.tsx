import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import {
  composeTimeline,
  formatPosition,
  makeTrack,
  makeInitialProject,
  MAX_TRACKS,
  projectLength,
  SAMPLE_RATE,
  samplesPerBar,
  snapToGrid,
  splitClipAt,
  type Project,
  type Track,
} from '../state/project.js';
import { TimelineView, TRACK_HEIGHT } from '../canvas/timeline.js';
import { EngineHost } from '../audio/playback.js';
import { downmix } from '../io/import.js';
import { downloadBytes, renderMixdown } from '../io/export.js';
import type { FxParams } from '../engine-bridge/types.js';

/** OmniJam Studio — the DAW screen. Phase P2: playback, timeline, import, export, mixer, FX. */
export default function Studio() {
  const [project, setProject] = useState<Project>(() => makeInitialProject());
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selTrack, setSelTrack] = useState(0);
  const [fxOpen, setFxOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [status, setStatus] = useState('Loading engine…');

  const hostRef = useRef<EngineHost | null>(null);
  const timelineRef = useRef<TimelineView | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const posRef = useRef(0);
  const posLabelRef = useRef<HTMLSpanElement | null>(null);
  const playingRef = useRef(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const recInfoRef = useRef<{ idx: number; startPos: number; trim: number } | null>(null);

  // Boot the audio host once.
  useEffect(() => {
    const host = new EngineHost();
    hostRef.current = host;
    let disposed = false;
    host
      .start()
      .then(() => {
        if (!disposed) {
          setReady(true);
          setStatus('Ready');
        }
      })
      .catch((e: unknown) => setStatus(`Engine failed: ${String(e)}`));
    return () => {
      disposed = true;
      host.dispose();
      hostRef.current = null;
    };
  }, []);

  // Playhead/playing-state sampler (no per-frame React re-render: direct DOM).
  useEffect(() => {
    let raf = 0;
    const tick = (): void => {
      const host = hostRef.current;
      if (host?.ready) {
        const pos = host.position();
        const isPlaying = host.isPlaying();
        posRef.current = pos;
        if (isPlaying !== playingRef.current) {
          playingRef.current = isPlaying;
          setPlaying(isPlaying);
        }
        timelineRef.current?.setPosition(pos, isPlaying);
        if (posLabelRef.current) {
          posLabelRef.current.textContent = formatPosition(pos, project.tempo);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [project.tempo]);

  // Push the whole project into the engine whenever it changes.
  useEffect(() => {
    const host = hostRef.current;
    if (!host?.ready) return;
    const len = projectLength(project.tracks, project.tempo);
    host.setProjectLen(len);
    host.setTempo(project.tempo);
    host.setMasterGain(project.masterGain);
    host.setClick(project.click);
    host.setLoop(project.loop.enabled, project.loop.start, project.loop.end);
    project.tracks.forEach((t, i) => {
      host.setTrackParams(i, t.gain, t.pan, t.mute, t.solo);
      host.setTrackFx(i, t.fx);
      host.setTrackPcm(i, composeTimeline(t, len));
    });
  }, [project, ready]);

  // Timeline canvas lifecycle.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const view = new TimelineView(canvas, {
      onSeek: (sample) => hostRef.current?.seek(sample),
      onMoveClip: (fromIdx, clipId, newStart, toIdx) =>
        moveClip(clipId, fromIdx, toIdx, newStart),
      onSelect: (clipId) => setSelectedClipId(clipId),
      onLoopRegion: (start, end) =>
        setProject((p) => ({ ...p, loop: { ...p.loop, enabled: true, start, end } })),
    });
    timelineRef.current = view;
    return () => {
      view.dispose();
      timelineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the timeline in sync with project state.
  useEffect(() => {
    timelineRef.current?.update(project.tracks, project.tempo, project.snap, project.loop);
  }, [project]);

  const mutateTrack = (idx: number, fn: (t: Track) => Track): void => {
    setProject((p) => ({
      ...p,
      tracks: p.tracks.map((t, i) => (i === idx ? fn({ ...t, clips: [...t.clips] }) : t)),
    }));
  };

  const moveClip = (clipId: string, fromIdx: number, toIdx: number, newStart: number): void => {
    setProject((p) => {
      const clip = p.tracks[fromIdx]?.clips.find((c) => c.id === clipId);
      if (!clip) return p;
      const start = snapToGrid(newStart, p.tempo, p.snap);
      return {
        ...p,
        tracks: p.tracks.map((t, i) => {
          if (i === fromIdx && i === toIdx)
            return { ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, start } : c)) };
          if (i === fromIdx) return { ...t, clips: t.clips.filter((c) => c.id !== clipId) };
          if (i === toIdx) return { ...t, clips: [...t.clips, { ...clip, start }] };
          return t;
        }),
      };
    });
  };

  const addTrack = (): void => {
    setProject((p) => {
      if (p.tracks.length >= MAX_TRACKS) return p;
      return { ...p, tracks: [...p.tracks, makeTrack(`Track ${p.tracks.length + 1}`)] };
    });
  };

  const removeTrack = (idx: number): void => {
    setProject((p) => {
      if (p.tracks.length <= 1) return p;
      return { ...p, tracks: p.tracks.filter((_, i) => i !== idx) };
    });
    setSelTrack(0);
  };

  const setTrackFx = (idx: number, fx: FxParams): void => mutateTrack(idx, (t) => ({ ...t, fx }));

  const onImportFile = async (file: File): Promise<void> => {
    try {
      setStatus(`Decoding ${file.name}…`);
      const bytes = await file.arrayBuffer();
      // Decode via a throwaway offline context; the engine host context stays untouched.
      const ctx = new OfflineAudioContext(1, 128, SAMPLE_RATE);
      const buffer = await ctx.decodeAudioData(bytes);
      const pcm = downmix(buffer);
      const start = snapToGrid(posRef.current, project.tempo, project.snap);
      const idx = Math.min(selTrack, project.tracks.length - 1);
      mutateTrack(idx, (t) => ({
        ...t,
        clips: [...t.clips, { id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: file.name, start, pcm }],
      }));
      setStatus(`Imported ${file.name} (${(buffer.duration).toFixed(1)}s) → ${project.tracks[idx]?.name ?? 'track'}`);
    } catch (e: unknown) {
      setStatus(`Import failed: ${String(e)}`);
    }
  };

  const onExport = async (): Promise<void> => {
    const host = hostRef.current;
    if (!host) return;
    host.stop();
    setExporting(true);
    setStatus('Rendering mixdown…');
    try {
      const bytes = await renderMixdown(project);
      downloadBytes(bytes, 'omnijam-mixdown.wav');
      setStatus(`Exported omnijam-mixdown.wav (${(bytes.length / 1024 / 1024).toFixed(1)} MB)`);
    } catch (e: unknown) {
      setStatus(`Export failed: ${String(e)}`);
    } finally {
      setExporting(false);
    }
  };

  const deleteSelectedClip = (): void => {
    if (!selectedClipId) return;
    setProject((p) => ({
      ...p,
      tracks: p.tracks.map((t) => ({ ...t, clips: t.clips.filter((c) => c.id !== selectedClipId) })),
    }));
    timelineRef.current?.selectClip(null);
    setSelectedClipId(null);
  };

  const splitSelectedClip = (): void => {
    if (!selectedClipId) return;
    const at = posRef.current;
    setProject((p) => ({
      ...p,
      tracks: p.tracks.map((t) => {
        const clip = t.clips.find((c) => c.id === selectedClipId);
        if (!clip) return t;
        const parts = splitClipAt(clip, at);
        if (!parts) return t;
        return { ...t, clips: [...t.clips.filter((c) => c.id !== clip.id), ...parts] };
      }),
    }));
  };

  const togglePlay = (): void => {
    if (recording) return;
    const host = hostRef.current;
    if (!host?.ready) return;
    if (host.isPlaying()) host.stop();
    else host.play(posRef.current);
  };

  const toggleRecord = (): void => {
    const host = hostRef.current;
    if (!host?.ready) return;
    if (recording) {
      void stopRec();
      return;
    }
    let idx = project.tracks.findIndex((t) => t.armed);
    if (idx < 0) {
      idx = Math.min(selTrack, project.tracks.length - 1);
      mutateTrack(idx, (t) => ({ ...t, armed: true }));
    }
    const startPos = Math.max(0, Math.floor(posRef.current));
    const trim = project.countIn ? samplesPerBar(project.tempo) : 0;
    recInfoRef.current = { idx, startPos, trim };
    setRecording(true);
    setStatus(trim > 0 ? 'Recording (count-in click)…' : 'Recording…');
    host.setClick(true, 0.7);
    host.play(startPos);
    host
      .startRecording()
      .catch((e: unknown) => {
        host.stop();
        setRecording(false);
        setStatus(`Mic failed: ${String(e)}`);
      });
  };

  const stopRec = async (): Promise<void> => {
    const host = hostRef.current;
    const info = recInfoRef.current;
    if (!host || !info) return;
    host.stop();
    const pcm = await host.stopRecording();
    host.setClick(project.click);
    setRecording(false);
    const start = info.startPos + info.trim;
    const cut = Math.min(info.trim, pcm.length);
    const take = pcm.slice(cut);
    if (take.length < SAMPLE_RATE / 4) {
      setStatus('Take too short, discarded');
      return;
    }
    mutateTrack(info.idx, (t) => ({
      ...t,
      clips: [
        ...t.clips,
        {
          id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: `Take ${t.clips.length + 1}`,
          start,
          pcm: take,
        },
      ],
    }));
    setStatus(`Take on ${project.tracks[info.idx]?.name ?? 'track'}: ${(take.length / SAMPLE_RATE).toFixed(1)}s`);
  };

  const seekTo = (sample: number): void => {
    hostRef.current?.seek(Math.max(0, sample));
    posRef.current = Math.max(0, sample);
  };

  // Keyboard: space = play/stop, s = split at playhead, Delete = remove clip.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 's' || e.key === 'S') {
        splitSelectedClip();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        deleteSelectedClip();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedClipId, project.tempo, project.snap]);

  const projectLen = projectLength(project.tracks, project.tempo);
  const selTrackData = project.tracks[Math.min(selTrack, project.tracks.length - 1)];

  return (
    <div className="oj-root">
      <header className="oj-topbar">
        <div className="oj-logo" aria-label="OmniJam Studio">
          <svg width="26" height="26" viewBox="0 0 32 32" role="img" aria-hidden="true">
            <circle cx="16" cy="16" r="12" fill="none" stroke="#14b8a6" strokeWidth="3" strokeDasharray="58 18" strokeLinecap="round" />
            <polyline
              points="6,16 10,16 12,9 15,23 18,12 20,16 26,16"
              fill="none"
              stroke="#2dd4bf"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>OmniJam Studio</span>
        </div>
        <span className="oj-status">{status}</span>
        <div className="oj-topbar-actions">
          <button className="oj-btn" onClick={() => fileRef.current?.click()}>
            Import audio
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="audio/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = '';
            }}
          />
          <button className="oj-btn oj-btn-accent" onClick={() => void onExport()} disabled={exporting || !ready}>
            {exporting ? 'Exporting…' : 'Export WAV'}
          </button>
        </div>
      </header>

      <div className="oj-body">
        <aside className="oj-track-col">
          {project.tracks.map((t, i) => (
            <div
              key={t.id}
              className={`oj-track-head${i === selTrack ? ' is-selected' : ''}`}
              style={{ height: TRACK_HEIGHT }}
              onClick={() => setSelTrack(i)}
            >
              <div className="oj-track-title">
                <span className="oj-track-name">{t.name}</span>
                <button className="oj-x" title="Remove track" onClick={(e) => { e.stopPropagation(); removeTrack(i); }}>
                  ×
                </button>
              </div>
              <label className="oj-slider">
                <span>gain</span>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={t.gain}
                  onChange={(e) => mutateTrack(i, (tr) => ({ ...tr, gain: Number(e.target.value) }))}
                />
              </label>
              <label className="oj-slider">
                <span>pan</span>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.02}
                  value={t.pan}
                  onChange={(e) => mutateTrack(i, (tr) => ({ ...tr, pan: Number(e.target.value) }))}
                />
              </label>
              <div className="oj-track-btns">
                <button
                  className={`oj-mini${t.mute ? ' is-on' : ''}`}
                  onClick={(e) => { e.stopPropagation(); mutateTrack(i, (tr) => ({ ...tr, mute: !tr.mute })); }}
                >
                  M
                </button>
                <button
                  className={`oj-mini${t.solo ? ' is-on' : ''}`}
                  onClick={(e) => { e.stopPropagation(); mutateTrack(i, (tr) => ({ ...tr, solo: !tr.solo })); }}
                >
                  S
                </button>
                <button
                  className={`oj-mini${t.armed ? ' is-armed' : ''}`}
                  title="Arm (recording lands in the next build round)"
                  onClick={(e) => { e.stopPropagation(); mutateTrack(i, (tr) => ({ ...tr, armed: !tr.armed })); }}
                >
                  R
                </button>
                <button
                  className={`oj-mini${i === selTrack && fxOpen ? ' is-on' : ''}`}
                  onClick={(e) => { e.stopPropagation(); setSelTrack(i); setFxOpen((v) => !v); }}
                >
                  FX
                </button>
              </div>
            </div>
          ))}
          <button className="oj-btn oj-add-track" onClick={addTrack} disabled={project.tracks.length >= MAX_TRACKS}>
            + Add track ({project.tracks.length}/{MAX_TRACKS})
          </button>
        </aside>

        <div className="oj-timeline-wrap">
          <canvas ref={canvasRef} className="oj-timeline" />
        </div>
      </div>

      {fxOpen && selTrackData && (
        <aside className="oj-fx-panel">
          <div className="oj-fx-head">
            <strong>{selTrackData.name} FX</strong>
            <button className="oj-x" onClick={() => setFxOpen(false)}>×</button>
          </div>
          <FxSliders fx={selTrackData.fx} onChange={(fx) => setTrackFx(selTrack, fx)} />
        </aside>
      )}

      <footer className="oj-transport">
        <button
          className={`oj-btn oj-record${recording ? ' is-recording' : ''}`}
          onClick={() => void toggleRecord()}
          disabled={!ready}
          title="Record on the armed track (R button). Count-in adds one bar of click before the take."
        >
          {recording ? '■ Stop rec' : '● Record'}
        </button>
        <button className="oj-btn oj-play" onClick={togglePlay} disabled={!ready || recording}>
          {playing ? '■ Stop' : '▶ Play'}
        </button>
        <button className="oj-btn" onClick={() => seekTo(0)} title="Return to start">⏮</button>
        <button className="oj-btn" onClick={splitSelectedClip} disabled={!selectedClipId} title="Split clip at playhead (s)">
          Split
        </button>
        <button className="oj-btn" onClick={deleteSelectedClip} disabled={!selectedClipId} title="Delete selected clip (Del)">
          Delete
        </button>
        <span className="oj-pos" ref={posLabelRef}>0:00.0</span>
        <label className="oj-check">
          <input
            type="checkbox"
            checked={project.click}
            onChange={(e) => setProject((p) => ({ ...p, click: e.target.checked }))}
          />
          click
        </label>
        <label className="oj-check">
          <input
            type="checkbox"
            checked={project.countIn}
            onChange={(e) => setProject((p) => ({ ...p, countIn: e.target.checked }))}
          />
          count-in
        </label>
        <label className="oj-check">
          <input
            type="checkbox"
            checked={project.snap}
            onChange={(e) => setProject((p) => ({ ...p, snap: e.target.checked }))}
          />
          snap
        </label>
        <label className="oj-check">
          <input
            type="checkbox"
            checked={project.loop.enabled}
            onChange={(e) => setProject((p) => ({ ...p, loop: { ...p.loop, enabled: e.target.checked } }))}
          />
          loop
        </label>
        <label className="oj-slider oj-tempo">
          <span>bpm</span>
          <input
            type="number"
            min={20}
            max={300}
            value={project.tempo}
            onChange={(e) =>
              setProject((p) => ({ ...p, tempo: Math.max(20, Math.min(300, Number(e.target.value) || 120)) }))
            }
          />
        </label>
        <label className="oj-slider">
          <span>master</span>
          <input
            type="range"
            min={0}
            max={1.5}
            step={0.01}
            value={project.masterGain}
            onChange={(e) => setProject((p) => ({ ...p, masterGain: Number(e.target.value) }))}
          />
        </label>
        <div className="oj-zoom">
          <button
            className="oj-mini"
            title="Zoom out"
            onClick={() => timelineRef.current?.setPixelsPerSecond(timelineRef.current.pixelsPerSecond / 1.3)}
          >
            −
          </button>
          <button
            className="oj-mini"
            title="Zoom in"
            onClick={() => timelineRef.current?.setPixelsPerSecond(timelineRef.current.pixelsPerSecond * 1.3)}
          >
            +
          </button>
        </div>
        <span className="oj-len">{formatPosition(projectLen, project.tempo)}</span>
      </footer>
    </div>
  );
}

function FxSliders({ fx, onChange }: { fx: FxParams; onChange: (fx: FxParams) => void }): JSX.Element {
  const set = (patch: Partial<FxParams>): void => onChange({ ...fx, ...patch });
  return (
    <div className="oj-fx-body">
      <FxGroup
        label="EQ"
        enabled={fx.eqEnabled}
        onEnabled={(v) => set({ eqEnabled: v })}
        sliders={[
          { label: 'low', value: fx.eqLowDb, min: -15, max: 15, on: (v) => set({ eqLowDb: v }) },
          { label: 'mid', value: fx.eqMidDb, min: -15, max: 15, on: (v) => set({ eqMidDb: v }) },
          { label: 'high', value: fx.eqHighDb, min: -15, max: 15, on: (v) => set({ eqHighDb: v }) },
        ]}
      />
      <FxGroup
        label="Compressor"
        enabled={fx.compEnabled}
        onEnabled={(v) => set({ compEnabled: v })}
        sliders={[
          { label: 'thresh', value: fx.compThresholdDb, min: -60, max: 0, on: (v) => set({ compThresholdDb: v }) },
          { label: 'ratio', value: fx.compRatio, min: 1, max: 20, step: 0.5, on: (v) => set({ compRatio: v }) },
          { label: 'makeup', value: fx.compMakeupDb, min: 0, max: 24, on: (v) => set({ compMakeupDb: v }) },
        ]}
      />
      <FxGroup
        label="Delay"
        enabled={fx.delayEnabled}
        onEnabled={(v) => set({ delayEnabled: v })}
        sliders={[
          { label: 'time', value: fx.delayTimeS, min: 0.02, max: 2, step: 0.01, on: (v) => set({ delayTimeS: v }) },
          { label: 'fdbk', value: fx.delayFeedback, min: 0, max: 0.95, step: 0.01, on: (v) => set({ delayFeedback: v }) },
          { label: 'wet', value: fx.delayWet, min: 0, max: 1, step: 0.01, on: (v) => set({ delayWet: v }) },
        ]}
      />
      <FxGroup
        label="Reverb"
        enabled={fx.reverbEnabled}
        onEnabled={(v) => set({ reverbEnabled: v })}
        sliders={[
          { label: 'rt60', value: fx.reverbRt60S, min: 0.1, max: 1.8, step: 0.05, on: (v) => set({ reverbRt60S: v }) },
          { label: 'wet', value: fx.reverbWet, min: 0, max: 1, step: 0.01, on: (v) => set({ reverbWet: v }) },
          { label: 'dry', value: fx.reverbDry, min: 0, max: 1, step: 0.01, on: (v) => set({ reverbDry: v }) },
        ]}
      />
    </div>
  );
}

interface FxSliderSpec {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  on: (v: number) => void;
}

function FxGroup({
  label,
  enabled,
  onEnabled,
  sliders,
}: {
  label: string;
  enabled: boolean;
  onEnabled: (v: boolean) => void;
  sliders: FxSliderSpec[];
}): JSX.Element {
  return (
    <section className={`oj-fx-group${enabled ? ' is-on' : ''}`}>
      <label className="oj-check">
        <input type="checkbox" checked={enabled} onChange={(e) => onEnabled(e.target.checked)} />
        <strong>{label}</strong>
      </label>
      {sliders.map((s) => (
        <label key={s.label} className="oj-slider">
          <span>{s.label}</span>
          <input
            type="range"
            min={s.min}
            max={s.max}
            step={s.step ?? 0.1}
            value={s.value}
            disabled={!enabled}
            onChange={(e) => s.on(Number(e.target.value))}
          />
        </label>
      ))}
    </section>
  );
}
