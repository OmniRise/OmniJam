//! OmniJam Studio desktop shell (Tauri v2).
//!
//! The studio UI is the unchanged web build served from `../dist`; audio
//! keeps running in the WebView (WebAssembly) in R1. The frontend drives the
//! plugins through their JS APIs — this crate only registers them and owns
//! the two things JS cannot do: single-instance argv forwarding and the
//! open-on-launch project path (double-click / `omnijam file.omnijam`).

use std::sync::Mutex;
use tauri::{Emitter, Manager};

mod audio;
mod crash;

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
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            launch_project_path,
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
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running OmniJam Studio");
}
