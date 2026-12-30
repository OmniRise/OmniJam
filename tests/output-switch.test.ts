/**
 * Output-device switch (native path) — v0.2.1 founder P0 regressions.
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
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NativeAudioHost, type NativeRpc } from '../src/audio/native-host.js';

/** Minimal rpc: enumerate lists two devices; openOutput resolves for every
 * device except `broken` (the refused switch target). Only the members the
 * switch path touches are real; the rest are unreachable here. */
function makeRpc(broken: string | null): NativeRpc {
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
        device: device === '' ? 'Speakers' : device,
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
    expect(res).toEqual({ ok: true });
    expect(host.nativeDevice()?.name).toBe('Headphones');
    // The value the selector stores in state MUST be a number: a function
    // here is what crashed React (lazy-updater misfire with no `this`).
    const est = host.roundTripEstMs?.();
    expect(typeof est).toBe('number');
    expect(Math.round(est ?? NaN)).toBe(13);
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
