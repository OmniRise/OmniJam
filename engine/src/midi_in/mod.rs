//! ----- midi in ----- (v0.3-M4, W9b) MIDI hardware input core (native only).
//!
//! WHY MIDIR (dependency justification): cross-platform MIDI-in enumeration +
//! capture over WinMM (Windows), ALSA (Linux) and CoreMIDI (macOS) with the
//! same unconditional per-target backend pattern as cpal (no feature matrix),
//! a tiny safe callback API (`FnMut(timestamp, &[_], &mut queue)`) that hands
//! us OUR queue value directly, and no C++ toolchain requirement.
//! rtmidi/rtmidi-sys were rejected: unsafe C++ bindings, a build-time C++
//! compiler dependency, and manual memory discipline we would own.
//!
//! REAL-TIME LAW: the capture callback runs on the OS MIDI thread. It may
//! NEVER allocate or lock. Events go into a fixed-capacity SPSC ring written
//! here (`push_raw` is THE capture path — the midir callback, the
//! deterministic fake-input tests, and any future synthetic source all call
//! the same function). A full ring drops the NEWEST event and bumps a
//! counter — visible in the drained state, never silent.
//!
//! The consumer side (drain) runs on the src-tauri audio CONTROL thread, one
//! IPC job at a time — never on the audio render thread.

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

/// One captured MIDI message: a microsecond stamp (module-epoch, see
/// `now_us`) plus up to three raw bytes. Longer data (sysex) is dropped and
/// counted — channel voice messages (the only kind W9b records) are <= 3.
#[derive(Clone, Copy, Debug)]
pub struct MidiEventMsg {
    pub us: u64,
    pub bytes: [u8; 3],
    pub len: u8,
}

/// Module-epoch microsecond clock: one process-wide `Instant`, monotonic,
/// allocation-free, safe to call from the MIDI callback thread.
pub fn now_us() -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    EPOCH
        .get_or_init(Instant::now)
        .elapsed()
        .as_micros()
        .min(u64::MAX as u128) as u64
}

// ---------------------------------------------------------------------------
// Fixed-capacity SPSC ring (Vyukov-style sequence slots, no allocation in
// push). One producer (MIDI callback / fake source), one consumer (drain).
// ---------------------------------------------------------------------------
struct Spsc<T, const N: usize> {
    slots: Box<[Slot<T>]>,
    head: AtomicUsize,
    tail: AtomicUsize,
    dropped: AtomicU64,
}

struct Slot<T> {
    seq: AtomicUsize,
    val: std::cell::UnsafeCell<std::mem::MaybeUninit<T>>,
}

// One producer + one consumer, each on its own thread; `T: Send` suffices.
unsafe impl<T: Send, const N: usize> Send for Spsc<T, N> {}
unsafe impl<T: Send, const N: usize> Sync for Spsc<T, N> {}

impl<T, const N: usize> Spsc<T, N> {
    fn new() -> Self {
        assert!(N > 0, "SPSC capacity must be positive");
        let slots: Vec<Slot<T>> = (0..N)
            .map(|i| Slot {
                seq: AtomicUsize::new(i),
                val: std::cell::UnsafeCell::new(std::mem::MaybeUninit::uninit()),
            })
            .collect();
        Self {
            slots: slots.into_boxed_slice(),
            head: AtomicUsize::new(0),
            tail: AtomicUsize::new(0),
            dropped: AtomicU64::new(0),
        }
    }

    /// Producer side. Returns false (and counts a drop) when full.
    fn push(&self, v: T) -> bool {
        let pos = self.head.load(Ordering::Relaxed);
        let slot = &self.slots[pos % self.slots.len()];
        if slot.seq.load(Ordering::Acquire) != pos {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        unsafe {
            (*slot.val.get()).write(v);
        }
        slot.seq.store(pos.wrapping_add(1), Ordering::Release);
        self.head.store(pos.wrapping_add(1), Ordering::Relaxed);
        true
    }

    /// Consumer side. None when empty.
    fn pop(&self) -> Option<T> {
        let pos = self.tail.load(Ordering::Relaxed);
        let slot = &self.slots[pos % self.slots.len()];
        if slot.seq.load(Ordering::Acquire) != pos.wrapping_add(1) {
            return None;
        }
        let v = unsafe { (*slot.val.get()).assume_init_read() };
        slot.seq
            .store(pos.wrapping_add(self.slots.len()), Ordering::Release);
        self.tail.store(pos.wrapping_add(1), Ordering::Relaxed);
        Some(v)
    }

    fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

impl<T, const N: usize> Drop for Spsc<T, N> {
    fn drop(&mut self) {
        // Drain whatever is left so held values still run their Drop.
        while self.pop().is_some() {}
    }
}

// ---------------------------------------------------------------------------
// The core: enumeration + one live connection + the shared capture ring.
// ---------------------------------------------------------------------------
const RING_CAP: usize = 4096;

pub struct MidiInCore {
    ring: Arc<Spsc<MidiEventMsg, RING_CAP>>,
    conn: Option<midir::MidiInputConnection<()>>,
    device: Option<String>,
    drops_total: u64,
}

impl Default for MidiInCore {
    fn default() -> Self {
        Self::new()
    }
}

impl MidiInCore {
    pub fn new() -> Self {
        Self {
            ring: Arc::new(Spsc::new()),
            conn: None,
            device: None,
            drops_total: 0,
        }
    }

    /// System MIDI input names, in the backend's enumeration order.
    pub fn list_names() -> Vec<String> {
        let input = match midir::MidiInput::new("omnijam-midi-in") {
            Ok(m) => m,
            // No backend (headless CI, service session): a marker entry the
            // UI filters from the picker — never a panic.
            Err(e) => {
                return vec![format!("<backend unavailable: {e}>")];
            }
        };
        input
            .ports()
            .iter()
            .map(|p| {
                input
                    .port_name(p)
                    .unwrap_or_else(|_| "<unnamed>".to_string())
            })
            .collect()
    }

    /// Open (replacing any live connection) an input by EXACT port name —
    /// the same truth law as output device picks: never a silent substitute.
    /// Returns the connected device name.
    pub fn open(&mut self, name: &str) -> Result<String, String> {
        self.close();
        let input = midir::MidiInput::new("omnijam-midi-in")
            .map_err(|e| format!("MIDI backend init failed: {e}"))?;
        let port_of = |p: &midir::MidiInputPort| -> String {
            input
                .port_name(p)
                .unwrap_or_else(|_| "<unnamed>".to_string())
        };
        let ports = input.ports();
        let available: Vec<String> = ports.iter().map(&port_of).collect();
        let port = ports
            .iter()
            .find(|p| port_of(p) == name)
            .ok_or_else(|| {
                format!(
                    "MIDI input '{name}' not found (available: {})",
                    if available.is_empty() {
                        "none".to_string()
                    } else {
                        available.join(", ")
                    }
                )
            })?;
        let ring = Arc::clone(&self.ring);
        let conn = input
            .connect(
                port,
                "omnijam-in",
                move |_ts: u64, data: &[u8], _: &mut ()| {
                    // Real-time callback: fixed-size copy, no allocation, no lock.
                    enqueue(&ring, data, now_us());
                },
                (),
            )
            .map_err(|e| format!("MIDI input '{name}' failed to open: {e}"))?;
        self.conn = Some(conn);
        self.device = Some(name.to_string());
        Ok(name.to_string())
    }

    pub fn close(&mut self) {
        // Dropping the connection detaches the callback first (midir joins
        // its thread on drop), THEN the ring refcount falls.
        self.conn = None;
        self.device = None;
    }

    pub fn is_open(&self) -> bool {
        self.conn.is_some()
    }

    pub fn device_name(&self) -> Option<&str> {
        self.device.as_deref()
    }

    /// Deterministic fake-input path: hardware-inaccessible tests (and any
    /// future synthetic source) inject synthetic note events through THE
    /// SAME ring the real callback writes — never a second capture path.
    pub fn inject_raw(&self, data: &[u8], us: u64) {
        enqueue(&self.ring, data, us);
    }

    /// Take everything captured so far (control thread only).
    pub fn drain(&mut self) -> Vec<MidiEventMsg> {
        self.drops_total += self.ring.dropped();
        self.ring.dropped.store(0, Ordering::Relaxed);
        let mut out = Vec::new();
        while let Some(m) = self.ring.pop() {
            out.push(m);
        }
        out
    }

    pub fn dropped_total(&self) -> u64 {
        self.drops_total
    }
}

/// THE capture path — both funnels (the midir callback and the deterministic
/// fake-input `inject_raw`) enqueue through this one function: fixed-size
/// copy into the ring, newest-event drop when full, no allocation, no lock.
fn enqueue(ring: &Spsc<MidiEventMsg, RING_CAP>, data: &[u8], us: u64) {
    if data.is_empty() || data.len() > 3 {
        return; // sysex/realtime junk: silently not-captured, not recorded
    }
    let mut bytes = [0u8; 3];
    bytes[..data.len()].copy_from_slice(data);
    let _ = ring.push(MidiEventMsg {
        us,
        bytes,
        len: data.len() as u8,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spsc_fifo_single_thread() {
        let q: Spsc<u32, 8> = Spsc::new();
        for i in 0..8 {
            assert!(q.push(i));
        }
        assert!(!q.push(99)); // full: newest dropped
        assert_eq!(q.dropped(), 1);
        for i in 0..8 {
            assert_eq!(q.pop(), Some(i));
        }
        assert_eq!(q.pop(), None);
    }

    #[test]
    fn spsc_cross_thread_fifo() {
        let q = Arc::new(Spsc::<u64, 1024>::new());
        let prod = Arc::clone(&q);
        let p = std::thread::spawn(move || {
            for i in 0u64..10_000 {
                while !prod.push(i) {
                    std::hint::spin_loop();
                }
            }
        });
        let c = std::thread::spawn(move || {
            let mut got = 0u64;
            while got < 10_000 {
                if let Some(v) = q.pop() {
                    assert_eq!(v, got);
                    got += 1;
                } else {
                    std::hint::spin_loop();
                }
            }
            got
        });
        p.join().expect("producer");
        assert_eq!(c.join().expect("consumer"), 10_000);
    }

    #[test]
    fn midi_core_fake_input_round_trip() {
        let mut core = MidiInCore::new();
        assert!(!core.is_open());
        // Deterministic fake input through THE capture path.
        core.inject_raw(&[0x90, 60, 100], now_us());
        core.inject_raw(&[0xB0, 64, 127], now_us());
        core.inject_raw(&[0x80, 60, 64], now_us());
        let drained = core.drain();
        assert_eq!(drained.len(), 3);
        assert_eq!(&drained[0].bytes[..2], &[0x90, 60]);
        assert_eq!(drained[1].bytes[1], 64);
        assert_eq!(drained[2].bytes[0], 0x80);
        assert!(drained.windows(2).all(|w| w[0].us <= w[1].us));
        assert_eq!(core.drain().len(), 0);
    }

    #[test]
    fn midi_core_open_missing_device_is_an_honest_error() {
        let mut core = MidiInCore::new();
        let err = core.open("Definitely Not Plugged In").expect_err("must fail");
        assert!(err.contains("not found"), "reason: {err}");
        assert!(!core.is_open());
    }

    #[test]
    fn sysex_sized_and_empty_payloads_are_refused() {
        let mut core = MidiInCore::new();
        core.inject_raw(&[], now_us());
        core.inject_raw(&[0xF0, 1, 2, 3, 4], now_us());
        assert_eq!(core.drain().len(), 0);
    }
}
