// OmniJam Studio desktop shell: Tauri v2 wrapping the unchanged web UI.
// Audio stays in the WebView (WebAssembly) in R1 — this crate only provides
// the native surface: window, plugins (single instance, window state, dialog,
// fs, updater, process relaunch) and the argv open-on-launch handoff.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    omnijam::run()
}
