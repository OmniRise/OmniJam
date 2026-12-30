/**
 * Updater chip honesty (src/native/UpdaterChip.tsx) + close-probe gates
 * (src/native/closeProbe.ts) — punch-list C. chipLabel is the pure state→
 * copy mapping (busy / error / idle); the probe tests pin the mode gate and
 * the dialog-count helper the xvfb close probe relies on.
 */

import { describe, expect, it } from 'vitest';
import { chipLabel } from '../src/native/UpdaterChip.js';
import { closeConfirmCount } from '../src/native/closeProbe.js';

describe('updater chip label states', () => {
  it('idle chip advertises the pending version', () => {
    const l = chipLabel({ busy: false, error: null, version: '0.3.0' });
    expect(l.text).toContain('Update available');
    expect(l.title).toContain('0.3.0');
  });

  it('busy chip says updating (not idle copy)', () => {
    const l = chipLabel({ busy: true, error: null, version: '0.3.0' });
    expect(l.text).toBe('Updating…');
  });

  it('error chip is VISIBLE and retryable — never a silent dead button', () => {
    const l = chipLabel({ busy: false, error: 'download failed: 403', version: '0.3.0' });
    expect(l.text).toContain('Update failed');
    expect(l.text).toContain('retry');
    expect(l.title).toContain('download failed: 403');
  });

  it('error wins over busy copy (failure must not be masked by the spinner)', () => {
    const l = chipLabel({ busy: true, error: 'signature mismatch', version: '0.3.0' });
    expect(l.text).toContain('Update failed');
  });
});

describe('close probe gates', () => {
  it('closeConfirmCount counts .oj-close-confirm dialogs', () => {
    const doc = {
      querySelectorAll: (sel: string): unknown[] =>
        sel === '.oj-close-confirm' ? [{}, {}] : [],
    };
    expect(closeConfirmCount(doc as unknown as Document)).toBe(2);
    expect(closeConfirmCount({ querySelectorAll: () => [] } as unknown as Document)).toBe(0);
  });
});
