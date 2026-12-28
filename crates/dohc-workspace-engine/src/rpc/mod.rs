pub(super) mod author_admission;
pub(super) mod automations;
pub(super) mod capture;
pub(super) mod chats;
pub(super) mod collections;
pub(crate) mod configured_live_host;
pub(super) mod conflicts;
pub(super) mod dispatch;
pub(super) mod error;
pub(super) mod held_change;
pub(super) mod held_documents;
pub(super) mod history;
pub(super) mod kept_copies;
pub(super) mod large_files;
pub(crate) mod live_application;
pub(super) mod live_changes;
pub(super) mod live_session;
pub(super) mod markdown_recovery;
pub(crate) mod ordinary_live_host;
mod outside_change;
pub(crate) mod owner_delivery;
#[cfg(windows)]
mod private_drafts;
pub(super) mod reads;
pub(super) mod rebuild;
pub(crate) mod recovery_copies;
pub(super) mod relay;
pub(crate) mod replica;
pub(super) mod request;
pub(super) mod retained_copies;
pub(super) mod search;
pub(super) mod secrets;
mod share_view_rebuild;
pub(super) mod versioned;
pub(super) mod versions;
pub(super) mod work_references;
pub(super) mod workspace;
pub(super) mod ydoc;

mod owner_activation;

// The RPC tests in this crate share the integration tests' helpers. Load the
// file once: a second `#[path]` to it fails clippy's duplicate_mod.
#[cfg(test)]
#[path = "../../tests/common/mod.rs"]
mod test_common;
#[cfg(test)]
mod tests;

pub(super) mod files;
pub(super) mod links;

#[cfg(test)]
mod held_change_tests;
