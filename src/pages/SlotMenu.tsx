/**
 * Save/Open slot menus: a popover under the topbar buttons that becomes a
 * bottom sheet below 520px (same responsive pattern as ExportDialog).
 * Save = autosave status + the three manual slots. Open = every stored slot
 * plus a .omnijam file picker. All project mutation happens in the Studio —
 * this component only renders rows and forwards clicks.
 */
import { useEffect, useRef, type ReactElement } from 'react';
import { MANUAL_SLOTS, type SlotInfo } from '../io/storage.js';
import { pathBasename, type RecentProject } from '../native/tauri.js';

export type MenuMode = 'save' | 'open';

/** Native (Tauri) open wiring: recents rows + dialog open (undefined in web). */
type NativeOpen = {
  recents: RecentProject[];
  onOpenFile: () => void;
  onOpenRecent: (path: string) => void;
};

/** Human label for a slot key ('autosave' → Autosave, 'slot-2' → Slot 2). */
export const slotDisplayName = (slot: string): string =>
  slot === 'autosave' ? 'Autosave' : slot.startsWith('slot-') ? `Slot ${slot.slice(5)}` : slot;

const timeText = (ts: number): string =>
  Number.isFinite(ts) && ts > 0 ? new Date(ts).toLocaleTimeString() : '—';

const clipText = (n: number): string => `${n} clip${n === 1 ? '' : 's'}`;

const metaFor = (info: SlotInfo | undefined): string =>
  info ? `saved ${timeText(info.updatedAt)} · ${clipText(info.clipCount)}` : 'empty';

export function SlotMenu(props: {
  mode: MenuMode;
  slots: SlotInfo[];
  onClose: () => void;
  onSaveSlot: (slot: string) => void;
  onRestoreSlot: (slot: string, label: string) => void;
  onOpenFile: (file: File) => void;
  /** Save-mode only: download the live project as a portable .omnijam file. */
  onSaveFile: () => void;
  /** Native shell only: recent-file rows + real open dialog instead of the hidden input. */
  nativeOpen?: NativeOpen;
  // ----- autosave ----- delete the rolling autosave slot (Open menu, the
  // 'Discard' half of the boot banner's "Open or Discard"). The autosave
  // regenerates ~5 s after the session's next change.
  onDiscardAutosave?: () => void;
}): ReactElement {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const autosave = props.slots.find((s) => s.slot === 'autosave');

  // Escape closes the menu (the global shortcuts ignore these targets).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props]);

  if (props.mode === 'save') {
    return (
      <div className="oj-menu" role="menu" aria-label="Save project">
        <div className="oj-menu-title">Save project</div>
        <div className="oj-slot-row is-autosave" data-slot="autosave">
          <div className="oj-slot-main">
            <span className="oj-slot-name">Autosave</span>
            <span className="oj-slot-meta">
              {autosave
                ? `last saved ${timeText(autosave.updatedAt)} · ${clipText(autosave.clipCount)}`
                : 'no save yet — writes about 5 s after any change'}
            </span>
          </div>
        </div>
        {MANUAL_SLOTS.map((slot) => {
          const info = props.slots.find((s) => s.slot === slot);
          return (
            <div key={slot} className="oj-slot-row" data-slot={slot}>
              <div className="oj-slot-main">
                <span className="oj-slot-name">{slotDisplayName(slot)}</span>
                <span className="oj-slot-meta">{metaFor(info)}</span>
              </div>
              <button
                className="oj-btn oj-btn-sm"
                onClick={() => props.onSaveSlot(slot)}
                title={info ? `Overwrite ${slotDisplayName(slot)}` : `Save the project into ${slotDisplayName(slot)}`}
              >
                {info ? 'Overwrite' : 'Save here'}
              </button>
            </div>
          );
        })}
        <button
          className="oj-btn oj-menu-filebtn"
          onClick={() => props.onSaveFile()}
          title="Download the whole project — clips, audio, FX, loop, tempo — as one portable .omnijam file"
        >
          Save as .omnijam file…
        </button>
      </div>
    );
  }

  return (
    <div className="oj-menu" role="menu" aria-label="Open project">
      <div className="oj-menu-title">Open project</div>
      {props.slots.length === 0 ? (
        <div className="oj-menu-empty">Nothing stored yet — save to a slot, or rely on autosave.</div>
      ) : (
        props.slots.map((s) => (
          <div key={s.slot} className={`oj-slot-row${s.slot === 'autosave' ? ' is-autosave' : ''}`} data-slot={s.slot}>
            <div className="oj-slot-main">
              <span className="oj-slot-name">{slotDisplayName(s.slot)}</span>
              <span className="oj-slot-meta">saved {timeText(s.updatedAt)} · {clipText(s.clipCount)}</span>
            </div>
            {/* ----- autosave ----- the autosave row also offers Discard:
                deletes the slot so the boot banner stops offering a stale
                recovery snapshot. Manual slots keep only Restore (a manual
                slot deletion is not recoverable — never confirm-free). */}
            {s.slot === 'autosave' && props.onDiscardAutosave && (
              <button
                className="oj-btn oj-btn-sm oj-slot-discard"
                onClick={() => props.onDiscardAutosave?.()}
                title="Delete the autosave snapshot — it rewrites about 5 s after your next change"
              >
                Discard
              </button>
            )}
            <button
              className="oj-btn oj-btn-sm"
              onClick={() => props.onRestoreSlot(s.slot, slotDisplayName(s.slot))}
              title={`Restore ${slotDisplayName(s.slot)} over the current session`}
            >
              Restore
            </button>
          </div>
        ))
      )}
      {props.nativeOpen && props.nativeOpen.recents.length > 0 && (
        <>
          <div className="oj-menu-title">Recent files</div>
          {props.nativeOpen.recents.map((r) => (
            <div key={r.path} className="oj-slot-row" data-recent={r.path}>
              <div className="oj-slot-main">
                <span className="oj-slot-name">{pathBasename(r.path)}</span>
                <span className="oj-slot-meta">opened {timeText(r.ts)}</span>
              </div>
              <button
                className="oj-btn oj-btn-sm"
                onClick={() => props.nativeOpen?.onOpenRecent(r.path)}
                title={`Open ${r.path}`}
              >
                Open
              </button>
            </div>
          ))}
        </>
      )}
      {props.nativeOpen ? (
        <button
          className="oj-btn oj-menu-filebtn"
          onClick={() => props.nativeOpen?.onOpenFile()}
          title="Pick a .omnijam project file — clips, audio, FX, loop, tempo included"
        >
          Open .omnijam file…
        </button>
      ) : (
        <>
          <input
            ref={fileRef}
            type="file"
            accept=".omnijam"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) props.onOpenFile(f);
              e.target.value = '';
            }}
          />
          <button className="oj-btn oj-menu-filebtn" onClick={() => fileRef.current?.click()}>
            Open .omnijam file…
          </button>
        </>
      )}
    </div>
  );
}
