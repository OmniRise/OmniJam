//! OmniJam Studio desktop shell (Tauri v2).
//!
//! The studio UI is the unchanged web build served from `../dist`; audio
//! keeps running in the WebView (WebAssembly) in R1. The frontend drives the
//! plugins through their JS APIs — this crate only registers them and owns
//! the two things JS cannot do: single-instance argv forwarding and the
//! open-on-launch project path (double-click / `omnijam file.omnijam`).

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
        // Close-watchdog bookkeeping: every close request (re)starts the
        // stale window; a destroyed window clears it. The DECISION stays in
        // JS (preventDefault + dialog) — this only arms the last-resort exit.
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { .. } => {
                if let Some(w) = window.app_handle().try_state::<CloseWatchdog>() {
                    if let Ok(mut beat) = w.beat.lock() {
                        *beat = Some(Instant::now());
                    }
                    w.requested.store(true, Ordering::Relaxed);
                }
            }
            tauri::WindowEvent::Destroyed => {
                if let Some(w) = window.app_handle().try_state::<CloseWatchdog>() {
                    w.requested.store(false, Ordering::Relaxed);
                }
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
            force_exit,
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
            audio::audio_round_trip,
            audio::audio_status,
            audio::audio_probe_config,
            audio::audio_probe_log,
            audio::audio_perf_report,
            audio::audio_probe_exit,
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
}
