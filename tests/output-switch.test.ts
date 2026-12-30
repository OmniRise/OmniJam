/**
 * Output-device switch (native path) — v0.2.1 + W1b founder P0 regressions.
 *
 * 1. The switch must never throw across the IPC boundary: success updates
 *    the host fields; failure returns { ok:false } and leaves the host
 *    (and the still-open Rust stream) untouched — the UI keeps the current
 *    device and reports honestly.
 * 2. THE WHITE SCREEN: Studio passed `host.roundTripEstMs` (a METHOD) into
 *    setState. React ran it as a lazy updater with no `this` → TypeError
 *    during render → root unmount → blank window. This file pins the
 *    source contract: every setNativeEstMs argument is an INVOKED
 *    expression, never a bare method reference.
 * 3. SELECTION FOLLOWS SOUND (W1b): applyOutput reports the device Rust
 *    ACTUALLY opened (open.device), and the picker must reflect THAT —
 *    never the requested id. A failed switch keeps the old stream playing
 *    and names the failure with real labels.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NativeAudioHost, type NativeRpc } from '../src/audio/native-host.js';

/** Minimal rpc: enumerate lists two devices; openOutput resolves for every
 * device except `broken` (the refused switch target). Only the members the
 * switch path touches are real; the rest are unreachable here. */
function makeRpc(broken: string | null, opts: { substitute?: string } = {}): NativeRpc {
  const rpc: Partial<NativeRpc> = {
    enumerate: () =>
      Promise.resolve({
        outputs: [
          { name: 'Speakers', isDefault: true },
          { name: 'Headphones', isDefault: false },
        ],
        inputs: [],
      }),
    openOutput: (rate, device, buffer) => {
      if (broken !== null && device === broken) {
        return Promise.reject(new Error(`audio device not found: ${device}`));
      }
      return Promise.resolve({
        // `substitute` models a host that opens something OTHER than the
        // requested id — the reply's device field is the only truth.
        device: device === '' ? 'Speakers' : (opts.substitute ?? device),
        rate,
        bufferFrames: buffer ?? 512,
        estimateMs: 13,
        playing: false,
        position: 0,
      });
    },
  };
  return rpc as NativeRpc;
}

describe('applyOutput — device switch never throws into the UI', () => {
  it('success: fields update, estimate is a NUMBER the UI can render', async () => {
    const rpc = makeRpc(null);
    const host = new NativeAudioHost(rpc);
    await host.start();
    const res = await host.applyOutput('Headphones');
    expect(res.ok).toBe(true);
    expect(res.device).toBe('Headphones');
    expect(res.rate).toBe(48000);
    expect(host.nativeDevice()?.name).toBe('Headphones');
    // The value the selector stores in state MUST be a number: a function
    // here is what crashed React (lazy-updater misfire with no `this`).
    const est = host.roundTripEstMs?.();
    expect(typeof est).toBe('number');
    expect(Math.round(est ?? NaN)).toBe(13);
  });

  it('success: the EFFECTIVE device rides the reply, not the requested id', async () => {
    // Host substitution model (any future silent fallback): UI asked for
    // Headphones, Rust reports it actually opened Speakers. The reply's
    // device field is what the picker must show — selection follows sound.
    const rpc = makeRpc(null, { substitute: 'Speakers' });
    const host = new NativeAudioHost(rpc);
    await host.start();
    const res = await host.applyOutput('Headphones');
    expect(res.ok).toBe(true);
    expect(res.device).toBe('Speakers');
    expect(host.nativeDevice()?.name).toBe('Speakers');
  });

  it('failure: reports honestly, host state untouched (old stream still open)', async () => {
    const rpc = makeRpc('Broken-USB-Dongle');
    const host = new NativeAudioHost(rpc);
    await host.start(); // default open → deviceName 'Speakers'
    expect(host.nativeDevice()?.name).toBe('Speakers');
    const res = await host.applyOutput('Broken-USB-Dongle');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('not found');
    // The Rust side keeps the old stream alive on a refused device
    // (audio_open_output atomic swap) — the host must reflect that.
    expect(host.nativeDevice()?.name).toBe('Speakers');
    expect(host.ready).toBe(true);
  });

  it('same-device reopen (buffer preference) stays allowed', async () => {
    // The one close-first contract: a reopen of the device we already hold
    // may refuse a second claim Rust-side; the JS layer just opens it.
    const rpc = makeRpc(null);
    const host = new NativeAudioHost(rpc);
    await host.start();
    const res = await host.applyOutput('Speakers');
    expect(res.ok).toBe(true);
    expect(res.device).toBe('Speakers');
    expect(host.nativeDevice()?.name).toBe('Speakers');
  });
});

describe('whitescreen regression — setNativeEstMs is never handed a bare method', () => {
  it('every setNativeEstMs argument in Studio.tsx is invoked, null, or numeric', () => {
    const source = readFileSync(new URL('../src/pages/Studio.tsx', import.meta.url), 'utf8');
    const calls = [...source.matchAll(/setNativeEstMs\((.+?)\);/g)].map((m) => m[1].trim());
    expect(calls.length).toBeGreaterThan(0);
    for (const arg of calls) {
      const invoked = /\(\s*\)/.test(arg); // `host.roundTripEstMs?.()` / `x()`
      const literal = /^null$/.test(arg) || /^-?\d/.test(arg);
      expect(invoked || literal, `setNativeEstMs(${arg}) — a bare method reference becomes a React lazy updater and whitescreens the window`).toBe(true);
    }
  });

  it('the exact v0.2.1 bug pattern is gone from the source', () => {
    const source = readFileSync(new URL('../src/pages/Studio.tsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/setNativeEstMs\(\s*\w[\w.]*\s*\?\?\s*null\s*\)/);
  });
});

describe('selection follows sound — Studio changeOutput source contract (W1b)', () => {
  const studio = readFileSync(new URL('../src/pages/Studio.tsx', import.meta.url), 'utf8');
  const sink = readFileSync(new URL('../src/audio/sink.ts', import.meta.url), 'utf8');

  it('native success reflects the RETURNED device, never the requested id', () => {
    // Native branch: audible = res.device ?? deviceId (Rust's open.device
    // truth) — the bug form must be gone from THIS branch.
    expect(studio).toMatch(/const audible = deviceId === '' \? '' : \(res\.device \?\? deviceId\)/);
    expect(studio).toMatch(/setSinkValue\(audible\)/);
    const native = studio.slice(
      studio.indexOf('host?.isNative && host.applyOutput'),
      studio.indexOf('const ctx = host?.audioContext;'),
    );
    expect(native).not.toMatch(/setSinkValue\(deviceId\)/);
    // The requested-id form survives ONLY in the web branch, where the
    // setSinkId resolution IS the truth (no host substitution exists).
    expect(studio).toMatch(/setSinkValue\(deviceId\)/);
    // Persisted choice follows the audible device too.
    expect(studio).toMatch(/saveSinkId\(audible\)/);
  });

  it('both paths revert the select and name the failure with labels', () => {
    // Native + web failure branches each revert the DOM immediately.
    const reverts = [...studio.matchAll(/select\.value = effective/g)].length;
    expect(reverts).toBeGreaterThanOrEqual(2);
    // Status message names the device and the reason, per the P0 spec.
    const failures = [...studio.matchAll(/failed to open \(/g)].length;
    expect(failures).toBe(2);
    expect(studio).toContain('— keeping ${keepLabel}');
    expect(studio).toContain('— keeping ${deviceLabel(effective)}');
  });

  it('native success names the device actually opened in the status line', () => {
    expect(studio).toMatch(/Output: System default \(\$\{res\.device/);
    expect(studio).toMatch(/Output: \$\{res\.device \?\? audible\} — native stream reopened/);
  });

  it('sink.ts documents the Chromium resolution-vs-audio gap', () => {
    expect(sink).toMatch(/necessary, not sufficient/i);
    expect(sink).toMatch(/Chromium gap/i);
  });
});
