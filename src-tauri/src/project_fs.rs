//! Project-file disk IO (Tauri commands).
//!
//! WHY THIS EXISTS (v0.2.1 open bug): the fs plugin validates every path
//! against a RUNTIME scope that only holds paths picked during the CURRENT
//! session — dialog picks are added non-persistently and the scope dies with
//! the process. Opening a recent file after a restart, or any path whose
//! scope entry was missed, failed the scope check and the UI reported a
//! lying "missing or unreadable". These app-level commands read/write with
//! std::fs on ANY path the user granted through the OS dialog (and re-reads
//! of those paths across restarts) and surface the REAL io error — kind,
//! os error code and path — never a blanket message.
//!
//! Writes are ATOMIC: bytes land in a sibling temp file that is renamed over
//! the target, so a failed or interrupted save can never leave a truncated
//! .omnijam behind (the old file survives until the rename succeeds).

use base64::Engine as _;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// Human-readable cause for a failed io op: operation, path, and the OS
/// error with its code, e.g. "Failed to read 'C:\x.omnijam': The system
/// cannot find the file specified. (os error 2)".
fn io_error(op: &str, path: &str, e: &std::io::Error) -> String {
    format!("Failed to {op} '{path}': {e}")
}

/// Windows long-path hardening: paths beyond the 260-char MAX_PATH limit are
/// only accessible with the extended-length `\\?\` prefix, which std::fs does
/// NOT add automatically. Applied ONLY when needed (long, absolute,
/// not already prefixed) so ordinary paths keep their exact user-facing
/// form. `\\?\` disables path normalization, which is safe here: dialog
/// paths are already absolute and normalized.
#[cfg(windows)]
fn os_path(path: &str) -> std::path::PathBuf {
    let long = path.len() > 240;
    let absolute = std::path::Path::new(path).is_absolute();
    if long && absolute && !path.starts_with(r"\\?\") {
        let mut prefixed = String::with_capacity(path.len() + 8);
        if path.starts_with(r"\\") {
            // UNC share: \\?\UNC\server\share\...
            prefixed.push_str(r"\\?\UNC");
            prefixed.push_str(path);
        } else {
            prefixed.push_str(r"\\?\");
            prefixed.push_str(path);
        }
        return std::path::PathBuf::from(prefixed);
    }
    std::path::PathBuf::from(path)
}

/// Non-Windows: paths are used exactly as handed over by the dialog.
#[cfg(not(windows))]
fn os_path(path: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(path)
}

/// Read the file's full contents. Errors carry the real OS cause.
pub fn read_impl(path: &str) -> Result<Vec<u8>, String> {
    std::fs::read(os_path(path)).map_err(|e| io_error("read", path, &e))
}

/// Atomically replace the target's contents with `bytes`. The temp file is
/// removed on failure; the previous file (if any) survives every failure.
pub fn write_impl(path: &str, bytes: &[u8]) -> Result<(), String> {
    let target = os_path(path);
    let dir = target
        .parent()
        .ok_or_else(|| format!("Failed to write '{path}': path has no parent directory"))?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| format!("Failed to write '{path}': path has no file name"))?;
    let tmp = dir.join(format!(
        ".{name}.tmp-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    ));
    let result = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, &target));
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp); // best-effort cleanup, never masks the cause
        return Err(io_error("write", path, &e));
    }
    Ok(())
}

/// Command: base64 of the file's bytes (bytes survive JSON IPC intact —
/// project payloads can contain any UTF-8, and exports are binary).
#[tauri::command]
pub fn read_project_bytes(path: String) -> Result<String, String> {
    Ok(B64.encode(read_impl(&path)?))
}

/// Command: atomically write the decoded base64 payload to the path.
#[tauri::command]
pub fn write_project_bytes(path: String, bytes_b64: String) -> Result<(), String> {
    let bytes = B64
        .decode(bytes_b64.as_bytes())
        .map_err(|e| format!("Invalid base64 payload for '{path}': {e}"))?;
    write_impl(&path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(std::path::PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "oj-pfs-{}-{}-{tag}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0),
            ));
            std::fs::create_dir_all(&dir).expect("temp dir");
            TempDir(dir)
        }
        fn path(&self, name: &str) -> String {
            self.0.join(name).to_string_lossy().into_owned()
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn roundtrip_bytes_exact() {
        let dir = TempDir::new("roundtrip");
        let path = dir.path("project.omnijam");
        // Deliberately NOT valid UTF-8: the command must be byte-exact.
        let bytes: Vec<u8> = (0u8..=255).collect();
        write_impl(&path, &bytes).expect("write");
        assert_eq!(read_impl(&path).expect("read"), bytes);
    }

    #[test]
    fn command_roundtrip_json_payload() {
        let dir = TempDir::new("cmd-roundtrip");
        let path = dir.path("omnijam-2026-12-30.omnijam");
        let payload = "{\"tempo\":120,\"name\":\"sorting æøå 漢字 🎛️\"}";
        let encoded = B64.encode(payload);
        write_project_bytes(path.clone(), encoded).expect("command write");
        let back = read_project_bytes(path.clone()).expect("command read");
        let decoded = B64.decode(back).expect("decode");
        assert_eq!(String::from_utf8(decoded).expect("utf8"), payload);
    }

    #[test]
    fn path_with_spaces_and_non_ascii() {
        let dir = TempDir::new("weird-paths");
        let path = dir.path("My Jam Dir 3/sorting æøå 漢字 🎛️ session.omnijam");
        std::fs::create_dir_all(dir.0.join("My Jam Dir 3")).expect("mkdir");
        let payload = "{\"ok\":true}";
        write_project_bytes(path.clone(), B64.encode(payload)).expect("write");
        assert_eq!(read_impl(&path).expect("read"), payload.as_bytes());
    }

    #[test]
    fn long_path_over_maxpath() {
        let dir = TempDir::new("long-path");
        // > 260 chars total: the Windows `\\?\` branch exists for this case;
        // on Linux this proves the generic path handling stays intact.
        let mut name = String::from("d");
        while name.len() < 180 {
            name.push_str("-segment0123456789");
        }
        let mut deep = dir.0.clone();
        for i in 0..6 {
            deep.push(format!("lvl{i}-{name}"));
            std::fs::create_dir_all(&deep).expect("mkdir");
        }
        let path = deep.join("project.omnijam").to_string_lossy().into_owned();
        assert!(path.len() > 260);
        write_impl(&path, b"deep").expect("write");
        assert_eq!(read_impl(&path).expect("read"), b"deep");
    }

    #[test]
    fn read_missing_reports_real_os_error() {
        let dir = TempDir::new("missing");
        let path = dir.path("gone.omnijam");
        let err = read_impl(&path).expect_err("must fail");
        assert!(err.contains(&path), "error must carry the path: {err}");
        assert!(err.contains("os error 2"), "error must carry the OS code: {err}");
        assert!(
            err.starts_with("Failed to read"),
            "error must name the operation: {err}"
        );
        // The old lie must never appear anywhere in the error chain.
        assert!(!err.contains("missing or unreadable"));
    }

    #[test]
    fn write_bad_parent_reports_real_error_and_writes_nothing() {
        let dir = TempDir::new("bad-parent");
        let path = dir.path("no-such-dir/project.omnijam");
        let err = write_impl(&path, b"x").expect_err("must fail");
        assert!(err.contains("os error"), "error must carry the OS cause: {err}");
        assert!(err.starts_with("Failed to write"), "{err}");
        assert!(!dir.0.join("no-such-dir").exists());
        // No temp litter left behind.
        assert_eq!(std::fs::read_dir(&dir.0).expect("readdir").count(), 0);
    }

    #[test]
    fn overwrite_replaces_without_stale_tail() {
        let dir = TempDir::new("overwrite");
        let path = dir.path("project.omnijam");
        write_impl(&path, &vec![b'a'; 1000]).expect("write 1");
        write_impl(&path, &vec![b'b'; 10]).expect("write 2");
        assert_eq!(read_impl(&path).expect("read"), vec![b'b'; 10]);
        // Exactly one file in the dir: the temp file never survives.
        assert_eq!(std::fs::read_dir(&dir.0).expect("readdir").count(), 1);
    }

    #[test]
    fn failed_write_keeps_previous_file_intact() {
        let dir = TempDir::new("atomic");
        let path = dir.path("project.omnijam");
        write_impl(&path, b"good data").expect("seed");
        // Rename onto an existing DIRECTORY fails on both platforms —
        // simulates the mid-save failure without platform-specific locks.
        let _ = std::fs::create_dir(dir.0.join("blocked.omnijam"));
        let err = write_impl(&dir.path("blocked.omnijam"), b"x").expect_err("must fail");
        assert!(err.contains("os error"), "{err}");
        assert_eq!(read_impl(&dir.path("project.omnijam")).expect("read"), b"good data");
        assert_eq!(std::fs::read_dir(&dir.0).expect("readdir").count(), 2);
    }

    #[test]
    fn invalid_base64_is_rejected_with_cause() {
        let dir = TempDir::new("b64");
        let err = write_project_bytes(dir.path("x.omnijam"), "!!!!not base64!!!!".into())
            .expect_err("must fail");
        assert!(err.contains("Invalid base64 payload"), "{err}");
        assert!(!dir.0.join("x.omnijam").exists());
    }

    #[cfg(not(windows))]
    #[test]
    fn os_path_is_identity_off_windows() {
        assert_eq!(os_path("/tmp/a b.omnijam"), std::path::PathBuf::from("/tmp/a b.omnijam"));
    }

    #[cfg(windows)]
    #[test]
    fn os_path_prefixes_only_long_absolute_paths() {
        assert_eq!(
            os_path(r"C:\short.omnijam"),
            std::path::PathBuf::from(r"C:\short.omnijam")
        );
        let long = format!(r"C:\{}", "s".repeat(250));
        assert!(os_path(&long).to_string_lossy().starts_with(r"\\?\C:\"));
        assert!(os_path(r"\\?\C:\already").to_string_lossy().starts_with(r"\\?\"));
    }
}
