/**
 * Native additions INSIDE the web header (wave D): the desktop shell has NO
 * separate top strip — the existing `.oj-topbar` header IS the window bar.
 * This module owns only the isNative-gated pieces Studio docks into that
 * header: the Session popover (same `.oj-menu` popover language as the
 * Save/Open menus), the three window controls (styled from the header's
 * `.oj-btn` tokens), and the drag-region attribute helper. Studio renders
 * the project name + dirty dot next to the header logo — ONE brandmark, no
 * duplicate strip.
 *
 * In web builds NONE of this renders and dragRegion() returns {} — the
 * header DOM stays byte-identical to the pre-shell build.
 */
import { useEffect, useState, type ReactElement } from 'react';
import { pathBasename, type RecentProject } from './tauri.js';

/**
 * Drag-region props for the desktop shell. Tauri drags only when the event
 * TARGET carries the attribute, so Studio spreads this on the header element
 * and on every NON-interactive leaf (logo, title, status) — buttons, menu
 * anchors and chips stay plain and therefore clickable. In web: {} (no
 * attribute ever renders).
 */
export const dragRegion = (on: boolean): { 'data-tauri-drag-region'?: true } =>
  on ? { 'data-tauri-drag-region': true } : {};

/** Win-chrome window button glyphs (borderless SVG so DPI stays crisp). */
const GLYPHS: Record<string, ReactElement> = {
  min: <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" strokeWidth="1" /></svg>,
  max: <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" /></svg>,
  restore: (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" />
      <path d="M2.5 2.5v-2h7v7h-2" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  ),
  close: <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" /></svg>,
};

/**
 * Minimize / maximize-restore / close, docked at the header's right edge.
 * Close routes through window.close() so the P0 close guard still owns the
 * unsaved-changes confirm. Deliberately NOT a drag region: every pixel is
 * an interactive button.
 */
export function WindowButtons(): ReactElement {
  const [maximized, setMaximized] = useState(false);

  // Maximize glyph state: read once, follow window resizes (maximize toggles
  // and user resizes both land here).
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    let unlisten: (() => void) | undefined;
    let dead = false;
    void (async (): Promise<void> => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const sync = (): void => {
          void win.isMaximized().then((m) => {
            if (!dead) setMaximized(m);
          });
        };
        sync();
        const off = await win.onResized(sync);
        if (dead) off();
        else unlisten = off;
      } catch {
        // Non-Tauri context (probe/web render) — glyph stays 'maximize'.
      }
    })();
    return () => {
      dead = true;
      unlisten?.();
    };
  }, []);

  /** One window command through the dynamic Tauri import; no-ops in web.
   * Failures are caught: a denied/transient window command must never
   * become an unhandled rejection (P0 sweep — every close/control path
   * settles, and dev surfaces the reason). */
  const winCmd = (name: 'minimize' | 'toggleMaximize' | 'close'): void => {
    void (async (): Promise<void> => {
      if (!('__TAURI_INTERNALS__' in window)) return;
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      if (name === 'minimize') await win.minimize();
      else if (name === 'toggleMaximize') await win.toggleMaximize();
      else await win.close(); // onCloseRequested guard asks before destroying
    })().catch((e: unknown) => {
      console.warn(`[omnijam] window command '${name}' failed:`, e);
    });
  };

  return (
    <>
      <button className="oj-winbtn" aria-label="Minimize window" title="Minimize" onClick={() => winCmd('minimize')}>
        {GLYPHS.min}
      </button>
      <button
        className="oj-winbtn"
        aria-label={maximized ? 'Restore window' : 'Maximize window'}
        title={maximized ? 'Restore' : 'Maximize'}
        onClick={() => winCmd('toggleMaximize')}
      >
        {maximized ? GLYPHS.restore : GLYPHS.max}
      </button>
      <button className="oj-winbtn oj-winbtn-close" aria-label="Close window" title="Close" onClick={() => winCmd('close')}>
        {GLYPHS.close}
      </button>
    </>
  );
}

/** Props Studio passes: the SAME callbacks the menus use. */
export interface SessionMenuProps {
  /** Recent .omnijam paths, newest first (already capped at 8 by the store). */
  recents: RecentProject[];
  onNew: () => void;
  /** ----- templates ----- (v0.3 W10) starter projects. Optional so every
   * existing caller keeps compiling; rendered after "New session" when set. */
  templates?: ReadonlyArray<{ id: string; label: string; description: string }>;
  onTemplate?: (id: string) => void;
  onOpen: () => void;
  onOpenRecent: (path: string) => void;
  onSaveAs: () => void;
  onClose: () => void;
}

/**
 * Session popover: new / open / save-as + up to 8 recent files. Rendered
 * inside the header's `.oj-menu-anchor` row, so it inherits the app's
 * existing popover language (`.oj-menu`, `.oj-menu-title`) and Studio's
 * click-outside handling; Escape closes via the effect below.
 */
export function SessionMenu(props: SessionMenuProps): ReactElement {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props]);

  return (
    <div className="oj-menu oj-menu-session" role="menu" aria-label="Session">
      <button className="oj-menu-row" role="menuitem" onClick={() => { props.onClose(); props.onNew(); }}>
        New session
      </button>
      {props.templates !== undefined && props.templates.length > 0 && props.onTemplate !== undefined && (
        <>
          <div className="oj-menu-title">New from template</div>
          {props.templates.map((tpl) => (
            <button key={tpl.id} className="oj-menu-row oj-menu-row-file" role="menuitem"
              title={tpl.description}
              onClick={() => { props.onClose(); props.onTemplate?.(tpl.id); }}>
              {tpl.label}
            </button>
          ))}
        </>
      )}
      <button className="oj-menu-row" role="menuitem" onClick={() => { props.onClose(); props.onOpen(); }}>
        Open .omnijam file…
      </button>
      <button className="oj-menu-row" role="menuitem" onClick={() => { props.onClose(); props.onSaveAs(); }}>
        Save as…
      </button>
      {props.recents.length > 0 && (
        <>
          <div className="oj-menu-title">Recent files</div>
          {props.recents.slice(0, 8).map((r) => (
            <button key={r.path} className="oj-menu-row oj-menu-row-file" role="menuitem"
              title={r.path}
              onClick={() => { props.onClose(); props.onOpenRecent(r.path); }}>
              {pathBasename(r.path)}
            </button>
          ))}
        </>
      )}
    </div>
  );
}
