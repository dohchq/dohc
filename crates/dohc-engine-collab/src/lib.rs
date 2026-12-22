//! dohc engine collab: the durable Y.Doc layer.
//!
//! Owns the durable Y.Doc update cache, its snapshots, and their compaction.
//! Holds per-document leases and the base-once replicated lineage. Applies
//! `ydoc.update` replication idempotently with echo suppression. Settles a
//! Y.Doc into artifact content with provenance through the job pipeline.
//!
//! It enforces the yrs interop harness's four caveats (`crates/yrs-interop/README.md`)
//! plus the shared root schema; see [`ydoc`] for the per-constraint enforcement.
//!
//! # Two regimes (do not conflate)
//!
//! - **Local-only** ([`Regime::LocalOnly`]): the update/snapshot rows are a
//!   PRUNABLE fast-resume cache. The workspace file is the durable artifact; a
//!   closed session prunes the CRDT rows to nothing (keeping only the marker).
//! - **Replicated** ([`Regime::Replicated`]): the CRDT lineage is durable
//!   canonical. `ydoc.update` ops are journaled, the base is emitted exactly
//!   once (base-once), and the rows are NEVER pruned on close — peers bootstrap
//!   from that lineage.

#![forbid(unsafe_code)]

// The heap profiler the held-proof memory measurement reads, as the unit
// tests' global allocator.
#[cfg(all(test, feature = "held-proof-memory"))]
extern crate dohc_heap_profiler;

pub mod author_coverage;
pub mod canonical_json;
mod doc_cache;
pub mod durable;
pub mod error;
pub mod lease;
pub mod limits;
pub mod live_object_binding;
pub mod live_update_application;
pub mod markdown_write_obligations;
pub mod markdown_write_safety;
pub mod owner_base_source;
pub mod owner_outbox;
pub mod reader_resolver;
pub mod reader_snapshot;
pub mod replay_parity;
pub mod replication;
pub mod scene;
mod scene_lifecycle;
mod sound_note;
pub mod ydoc;

/// Apply `update` to `note`, a document of the caller's own that stands for
/// the note the update's row will be appended to, and refuse it if it takes
/// from the note what an update must leave it.
#[doc(hidden)]
pub fn apply_keeping_note_sound(note: &Ydoc, update: &[u8]) -> Result<(), CollabError> {
    sound_note::apply(note, update)
}

pub use doc_cache::{CacheStats, RemoteAppendProbe, WriterDocCache};
pub use durable::{
    add_missing_schema_version_in_tx, archive_active_lineage_in_tx, claim_base,
    claim_base_at_relay, claim_base_at_relay_in_tx, claim_base_in_tx, close_session,
    compact_after_commit, encode_origination_base_in_tx, ensure_marker, is_lineage_origin_in,
    lineage_origin_in, load_doc_in, load_persisted, local_close_is_covered,
    mark_base_coordinate_absent_in_tx, maybe_compact, pristine_seed_lineage_source,
    read_last_settled_sha, read_marker, read_marker_in, read_pristine_seed_lineage_source,
    record_base_coordinate_in_tx, record_local_update, record_update_in_tx,
    reinstall_lineage_in_tx, replace_lineage_with_successor, replace_lineage_with_successor_in_tx,
    replace_reviewed_lineage_with_successor_in_tx, rewrite_bare_marker_content_kind,
    set_aside_unclaimed_lineage_in_tx, validate_remote_update, AppendOutcome, BaseCoordinateRecord,
    BaseRelayCoordinate, ClaimOutcome, CloseOutcome, CloseProjection, CompactOutcome,
    FileExportLane, IncomingBase, LineageClaimStatus, LineageGuard, LineageOrigin, LocalAppend,
    LoggedBaseOrigin, LoggedUpdate, Marker, MarkerCreation, OriginationBase, PersistedDoc, Regime,
    SuccessorAuthor, SuccessorInstallOutcome, SuccessorReplacement, LOGGED_SUCCESSORS,
};
pub use error::CollabError;
pub use lease::{Lease, LeaseRegistry};
pub use live_object_binding::LiveObjectBinding;
pub use owner_outbox::{
    acknowledge as acknowledge_owner_outbox, append as append_owner_outbox,
    prepare_recovery_checkpoint as prepare_owner_outbox_recovery_checkpoint,
    quarantine as quarantine_owner_outbox, read_pending as read_pending_owner_outbox,
    read_pending_hosted_page as read_pending_hosted_owner_outbox_page,
    read_pending_page as read_pending_owner_outbox_page,
    record_refusal as record_owner_outbox_refusal, retry as retry_owner_outbox,
    HostedStoreIdentity, OwnerDeliveryReceipt, OwnerOutboxAcknowledgeResult,
    OwnerOutboxAppendInput, OwnerOutboxAppendResult, OwnerOutboxEntry, OwnerOutboxError,
    OwnerOutboxLimits, OwnerOutboxPageResult, OwnerOutboxPending, OwnerOutboxQuarantineInput,
    OwnerOutboxReadCursor, OwnerOutboxReadPage, OwnerOutboxReadPart, OwnerOutboxRefusal,
    OwnerOutboxRetryInput, OwnerOutboxState,
};
pub use replay_parity::{
    apply_replay_validated_batch, inspect_update, validate_replay_parity,
    validate_replay_parity_with_scratch, ReplayBatch, StructuralHold, UpdateInspection,
};
pub use replication::{
    apply_remote_update, apply_remote_update_in_transaction_with_projection,
    apply_remote_update_with_guard, RemoteApplyProjection, RemoteUpdate, ReplicationApplyOutcome,
    UpdateOrigin,
};
pub use scene::{
    encode_scene_asset_record, encode_scene_asset_records, fold_scene, import_portable_scene,
    scene_asset_directory, scene_asset_extension, scene_asset_ref, scene_asset_ref_is_owned,
    scene_data_url_len, FoldedScene, ImportedScene, ImportedSceneFile, SceneAsset,
    SceneImportError,
};
pub use scene_lifecycle::{
    freeze_scene_asset_delete_authority_in_tx, read_scene_asset_delete_authority,
    scene_asset_delete_moment_id, SceneAssetDeleteAuthority,
};
pub use ydoc::{
    fresh_successor_base, merge_updates, new_note_schema_version, reshaped_seed_client_id,
    seed_client_id, ContentKind, OffsetMode, Overweight, Projection, SuccessorBase,
    SuccessorIdentity, SuccessorIdentityInput, Ydoc, LINEAGE_EPOCH_META_KEY, ROOT_BODY,
    ROOT_FRONTMATTER, ROOT_META, ROOT_PLAINTEXT, ROOT_SCENE_APP_STATE, ROOT_SCENE_ASSETS,
    ROOT_SCENE_REVISIONS,
};

// The content-addressing primitive is shared with the storage layer so a
// projection/state-vector fingerprint here is byte-identical to a blob key
// there.
pub use dohc_engine_storage::hex_sha256;

/// The durable identity of one Y.Doc lineage: a version-scoped object. Versions
/// are independent content lines, so a lineage is keyed by all three
/// coordinates (mirrors the TS `ydoc_docs` primary key).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DocKey {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
}

impl DocKey {
    /// Construct and validate a key: every coordinate must be non-empty and
    /// within the shared identifier length bound.
    pub fn new(
        workspace_id: impl Into<String>,
        version_id: impl Into<String>,
        object_id: impl Into<String>,
    ) -> Result<Self, CollabError> {
        let key = DocKey {
            workspace_id: workspace_id.into(),
            version_id: version_id.into(),
            object_id: object_id.into(),
        };
        check_identifier(
            &key.workspace_id,
            "workspace_id must be non-empty and bounded",
        )?;
        check_identifier(&key.version_id, "version_id must be non-empty and bounded")?;
        check_identifier(&key.object_id, "object_id must be non-empty and bounded")?;
        Ok(key)
    }
}

fn check_identifier(value: &str, reason: &'static str) -> Result<(), CollabError> {
    if value.is_empty() || value.len() > dohc_engine_storage::MAX_IDENTIFIER_BYTES {
        return Err(CollabError::InvalidIdentifier {
            reason: reason.to_owned(),
        });
    }
    // Coordinates retain their ASCII-control restriction. NUL would collide
    // with the delimiters in settlement job ids and payload fingerprints.
    if value.bytes().any(|byte| byte.is_ascii_control()) {
        return Err(CollabError::InvalidIdentifier {
            reason: reason.to_owned(),
        });
    }
    Ok(())
}

pub fn validate_actor_origin_id(value: &str) -> Result<(), CollabError> {
    // Locally admitted authors appear in History and must contain no controls.
    if value.is_empty()
        || value.len() > dohc_engine_storage::MAX_IDENTIFIER_BYTES
        || value.chars().any(char::is_control)
    {
        return Err(CollabError::InvalidIdentifier {
            reason: "actor_origin_id must be non-empty, bounded, and contain no control characters"
                .to_owned(),
        });
    }
    Ok(())
}

#[cfg(test)]
mod identifier_tests {
    use super::DocKey;

    #[test]
    fn coordinates_preserve_c1_controls_but_refuse_ascii_controls() {
        for code in 0x80..=0x9f {
            let coordinate = format!("id{}", char::from_u32(code).unwrap());
            assert!(DocKey::new(&coordinate, "main", "object").is_ok());
            assert!(DocKey::new("workspace", &coordinate, "object").is_ok());
            assert!(DocKey::new("workspace", "main", &coordinate).is_ok());
        }
        for control in ['\0', '\n', '\u{007f}'] {
            let coordinate = format!("id{control}");
            assert!(DocKey::new(&coordinate, "main", "object").is_err());
            assert!(DocKey::new("workspace", &coordinate, "object").is_err());
            assert!(DocKey::new("workspace", "main", &coordinate).is_err());
        }
    }
}
