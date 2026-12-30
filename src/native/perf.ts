/**
 * Headless perf harness (probe-only). Inert unless the Rust shell was
 * started with OJ_PERF=1 — the env check rides `audio_probe_config`, so a
 * normal desktop session pays exactly one tiny invoke and never enters the
 * loop. Exists so the desktop app can be measured under xvfb with no human:
 *
 * - runs its OWN rAF sampler (true frame intervals — timeline.perf() counts
 *   clip-draw cost, not wall-clock spacing);
 * - optionally injects a deterministic multi-track project and starts the
 *   transport (OJ_PERF_AUTOPLAY=1) so the position/capture bridge is live;
 * - reports once per second through `audio_perf_report` (stdout) next to the
 *   Rust-side IPC/event counters, then exits via `audio_probe_exit`.
 *
 * Not a public API; never runs on the web (createStudioHost imports it only
 * inside the Tauri branch).
 */

import type { Clip, Project, Track } from '../state/project.js';
import { makeTrack } from '../state/project.js';

interface ProbeConfig {
  perf: boolean;
  autoplay: boolean;
  seconds: number;
  /** Close-lifecycle probe mode ('' = off): 'discard' | 'clean' | 'reentry'. */
  closeProbe: string;
}

interface StudioHostLike {
  audioMode?: string;
  pushActive?: () => boolean;
  play?: (from: number) => void;
}

interface OjHandle {
  host?: () => StudioHostLike | null;
  inject?: (p: Project) => void;
  perf?: () => {
    frames: number;
    avgMs: number;
    maxMs: number;
    over16ms: number;
    clipDrawAvgMs: number;
  } | null;
}

/** Frame-interval stats over the rolling window. */
function frameStats(intervals: number[]): {
  n: number;
  p50: number;
  p95: number;
  max: number;
  over16: number;
  over33: number;
} {
  const sorted = [...intervals].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return {
    n: intervals.length,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1] ?? 0,
    over16: intervals.filter((v) => v > 16.7).length,
    over33: intervals.filter((v) => v > 33.3).length,
  };
}

/** Deterministic 3-track / 20 s project (sine stacks) — same every run. */
function synthProject(): Project {
  const secs = 20;
  const n = 48_000 * secs;
  const tracks: Track[] = [];
  for (let t = 0; t < 3; t++) {
    const pcm = new Float32Array(n);
    const freq = 220 + t * 110;
    for (let i = 0; i < n; i++) {
      pcm[i] = Math.sin(2 * Math.PI * freq * (i / 48_000)) * 0.4;
    }
    const clip: Clip = {
      id: `clip-perf-${t}`,
      name: `Perf ${t + 1}`,
      start: t * 24_000,
      pcm,
      gain: 0.8,
      trimStart: 0,
      trimEnd: 0,
      fadeInMs: 0,
      fadeOutMs: 0,
    };
    const track = makeTrack(`Perf ${t + 1}`);
    track.clips = [clip];
    tracks.push(track);
  }
  return {
    tempo: 120,
    snap: 'off',
    click: false,
    countInBars: 0,
    hearChoice: 'click',
    loop: { enabled: false, start: 0, end: 0 },
    masterGain: 0.9,
    tracks,
  };
}

function waitForOj(timeoutMs: number): Promise<OjHandle | null> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const poll = (): void => {
      const oj = (window as unknown as { __oj?: OjHandle }).__oj;
      if (oj) {
        resolve(oj);
        return;
      }
      if (Date.now() - t0 > timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(poll, 200);
    };
    poll();
  });
}

/**
 * Start the harness. Fire-and-forget: every failure path resolves to a
 * silent no-op — a probe must never disturb a normal session.
 */
export function bootPerfHarness(): void {
  void (async () => {
    let cfg: ProbeConfig;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      cfg = await invoke<ProbeConfig>('audio_probe_config');
    } catch {
      return; // no probe env / no shell — inert
    }
    // Close-lifecycle probe runs STANDALONE (no OJ_PERF needed): it drives
    // the real close path end-to-end and exits by closing the window.
    if (cfg.closeProbe) {
      const { runCloseProbe } = await import('./closeProbe.js');
      void runCloseProbe(cfg.closeProbe);
    }
    if (!cfg.perf) return;

    // Frame-interval sampler starts immediately (covers boot + project load).
    const intervals: number[] = [];
    let last = performance.now();
    let raf = 0;
    const tick = (now: number): void => {
      intervals.push(now - last);
      last = now;
      if (intervals.length > 600) intervals.shift();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    // Optional autoplay: inject the synthetic project, let the effect push
    // clips, then start the transport so the position bridge engages.
    if (cfg.autoplay) {
      const oj = await waitForOj(15_000);
      if (oj?.inject) {
        oj.inject(synthProject());
        setTimeout(() => {
          const host = (window as unknown as { __oj?: OjHandle }).__oj?.host?.();
          host?.play?.(0);
        }, 2_500);
      }
    }

    const t0 = Date.now();
    const seconds = Math.max(3, Math.min(120, cfg.seconds));
    while (Date.now() - t0 < seconds * 1000) {
      await new Promise((r) => setTimeout(r, 1_000));
      const oj = (window as unknown as { __oj?: OjHandle }).__oj;
      const host = oj?.host?.() ?? null;
      const draw = oj?.perf?.() ?? null;
      const payload = JSON.stringify({
        tSec: Math.round((Date.now() - t0) / 1000),
        audioMode: host && typeof host === 'object' ? (host.audioMode ?? null) : null,
        pushMode: host && typeof host?.pushActive === 'function' ? host.pushActive() : null,
        frames: frameStats(intervals),
        draw,
      });
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('audio_perf_report', { payload });
      } catch {
        break; // shell is going away
      }
    }
    cancelAnimationFrame(raf);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('audio_probe_exit');
    } catch {
      // probe disabled or shell gone — nothing to do
    }
  })();
}
