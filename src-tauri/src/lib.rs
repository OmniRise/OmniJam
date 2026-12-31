//! OmniJam Studio desktop shell (Tauri v2).
//!
//! The studio UI is the unchanged web build served from `../dist`; audio
//! keeps running in the WebView (WebAssembly) in R1. The frontend drives the
//! plugins through their JS APIs — this crate only registers them and owns
//! the two things JS cannot do: single-instance argv forwarding and the
//! open-on-launch project path (double-click / `omnijam file.omnijam`).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

mod audio;
mod crash;
mod project_fs;

/// How long the JS close guard may stay silent (no `close_guard_ping`) after
/// a close was requested before the shell concludes the webview side is dead
/// or wedged and exits the process itself.
const WATCHDOG_STALE: Duration = Duration::from_secs(6);

/// Close-watchdog shared state. The JS guard pings while it owns a held
/// close; Rust records every CloseRequested. Force-exit needs BOTH: a close
/// was requested AND the guard went silent — a healthy confirm dialog (which
/// pings every 2s) never trips it.
struct CloseWatchdog {
    beat: Mutex<Option<Instant>>,
    requested: AtomicBool,
}

impl CloseWatchdog {
    fn new() -> Self {
        Self {
            beat: Mutex::new(None),
            requested: AtomicBool::new(false),
        }
    }
}

/// Pure watchdog decision (unit-tested): exit only when a close was
/// requested AND the guard beat is missing or older than WATCHDOG_STALE.
fn watchdog_should_exit(requested: bool, beat_age: Option<Duration>) -> bool {
    requested && beat_age.map_or(true, |age| age > WATCHDOG_STALE)
}

/// Pure latch release (unit-tested): clear the close-requested bit. The
/// Cancel path calls this Rust-side (`close_guard_release`) — the latch is
/// otherwise only cleared by Destroyed, so a cancelled dirty close used to
/// stay latched and the watchdog force-exited the app seconds later.
fn release_close_hold(requested: &AtomicBool) {
    requested.store(false, Ordering::Relaxed);
}

/// W6a: the dirty flag the JS guard pushes (`close_guard_dirty`, polled
/// from the same `dirtyRef` the in-page dialog reads). Rust reads it at
/// close entry to pick the fast path.
struct DirtyFlag(AtomicBool);

/// W6a fast-close decision (pure, unit-tested): destroy Rust-side only
/// when the webview says the project is CLEAN. A dirty project keeps the
/// JS confirm dialog as the sole authority (its preventDefault + ladder +
/// finalize rung). The flag is pushed on every dirty change and re-polled
/// at 100ms, so staleness is bounded by one poll tick; a lost push could
/// at most cost the 5s rolling-autosave window — the same exposure the
/// force_exit last rung already accepts. An unclosable window is worse.
fn fast_close_allowed(dirty: bool) -> bool {
    !dirty
}

// ----- close-path diagnostic log (W1a P0) -----

/// Epoch milliseconds (no deps): diag lines from Rust and JS share the
/// `ts=` field (JS uses Date.now()) so both sources interleave in one file.
fn epoch_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// One close-path diagnostic line, Rust-side (pure — unit-tested). Same
/// shape as the JS emitter's lines so `grep oj-close-diag` covers both.
fn close_diag_line(ev: &str, detail: &str) -> String {
    let mut s = format!("oj-close-diag ts={} src=rust ev={ev}", epoch_ms());
    if !detail.is_empty() {
        s.push_str(&format!(" detail={}", detail.replace(char::is_whitespace, "_")));
    }
    s
}

/// Append one line to `<log dir>/close-diag.log`. Per-line open/append/
/// flush: a crash — including the watchdog's own force-exit — keeps every
/// line written before it. Returns the path (Err on IO failure; callers
/// are best-effort and never let a diag failure affect the close path).
fn append_close_diag(dir: &Path, line: &str) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join("close-diag.log");
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    f.write_all(line.as_bytes())?;
    f.write_all(b"\n")?;
    f.flush()?;
    Ok(path)
}

/// Emit a Rust-side close diag line (window events + watchdog fire):
/// stderr for dev runs, the persistent file for everything else — release
/// Windows builds have NO console, so the file is the only trace.
fn rust_close_diag(ev: &str, detail: &str) {
    let line = close_diag_line(ev, detail);
    eprintln!("{line}");
    let _ = append_close_diag(&crash::report_dir(), &line);
}

/// Launch path shared with the frontend: the webview attaches its event
/// listener after Rust setup runs, so an argv path would miss `oj://open-path`.
/// The frontend polls `launch_project_path` on boot instead.
struct LaunchPath(Mutex<Option<String>>);

/// True when the argument looks like an OmniJam project file.
fn is_project_path(arg: &str) -> bool {
    arg.to_ascii_lowercase().ends_with(".omnijam")
}

/// Command: the `.omnijam` path this launch was given (file association /
/// CLI), if any. `null` on a plain launch.
#[tauri::command]
fn launch_project_path(state: tauri::State<'_, LaunchPath>) -> Option<String> {
    state.0.lock().ok()?.clone()
}

/// Command: the JS close guard is alive and owns a held close (heartbeat).
#[tauri::command]
fn close_guard_ping(watchdog: tauri::State<'_, CloseWatchdog>) {
    if let Ok(mut beat) = watchdog.beat.lock() {
        *beat = Some(Instant::now());
    }
}

/// Command: last rung of the close ladder — bypass the event loop and the
/// window layer entirely. The app must NEVER be unkillable (dirty state is
/// protected by the 5s rolling autosave; the OS reclaims audio devices).
#[tauri::command]
fn force_exit() {
    std::process::exit(0);
}

/// Command: the JS close guard logged one decision point. Persisted here so
/// the diagnostic log survives the crash — this file is the ONLY trace in
/// release Windows builds (no console). Sanitized: one line per event,
/// bounded length, from our own frontend only.
#[tauri::command]
fn close_diag(line: String) -> Result<(), String> {
    let line = line.replace(['\n', '\r'], " ");
    let line: String = line.chars().take(400).collect();
    eprintln!("{line}");
    append_close_diag(&crash::report_dir(), &line).map(|_| ()).map_err(|e| e.to_string())
}

/// Command: the JS guard RELEASED a held close (Cancel). Clears the
/// close-requested latch — the watchdog must never fire for a close that
/// ended in "stay open". (W1a root cause: the latch was only cleared by
/// Destroyed, so a cancelled dirty close stayed latched and the watchdog
/// force-exited the app ~6s later — the state-dependent close behavior the
/// founder reported.)
#[tauri::command]
fn close_guard_release(watchdog: tauri::State<'_, CloseWatchdog>) -> Result<(), String> {
    release_close_hold(&watchdog.requested);
    rust_close_diag(
        "close_released",
        "rust: JS guard cancelled the held close - watchdog disarmed",
    );
    Ok(())
}

/// Command: the JS guard pushes the current dirty state (W6a). Polled from
/// the same `dirtyRef` the in-page confirm reads, plus pushed on every
/// change — the shell's CloseRequested handler reads it to pick the fast
/// path. Fire-and-forget: a failed push only means the next poll retries.
#[tauri::command]
fn close_guard_dirty(state: tauri::State<'_, DirtyFlag>, dirty: bool) {
    state.0.store(dirty, Ordering::Relaxed);
}

/// Command: the JS ladder's FIRST terminate rung (W6a) — the confirm has
/// settled (save/discard) and the window must now go down WITHOUT another
/// round trip through the (possibly saturated) webview: audio fully down,
/// then a native destroy. The JS side treats an Ok reply as "window gone"
/// and stops; every failure falls through to the existing destroy ladder.
#[tauri::command]
fn close_confirm_destroy(window: tauri::WebviewWindow) -> Result<(), String> {
    audio::audio_shutdown_for_close(window.app_handle());
    rust_close_diag(
        "confirm_destroy",
        "rust: confirm settled - audio down - destroying Rust-side",
    );
    window.destroy().map_err(|e| e.to_string())
}

/// Spawn the 1s-tick watchdog thread: force-exit when a close was requested
/// and the JS guard has gone silent (see `watchdog_should_exit`).
fn spawn_close_watchdog(app: tauri::AppHandle) {
    std::thread::Builder::new()
        .name("oj-close-watchdog".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let (requested, beat_age) = {
                let w = app.state::<CloseWatchdog>();
                let beat = w.beat.lock().ok().and_then(|b| b.map(|t| t.elapsed()));
                (w.requested.load(Ordering::Relaxed), beat)
            };
            if watchdog_should_exit(requested, beat_age) {
                rust_close_diag(
                    "watchdog_fire",
                    "close_requested_but_JS_guard_silent_over_6s_force_exit",
                );
                eprintln!("oj-close-watchdog: close requested but the JS guard went silent — force exit");
                std::process::exit(0);
            }
        })
        .expect("spawn omnijam close watchdog");
}

pub fn run() {
    // Crash hygiene FIRST: a panic before/without this hook is invisible on
    // Windows (no console in release builds). Reports go to a file next to
    // the app logs (refined in setup), temp fallback before setup runs.
    crash::install_panic_hook();

    let launch_path = std::env::args()
        .skip(1)
        .find(|a| is_project_path(a) && std::path::Path::new(a).exists());

    tauri::Builder::default()
        // Must register before other plugins (docs): second launch focuses
        // the running window and forwards any project file in its argv.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(path) = argv.iter().skip(1).find(|a| is_project_path(a)) {
                let _ = app.emit("oj://open-path", path.clone());
            }
            if let Some(window) = app.get_webview_window("main") {
                // A minimized window does not come forward on set_focus()
                // alone (Windows leaves it iconic) — unminimize first; it is
                // a no-op when the window is already visible.
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .manage(LaunchPath(Mutex::new(launch_path)))
        .manage(CloseWatchdog::new())
        .manage(DirtyFlag(AtomicBool::new(false)))
        // Close-watchdog bookkeeping: every close request (re)starts the
        // stale window; a destroyed window clears it. The DECISION stays in
        // JS for a DIRTY project (preventDefault + dialog) — this arms the
        // last-resort exit and, W6a, takes over CLEAN closes entirely.
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { .. } => {
                if let Some(w) = window.app_handle().try_state::<CloseWatchdog>() {
                    if let Ok(mut beat) = w.beat.lock() {
                        *beat = Some(Instant::now());
                    }
                    w.requested.store(true, Ordering::Relaxed);
                }
                // Diag: the shell-level view of every close trigger (topbar
                // X, titlebar X, Alt-F4, taskbar — all funnel here, the
                // payload does not say which OS route fired).
                rust_close_diag("close_request", "rust: shell saw the close request");
                // W6a close ENTRY: pause the transport FIRST — sound stops
                // immediately and the ~60Hz push emitter falls quiet, so a
                // saturated webview event loop (the founder's playing-close
                // hang, only cleared by an Alt-Tab) stops being fed. The
                // audio device is not held while the window dies. Bounded:
                // a wedged audio thread can never stall the close.
                let dirty = window
                    .app_handle()
                    .try_state::<DirtyFlag>()
                    .map(|f| f.0.load(Ordering::Relaxed))
                    .unwrap_or(false);
                let was_playing = audio::audio_pause_for_close(window.app_handle());
                rust_close_diag(
                    "audio_paused_for_close",
                    &format!("playing={was_playing} dirty={dirty}"),
                );
                if fast_close_allowed(dirty) {
                    // CLEAN: destroy NOW, Rust-side. With the JS guard
                    // installed, core auto-prevents every close and waits
                    // for the webview wrapper's destroy() — a visible lag on
                    // an idle webview and forever on a busy one. The wrapper
                    // may still fire late against the dying webview and log
                    // a harmless unhandled rejection there.
                    let _ = window.destroy();
                    rust_close_diag(
                        "fast_close",
                        "rust: clean project - destroyed without the webview round trip",
                    );
                }
                // DIRTY: no Rust-side decision — the in-page confirm dialog
                // owns it (its JS preventDefault holds the close; the ladder
                // ends in the close_confirm_destroy rung). The watchdog
                // covers a webview that never answers.
            }
            tauri::WindowEvent::Destroyed => {
                if let Some(w) = window.app_handle().try_state::<CloseWatchdog>() {
                    w.requested.store(false, Ordering::Relaxed);
                }
                rust_close_diag("destroyed", "rust: window destroyed - watchdog disarmed");
            }
            _ => {}
        })
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            launch_project_path,
            // Project-file IO (any user-granted path, atomic writes, real
            // OS errors — see project_fs.rs for the scope bug this fixes).
            project_fs::read_project_bytes,
            project_fs::write_project_bytes,
            close_guard_ping,
            close_guard_release,
            force_exit,
            close_diag,
            // W6a: dirty-flag push (fast-close decision) + the confirm-
            // settled finalize rung (audio down + native destroy).
            close_guard_dirty,
            close_confirm_destroy,
            audio::audio_enumerate,
            audio::audio_open_output,
            audio::audio_close_output,
            audio::audio_position,
            audio::audio_play,
            audio::audio_pause,
            audio::audio_seek,
            audio::audio_set_auto_stop,
            audio::audio_set_tempo,
            audio::audio_set_master_gain,
            audio::audio_set_click,
            audio::audio_set_click_window,
            audio::audio_set_loop,
            audio::audio_set_project_len,
            audio::audio_set_track_params,
            audio::audio_set_track_fx,
            audio::audio_set_track_clips,
            audio::audio_arm_input,
            audio::audio_capture,
            audio::audio_disarm_input,
            audio::audio_take_pcm,
            audio::audio_close_input,
            audio::audio_set_monitor,
            audio::audio_loopback_test,
            audio::audio_round_trip,
            audio::audio_status,
            audio::audio_probe_config,
            audio::audio_probe_log,
            audio::audio_perf_report,
            audio::audio_probe_exit,
            // ----- midi in ----- (W9b) native MIDI hardware input
            audio::audio_midi_inputs,
            audio::audio_midi_in_open,
            audio::audio_midi_in_close,
            audio::audio_midi_in_events,
            audio::audio_midi_live_note,
        ])
        .setup(|app| {
            // AudioState needs the AppHandle for the push-emitter thread —
            // managed here where the handle exists (before any IPC lands).
            app.manage(audio::AudioState::new(app.handle().clone()));
            // Panic reports now land next to the app's real logs (the temp
            // fallback covered panics before this point).
            if let Ok(dir) = app.path().app_log_dir() {
                crash::set_log_dir(dir);
            }
            // Close watchdog: the JS guard pings while it owns a held close;
            // silence after a close request means the webview side is dead —
            // exit rather than leave an unclosable window.
            spawn_close_watchdog(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running OmniJam Studio");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchdog_exits_on_requested_close_with_no_beat_ever() {
        // Guard never installed / never pinged: silence = dead webview side.
        assert!(watchdog_should_exit(true, None));
    }

    #[test]
    fn watchdog_exits_when_the_guard_beat_is_stale() {
        assert!(watchdog_should_exit(true, Some(WATCHDOG_STALE + Duration::from_millis(1))));
    }

    #[test]
    fn watchdog_spares_a_fresh_beat_while_a_confirm_dialog_is_open() {
        assert!(!watchdog_should_exit(true, Some(Duration::from_millis(2_000))));
        assert!(!watchdog_should_exit(true, Some(Duration::ZERO)));
    }

    #[test]
    fn watchdog_never_fires_without_a_close_request() {
        assert!(!watchdog_should_exit(false, None));
        assert!(!watchdog_should_exit(false, Some(WATCHDOG_STALE + Duration::from_secs(60))));
    }

    #[test]
    fn release_clears_the_close_latch_so_a_cancelled_close_never_exits() {
        // W1a repro: dirty → X → Cancel left `requested` latched → the
        // watchdog force-exited the app ~6s later. The release must both
        // clear the bit and take the watchdog decision with it.
        let requested = AtomicBool::new(true);
        assert!(watchdog_should_exit(requested.load(Ordering::Relaxed), None));
        release_close_hold(&requested);
        assert!(!requested.load(Ordering::Relaxed));
        assert!(!watchdog_should_exit(requested.load(Ordering::Relaxed), None));
        assert!(!watchdog_should_exit(requested.load(Ordering::Relaxed), Some(WATCHDOG_STALE * 10)));
    }

    #[test]
    fn fast_close_is_allowed_only_for_clean_projects() {
        assert!(fast_close_allowed(false));
        assert!(!fast_close_allowed(true));
    }

    #[test]
    fn dirty_flag_pushes_drive_the_fast_close_decision() {
        // Boot: clean → Rust destroys on close without the webview round
        // trip. A mutation pushes dirty=true → the fast path is refused and
        // the in-page confirm keeps authority. Save/open pushes false again.
        let flag = DirtyFlag(AtomicBool::new(false));
        assert!(fast_close_allowed(flag.0.load(Ordering::Relaxed)));
        flag.0.store(true, Ordering::Relaxed);
        assert!(!fast_close_allowed(flag.0.load(Ordering::Relaxed)));
        flag.0.store(false, Ordering::Relaxed);
        assert!(fast_close_allowed(flag.0.load(Ordering::Relaxed)));
    }

    #[test]
    fn close_diag_lines_share_the_js_shape_and_stay_one_line() {
        let line = close_diag_line("watchdog_fire", "guard silent\nsecond line");
        assert!(line.starts_with("oj-close-diag ts="));
        assert!(line.contains("src=rust"));
        assert!(line.contains("ev=watchdog_fire"));
        assert!(line.contains("detail=guard_silent_second_line")); // whitespace collapses
        assert!(!line.contains('\n'));
        // Empty detail omits the field entirely.
        let bare = close_diag_line("destroyed", "");
        assert!(bare.starts_with("oj-close-diag ts="));
        assert!(bare.contains("ev=destroyed"));
        assert!(!bare.contains("detail"));
    }

    #[test]
    fn close_diag_appends_line_by_line_and_survives_the_crash() {
        let dir = std::env::temp_dir().join(format!("oj-close-diag-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let first = append_close_diag(&dir, "oj-close-diag ts=1 ev=a").expect("append 1");
        let second = append_close_diag(&dir, "oj-close-diag ts=2 ev=b").expect("append 2");
        assert_eq!(first, second); // one file, appended per line
        let text = std::fs::read_to_string(dir.join("close-diag.log")).expect("read back");
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            vec!["oj-close-diag ts=1 ev=a", "oj-close-diag ts=2 ev=b"]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
