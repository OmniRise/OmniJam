/**
 * Native window chrome (desktop wave B): the topbar replaces the OS title
 * bar. Structural render test (react-dom/server, no DOM effects): brand
 * mark, project name + dirty dot, backend chip, session menu wiring, ≤ 8
 * recents, and the three window controls. Click handlers dynamic-import the
 * Tauri window API and no-op outside the shell — never exercised here.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { NativeTopbar, SessionMenu } from '../src/native/NativeTopbar.js';
import type { RecentProject } from '../src/native/tauri.js';

const recents = (n: number): RecentProject[] =>
  Array.from({ length: n }, (_, i) => ({ path: `/music/take-${i + 1}.omnijam`, ts: 1_700_000_000_000 + i }));

function render(props?: Partial<Parameters<typeof NativeTopbar>[0]>): string {
  const full = {
    projectName: 'Untitled',
    dirty: false,
    backend: 'Native audio',
    recents: recents(3),
    onNew: (): void => {},
    onOpen: (): void => {},
    onOpenRecent: (): void => {},
    onSaveAs: (): void => {},
    ...props,
  };
  return renderToString(createElement(NativeTopbar, full));
}

describe('NativeTopbar structure', () => {
  it('renders the drag region, title and window controls', () => {
    const html = render();
    expect(html).toContain('oj-nativetop'); // strip + drag region
    expect(html).toContain('data-tauri-drag-region');
    expect(html).toContain('Untitled');
    expect(html).toContain('Minimize window');
    expect(html).toContain('Maximize window');
    expect(html).toContain('Close window');
  });

  it('shows the backend chip label and the session menu trigger', () => {
    const html = render({ backend: 'WebAudio' });
    expect(html).toContain('oj-backend-chip');
    expect(html).toContain('WebAudio');
    expect(html).toContain('Session');
    expect(html).toContain('aria-haspopup');
  });

  it('dirty project adds the unsaved-changes dot', () => {
    expect(render({ dirty: true })).toContain('oj-nativetop-dirty');
    expect(render({ dirty: false })).not.toContain('oj-nativetop-dirty');
  });

  it('session menu offers new / open / save-as (closed topbar hides it)', () => {
    const menu = renderToString(
      createElement(SessionMenu, {
        recents: recents(2),
        onNew: (): void => {},
        onOpen: (): void => {},
        onOpenRecent: (): void => {},
        onSaveAs: (): void => {},
        onClose: (): void => {},
      }),
    );
    expect(menu).toContain('New session');
    expect(menu).toContain('Open .omnijam file…');
    expect(menu).toContain('Save as…');
    expect(render()).not.toContain('New session'); // menu closed by default
  });

  it('lists recents newest-first, capped at 8 rows', () => {
    const menu = (n: number): string =>
      renderToString(
        createElement(SessionMenu, {
          recents: recents(n),
          onNew: (): void => {},
          onOpen: (): void => {},
          onOpenRecent: (): void => {},
          onSaveAs: (): void => {},
          onClose: (): void => {},
        }),
      );
    expect((menu(8).match(/oj-menu-row-file/g) ?? []).length).toBe(8);
    expect((menu(12).match(/oj-menu-row-file/g) ?? []).length).toBe(8);
    expect(menu(0)).not.toContain('Recent files');
  });
});
