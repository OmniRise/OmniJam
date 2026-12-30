/**
 * Wave D header integration: ONE header. The desktop shell DELETED the
 * separate 36px strip; the existing web header (.oj-topbar) becomes the
 * window bar with isNative-gated additions only:
 * - window controls docked at the header's right edge (header's own tokens),
 * - Session menu in the header's existing menu row (same popover language),
 * - the whole header row as drag region EXCEPT interactive elements,
 * - ONE brandmark; project name + dirty dot live next to it.
 * Web builds render the header byte-identical (dragRegion(false) = {}).
 *
 * Style assertions parse the shipped styles.css: the new chrome must reuse
 * the header's existing tokens (colors, radii, hover treatment) — no new
 * visual language.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { existsSync, readFileSync } from 'node:fs';
import { SessionMenu, WindowButtons, dragRegion } from '../src/native/HeaderNative.js';
import type { RecentProject } from '../src/native/tauri.js';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
const studioSrc = readFileSync(new URL('../src/pages/Studio.tsx', import.meta.url), 'utf8');
const headerSrc = readFileSync(new URL('../src/native/HeaderNative.tsx', import.meta.url), 'utf8');

/** Every declaration block whose selector is EXACTLY `selector` (later
 * blocks override earlier per-property, like the cascade does). */
const ruleBlocks = (selector: string): string[] => {
  const esc = selector.replace(/[.*+^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${esc}\\s*\\{([^}]*)\\}`, 'g');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) out.push(m[1]);
  return out;
};
/** Effective value of `prop` for `selector`: last block that sets it wins. */
const decl = (selector: string, prop: string): string => {
  let out = '';
  for (const block of ruleBlocks(selector)) {
    const m = block.match(new RegExp(`${prop}\\s*:\\s*([^;]+);`));
    if (m) out = m[1].trim();
  }
  return out;
};
/** Normalize hex colors so #333 == #333333 (same color, different spelling). */
const norm = (v: string): string =>
  v.replace(/#([0-9a-f])([0-9a-f])([0-9a-f])\b/gi, (_, r, g, b) => `#${r}${r}${g}${g}${b}${b}`).toLowerCase();

const recents: RecentProject[] = Array.from({ length: 10 }, (_, i) => ({
  path: `C:\\Jam\\song-${i}.omnijam`,
  ts: 1000 + i,
}));
const renderMenu = (rows: RecentProject[]): string =>
  renderToString(
    createElement(SessionMenu, {
      recents: rows,
      onNew: (): void => {},
      onOpen: (): void => {},
      onOpenRecent: (): void => {},
      onSaveAs: (): void => {},
      onClose: (): void => {},
    }),
  );

describe('drag region', () => {
  it('renders the attribute ONLY in the desktop shell (web DOM unchanged)', () => {
    expect(dragRegion(false)).toEqual({});
    expect(dragRegion(true)).toEqual({ 'data-tauri-drag-region': true });
  });

  it('covers the header row and every non-interactive leaf in Studio', () => {
    expect(studioSrc).toContain('<header className="oj-topbar" {...dragRegion(isNative)}>');
    // logo container + brandmark svg + brand text + project name + status
    const spreads = studioSrc.match(/\{\.\.\.dragRegion\(isNative\)\}/g)?.length ?? 0;
    expect(spreads).toBeGreaterThanOrEqual(6);
  });

  it('never touches interactive elements (buttons stay clickable)', () => {
    // No dragRegion spread adjacent to any button class…
    expect(studioSrc).not.toMatch(/className="oj-btn[\w-]*"\s*\{\.\.\.dragRegion/);
    expect(studioSrc).not.toMatch(/className="oj-winbtn[\w-]*"\s*\{\.\.\.dragRegion/);
    // …and HeaderNative ships NO drag attribute on any JSX element (its
    // only mention is inside the helper's own object literal).
    expect(headerSrc).not.toMatch(/<[a-z][^>]*data-tauri-drag-region/);
  });

  it('is text-selection-safe only where the attribute exists (web untouched)', () => {
    expect(css).toMatch(/\.oj-topbar\[data-tauri-drag-region\]\s*\{\s*user-select:\s*none/);
    // The plain .oj-topbar rule (web) must NOT gain user-select.
    expect(decl('.oj-topbar', 'user-select')).toBe('');
  });
});

describe('ONE header, no separate strip', () => {
  it('the strip component and its CSS are gone', () => {
    expect(existsSync(new URL('../src/native/NativeTopbar.tsx', import.meta.url))).toBe(false);
    expect(css).not.toContain('.oj-nativetop');
    expect(studioSrc).not.toContain('oj-nativetop');
    expect(studioSrc).not.toContain('NativeTopbar');
  });

  it('exactly ONE brandmark (the header logo)', () => {
    expect(studioSrc.match(/oj-logo/g)?.length).toBe(1);
  });

  it('project name + dirty dot merge into the header, native-only', () => {
    expect(studioSrc).toMatch(/\{isNative && \(\s*<span className="oj-project-name"/);
    expect(studioSrc).toContain('oj-project-dirty');
  });
});

describe('native-only render sites', () => {
  it('Session menu lives in the header menu row, gated on isNative', () => {
    // JSX comments may sit between the gate and the element.
    expect(studioSrc).toMatch(
      /\{isNative && \(\s*<div className="oj-menu-anchor">\s*<button[\s\S]{0,400}?>\s*Session ▾/,
    );
    expect(studioSrc).toMatch(/<SessionMenu\s+recents=\{recents\}/);
  });

  it('updater chip + window controls dock at the actions-row right edge, gated on isNative', () => {
    // W1c: the backend chip is GONE — audio backend info lives in the
    // status line only (boot line in Studio + host-factory notes).
    expect(studioSrc).not.toContain('oj-backend-chip');
    expect(studioSrc).not.toContain('setBackendLabel');
    expect(studioSrc).not.toMatch(/const \[backendLabel/);
    expect(css).not.toContain('.oj-backend-chip');
    expect(studioSrc).toMatch(
      /\{isNative && \(\s*(?:\{\/\*[\s\S]*?\*\/\s*)?<>\s*<UpdaterChip/,
    );
    expect(studioSrc).toMatch(/<UpdaterChip[\s\S]{0,120}?\/>\s*<WindowButtons \/>/);
  });
});

describe('window controls', () => {
  const html = renderToString(createElement(WindowButtons));

  it('are exactly three themed buttons with accessible labels', () => {
    expect(html).toContain('aria-label="Minimize window"');
    expect(html).toContain('aria-label="Maximize window"');
    expect(html).toContain('aria-label="Close window"');
    expect(html.match(/oj-winbtn/g)?.length).toBeGreaterThanOrEqual(4); // 3 buttons + close modifier
    expect(html).toContain('oj-winbtn-close');
  });

  it('carry crisp SVG glyphs (no text glyphs)', () => {
    expect(html.match(/<svg/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('reuse the header button tokens: radius and hover treatment', () => {
    expect(decl('.oj-winbtn', 'border-radius')).toBe(decl('.oj-btn', 'border-radius')); // 6px
    // Hover = the existing button hover treatment (same #333 color).
    expect(norm(decl('.oj-winbtn:hover', 'background'))).toBe(
      norm(decl('.oj-btn:hover:not(:disabled)', 'background')),
    );
  });
});

describe('session menu', () => {
  it('reuses the app popover language (.oj-menu) with left alignment', () => {
    const html = renderMenu(recents);
    expect(html).toContain('oj-menu oj-menu-session');
    expect(html).toContain('role="menu"');
    expect(html).toContain('aria-label="Session"');
  });

  it('shows new / open / save-as and caps recents at 8', () => {
    const html = renderMenu(recents);
    expect(html).toContain('New session');
    expect(html).toContain('Open .omnijam file…');
    expect(html).toContain('Save as…');
    expect(html).toContain('Recent files');
    expect(html.match(/oj-menu-row-file/g)?.length).toBe(8); // 10 given → 8 shown
    expect(html).toContain('title="C:\\Jam\\song-0.omnijam"'); // full path on hover
  });

  it('hides the recents section when empty', () => {
    const html = renderMenu([]);
    expect(html).not.toContain('Recent files');
    expect(html).toContain('New session');
  });

  it('sits on the shared popover panel tokens (same colors/border as the header)', () => {
    expect(decl('.oj-menu', 'background')).toBe(decl('.oj-topbar', 'background')); // #1e1e1e
    expect(decl('.oj-menu', 'border')).toBe('1px solid #2a2a2a');
    expect(decl('.oj-topbar', 'border-bottom')).toBe('1px solid #2a2a2a');
  });
});

describe('style integration with the header', () => {
  it('the header keeps its exact tokens (it IS the bar now)', () => {
    expect(decl('.oj-topbar', 'background')).toBe('#1e1e1e');
    expect(decl('.oj-topbar', 'border-bottom')).toBe('1px solid #2a2a2a');
    expect(decl('.oj-topbar', 'padding')).toBe('8px 14px');
  });

  it('the project name inherits the header font (no new font family)', () => {
    // Space Grotesk died with the strip; the header cascades system-ui.
    expect(decl('.oj-project-name', 'font-family')).toBe('');
    expect(css).not.toContain('Space Grotesk');
  });

  it('the dirty dot uses the accent token', () => {
    expect(decl('.oj-project-dirty', 'background')).toBe('#14b8a6');
  });
});
