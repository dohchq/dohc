//! Property tests for the workspace engine.
//!
//! The integration suite covers IPC framing, Y.Doc updates, replication
//! envelopes, database opens and search policy globs. The properties vary by
//! module. For example, policy parsing must complete for every input, while
//! a rejected database open must also preserve the original bytes.
//!
//! `tests/document_lifecycle.rs` checks generated command histories for one
//! note against a reference model.
//!
//! The Rust gate runs these tests with nextest on Windows and Linux.
//! We use proptest because cargo-fuzz (libFuzzer) does not reliably build
//! or run on `x86_64-pc-windows-msvc`. Keep cargo-fuzz targets in a separate
//! `fuzz/Cargo.toml` outside the workspace and the required gate.
#![forbid(unsafe_code)]
