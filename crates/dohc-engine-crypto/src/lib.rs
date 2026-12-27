//! dohc engine crypto: secret-file crypto for the workspace engine.
//!
//! The security-critical core for secret-backed files: AES-256-GCM AEAD with
//! byte-exact parity with the TypeScript oracle, and the redaction-safe
//! [`SecretPlaintext`] / [`SecretDataKey`] types that make cleartext impossible
//! to log or serialize by accident. The passphrase-wrapped data-key envelope is
//! TypeScript-only (`secretKeyEnvelope.ts`); the engine transports it opaquely.
//!
//! Invariants this crate upholds:
//! - **Plaintext never leaks.** The only cleartext carrier is
//!   [`SecretPlaintext`], which has no `Display`/`Serialize`, redacts under
//!   `Debug`, and zeroizes on drop. Everything persisted or replicated is
//!   ciphertext + IV + tag (base64) — proven byte-for-byte by the cross-engine
//!   fixtures and the plaintext-never-leaks scan in the domain shard.
//! - **Fail closed.** Any AEAD open failure — wrong key, tampered
//!   ciphertext/tag, or an AAD mismatch binding the wrong workspace/path —
//!   returns [`CryptoError::DecryptFailed`], never a partial or garbage value.
//! - **Cross-engine byte parity.** IV=12 bytes, tag=16 bytes, AAD =
//!   `dohc-secret-v1\0<workspace>\0<path>`, standard padded base64 storage. A
//!   TS-produced ciphertext decrypts here and vice versa.
//!
//! This crate also reads and publishes the workspace key file. The SQLite
//! operations for secret files live in `dohc-engine-domain`.

#![forbid(unsafe_code)]

pub mod aead;
pub mod base64;
pub mod error;
pub mod key;
pub mod secret;

// Only seal is public for encryption. It generates a fresh IV for each write.
pub use aead::{
    MAX_SECRET_FILE_BYTES, SECRET_AAD_PREFIX, SECRET_IV_BYTES, SECRET_TAG_BYTES, SealedSecret,
    open, seal, secret_aad,
};
pub use error::CryptoError;
pub use key::{
    SECRET_KEY_BYTES, SECRET_KEY_FILE_RELATIVE, SecretDataKey, create_key_file, load_key_file,
};
pub use secret::SecretPlaintext;
