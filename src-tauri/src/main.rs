// OmniJam Studio desktop shell: serves the built studio as a native window.
// The app is static (audio lives in the WebView via WebAssembly), so no IPC
// commands are needed.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running OmniJam Studio");
}
