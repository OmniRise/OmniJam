//! Crash hygiene: panic reports to a FILE, not just stderr.
//!
//! Release builds set `windows_subsystem = "windows"` (main.rs), so on
//! Windows there IS no console — a Rust panic (`expect` on thread spawn,
//! a cpal backend panic, plugin failures) would otherwise vanish without
//! a trace. The hook is installed first thing in `run()`; `setup()` then
//! refines the target to the app's real log dir once the app handle
//! exists. Panics BEFORE setup land in the temp fallback dir.
//!
//! Every write is best-effort: a panic hook must never panic (that
//! aborts the process with no report at all).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Panic-report target dir, refined once the app log dir is known.
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Refine the panic-report directory (app log dir) once known.
pub fn set_log_dir(dir: PathBuf) {
    let _ = LOG_DIR.set(dir);
}

/// Directory panic reports go to: the app log dir once known, else
/// `<temp>/omnijam` (covers panics before `setup()` runs).
pub fn report_dir() -> PathBuf {
    LOG_DIR
        .get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("omnijam"))
}

/// Human-readable one-panic report (pure — unit-tested).
pub fn format_report(thread: &str, location: Option<&str>, message: &str) -> String {
    let mut s = String::from("OmniJam panic\n");
    s.push_str(&format!("thread: {thread}\n"));
    if let Some(loc) = location {
        s.push_str(&format!("location: {loc}\n"));
    }
    s.push_str(&format!("message: {message}\n"));
    s.push_str(&format!("at: {}\n---\n", chrono_stamp()));
    s
}

/// UTC timestamp, no external deps (chrono is not a dependency of this crate).
fn chrono_stamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Cheap civil-from-days (Howard Hinnant's algorithm) — no deps.
    let days = (now / 86_400) as i64;
    let secs = now % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC",
        secs / 3600,
        (secs % 3600) / 60,
        secs % 60
    )
}

/// Append one report to `<dir>/panic.log`, creating the dir. Returns the
/// path written (Err on IO failure — the hook ignores it).
pub fn append_report(dir: &Path, report: &str) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join("panic.log");
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    f.write_all(report.as_bytes())?;
    let _ = f.flush();
    Ok(path)
}

/// Extract (thread, location, message) from a hook payload and write the
/// report. Also mirrors to stderr (visible in dev / CI runs).
fn handle_panic(info: &std::panic::PanicHookInfo<'_>) {
    let thread = std::thread::current();
    let name = thread.name().unwrap_or("<unnamed>").to_string();
    let location = info.location().map(|l| l.to_string());
    let payload = info.payload();
    let message = payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "<non-string panic payload>".to_string());
    let report = format_report(&name, location.as_deref(), &message);
    eprintln!("{report}");
    let _ = append_report(&report_dir(), &report);
}

/// Install the hook. Call once, first thing in `run()`.
pub fn install_panic_hook() {
    std::panic::set_hook(Box::new(handle_panic));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_contains_all_parts() {
        let r = format_report("main", Some("src/lib.rs:42:5"), "audio thread spawn failed");
        assert!(r.contains("thread: main"));
        assert!(r.contains("location: src/lib.rs:42:5"));
        assert!(r.contains("message: audio thread spawn failed"));
        assert!(r.contains("at: 2"), "civil timestamp should look like a date: {r}");
    }

    #[test]
    fn report_without_location_omits_the_line() {
        let r = format_report("omnijam-emit", None, "bad mutex");
        assert!(!r.contains("location:"));
        assert!(r.contains("thread: omnijam-emit"));
    }

    #[test]
    fn append_creates_and_grows_the_log() {
        let dir = std::env::temp_dir().join(format!("oj-panic-test-{}", std::process::id()));
        let p1 = append_report(&dir, "first\n---\n").expect("first append");
        let p2 = append_report(&dir, "second\n---\n").expect("second append");
        assert_eq!(p1, p2);
        let text = std::fs::read_to_string(&p1).expect("read back");
        assert!(text.contains("first"));
        assert!(text.contains("second"));
        assert_eq!(text.matches("---\n").count(), 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fallback_dir_is_under_temp_when_no_log_dir_was_set() {
        // Tests must not depend on run() having refined LOG_DIR.
        if LOG_DIR.get().is_none() {
            assert!(report_dir().starts_with(std::env::temp_dir()));
        }
    }
}
