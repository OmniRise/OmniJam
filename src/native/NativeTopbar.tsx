/**
 * Native-only window chrome (R1 of the custom titlebar): a themed strip that
 * REPLACES the OS title bar (decorations:false). Drag region moves/snaps the
 * window (double-click = maximize, both handled by Tauri's drag region),
 * the right edge hosts the backend chip, the updater chip (moved here from
 * the web header — it is native-only anyway) and the minimize / maximize /
 * close buttons. Close routes through window.close() so the existing
 * unsaved-changes guard (installCloseGuard) still runs.
 *
 * The session menu (new / open / save-as / recents ≤ 8) reuses the Studio's
 * open + save-as flows and the R1 recents list — this component owns NO
 * project state. Never rendered in web builds (Studio gates on isNative);
 * every @tauri-apps import is dynamic so the web bundle stays dormant.
 */
import { useEffect, useState, type ReactElement } from 'react';
import { UpdaterChip } from './UpdaterChip.js';
import { pathBasename, type RecentProject } from './tauri.js';

/** Props Studio passes: display state + the SAME callbacks the menus use. */
export interface NativeTopbarProps {
  /** Project display name ('Untitled' until a file is opened or saved). */
  projectName: string;
  /** True while the project has unsaved changes (dot next to the name). */
  dirty: boolean;
  /** Backend chip label: 'Native audio' or 'WebAudio (fallback)'. */
  backend: string;
  /** Recent .omnijam paths, newest first (already capped at 8 by the store). */
  recents: RecentProject[];
  onNew: () => void;
  onOpen: () => void;
  onOpenRecent: (path: string) => void;
  onSaveAs: () => void;
  /** Update-restart gate (Studio resolves false = stay when dirty+declined). */
  installGuard?: () => Promise<boolean>;
}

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

/** OmniJam brand ring+waveform mark, sized for the strip (data from chrome.tsx). */
function StripMark(): ReactElement {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true" data-tauri-drag-region>
      <circle cx="12" cy="12" r="9" stroke="#14B8A6" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="47 9.5" transform="rotate(80 12 12)" />
      <path d="M4 12h3l2-5 3 10 2-7 1.5 4H20" stroke="#14B8A6" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Session dropdown rows: new / open / save-as + up to 8 recent files. */
export function SessionMenu(props: Omit<NativeTopbarProps, 'projectName' | 'dirty' | 'backend'> & { onClose: () => void }): ReactElement {
  return (
    <div className="oj-menu oj-nativetop-menu" role="menu" aria-label="Session">
      <button className="oj-menu-row" role="menuitem" onClick={() => { props.onClose(); props.onNew(); }}>
        New session
      </button>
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

export function NativeTopbar(props: NativeTopbarProps): ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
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

  // Click outside closes the session menu (matches SlotMenu's convention).
  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent): void => {
      if (e.target instanceof Element && !e.target.closest('.oj-nativetop-session')) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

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
    <div className="oj-nativetop" data-tauri-drag-region>
      <div className="oj-nativetop-left" data-tauri-drag-region>
        <StripMark />
        <span className="oj-nativetop-title" data-tauri-drag-region title={props.projectName}>
          {props.projectName}
          {props.dirty && <span className="oj-nativetop-dirty" aria-label="Unsaved changes" />}
        </span>
        <div className="oj-nativetop-session">
          <button
            className="oj-btn oj-btn-sm oj-nativetop-sessionbtn"
            onClick={() => setMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            Session ▾
          </button>
          {menuOpen && (
            <SessionMenu
              onClose={() => setMenuOpen(false)}
              recents={props.recents}
              onNew={props.onNew}
              onOpen={props.onOpen}
              onOpenRecent={props.onOpenRecent}
              onSaveAs={props.onSaveAs}
            />
          )}
        </div>
      </div>
      <div className="oj-nativetop-right">
        <span className="oj-backend-chip" data-tauri-drag-region title="Audio backend in use">{props.backend}</span>
        <UpdaterChip confirmBeforeInstall={props.installGuard} />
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
      </div>
    </div>
  );
}
