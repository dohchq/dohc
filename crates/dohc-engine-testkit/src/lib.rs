//! dohc engine testkit: fixtures and the crash harness for the engine crates.
//!
//! - [`scratch::ScratchDir`] — a self-cleaning temp workspace with a canonical
//!   `.dohc/engine/engine.db` path and [`scratch::try_make_dir_alias`] for
//!   checking directory identity through symlinks and junctions.
//! - [`faults::ScriptedFaults`] / [`faults::PanicFaults`] /
//!   [`faults::GateFaults`] — injectors for the named storage fault points
//!   (`storage.before-persist`, `storage.after-commit-before-ack`) that crash,
//!   panic, or wedge the worker respectively.
//! - [`harness`] — a foreign database fixture and WAL sidecar helpers.
//! - [`db_scan::EngineDbScan`] — the on-disk byte scan that proves a secret
//!   file's plaintext never reaches `engine.db`, its `-wal`, or its `-shm`,
//!   with the positive control that keeps the scan honest.
//!
//! The integration tests that consume it live in each crate's `tests/`.

#![forbid(unsafe_code)]

pub mod capture;
pub mod db_scan;
mod empty_store;
pub mod faults;
pub mod fixtures;
pub mod harness;
pub mod scratch;
pub mod version_comparison;

pub use db_scan::{EngineDbScan, bytes_contain};
pub use empty_store::{EMPTY_STORE_IMAGE_ENV, open_empty_store, write_empty_store_image};
pub use faults::{GateFaults, PanicFaults, ScriptedFaults};
pub use fixtures::{decode_hex, open_main_store, open_store};
pub use scratch::{
    ScratchDir, assert_store_let_go, engine_db_path, set_modified, try_make_dir_alias,
};

/// Drive a test future whose work runs on another thread without an async runtime.
pub fn block_on<F: std::future::Future>(future: F) -> F::Output {
    use std::sync::Arc;

    struct Unpark(std::thread::Thread);
    impl std::task::Wake for Unpark {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = std::task::Waker::from(Arc::new(Unpark(std::thread::current())));
    let mut context = std::task::Context::from_waker(&waker);
    let mut future = std::pin::pin!(future);
    loop {
        if let std::task::Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
        std::thread::park();
    }
}
