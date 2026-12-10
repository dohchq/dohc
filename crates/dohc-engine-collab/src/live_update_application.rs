//! Durable application of relay-committed live updates.
//!
//! The caller owns authenticated delivery and one ApplicationOwner per engine
//! handle. Event parsing supplies no authority. The owner serializes held-handle
//! invalidation with each transaction; the transport must also suppress a reply
//! if its connection closes after this operation returns.
//! New committed applications compact at the existing default threshold after
//! the append transaction closes and its cache entry is evicted. A failed fold
//! leaves the committed application replayable. Exact replay does not compact.
//! The durable `available` column fences a registration; it does not prove that
//! its connection is alive. Owner drop invalidates held handles in memory.

use crate::limits::DEFAULT_COMPACTION_THRESHOLD;
use crate::live_object_binding::LiveObjectBinding;
use crate::{durable, CollabError, DocKey, Regime, WriterDocCache};
use dohc_engine_domain::AgentDeclaration;
use dohc_engine_storage::{
    get_binary_blob, hex_sha256, EngineStore, FaultInjector, NoFaults, StorageError, TxnOutcome,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::sync::{Arc, Mutex, PoisonError};

const SAFE: i64 = 9_007_199_254_740_991;

mod accepted_history;
mod publication;
pub(crate) use publication::{
    adoption_contains_predecessor_in, prove_native_in, read_native_accepted_cut_in,
    read_native_accepted_in, read_native_applied_cursor_in,
};
mod ack_read;
pub mod passive;
mod sync;
pub use ack_read::{read_application_ack, LiveApplicationAckIdentity};
pub use sync::{
    read_applied_sync, read_next_applied, AppliedPosition, AppliedSyncCut, AppliedSyncPolicy,
    NextAppliedUpdate,
};
mod activation;
pub use activation::{
    capture_imported_owner_activation, release_imported_owner_activation,
    resume_imported_owner_activation, ImportedOwnerActivation, ImportedOwnerSource,
};
mod adoption;
pub mod owner_activations;
pub use accepted_history::NativeAcceptedCheckpoint;
mod bootstrap;
pub use adoption::{adopt_owner_committed, OwnerAdoptionAck, OwnerAdoptionCut};
mod released_protection;
pub use released_protection::{
    inspect_held, lineage_protection, protection, store_identity, Charged, ContributionArtifact,
    ContributionLocator, HeldInspection, HeldProofAdmission, HeldProofError, HeldProofJob,
    HeldProofLimit, HeldProofRun, HeldProofStop, HeldProofWait, HeldProofs, IncomingCoordinate,
    LineageCoordinates, LineageProtection, PendingValidation, Preservation, PreservationFinding,
    PreservationReason, PreservationStatus, PreservedState, ProofReader, ProofStage, ProofStop,
    ProtectedTail, ProtectedTails, Protection, ProtectionKey, ReleasedLineageBinding,
    ReleasedTails, RetainedAuthors, RetainedContribution, RetainedCoverage, Stop, TailRelease,
    UnprovenCommitment, Validation, ValidationError, Work, HELD_PROOF_CLOSE_BOUND,
    HELD_PROOF_DEADLINE, MAX_PROOF_WAITERS,
};
#[cfg(any(test, feature = "test-support"))]
#[doc(hidden)]
pub use released_protection::{
    on_released_tail_reader, released_tail_commitments_on_this_thread, released_tail_scans,
};
mod budget;
pub(crate) mod restore_fence;
mod retirement;
pub use retirement::{
    begin_retirement, prepare_retirement, reconcile_activation, release_activation,
    CarriedDelivery, JournalEvidence, PreparationKey, PreparationPending, Reconciliation, Release,
    ReleasePending, RetainedPrefix, RetainedPrefixBody, RetirementKey, RetirementPreparations,
    RetirementScope, RetirementTarget,
};
mod settled_base;
pub use settled_base::{
    released_capture, ReleasedCapture, SettledBaseEvidence, RELEASED_CAPTURE_PROOF_BYTES,
};
mod settlement;
pub use adoption::renamed_from as paths_renamed_from_in;
pub use bootstrap::{
    bootstrap_committed, BootstrapResult, LiveApplicationBootstrap, LiveApplicationBootstrapAck,
};
pub use restore_fence::require_open as require_restore_open;
pub use restore_fence::{
    current_generation as restore_generation, require_generation as require_restore_generation,
};
pub use settlement::{
    moment_renames_from_in, with_retirement_settlement, with_settlement, LiveSettlementAudit,
    LiveSettlementPublicationState, LiveSettlementResult,
};

#[derive(Debug, thiserror::Error)]
pub enum ApplicationError {
    #[error("invalid live application input: {0}")]
    InvalidInput(&'static str),
    #[error("live application workspace does not match the engine handle")]
    WorkspaceMismatch,
    #[error("live application main version does not match durable workspace state")]
    MainVersionMismatch,
    #[error("live application evidence is corrupt")]
    Corrupt,
    #[error("live application delivery or cursor conflicts with retained evidence")]
    Conflict,
    /// A hosted replica holds the document, is backfilling it, parked it, or
    /// it left the scope. Unlike [`Conflict`](Self::Conflict), nothing
    /// diverged: it may be ready on a later pull.
    #[error("the hosted replica's document is not ready")]
    HostedDocumentUnready,
    /// The replica holds the document, current through its committed
    /// position, and no Y.Doc of it: nothing live editing could start from
    /// until a device opens it and its base arrives.
    #[error("the live document has no Y.Doc lineage")]
    LiveDocumentWithoutLineage,
    #[error("owner outbox configured budget is below the persisted adoption budget")]
    ConfiguredBudgetMismatch,
    #[error("live application exceeds its configured byte budget")]
    ConfiguredByteBudgetExceeded,
    #[error("live application commit acknowledgement was interrupted")]
    Interrupted,
    /// A read stopped because nobody waits for it any more.
    #[error("the read was cancelled")]
    Cancelled,
    #[error("this document's settlement moments must reach the relay before a restore fence")]
    PublicationPending,
    /// An accepted update still waits on a missing dependency, so the restore
    /// fence cannot yet keep the accepted state a refused seed's copy needs.
    #[error(
        "this document's accepted updates must receive their dependencies before a restore fence"
    )]
    AcceptedStateIncomplete,
    #[error(
        "this document's last settlement must reach its file before its interval can name another author"
    )]
    MaterializationPending,
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Collab(CollabError),
}

fn invalid(message: &'static str) -> ApplicationError {
    ApplicationError::InvalidInput(message)
}
fn read_sql(error: rusqlite::Error) -> ApplicationError {
    StorageError::corrupt_public(error).into()
}
fn write_sql(error: rusqlite::Error) -> ApplicationError {
    StorageError::persist_public(error).into()
}
fn integer(value: i64, min: i64, max: i64) -> Result<(), ApplicationError> {
    if (min..=max).contains(&value) {
        Ok(())
    } else {
        Err(invalid("integer outside shared bound"))
    }
}
fn identifier(value: &str, max: usize) -> Result<(), ApplicationError> {
    if value.is_empty() || value.len() > max || value.bytes().any(|b| b.is_ascii_control()) {
        Err(invalid(
            "identifier is empty, oversized, or contains control bytes",
        ))
    } else {
        Ok(())
    }
}
fn digest(value: &str) -> Result<(), ApplicationError> {
    if value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        Ok(())
    } else {
        Err(invalid("digest must be lowercase SHA-256"))
    }
}
fn wire_integer<'de, D: Deserializer<'de>>(decoder: D) -> Result<i64, D::Error> {
    let value = Value::deserialize(decoder)?;
    let n = value
        .as_f64()
        .ok_or_else(|| serde::de::Error::custom("expected number"))?;
    if n.is_finite() && n.fract() == 0.0 && n.abs() <= SAFE as f64 {
        Ok(n as i64)
    } else {
        Err(serde::de::Error::custom("expected safe integer"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveUpdateReceipt {
    pub delivery_id: String,
    pub update_digest: String,
    #[serde(deserialize_with = "wire_integer")]
    pub journal_cursor: i64,
    #[serde(deserialize_with = "wire_integer")]
    pub accepting_host_epoch: i64,
}
impl LiveUpdateReceipt {
    pub fn validate(&self) -> Result<(), ApplicationError> {
        identifier(&self.delivery_id, 512)?;
        digest(&self.update_digest)?;
        integer(self.journal_cursor, 1, SAFE)?;
        integer(self.accepting_host_epoch, 1, SAFE)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerDerivedLiveUpdateAuthority {
    Owner {
        principal_id: String,
    },
    /// The relay authenticated this personal agent; it holds no grant.
    Personal {
        principal_id: String,
    },
    Named {
        principal_id: String,
        grant_id: String,
        grant_generation: i64,
    },
    Link {
        principal_id: String,
        grant_id: String,
        grant_generation: i64,
    },
}
impl ServerDerivedLiveUpdateAuthority {
    fn fields(&self) -> (&'static str, &str, Option<&str>, Option<i64>) {
        match self {
            Self::Owner { principal_id } => ("owner", principal_id, None, None),
            Self::Personal { principal_id } => ("personal", principal_id, None, None),
            Self::Named {
                principal_id,
                grant_id,
                grant_generation,
            } => (
                "named",
                principal_id,
                Some(grant_id),
                Some(*grant_generation),
            ),
            Self::Link {
                principal_id,
                grant_id,
                grant_generation,
            } => (
                "link",
                principal_id,
                Some(grant_id),
                Some(*grant_generation),
            ),
        }
    }
    /// The person the owner shared with, or the Edit share link, this
    /// authority names; none for the owner or a personal agent.
    fn shared_author(&self) -> Option<dohc_engine_domain::SharedChangeAuthor> {
        match self {
            Self::Owner { .. } | Self::Personal { .. } => None,
            Self::Named {
                principal_id,
                grant_id,
                grant_generation,
            } => Some(dohc_engine_domain::SharedChangeAuthor::Named {
                user_id: principal_id.clone(),
                grant_id: grant_id.clone(),
                grant_generation: *grant_generation,
            }),
            Self::Link {
                principal_id,
                grant_id,
                grant_generation,
            } => Some(dohc_engine_domain::SharedChangeAuthor::Link {
                grant_id: grant_id.clone(),
                grant_generation: *grant_generation,
                principal_id: principal_id.clone(),
            }),
        }
    }
    fn validate(&self) -> Result<(), ApplicationError> {
        let (_, principal, grant, generation) = self.fields();
        identifier(principal, 512)?;
        if matches!(self, Self::Personal { .. })
            && !principal.starts_with(dohc_engine_domain::chats::PERSONAL_AGENT_ID_PREFIX)
        {
            return Err(invalid("personal authority must name a personal agent"));
        }
        if let Some(grant) = grant {
            identifier(grant, 512)?;
        }
        if let Some(generation) = generation {
            integer(generation, 1, SAFE)?;
        }
        Ok(())
    }
}
impl Serialize for ServerDerivedLiveUpdateAuthority {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let (kind, principal, grant, generation) = self.fields();
        serde_json::json!({"principalKind":kind,"principalId":principal,"grantId":grant,"grantGeneration":generation}).serialize(serializer)
    }
}
impl<'de> Deserialize<'de> for ServerDerivedLiveUpdateAuthority {
    fn deserialize<D: Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            principal_kind: String,
            principal_id: String,
            grant_id: Value,
            grant_generation: Value,
        }
        let raw = Raw::deserialize(decoder)?;
        let no_grant = raw.grant_id.is_null() && raw.grant_generation.is_null();
        let authority = if no_grant && raw.principal_kind == "owner" {
            Self::Owner {
                principal_id: raw.principal_id,
            }
        } else if no_grant && raw.principal_kind == "personal" {
            Self::Personal {
                principal_id: raw.principal_id,
            }
        } else {
            let grant_id = raw
                .grant_id
                .as_str()
                .ok_or_else(|| serde::de::Error::custom("grant ID required"))?
                .to_owned();
            let grant_generation =
                wire_integer(raw.grant_generation).map_err(serde::de::Error::custom)?;
            match raw.principal_kind.as_str() {
                "named" => Self::Named {
                    principal_id: raw.principal_id,
                    grant_id,
                    grant_generation,
                },
                "link" => Self::Link {
                    principal_id: raw.principal_id,
                    grant_id,
                    grant_generation,
                },
                _ => return Err(serde::de::Error::custom("invalid authority kind/null pair")),
            }
        };
        authority.validate().map_err(serde::de::Error::custom)?;
        Ok(authority)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RelayAcceptedLiveUpdate {
    pub receipt: LiveUpdateReceipt,
    pub binding: LiveObjectBinding,
    pub authority: ServerDerivedLiveUpdateAuthority,
    #[serde(deserialize_with = "wire_integer")]
    pub received_at_ms: i64,
}
impl RelayAcceptedLiveUpdate {
    /// Validates historical facts; it does not confer current live authority.
    pub fn validate(&self) -> Result<(), ApplicationError> {
        self.receipt.validate()?;
        self.binding.validate_canonical().map_err(invalid)?;
        self.authority.validate()?;
        integer(self.received_at_ms, 0, SAFE)
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveUpdateStructRange {
    #[serde(deserialize_with = "wire_integer")]
    pub client_id: i64,
    #[serde(deserialize_with = "wire_integer")]
    pub start_clock: i64,
    #[serde(deserialize_with = "wire_integer")]
    pub end_clock: i64,
}
impl LiveUpdateStructRange {
    /// Shared validation for retained arrays and bounded historical readers.
    pub fn validate_after(&self, previous: Option<&Self>) -> Result<(), ApplicationError> {
        self.validate()?;
        if previous.is_some_and(|prev| {
            self.client_id < prev.client_id
                || (self.client_id == prev.client_id && self.start_clock <= prev.end_clock)
        }) {
            return Err(invalid("noncanonical firstSeen"));
        }
        Ok(())
    }

    fn validate(&self) -> Result<(), ApplicationError> {
        integer(self.client_id, 0, SAFE)?;
        integer(self.start_clock, 0, 4_294_967_294)?;
        integer(self.end_clock, 1, 4_294_967_295)?;
        if self.start_clock >= self.end_clock {
            return Err(invalid("empty or reversed range"));
        }
        Ok(())
    }
}
pub fn nonnull_optional<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    decoder: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(decoder).map(Some)
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum LiveAuthorEntry {
    Unattributed {},
    Automation {
        automation_id: String,
        attribution: dohc_engine_domain::ChangeAttribution,
    },
    Human {
        human_id: String,
        human_name: String,
    },
    Link {
        public_principal_id: String,
        label: String,
    },
    Agent {
        agent_id: String,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "nonnull_optional"
        )]
        agent_name: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "nonnull_optional"
        )]
        on_behalf_of: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "nonnull_optional"
        )]
        depth: Option<u8>,
    },
}
impl From<AgentDeclaration> for LiveAuthorEntry {
    fn from(declaration: AgentDeclaration) -> Self {
        Self::Agent {
            agent_id: declaration.agent_id,
            agent_name: None,
            on_behalf_of: declaration.on_behalf_of,
            depth: Some(u8::try_from(declaration.depth).unwrap_or(u8::MAX)),
        }
    }
}
impl LiveAuthorEntry {
    pub fn validate(&self) -> Result<(), ApplicationError> {
        match self {
            Self::Unattributed {} => {}
            Self::Automation {
                automation_id,
                attribution,
            } => {
                identifier(automation_id, 512)?;
                if attribution.actor_kind != dohc_engine_domain::ChangeActorKind::Automation {
                    return Err(invalid("invalid automation actor"));
                }
                attribution.validate().map_err(invalid)?;
            }
            Self::Human {
                human_id,
                human_name,
            } => {
                identifier(human_id, 512)?;
                identifier(human_name, 512)?;
            }
            Self::Link {
                public_principal_id,
                label,
            } => {
                identifier(public_principal_id, 512)?;
                identifier(label, 512)?;
            }
            Self::Agent {
                agent_id,
                agent_name,
                on_behalf_of,
                depth,
            } => {
                identifier(agent_id, 512)?;
                if let Some(name) = agent_name {
                    identifier(name, 512)?;
                }
                if let Some(person) = on_behalf_of {
                    identifier(person, 512)?;
                }
                if depth.is_some_and(|depth| depth > 64) {
                    return Err(invalid("invalid agent depth"));
                }
            }
        }
        if serde_json::to_vec(self)
            .map_err(|_| invalid("author JSON"))?
            .len()
            > 4096
        {
            return Err(invalid("author entry exceeds byte bound"));
        }
        Ok(())
    }
    pub fn identity(&self) -> (&'static str, Option<&str>, &str) {
        match self {
            Self::Unattributed {} => ("unattributed", None, ""),
            Self::Automation {
                automation_id,
                attribution,
            } => (
                "automation",
                attribution.run.as_ref().map(|run| run.claim_id.as_str()),
                automation_id,
            ),
            Self::Human { human_id, .. } => ("human", None, human_id),
            Self::Link {
                public_principal_id,
                ..
            } => ("link", None, public_principal_id),
            Self::Agent {
                agent_id,
                on_behalf_of,
                ..
            } => ("agent", on_behalf_of.as_deref(), agent_id),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmittedLiveUpdateMetadata {
    pub accepted: RelayAcceptedLiveUpdate,
    pub first_seen: Vec<LiveUpdateStructRange>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nonnull_optional"
    )]
    pub canonical_version: Option<u8>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nonnull_optional"
    )]
    pub author_snapshot: Option<Vec<LiveAuthorEntry>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nonnull_optional"
    )]
    pub first_seen_deletes: Option<Vec<LiveUpdateStructRange>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nonnull_optional"
    )]
    pub checkpoint_coverage: Option<Vec<LiveCheckpointAuthorCoverage>>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveCheckpointAuthorCoverage {
    pub author: LiveAuthorEntry,
    pub struct_ranges: Vec<LiveUpdateStructRange>,
    pub deletion_ranges: Vec<LiveUpdateStructRange>,
}
pub fn validate_checkpoint_coverage(
    coverage: &[LiveCheckpointAuthorCoverage],
) -> Result<(), ApplicationError> {
    let mut identities = std::collections::BTreeSet::new();
    for entry in coverage {
        entry.author.validate()?;
        canonical_ranges(&entry.struct_ranges)?;
        canonical_ranges(&entry.deletion_ranges)?;
        if !identities.insert(entry.author.identity()) {
            return Err(invalid("duplicate checkpoint author"));
        }
    }
    let authors: Vec<&LiveAuthorEntry> = coverage.iter().map(|entry| &entry.author).collect();
    if identities.len() > 1024
        || serde_json::to_vec(&authors)
            .map_err(|_| invalid("checkpoint authors JSON"))?
            .len()
            > 128 * 1024
    {
        return Err(invalid("checkpoint authors exceed bound"));
    }
    Ok(())
}
impl AdmittedLiveUpdateMetadata {
    /// Whether this delivery adds or removes content. Only such a delivery
    /// credits authors, here and in the relay's author window
    /// (`live-author-credit-vectors.json`).
    fn adds_content(&self) -> bool {
        !self.first_seen.is_empty()
            || self
                .first_seen_deletes
                .as_ref()
                .is_some_and(|ranges| !ranges.is_empty())
    }
    fn field_history_link_author(&self) -> Option<dohc_engine_domain::CollectionLiveLinkAuthor> {
        if self.canonical_version != Some(2) {
            return None;
        }
        let ServerDerivedLiveUpdateAuthority::Link {
            grant_id,
            grant_generation,
            ..
        } = &self.accepted.authority
        else {
            return None;
        };
        let public_principal_id =
            self.author_snapshot
                .as_ref()?
                .iter()
                .find_map(|author| match author {
                    LiveAuthorEntry::Link {
                        public_principal_id,
                        ..
                    } => Some(public_principal_id),
                    _ => None,
                })?;
        Some(dohc_engine_domain::CollectionLiveLinkAuthor::Link {
            grant_id: grant_id.clone(),
            grant_generation: *grant_generation,
            public_principal_id: public_principal_id.clone(),
        })
    }

    fn field_history_actor(&self) -> Option<(String, dohc_engine_domain::ChangeAttribution)> {
        use dohc_engine_domain::{ChangeActorKind, ChangeAttribution};
        if self.canonical_version != Some(2) {
            return None;
        }
        if matches!(
            self.accepted.authority,
            ServerDerivedLiveUpdateAuthority::Link { .. }
        ) {
            let agent = self.admitted_declaration()?;
            let dohc_engine_domain::CollectionLiveLinkAuthor::Link {
                public_principal_id,
                ..
            } = self.field_history_link_author()?;
            return (agent.on_behalf_of.as_ref() == Some(&public_principal_id))
                .then(|| (agent.agent_id.clone(), agent.attribution()));
        }
        if let ServerDerivedLiveUpdateAuthority::Personal { principal_id } =
            &self.accepted.authority
        {
            // The relay authenticated the agent itself, so no person stands beside it.
            let agent = self.admitted_declaration()?;
            return (agent.agent_id == *principal_id && agent.on_behalf_of.is_some())
                .then(|| (agent.agent_id.clone(), agent.attribution()));
        }
        let authors = self.author_snapshot.as_ref()?;
        // A field a save of several people changed has no one actor.
        if !one_author(authors) {
            return None;
        }
        let (_, principal, _, _) = self.accepted.authority.fields();
        let person = authors.iter().find_map(|author| match author {
            LiveAuthorEntry::Human { human_id, .. } if human_id == principal => Some(human_id),
            _ => None,
        })?;
        let agent = self.admitted_declaration();
        if agent
            .as_ref()
            .is_some_and(|agent| agent.on_behalf_of.as_ref() != Some(person))
        {
            return None;
        }
        Some(match agent {
            Some(agent) => (agent.agent_id.clone(), agent.attribution()),
            None => (
                person.clone(),
                ChangeAttribution {
                    actor_kind: ChangeActorKind::Human,
                    on_behalf_of: Some(person.clone()),
                    depth: 0,
                    run: None,
                    agent_run_id: None,
                },
            ),
        })
    }

    pub fn admitted_declaration(&self) -> Option<AgentDeclaration> {
        let authors = self.author_snapshot.as_ref()?;
        // A save that names several people declares no one agent.
        if !one_author(authors) {
            return None;
        }
        authors.iter().find_map(|author| match author {
            LiveAuthorEntry::Agent {
                agent_id,
                on_behalf_of,
                depth,
                ..
            } => Some(AgentDeclaration {
                agent_id: agent_id.clone(),
                on_behalf_of: on_behalf_of.clone(),
                depth: u32::from(depth.unwrap_or(0)),
            }),
            _ => None,
        })
    }

    pub fn matches_draft_declaration(&self, declaration: Option<&AgentDeclaration>) -> bool {
        let ServerDerivedLiveUpdateAuthority::Owner { principal_id } = &self.accepted.authority
        else {
            return false;
        };
        self.admitted_declaration().as_ref().is_none_or(|admitted| {
            declaration.is_some_and(|draft| {
                // Depth and name are not part of the relay's agent identity.
                admitted.agent_id == draft.agent_id
                    && admitted.on_behalf_of.as_deref() == Some(principal_id.as_str())
            })
        })
    }

    pub fn matches_automation_declaration(
        &self,
        declaration: Option<&dohc_engine_domain::AutomationDeclaration>,
    ) -> bool {
        let admitted = self.author_snapshot.as_ref().and_then(|authors| {
            authors.iter().find_map(|author| match author {
                LiveAuthorEntry::Automation {
                    automation_id,
                    attribution,
                } => Some(dohc_engine_domain::AutomationDeclaration {
                    automation_id: automation_id.clone(),
                    attribution: attribution.clone(),
                }),
                _ => None,
            })
        });
        admitted.as_ref() == declaration
    }

    pub fn validate_extensions(&self) -> Result<(), ApplicationError> {
        match (
            self.canonical_version,
            &self.author_snapshot,
            &self.first_seen_deletes,
        ) {
            (None, None, None) if self.checkpoint_coverage.is_none() => Ok(()),
            (Some(2), Some(authors), Some(deletes)) => {
                for author in authors {
                    author.validate()?;
                }
                admissible_authors(&self.accepted.authority, authors)?;
                canonical_ranges(deletes)?;
                if let Some(coverage) = &self.checkpoint_coverage {
                    validate_checkpoint_coverage(coverage)?;
                }
                Ok(())
            }
            _ => Err(invalid("invalid admitted metadata version")),
        }
    }
}
/// Native state replay uses bounded records, not a cumulative proof-read budget.
#[derive(Debug, Clone, Copy)]
pub struct NativeHistoryReconstruction {
    pub working_reserve_bytes: usize,
}
impl NativeHistoryReconstruction {
    pub const MAX_RANGES: usize = (crate::limits::MAX_YDOC_UPDATE_BYTES - 2) / 5;
    pub const HEADER_BYTES: usize = dohc_engine_storage::limits::MAX_LIVE_ACCEPTED_HEADER_BYTES;
    pub const CHUNK_BYTES: usize = 256 * 1024;

    /// Conservative Rust buffer spans plus the existing engine working allowance.
    /// This is admission accounting, not an allocator or SQLite heap measurement.
    pub fn reservation_bytes(self) -> Option<usize> {
        crate::limits::MAX_YDOC_UPDATE_BYTES
            .checked_mul(4)?
            .checked_add(Self::HEADER_BYTES.checked_mul(6)?)?
            .checked_add(Self::CHUNK_BYTES.checked_mul(2)?)?
            .checked_add(self.working_reserve_bytes)
    }
}

#[derive(Clone)]
pub struct AdmittedNativeHistoryReconstruction {
    pub policy: NativeHistoryReconstruction,
    pub reservation: std::sync::Arc<dyn Send + Sync>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmittedLiveUpdate {
    pub metadata: AdmittedLiveUpdateMetadata,
    pub update_bytes: Vec<u8>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveUpdateHostApplicationAck {
    pub delivery_id: String,
    pub update_digest: String,
    #[serde(deserialize_with = "wire_integer")]
    pub journal_cursor: i64,
    #[serde(deserialize_with = "wire_integer")]
    pub accepting_host_epoch: i64,
    #[serde(rename = "localYDocSequence", deserialize_with = "wire_integer")]
    pub local_ydoc_sequence: i64,
    pub application_replayed: bool,
}
impl LiveUpdateHostApplicationAck {
    fn new(receipt: &LiveUpdateReceipt, seq: i64, replayed: bool) -> Self {
        Self {
            delivery_id: receipt.delivery_id.clone(),
            update_digest: receipt.update_digest.clone(),
            journal_cursor: receipt.journal_cursor,
            accepting_host_epoch: receipt.accepting_host_epoch,
            local_ydoc_sequence: seq,
            application_replayed: replayed,
        }
    }
}

/// Several authors share one admitted update only in a room's save, made under
/// the owner's authority, which names everyone whose edits it holds.
/// Automations commit outside the room, so it never names one.
pub(crate) fn admissible_authors(
    authority: &ServerDerivedLiveUpdateAuthority,
    authors: &[LiveAuthorEntry],
) -> Result<(), ApplicationError> {
    if one_author(authors) {
        return Ok(());
    }
    let mut identities = std::collections::BTreeSet::new();
    if !matches!(authority, ServerDerivedLiveUpdateAuthority::Owner { .. })
        || authors.len() > crate::author_coverage::MAX_INTERVAL_AUTHORS
        || authors.iter().any(|author| {
            matches!(
                author,
                LiveAuthorEntry::Automation { .. } | LiveAuthorEntry::Unattributed {}
            )
        })
        || !authors
            .iter()
            .all(|author| identities.insert(author.identity()))
        || serde_json::to_vec(authors)
            .map_err(|_| invalid("author snapshot JSON"))?
            .len()
            > crate::author_coverage::MAX_INTERVAL_AUTHOR_BYTES
    {
        return Err(invalid("noncanonical author snapshot"));
    }
    Ok(())
}

/// One author, or a person and the agent acting for them: every admitted
/// update but a room's save.
pub fn one_author(authors: &[LiveAuthorEntry]) -> bool {
    match authors {
        [] | [_] => true,
        [person, LiveAuthorEntry::Agent { .. }] => !matches!(
            person,
            LiveAuthorEntry::Agent { .. } | LiveAuthorEntry::Automation { .. }
        ),
        _ => false,
    }
}

fn canonical_ranges(ranges: &[LiveUpdateStructRange]) -> Result<(), ApplicationError> {
    let mut previous: Option<&LiveUpdateStructRange> = None;
    for range in ranges {
        range.validate_after(previous)?;
        previous = Some(range);
    }
    Ok(())
}
impl AdmittedLiveUpdate {
    pub fn from_committed_metadata(
        metadata: Value,
        update_bytes: Vec<u8>,
    ) -> Result<Self, ApplicationError> {
        let metadata = decode_metadata(metadata)?;
        let event = Self {
            metadata,
            update_bytes,
        };
        event.validate()?;
        Ok(event)
    }
    /// Validate immutable committed facts before any normalization.
    pub fn validate(&self) -> Result<(), ApplicationError> {
        let accepted = &self.metadata.accepted;
        accepted.validate()?;
        canonical_ranges(&self.metadata.first_seen)?;
        self.metadata.validate_extensions()?;
        if self.update_bytes.is_empty()
            || hex_sha256(&self.update_bytes) != accepted.receipt.update_digest
        {
            return Err(invalid("update byte/digest mismatch"));
        }
        Ok(())
    }
}

fn normalize_json_integers(value: &mut Value) {
    match value {
        Value::Number(number) => {
            if let Some(n) = number.as_f64() {
                if n.is_finite() && n.fract() == 0.0 && n.abs() <= SAFE as f64 {
                    *number = (n as i64).into();
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(normalize_json_integers),
        Value::Object(fields) => fields.values_mut().for_each(normalize_json_integers),
        _ => {}
    }
}
fn decode_metadata(mut input: Value) -> Result<AdmittedLiveUpdateMetadata, ApplicationError> {
    normalize_json_integers(&mut input);
    serde_json::from_value(input).map_err(|_| invalid("invalid admitted metadata shape"))
}
/// Shared parser normalization. This is not the committed-record integrity gate.
pub fn parse_admitted_metadata(
    input: Value,
) -> Result<AdmittedLiveUpdateMetadata, ApplicationError> {
    let mut metadata = decode_metadata(input)?;
    let a = &mut metadata.accepted;
    a.receipt.validate()?;
    a.authority.validate()?;
    integer(a.received_at_ms, 0, SAFE)?;
    a.binding = a.binding.clone().normalized().map_err(invalid)?;
    normalize_ranges(&mut metadata.first_seen)?;
    if let Some(deletes) = &mut metadata.first_seen_deletes {
        normalize_ranges(deletes)?;
    }
    if let Some(coverage) = &mut metadata.checkpoint_coverage {
        for entry in coverage {
            normalize_ranges(&mut entry.struct_ranges)?;
            normalize_ranges(&mut entry.deletion_ranges)?;
        }
    }
    metadata.validate_extensions()?;
    Ok(metadata)
}
fn normalize_ranges(ranges: &mut Vec<LiveUpdateStructRange>) -> Result<(), ApplicationError> {
    for range in ranges.iter() {
        range.validate()?;
    }
    ranges.sort_by_key(|range| (range.client_id, range.start_clock));
    let mut merged: Vec<LiveUpdateStructRange> = Vec::new();
    for range in ranges.drain(..) {
        if let Some(previous) = merged.last_mut() {
            if previous.client_id == range.client_id && range.start_clock <= previous.end_clock {
                previous.end_clock = previous.end_clock.max(range.end_clock);
                continue;
            }
        }
        merged.push(range);
    }
    *ranges = merged;
    Ok(())
}
pub fn parse_application_ack(
    input: Value,
) -> Result<LiveUpdateHostApplicationAck, ApplicationError> {
    let ack: LiveUpdateHostApplicationAck =
        serde_json::from_value(input).map_err(|_| invalid("invalid ACK shape"))?;
    LiveUpdateReceipt {
        delivery_id: ack.delivery_id.clone(),
        update_digest: ack.update_digest.clone(),
        journal_cursor: ack.journal_cursor,
        accepting_host_epoch: ack.accepting_host_epoch,
    }
    .validate()?;
    integer(ack.local_ydoc_sequence, 1, SAFE)?;
    Ok(ack)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplicationHostCoordinate {
    pub host_id: String,
    pub host_epoch: i64,
    pub instance_id: String,
    pub connection_id: String,
}
impl ApplicationHostCoordinate {
    pub fn validate(&self) -> Result<(), ApplicationError> {
        identifier(&self.host_id, 1024)?;
        integer(self.host_epoch, 1, SAFE)?;
        identifier(&self.instance_id, 1024)?;
        identifier(&self.connection_id, 1024)
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplicationPending {
    DependenciesUnresolved,
    BaselineUnavailable,
    ApplicabilityUnavailable,
    BindingMismatch,
    /// The current interval cannot name this delivery's declared agent within
    /// its author bounds, and nothing was written. A settlement of the current
    /// terminal that materializes releases the interval, after which the same
    /// delivery applies.
    SettlementRequired,
    /// An earlier delivery applies first: the released chain left an earlier
    /// Carried delivery unapplied, or the current native service activation's
    /// adoption seed has no receipt yet. Until it has one, only the seed's own
    /// delivery and the released chain's rows through F apply. While a
    /// released chain has no adopted successor, nothing applies.
    DeliveryPending,
    /// As [`DeliveryPending`](Self::DeliveryPending), but the seed's outbox is
    /// quarantined, so delivery never retries it. The activation stays held
    /// until recovery or retirement.
    SeedQuarantined,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplicationResult {
    /// The frame is applied, with the automation claims its field changes
    /// inserted; a replayed frame claims nothing.
    Applied(
        LiveUpdateHostApplicationAck,
        Vec<dohc_engine_domain::AutomationClaim>,
    ),
    Pending(ApplicationPending),
}

#[derive(Debug)]
struct Registration {
    workspace_id: String,
    namespace: String,
    coordinate: ApplicationHostCoordinate,
    binding: LiveObjectBinding,
    /// The activation its binding row names; a read-only view leaves it unset.
    activation_id: Option<String>,
    live: bool,
}

#[cfg(any(test, feature = "test-support"))]
pub fn initialize_adopted_history_for_test(
    tx: &Transaction<'_>,
    namespace: &str,
    binding: &LiveObjectBinding,
) -> Result<(), ApplicationError> {
    let baseline =
        get_binary_blob(tx, &binding.lineage_claim_id)?.ok_or(ApplicationError::Corrupt)?;
    let held = Registration {
        workspace_id: binding.workspace_id.clone(),
        namespace: namespace.into(),
        coordinate: ApplicationHostCoordinate {
            host_id: "test-host".into(),
            host_epoch: 1,
            instance_id: "test-instance".into(),
            connection_id: "test-connection".into(),
        },
        binding: binding.clone(),
        activation_id: None,
        live: true,
    };
    accepted_history::initialize(tx, &held, &crate::IncomingBase::new(&baseline))
}

/// The ranges a relay first sees in `update` after `prior`: the structs it
/// inserts past `prior`'s clocks, and the deletions `prior` does not already
/// hold. Tests give a delivery these, as the relay would; the shared cases in
/// `live-author-credit-vectors.json` hold this and the relay to one answer.
#[cfg(any(test, feature = "test-support"))]
pub fn first_seen_for_test(
    prior: &crate::Ydoc,
    update: &[u8],
) -> (Vec<LiveUpdateStructRange>, Vec<LiveUpdateStructRange>) {
    use yrs::updates::decoder::Decode;
    let update = yrs::Update::decode_v1(update).expect("a v1 update");
    let known = prior.state_vector();
    let range = |client: &yrs::ClientID, start: u32, end: u32| LiveUpdateStructRange {
        client_id: client.get() as i64,
        start_clock: i64::from(start),
        end_clock: i64::from(end),
    };
    let mut structs = Vec::new();
    for (client, ranges) in update.insertions(true).iter() {
        for inserted in ranges.iter() {
            let start = inserted.start.max(known.get(client));
            if inserted.end > start {
                structs.push(range(client, start, inserted.end));
            }
        }
    }
    let held = prior.delete_set();
    let mut deletes = Vec::new();
    for (client, ranges) in update.delete_set().iter() {
        let mut already: Vec<_> = held
            .get(client)
            .map(|ranges| ranges.iter().map(|r| (r.0.start, r.0.end)).collect())
            .unwrap_or_default();
        already.sort_unstable();
        for deleted in ranges.iter() {
            let mut start = deleted.start;
            for &(held_start, held_end) in &already {
                if held_end <= start || held_start >= deleted.end {
                    continue;
                }
                if held_start > start {
                    deletes.push(range(client, start, held_start));
                }
                start = start.max(held_end);
            }
            if deleted.end > start {
                deletes.push(range(client, start, deleted.end));
            }
        }
    }
    normalize_ranges(&mut structs).expect("valid ranges");
    normalize_ranges(&mut deletes).expect("valid ranges");
    (structs, deletes)
}
/// One trusted delivery owner for an engine workspace. Never deserialize this
/// from an event. The production caller authenticates registration and namespace.
pub struct ApplicationOwner {
    workspace_id: String,
    current: Vec<Arc<Mutex<Registration>>>,
    retired: RetiredActivations,
}

/// The activations a retirement tore down under one owner. None registers
/// again under it, and output tagged with one is no longer current.
#[derive(Clone, Default)]
pub struct RetiredActivations(Arc<Mutex<std::collections::HashSet<String>>>);

impl RetiredActivations {
    pub fn contains(&self, activation_id: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains(activation_id)
    }
    /// Run `action` unless `activation_id` is retired, holding the set
    /// throughout, so a retirement lands wholly before the check or after
    /// the action. Returns false, running nothing, for a retired one.
    pub fn unless_retired(&self, activation_id: &str, action: impl FnOnce() -> bool) -> bool {
        let retired = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        !retired.contains(activation_id) && action()
    }
    /// Whether an [`unless_retired`](Self::unless_retired) action holds the set now.
    #[cfg(feature = "test-support")]
    pub fn fenced(&self) -> bool {
        matches!(self.0.try_lock(), Err(std::sync::TryLockError::WouldBlock))
    }
}
/// A captured lifetime. Replacement invalidates every clone of the old handle.
#[derive(Clone)]
pub struct ApplicationHandle {
    registration: Arc<Mutex<Registration>>,
    /// Its owner's retired activations; none of them adopts through it.
    retired: RetiredActivations,
}

impl ApplicationHandle {
    /// The activation this registration serves: the one it resolved when it
    /// registered, or the one its adoption made.
    pub fn activation_id(&self) -> Option<String> {
        self.registration
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .activation_id
            .clone()
    }
}

impl ApplicationOwner {
    pub fn new(workspace_id: String) -> Result<Self, ApplicationError> {
        Self::with_retired(workspace_id, RetiredActivations::default())
    }
    /// An owner that shares `retired` with the owners it replaces, so a
    /// retirement outlasts a host reconnect.
    pub fn with_retired(
        workspace_id: String,
        retired: RetiredActivations,
    ) -> Result<Self, ApplicationError> {
        identifier(&workspace_id, 512)?;
        Ok(Self {
            workspace_id,
            current: Vec::new(),
            retired,
        })
    }
    /// The activations this owner retired, shared with its transport's output guards.
    pub fn retired_activations(&self) -> RetiredActivations {
        self.retired.clone()
    }
    pub fn register(
        &mut self,
        store: &mut EngineStore,
        namespace: String,
        coordinate: ApplicationHostCoordinate,
        binding: LiveObjectBinding,
    ) -> Result<ApplicationHandle, ApplicationError> {
        self.register_with(store, namespace, coordinate, binding, None)
    }
    /// Register a session host for one activation. The binding row names it,
    /// and a mismatch refuses before any existing registration is retired.
    pub fn register_activation(
        &mut self,
        store: &mut EngineStore,
        namespace: String,
        coordinate: ApplicationHostCoordinate,
        binding: LiveObjectBinding,
        activation_id: String,
    ) -> Result<ApplicationHandle, ApplicationError> {
        self.register_with(store, namespace, coordinate, binding, Some(activation_id))
    }
    fn register_with(
        &mut self,
        store: &mut EngineStore,
        namespace: String,
        coordinate: ApplicationHostCoordinate,
        binding: LiveObjectBinding,
        activation_id: Option<String>,
    ) -> Result<ApplicationHandle, ApplicationError> {
        if namespace.is_empty() {
            return Err(invalid("relay namespace is empty"));
        }
        coordinate.validate()?;
        validate_application_binding(store, &self.workspace_id, &binding)?;
        let key = DocKey::new(
            &binding.workspace_id,
            &binding.main_version_id,
            &binding.object_id,
        )?;
        let requested = activation_id;
        let activation_id = store.read_with(|conn| {
            restore_fence::require_open(conn, &key)?;
            owner_activations::registration_activation(
                conn,
                &namespace,
                &binding,
                requested.as_deref(),
            )
        })?;
        if activation_id
            .as_deref()
            .is_some_and(|id| self.retired.contains(id))
        {
            return Err(ApplicationError::Conflict);
        }
        let connection_changed = self.current.iter().any(|entry| {
            entry.lock().map_or(true, |r| {
                r.namespace != namespace || r.coordinate != coordinate
            })
        });
        if connection_changed {
            self.invalidate(store)?;
        }
        let mut replaced = None;
        for (index, current) in self.current.iter().enumerate() {
            let held = current.lock().map_err(|_| ApplicationError::Interrupted)?;
            if held.binding.object_id == binding.object_id {
                replaced = Some(index);
                break;
            }
        }
        if let Some(index) = replaced {
            invalidate_registration(store, &self.current[index])?;
            self.current.remove(index);
        }
        let registration = Registration {
            workspace_id: self.workspace_id.clone(),
            namespace,
            coordinate,
            binding,
            activation_id,
            live: true,
        };
        let outcome = store.write_with(&NoFaults, |tx| {
            require_workspace(tx, &registration)?;
            require_hosted_ready(tx, &key)?;
            restore_fence::require_open(tx, &key)?;
            if owner_activations::registration_activation(
                tx,
                &registration.namespace,
                &registration.binding,
                requested.as_deref(),
            )? != registration.activation_id
            {
                return Err(ApplicationError::Conflict);
            }
            keep_left_recovery_checkpoints(tx, &registration)?;
            install_binding(tx, &registration)
        })?;
        if !matches!(outcome, TxnOutcome::Committed(())) {
            return Err(ApplicationError::Interrupted);
        }
        let registration = Arc::new(Mutex::new(registration));
        self.current.push(registration.clone());
        Ok(ApplicationHandle {
            registration,
            retired: self.retired.clone(),
        })
    }
    /// Retire every registration, on a reconnect or a close. A hosted replica
    /// retires them in memory only, as [`release`](Self::release) does: a
    /// document held meanwhile cannot register again, and its binding must
    /// stay available for the accepted work it journaled to push.
    pub fn invalidate(&mut self, store: &mut EngineStore) -> Result<(), ApplicationError> {
        for current in &self.current {
            current
                .lock()
                .map_err(|_| ApplicationError::Interrupted)?
                .live = false;
        }
        let hosted: bool = store.read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM hosted_replicas WHERE workspace_id=?1)",
                [&self.workspace_id],
                |row| row.get(0),
            )
            .map_err(read_sql)
        })?;
        if !hosted {
            for current in &self.current {
                invalidate_registration(store, current)?;
            }
        }
        self.current.clear();
        Ok(())
    }
    /// Refuse an unload naming `activation_id` while a registration of the
    /// document serves another activation, or any while one serves an
    /// activation and the unload names none.
    pub fn require_unload_activation(
        &self,
        object_id: &str,
        activation_id: Option<&str>,
    ) -> Result<(), ApplicationError> {
        for current in &self.current {
            let held = current.lock().map_err(|_| ApplicationError::Interrupted)?;
            if held.binding.object_id == object_id
                && held
                    .activation_id
                    .as_deref()
                    .is_some_and(|tagged| Some(tagged) != activation_id)
            {
                return Err(ApplicationError::Conflict);
            }
        }
        Ok(())
    }
    /// Release one document's registration, once
    /// [`require_unload_activation`](Self::require_unload_activation) allowed
    /// it. Its durable application state stays.
    pub fn unregister(
        &mut self,
        store: &mut EngineStore,
        object_id: &str,
        activation_id: Option<&str>,
    ) -> Result<(), ApplicationError> {
        self.require_unload_activation(object_id, activation_id)?;
        let mut found = None;
        for (index, current) in self.current.iter().enumerate() {
            let held = current.lock().map_err(|_| ApplicationError::Interrupted)?;
            if held.binding.object_id == object_id {
                found = Some(index);
                break;
            }
        }
        if let Some(index) = found {
            invalidate_registration(store, &self.current[index])?;
            self.current.remove(index);
        }
        Ok(())
    }
    /// Phase A of a retirement: no registration serves `activation_id` under
    /// this owner again. Only this host's registrations tagged with it retire,
    /// in memory; their binding rows stay. The document's cache entry goes
    /// without a close, settlement, or materialization.
    pub fn retire_activation(
        &mut self,
        cache: &mut WriterDocCache,
        namespace: &str,
        coordinate: &ApplicationHostCoordinate,
        key: &DocKey,
        activation_id: &str,
    ) {
        self.retired
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(activation_id.to_owned());
        self.current.retain(|current| {
            let mut held = current.lock().unwrap_or_else(PoisonError::into_inner);
            let retired = held.namespace == namespace
                && held.coordinate == *coordinate
                && held.activation_id.as_deref() == Some(activation_id);
            if retired {
                held.live = false;
            }
            !retired
        });
        cache.remove(key);
        cache.unpin(key);
    }
    /// Retire one document's registration in memory only. Its handles stop
    /// applying and settling, and its binding row stays available, so the
    /// accepted work it journaled still proves and pushes.
    pub fn release(&mut self, object_id: &str) {
        self.current.retain(|current| {
            let mut held = current.lock().unwrap_or_else(PoisonError::into_inner);
            let released = held.binding.object_id == object_id;
            if released {
                held.live = false;
            }
            !released
        });
    }
}

/// Work a host must finish before it unloads a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnloadPending {
    /// Owner updates or deferred replicated updates have not been delivered.
    Delivery,
    /// Applied updates on the current lineage are past its last settlement,
    /// or the Markdown artifact does not hold the document's head.
    Settlement,
    /// A settlement committed but its Markdown artifact is not written yet.
    Materialization,
}

/// A queue of the lineage frozen at its owner's adoption seed: quarantined,
/// with no Try again granted, and the seed never applied. Settlement refuses
/// to pass the seed, so nothing applied on that lineage since the adoption
/// can settle. That work stays in the store, unsettled and unpublished.
/// `a` names the lineage and `$generation` the current binding's restore
/// generation: an earlier generation's seed never holds a successor's work.
macro_rules! frozen_at_refused_seed {
    ($generation:literal) => {
        concat!("EXISTS(SELECT 1 FROM owner_ydoc_outboxes q JOIN owner_ydoc_outbox_entries e ON e.outbox_id=q.outbox_id
            WHERE q.workspace_id=a.workspace_id AND q.main_version_id=a.main_version_id
                AND q.object_id=a.object_id AND q.lineage_claim_id=a.lineage_claim_id
                AND q.restore_fence_generation=", $generation, "
                AND q.state='quarantined' AND q.retry_delivery_id IS NULL
                AND e.pending=1 AND json_extract(e.native_source_json,'$.origin.kind')='adoptionSeed'
                AND NOT EXISTS(SELECT 1 FROM live_device_update_applications s WHERE s.delivery_id=e.delivery_id))")
    };
}

/// `?3` counts deferred updates. A refused queue waits for its owner, not for
/// delivery, unless the owner's Try again granted its head an attempt.
const UNLOAD_PENDING: &str = "SELECT
    (?3 AND EXISTS(SELECT 1 FROM ydoc_deferred_updates WHERE workspace_id=?1 AND object_id=?2))
        OR EXISTS(SELECT 1 FROM owner_ydoc_outboxes
            WHERE workspace_id=?1 AND object_id=?2 AND pending_bytes>0
                AND (state<>'quarantined' OR retry_delivery_id IS NOT NULL))";

/// Whether the lineage `(?1..?5)` applied an update, through cursor `?6` when
/// given, past both its last settlement and its owner boundary: the cut of
/// its current activation, or else the furthest cut any of its activations
/// adopted. Updates through an adoption's cut settled before it.
const SETTLEMENT_PENDING: &str = "SELECT EXISTS(SELECT 1 FROM live_device_update_applications a
    WHERE a.relay_database_namespace=?1 AND a.workspace_id=?2 AND a.main_version_id=?3
      AND a.object_id=?4 AND a.lineage_claim_id=?5 AND (?6 IS NULL OR a.journal_cursor<=?6)
      AND a.journal_cursor>max(
        COALESCE((SELECT max(s.terminal_cursor) FROM live_device_settlements s
            WHERE s.relay_database_namespace=?1 AND s.workspace_id=?2 AND s.main_version_id=?3
              AND s.object_id=?4 AND s.lineage_claim_id=?5),0),
        COALESCE((SELECT o.terminal_cursor FROM live_owner_activations o WHERE o.released_at_ms IS NULL
              AND o.relay_database_namespace=?1 AND o.workspace_id=?2 AND o.main_version_id=?3
              AND o.object_id=?4 AND o.lineage_claim_id=?5),
            (SELECT max(o.terminal_cursor) FROM live_owner_activations o
              WHERE o.relay_database_namespace=?1 AND o.workspace_id=?2 AND o.main_version_id=?3
                AND o.object_id=?4 AND o.lineage_claim_id=?5),0)))";

/// The one settlement-pending predicate: reconciliation, unload and parking
/// all ask it of one lineage. A lineage frozen at a refused adoption seed
/// still reports its unsettled work here; only unload and parking stop
/// waiting for it.
pub(crate) fn settlement_pending(
    conn: &Connection,
    namespace: &str,
    key: &DocKey,
    lineage_claim_id: &str,
    through: Option<i64>,
) -> Result<bool, ApplicationError> {
    conn.query_row(
        SETTLEMENT_PENDING,
        params![
            namespace,
            key.workspace_id,
            key.version_id,
            key.object_id,
            lineage_claim_id,
            through
        ],
        |row| row.get(0),
    )
    .map_err(read_sql)
}

/// Whether the lineage `(?1..?4)` at restore generation `?5` is frozen at a
/// refused adoption seed. Nothing applied on it since can settle, so unload
/// and parking need not wait for its settlement.
fn lineage_frozen_at_refused_seed(
    conn: &Connection,
    key: &DocKey,
    lineage_claim_id: &str,
    restore_fence_generation: i64,
) -> Result<bool, ApplicationError> {
    conn.query_row(
        concat!(
            "SELECT EXISTS(SELECT 1 FROM (SELECT ?1 AS workspace_id,?2 AS main_version_id,?3 AS object_id,?4 AS lineage_claim_id) a WHERE ",
            frozen_at_refused_seed!("?5"),
            ")"
        ),
        params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            lineage_claim_id,
            restore_fence_generation
        ],
        |row| row.get(0),
    )
    .map_err(read_sql)
}

/// Whether the document's current lineage, at its current binding's restore
/// generation, is frozen at a refused adoption seed. Its head then holds work
/// no settlement can write, so the artifact need not hold it before the
/// document unloads or parks.
pub fn frozen_at_refused_seed(conn: &Connection, key: &DocKey) -> Result<bool, ApplicationError> {
    conn.query_row(
        concat!(
            "SELECT EXISTS(SELECT 1 FROM (SELECT d.workspace_id,d.version_id AS main_version_id,d.object_id,d.lineage_claim_id,b.restore_fence_generation
                FROM ydoc_docs d JOIN live_device_application_bindings b ON b.workspace_id=d.workspace_id
                    AND b.main_version_id=d.version_id AND b.object_id=d.object_id AND b.lineage_claim_id=d.lineage_claim_id
                WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3) a WHERE ",
            frozen_at_refused_seed!("a.restore_fence_generation"),
            ")"
        ),
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    )
    .map_err(read_sql)
}

/// Name the first incomplete delivery or settlement record for one
/// document. The caller still proves the artifact holds the head.
pub fn unload_pending(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
) -> Result<Option<UnloadPending>, ApplicationError> {
    pending(conn, workspace_id, object_id, true)
}

/// [`unload_pending`] for parking a hosted document that left the scope.
/// Only work the host accepted counts. A deferred update is a pulled row
/// waiting for rows the feed no longer serves; parking keeps it, and the
/// document's return applies it.
pub fn park_pending(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
) -> Result<Option<UnloadPending>, ApplicationError> {
    pending(conn, workspace_id, object_id, false)
}

fn pending(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
    deferred: bool,
) -> Result<Option<UnloadPending>, ApplicationError> {
    let delivery: bool = conn
        .query_row(
            UNLOAD_PENDING,
            params![workspace_id, object_id, deferred],
            |row| row.get(0),
        )
        .map_err(read_sql)?;
    if delivery {
        return Ok(Some(UnloadPending::Delivery));
    }
    // Only each binding's current lineage: a restore replaces the lineage,
    // and the replaced one never settles again. A lineage frozen at a refused
    // adoption seed waits for nothing to settle.
    let mut bindings = conn
        .prepare(
            "SELECT relay_database_namespace,main_version_id,lineage_claim_id,restore_fence_generation
             FROM live_device_application_bindings WHERE workspace_id=?1 AND object_id=?2",
        )
        .map_err(read_sql)?;
    let rows = bindings
        .query_map(params![workspace_id, object_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(read_sql)?;
    for row in rows {
        let (namespace, version, lineage, generation) = row.map_err(read_sql)?;
        let key = DocKey::new(workspace_id, version, object_id)?;
        if settlement_pending(conn, &namespace, &key, &lineage, None)?
            && !lineage_frozen_at_refused_seed(conn, &key, &lineage, generation)?
        {
            return Ok(Some(UnloadPending::Settlement));
        }
    }
    Ok(None)
}

fn invalidate_registration(
    store: &mut EngineStore,
    current: &Arc<Mutex<Registration>>,
) -> Result<(), ApplicationError> {
    let mut held = current.lock().map_err(|_| ApplicationError::Interrupted)?;
    held.live = false;
    let c = &held.coordinate;
    let b = &held.binding;
    let outcome = store.write_with(&NoFaults, |tx| {
            tx.execute("UPDATE live_device_application_bindings SET available=0 WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND host_id=?5 AND host_epoch=?6 AND instance_id=?7 AND connection_id=?8 AND activation_id IS ?9",
                params![held.namespace, held.workspace_id, b.main_version_id, b.object_id, c.host_id, c.host_epoch, c.instance_id, c.connection_id, held.activation_id]).map_err(write_sql)?;
            Ok::<_, ApplicationError>(())
        })?;
    if matches!(outcome, TxnOutcome::Committed(())) {
        Ok(())
    } else {
        Err(ApplicationError::Interrupted)
    }
}
impl Drop for ApplicationOwner {
    fn drop(&mut self) {
        for current in &self.current {
            if let Ok(mut registration) = current.lock() {
                registration.live = false;
            }
        }
    }
}

fn require_workspace(tx: &Connection, registration: &Registration) -> Result<(), ApplicationError> {
    require_binding_workspace(tx, &registration.workspace_id, &registration.binding)
}

/// A hosted replica refuses a document its current scope holds but not ready,
/// and a parked one. One that left the scope and has not parked registers,
/// so its accepted work can settle and drain.
fn require_hosted_ready(tx: &Connection, key: &DocKey) -> Result<(), ApplicationError> {
    let unready: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hosted_documents d JOIN hosted_replicas h
                ON h.workspace_id=d.workspace_id
             WHERE d.workspace_id=?1 AND d.object_id=?2 AND (d.state='parked'
                OR (d.scope_generation=h.scope_generation AND d.state<>'ready')))",
            params![key.workspace_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(read_sql)?;
    if unready {
        return Err(ApplicationError::HostedDocumentUnready);
    }
    Ok(())
}

/// Refuse invalid caller bindings before retiring an existing registration.
pub fn validate_application_binding(
    store: &EngineStore,
    workspace_id: &str,
    binding: &LiveObjectBinding,
) -> Result<(), ApplicationError> {
    binding.validate_canonical().map_err(invalid)?;
    store.read_with(|conn| require_binding_workspace(conn, workspace_id, binding))
}

/// Refuse an activation this binding's registration cannot serve, or one
/// `retired` holds, before retiring an existing registration. Without a
/// name, the registration would serve the current activation.
pub fn validate_registration_activation(
    store: &EngineStore,
    namespace: &str,
    binding: &LiveObjectBinding,
    activation_id: Option<&str>,
    retired: &RetiredActivations,
) -> Result<(), ApplicationError> {
    let serves = store.read_with(|conn| {
        owner_activations::registration_activation(conn, namespace, binding, activation_id)
    })?;
    if serves.is_some_and(|id| retired.contains(&id)) {
        return Err(ApplicationError::Conflict);
    }
    Ok(())
}

fn require_binding_workspace(
    tx: &Connection,
    workspace_id: &str,
    binding: &LiveObjectBinding,
) -> Result<(), ApplicationError> {
    if workspace_id != binding.workspace_id {
        return Err(ApplicationError::WorkspaceMismatch);
    }
    let main: Option<String> = tx
        .query_row(
            "SELECT main_version_id FROM versioned_workspaces WHERE workspace_id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(read_sql)?;
    if main.as_deref() != Some(binding.main_version_id.as_str()) {
        return Err(ApplicationError::MainVersionMismatch);
    }
    Ok(())
}
/// Before `r` moves its document's binding to another lineage or restore
/// generation without a restore fence, keeps the final accepted state of the
/// one it leaves for that one's refused seeds, as the fence does. A state it
/// cannot keep, as one still waiting on a missing dependency, leaves those
/// copies refused instead of this registration, which that dependency may need.
/// A storage failure refuses the registration, so the binding stays put.
fn keep_left_recovery_checkpoints(
    tx: &Transaction<'_>,
    r: &Registration,
) -> Result<(), ApplicationError> {
    let Some((left, _, _)) = read_binding(tx, r)? else {
        return Ok(());
    };
    if left.lineage_claim_id == r.binding.lineage_claim_id
        && left.restore_fence_generation == r.binding.restore_fence_generation
    {
        return Ok(());
    }
    match crate::owner_outbox::keep_recovery_checkpoints_in_tx(tx, &left) {
        Err(crate::OwnerOutboxError::Storage(error)) => Err(ApplicationError::Storage(error)),
        _ => Ok(()),
    }
}

fn install_binding(tx: &Transaction<'_>, r: &Registration) -> Result<(), ApplicationError> {
    let b = &r.binding;
    let c = &r.coordinate;
    tx.execute("INSERT INTO live_device_application_bindings (relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,host_id,host_epoch,instance_id,connection_id,available,activation_id) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,1,?13) ON CONFLICT(relay_database_namespace,workspace_id,main_version_id,object_id) DO UPDATE SET lineage_claim_id=excluded.lineage_claim_id,current_path=excluded.current_path,selector_paths_json=excluded.selector_paths_json,restore_fence_generation=excluded.restore_fence_generation,host_id=excluded.host_id,host_epoch=excluded.host_epoch,instance_id=excluded.instance_id,connection_id=excluded.connection_id,available=1,activation_id=excluded.activation_id",
        params![r.namespace,r.workspace_id,b.main_version_id,b.object_id,b.lineage_claim_id,b.current_path,serde_json::to_string(&b.selector_paths).map_err(|_| invalid("selector JSON"))?,b.restore_fence_generation,c.host_id,c.host_epoch,c.instance_id,c.connection_id,r.activation_id]).map_err(write_sql)?;
    Ok(())
}

fn read_binding(
    conn: &Connection,
    r: &Registration,
) -> Result<Option<(LiveObjectBinding, ApplicationHostCoordinate, bool)>, ApplicationError> {
    let b = &r.binding;
    conn.query_row("SELECT lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,host_id,host_epoch,instance_id,connection_id,available FROM live_device_application_bindings WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4",
        params![r.namespace,r.workspace_id,b.main_version_id,b.object_id], |row| {
            let selectors: String = row.get(2)?;
            let binding = LiveObjectBinding { workspace_id:r.workspace_id.clone(),main_version_id:b.main_version_id.clone(),object_id:b.object_id.clone(),lineage_claim_id:row.get(0)?,current_path:row.get(1)?,selector_paths:serde_json::from_str(&selectors).map_err(|e| rusqlite::Error::FromSqlConversionFailure(2,rusqlite::types::Type::Text,Box::new(e)))?,restore_fence_generation:row.get(3)? };
            let coordinate = ApplicationHostCoordinate { host_id:row.get(4)?,host_epoch:row.get(5)?,instance_id:row.get(6)?,connection_id:row.get(7)? };
            let available: i64 = row.get(8)?;
            Ok((binding,coordinate,available))
        }).optional().map_err(read_sql)?.map(|(binding,coordinate,available)| {
            binding.validate_canonical().map_err(|_| ApplicationError::Corrupt)?;
            coordinate.validate().map_err(|_| ApplicationError::Corrupt)?;
            if !matches!(available,0|1) { return Err(ApplicationError::Corrupt); }
            Ok((binding,coordinate,available==1))
        }).transpose()
}

#[derive(Debug, thiserror::Error)]
enum TransactionError {
    #[error("pending dependencies require rollback")]
    DependenciesUnresolved,
    #[error(transparent)]
    Application(#[from] ApplicationError),
}
impl From<StorageError> for TransactionError {
    fn from(error: StorageError) -> Self {
        Self::Application(error.into())
    }
}
impl From<CollabError> for TransactionError {
    fn from(error: CollabError) -> Self {
        Self::Application(error.into())
    }
}

/// Apply one owned committed event and publish its retained facts atomically.
/// Pending dependencies roll back this attempt, including a fresh append.
/// A post-commit fold error is safely redeliverable at the original sequence.
pub fn apply_committed(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    handle: &ApplicationHandle,
    event: AdmittedLiveUpdate,
    faults: &dyn FaultInjector,
    working_reserve_bytes: usize,
    follow_up: impl FnOnce(
        &Transaction<'_>,
        &str,
        &LiveObjectBinding,
        i64,
    ) -> Result<(), ApplicationError>,
) -> Result<ApplicationResult, ApplicationError> {
    apply_committed_with_settlement_limit(
        store,
        cache,
        handle,
        event,
        faults,
        working_reserve_bytes,
        None,
        follow_up,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn apply_committed_with_settlement_limit(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    handle: &ApplicationHandle,
    event: AdmittedLiveUpdate,
    faults: &dyn FaultInjector,
    working_reserve_bytes: usize,
    max_applications: Option<usize>,
    follow_up: impl FnOnce(
        &Transaction<'_>,
        &str,
        &LiveObjectBinding,
        i64,
    ) -> Result<(), ApplicationError>,
) -> Result<ApplicationResult, ApplicationError> {
    event.validate()?;
    let held = handle
        .registration
        .lock()
        .map_err(|_| ApplicationError::Interrupted)?;
    let b = &event.metadata.accepted.binding;
    if b.workspace_id != held.workspace_id {
        return Err(ApplicationError::WorkspaceMismatch);
    }
    if !held.live {
        return Ok(ApplicationResult::Pending(
            ApplicationPending::ApplicabilityUnavailable,
        ));
    }
    let key = DocKey::new(&b.workspace_id, &b.main_version_id, &b.object_id)?;
    let mut mutation_attempted = false;
    let mut compaction_due = false;
    let outcome = store.write_with(
        faults,
        |tx| -> Result<ApplicationResult, TransactionError> {
            require_workspace(tx, &held)?;
            if settlement::validate_historical_binding(b, &held.binding).is_err() {
                return Ok(ApplicationResult::Pending(
                    ApplicationPending::BindingMismatch,
                ));
            }
            let Some((binding, coordinate, available)) = read_binding(tx, &held)? else {
                return Ok(ApplicationResult::Pending(
                    ApplicationPending::ApplicabilityUnavailable,
                ));
            };
            if !available || coordinate != held.coordinate || binding != held.binding {
                return Ok(ApplicationResult::Pending(
                    ApplicationPending::ApplicabilityUnavailable,
                ));
            }
            restore_fence::require_open(tx, &key)?;
            let Some(marker) = durable::read_marker_in(tx, &key)? else {
                return Ok(ApplicationResult::Pending(
                    ApplicationPending::BaselineUnavailable,
                ));
            };
            if marker.regime != Regime::Replicated
                || marker.lineage_claim_status != durable::LineageClaimStatus::Exact
                || marker.lineage_claim_id.as_deref() != Some(&b.lineage_claim_id)
                || marker.path.as_deref() != Some(&b.current_path)
            {
                return Ok(ApplicationResult::Pending(
                    ApplicationPending::BindingMismatch,
                ));
            }
            if let Some(record) =
                read_application(tx, &held.namespace, &event.metadata.accepted.receipt)?
            {
                if record.event != event {
                    return Err(ApplicationError::Conflict.into());
                }
                return Ok(ApplicationResult::Applied(
                    LiveUpdateHostApplicationAck::new(
                        &event.metadata.accepted.receipt,
                        record.sequence,
                        true,
                    ),
                    Vec::new(),
                ));
            }
            let receipt = &event.metadata.accepted.receipt;
            let suffix =
                retirement::retained_suffix(tx, &held.namespace, &key, &b.lineage_claim_id)?;
            // A released chain whose successor has not adopted: anything
            // applied now would move accepted history past the boundary the
            // successor adopts, so every delivery waits for that adoption.
            if suffix.is_some()
                && owner_activations::current_activation(
                    tx,
                    Some(&held.namespace),
                    &key,
                    &b.lineage_claim_id,
                )?
                .is_none()
            {
                return Ok(ApplicationResult::Pending(
                    ApplicationPending::DeliveryPending,
                ));
            }
            match seed_hold(tx, &held.namespace, b)? {
                // Retirement proved the seed never delivered, which stays
                // true only while nothing applies after the cut.
                Some(SeedHold::Abandoned) => {
                    return Ok(ApplicationResult::Pending(
                        ApplicationPending::ApplicabilityUnavailable,
                    ));
                }
                // The released chain's journal rows through F precede the
                // successor's seed, so they drain while it waits.
                Some(SeedHold::Pending {
                    delivery,
                    digest,
                    quarantined,
                }) if (delivery != receipt.delivery_id || digest != receipt.update_digest)
                    && suffix
                        .as_ref()
                        .is_none_or(|suffix| receipt.journal_cursor > suffix.through) =>
                {
                    return Ok(ApplicationResult::Pending(if quarantined {
                        ApplicationPending::SeedQuarantined
                    } else {
                        ApplicationPending::DeliveryPending
                    }));
                }
                _ => {}
            }
            // Nothing overtakes the earliest Carried delivery still unapplied,
            // the seed included, whether or not its receipt is saved.
            if suffix
                .and_then(|suffix| suffix.earliest_carried)
                .is_some_and(|earliest| receipt.journal_cursor > earliest)
            {
                return Ok(ApplicationResult::Pending(
                    ApplicationPending::DeliveryPending,
                ));
            }
            check_provenance(tx, &held.namespace, &event)?;
            if adoption::read_origin(tx, &held)?.is_some_and(|origin| {
                event.metadata.accepted.receipt.journal_cursor
                    <= origin
                        .terminal
                        .as_ref()
                        .map_or(0, |receipt| receipt.journal_cursor)
            }) {
                return Err(ApplicationError::Conflict.into());
            }
            let (own, draft_run) = own_entry(tx, &key, &event.metadata.accepted.receipt)?;
            if own.as_ref().is_some_and(|own| {
                !event.metadata.matches_draft_declaration(own.declaration.as_ref())
            }) {
                return Err(ApplicationError::Conflict.into());
            }
            let admitted_actor = if let Some(own) = &own {
                own.author.clone()
            } else if event.metadata.canonical_version == Some(2) {
                event.metadata.author_snapshot.as_ref().and_then(|authors| authors.iter().find_map(|author| match author {
                    LiveAuthorEntry::Automation { automation_id, attribution } => Some((Some(automation_id.clone()), Some(attribution.clone()))),
                    _ => None,
                })).or_else(|| event.metadata.admitted_declaration().map(|declaration| (Some(declaration.agent_id.clone()), Some(declaration.attribution()))))
            } else { None };
            // A person the owner shared with, or an Edit share link, is named
            // from the relay's authority, never the frame, whether or not
            // their client sent a recording context. That entry carries the
            // grant, so it stands in for the same principal's snapshot entry.
            // A declared agent stays beside it.
            // A delivery that adds or removes no content credits nobody.
            let adds_content = event.metadata.adds_content();
            let shared = event.metadata.accepted.authority.shared_author().filter(|_| adds_content);
            let snapshot = match event.metadata.author_snapshot.as_deref() {
                Some(snapshot) if adds_content => snapshot,
                _ => &[],
            };
            // This computer's own agent update names, in its History only, the
            // run its journal or draft recorded, so two runs stay two authors.
            // The canonical snapshot keeps no run.
            let own_run = own_agent_run(own.as_ref())
                .or_else(|| draft_run.as_ref().map(|(agent, run)| (agent.as_str(), run.as_str())));
            let mut authors = snapshot.iter()
                .filter(|author| shared.is_none() || !matches!(author, LiveAuthorEntry::Human { .. } | LiveAuthorEntry::Link { .. }))
                .map(|author| match author {
                    LiveAuthorEntry::Automation { automation_id, attribution } => Ok(dohc_engine_domain::moment_author_json(Some(automation_id), Some(attribution)).expect("validated automation author")),
                    LiveAuthorEntry::Agent { agent_id, agent_name: None, .. } => match own_run {
                        Some((agent, run)) if agent == agent_id.as_str() => serde_json::to_value(author).map(|mut entry| {
                            entry["agentRunId"] = run.into();
                            serde_json::Value::Array(vec![entry]).to_string()
                        }),
                        _ => serde_json::to_string(&[author]),
                    },
                    _ => serde_json::to_string(&[author]),
                })
                .collect::<Result<Vec<_>, _>>().map_err(|_| ApplicationError::Corrupt)?;
            // A delivery without recording context keeps that gap in coverage,
            // even when the relay's authority names who sent it. A delivery
            // that adds no content leaves no gap.
            if snapshot.is_empty() && adds_content {
                authors.push(r#"[{"kind":"unattributed"}]"#.to_owned());
            }
            // A full interval refuses before anything is written, so nothing
            // is truncated.
            if let Some(shared) = shared {
                authors.push(crate::author_coverage::shared_json(&shared)?);
            }
            if let Some(max) = max_applications {
                let owed_audits = crate::markdown_write_obligations::pending_in(tx, &key.workspace_id)?
                    .into_iter().filter(|owed| owed.key == key && owed.kind == crate::markdown_write_obligations::Kind::AuditedSettle)
                    .map(|owed| serde_json::from_value::<crate::markdown_write_obligations::AuditedRetry>(owed.retry_inputs)
                        .map_err(|_| ApplicationError::Corrupt))
                    .collect::<Result<Vec<_>, _>>()?;
                if owed_audits.iter().any(|retry| retry.namespace == held.namespace
                    && retry.binding.lineage_claim_id == b.lineage_claim_id
                    && retry.binding.restore_fence_generation == b.restore_fence_generation) {
                    let count: i64 = tx.query_row(&format!("SELECT COUNT(*) FROM live_device_update_applications a \
                        WHERE a.relay_database_namespace=?1 AND a.workspace_id=?2 AND a.main_version_id=?3 \
                        AND a.object_id=?4 AND a.lineage_claim_id=?5 AND a.journal_cursor>COALESCE(\
                          (SELECT MAX(terminal_cursor) FROM live_device_settlements WHERE relay_database_namespace=?1 \
                           AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5),\
                          (SELECT terminal_cursor FROM {} WHERE relay_database_namespace=?1 \
                           AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5),0)", owner_activations::CURRENT_ACTIVATIONS),
                        params![held.namespace,b.workspace_id,b.main_version_id,b.object_id,b.lineage_claim_id], |row| row.get(0)).map_err(read_sql)?;
                    if usize::try_from(count).map_err(|_| ApplicationError::Corrupt)? >= max {
                        return Ok(ApplicationResult::Pending(ApplicationPending::SettlementRequired));
                    }
                }
            }
            // Canonical person and agent snapshots retain names and explicit depths.
            // An automation named from the snapshot is credited like the
            // snapshot, only for a delivery that changes content.
            let native_actor = admitted_actor.as_ref().filter(|(_, attribution)| {
                own.is_some() || adds_content && attribution.as_ref().is_some_and(|attribution| {
                    attribution.actor_kind == dohc_engine_domain::ChangeActorKind::Automation
                })
            });
            // An author this delivery does not name moves from its update into
            // the interval, so it needs room there too.
            let promoted = crate::author_coverage::promoted_native_in(
                tx,
                &key,
                &b.lineage_claim_id,
                &event.metadata.accepted.receipt.update_digest,
                &authors,
                native_actor.and_then(|(actor, attribution)| Some((actor.as_deref()?, attribution.as_ref()?))),
            )?;
            match if authors.is_empty() && promoted.is_none() { Ok(()) } else {
                crate::author_coverage::admit_delivery_in(tx, &key, &authors, promoted.as_deref())
            } {
                Err(CollabError::AuthorCapacity)
                    if crate::author_coverage::unresolved_in(tx, &key)? =>
                {
                    return Err(ApplicationError::MaterializationPending.into());
                }
                Err(CollabError::AuthorCapacity) => {
                    return Ok(ApplicationResult::Pending(
                        ApplicationPending::SettlementRequired,
                    ));
                }
                result => result?,
            }
            mutation_attempted = true;
            // Every accepted frame but this computer's own draft is a change
            // from elsewhere: a collaborator's, or its owner's on another
            // computer. The application row below makes a replay return
            // before this point.
            let own_draft = crate::owner_outbox::is_own_draft_in(
                tx,
                &key,
                &event.metadata.accepted.receipt.update_digest,
                crate::owner_outbox::AcceptedAs::Delivery(
                    &event.metadata.accepted.receipt.delivery_id,
                ),
            )?;
            // Text this change removes unseen names whoever the relay
            // accepted it from. The record is a notice, so an author it
            // cannot read leaves it unnamed rather than refusing the change.
            let sender = (!own_draft).then(|| {
                let mut sender = crate::author_coverage::Authors::default();
                let read = authors.iter().all(|author| sender.union_json(author).is_ok());
                sender.remove_unattributed();
                read.then(|| sender.moment_json()).flatten()
            });
            let append = durable::record_merged_update_in_tx(
                tx,
                &key,
                &event.update_bytes,
                true,
                native_actor.and_then(|(actor, _)| actor.as_deref()),
                native_actor.and_then(|(_, attribution)| attribution.as_ref()),
                true,
                sender.as_ref().map(|author_json| durable::FromElsewhere {
                    author_json: author_json.as_deref(),
                }),
                event.metadata.accepted.received_at_ms,
            )?;
            // This update's own row no longer holds an author its admitted
            // snapshot names.
            crate::author_coverage::accept_native_in(
                tx,
                &key,
                &b.lineage_claim_id,
                &event.metadata.accepted.receipt.update_digest,
                &authors,
            )?;
            // Keep canonical snapshot names in coverage instead of synthesizing
            // native authors. Only the field rows created by this append change.
            if own.is_none() && native_actor.is_none() {
                if let (Some(facts), Some(author)) = (
                    append.record_facts.as_ref(), event.metadata.field_history_link_author(),
                ) {
                    let json = serde_json::to_string(&author).map_err(|_| ApplicationError::Corrupt)?;
                    let mut statement = tx.prepare_cached(
                        "UPDATE collection_field_history SET link_author_json=?1 WHERE workspace_id=?2 AND history_id=?3",
                    ).map_err(StorageError::persist_public)?;
                    for field in &facts.fields {
                        statement.execute(params![json, key.workspace_id, field.history_id]).map_err(StorageError::persist_public)?;
                    }
                }
                if let (Some(facts), Some((actor, attribution))) = (
                    append.record_facts.as_ref(),
                    event.metadata.field_history_actor(),
                ) {
                    let mut statement = tx.prepare_cached(
                        "UPDATE collection_field_history SET actor_kind=?1,author_origin_id=?2,\
                         on_behalf_of=?3,chain_depth=?4 WHERE workspace_id=?5 AND history_id=?6",
                    ).map_err(StorageError::persist_public)?;
                    for field in &facts.fields {
                        statement.execute(params![
                            attribution.actor_kind.as_str(), actor, attribution.on_behalf_of,
                            attribution.depth, key.workspace_id, field.history_id,
                        ]).map_err(StorageError::persist_public)?;
                    }
                }
            }
            // A new delivery can reuse old bytes and an older local sequence.
            compaction_due = append.seq.max(marker.head_update_seq) - marker.head_snapshot_seq
                >= i64::from(DEFAULT_COMPACTION_THRESHOLD);
            // Content dedupe bypasses the append's parity gate. Always reconstruct.
            if durable::load_doc_in(tx, &key)?.has_missing_updates() {
                return Err(TransactionError::DependenciesUnresolved);
            }
            integer(append.seq, 1, SAFE)?;
            insert_application(tx, &held, &event, append.seq)?;
            if !own_draft {
                dohc_engine_storage::count_remote_change_in_tx(tx, &key.workspace_id)?;
            }
            // The session host commits every accepted frame of a live-shared
            // document as local, the owner's and each collaborator's alike,
            // so the host is the one computer that claims its field changes
            // (ADR 0008). The owner applies the same frame from the host's
            // acceptance and a collaborator never journals it; neither
            // claims. The author is the attribution this engine recorded when
            // the frame is its own draft (an automation's write keeps its
            // chain depth), and otherwise the principal the relay accepted it
            // from, at depth 0. A person the owner shared with, or an Edit
            // share link, is also named as the claim's shared author, from
            // the relay's authority and nothing the frame says.
            let mut automation_claims = Vec::new();
            if let Some(mut facts) = append.record_facts {
                // The relay journals every frame it accepts at a cursor, and a
                // settlement carries the frames through its terminal cursor to
                // the relay's log. The claim keeps its history-row key, so it
                // dedupes as before, and the cursor lets the relay place it.
                facts.live_cursor = Some(event.metadata.accepted.receipt.journal_cursor);
                match admitted_actor {
                    Some((actor, attribution)) => {
                        facts.author_origin_id = actor;
                        facts.attribution = attribution;
                    }
                    None => {
                        let authority = &event.metadata.accepted.authority;
                        let (_, principal_id, _, _) = authority.fields();
                        facts.author_origin_id = Some(principal_id.to_owned());
                        facts.shared_author = authority.shared_author();
                    }
                }
                automation_claims = dohc_engine_domain::claim_automation_triggers_in_tx(
                    tx,
                    &key.workspace_id,
                    &facts,
                    event.metadata.accepted.received_at_ms,
                )
                .map_err(|error| {
                    ApplicationError::Collab(CollabError::Corrupt {
                        reason: format!("automation claim insert failed: {error}"),
                    })
                })?;
            }
            accepted_history::append_native(tx, &held, &event, working_reserve_bytes)?;
            let readback = read_application(tx, &held.namespace, &event.metadata.accepted.receipt)?
                .ok_or(ApplicationError::Corrupt)?;
            if readback.event != event
                || readback.sequence != append.seq
                || readback.coordinate != held.coordinate
            {
                return Err(ApplicationError::Corrupt.into());
            }
            let count:Option<i64>=tx.query_row("SELECT event_count FROM live_accepted_updates WHERE relay_database_namespace=?1 AND delivery_id=?2",params![held.namespace,event.metadata.accepted.receipt.delivery_id],|r|r.get(0)).optional().map_err(read_sql)?;
            if let Some(count)=count {
                follow_up(tx,&held.namespace,b,count)?;
            }
            Ok(ApplicationResult::Applied(
                LiveUpdateHostApplicationAck::new(
                    &event.metadata.accepted.receipt,
                    append.seq,
                    false,
                ),
                automation_claims,
            ))
        },
    );
    if mutation_attempted {
        cache.remove(&key);
    }
    match outcome {
        Ok(TxnOutcome::Committed(result)) => {
            if compaction_due
                && matches!(&result, ApplicationResult::Applied(ack, _) if !ack.application_replayed)
            {
                // The key is already evicted.
                durable::compact_after_commit(
                    store,
                    &key,
                    faults,
                    event.metadata.accepted.received_at_ms,
                );
            }
            Ok(result)
        }
        Ok(TxnOutcome::Crashed { .. }) => Err(ApplicationError::Interrupted),
        Err(TransactionError::DependenciesUnresolved) => Ok(ApplicationResult::Pending(
            ApplicationPending::DependenciesUnresolved,
        )),
        Err(TransactionError::Application(error)) => Err(error),
    }
}

/// This engine's own adopted native update, when the accepted frame is its
/// delivery: the relay accepted the entry's own delivery, with the same
/// bytes, for the same document.
struct OwnDraft {
    author: Option<(
        Option<String>,
        Option<dohc_engine_domain::ChangeAttribution>,
    )>,
    /// The agent the outbox entry declared for its delivery.
    declaration: Option<AgentDeclaration>,
}

/// What the current activation's adoption seed holds back.
enum SeedHold {
    /// The relay's receipt for it is outstanding. Only its own delivery, and
    /// its released chain's retained suffix, apply.
    Pending {
        delivery: String,
        digest: String,
        quarantined: bool,
    },
    /// Retirement abandoned it. Nothing applies.
    Abandoned,
}

/// Only a native service activation, which keeps its imported source,
/// delivers its seed before applying it; a device host applies its seed first.
fn seed_hold(
    conn: &Connection,
    namespace: &str,
    b: &LiveObjectBinding,
) -> Result<Option<SeedHold>, ApplicationError> {
    let found: Option<(String, String, bool, bool)> = conn.query_row(
        &format!(
            "SELECT e.delivery_id,e.update_digest,e.pending,o.state='quarantined' FROM owner_ydoc_outbox_entries e
             JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id
             JOIN {} v ON v.relay_database_namespace=?1 AND v.workspace_id=o.workspace_id
               AND v.main_version_id=o.main_version_id AND v.object_id=o.object_id
               AND v.lineage_claim_id=o.lineage_claim_id
             JOIN ydoc_owner_activation_sources s ON s.activation_id=v.activation_id
               AND s.relay_database_namespace=?1 AND s.workspace_id=o.workspace_id
               AND s.version_id=o.main_version_id AND s.object_id=o.object_id
               AND s.lineage_claim_id=o.lineage_claim_id
             WHERE o.workspace_id=?2 AND o.main_version_id=?3 AND o.object_id=?4 AND o.lineage_claim_id=?5
               AND json_extract(e.native_source_json,'$.origin.kind')='adoptionSeed'
               AND json_extract(e.native_source_json,'$.adoptionId')=v.activation_id
               AND (e.pending=1 OR (e.terminal_reason=?6 AND e.accepted_receipt_json IS NULL
                 AND e.update_blob_digest IS NULL AND e.terminal_blob_digest IS NULL))",
            owner_activations::CURRENT_ACTIVATIONS
        ),
        params![
            namespace,
            b.workspace_id,
            b.main_version_id,
            b.object_id,
            b.lineage_claim_id,
            crate::owner_outbox::ACTIVATION_RELEASED
        ],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .optional()
    .map_err(read_sql)?;
    Ok(found.map(|(delivery, digest, pending, quarantined)| {
        if pending {
            SeedHold::Pending {
                delivery,
                digest,
                quarantined,
            }
        } else {
            SeedHold::Abandoned
        }
    }))
}

/// This computer's own entry for the accepted frame's delivery: its adopted
/// native update, or the declared agent and run of an owner draft its agent
/// made in a run.
type OwnEntry = (Option<OwnDraft>, Option<(String, String)>);

fn own_entry(
    tx: &Transaction<'_>,
    key: &DocKey,
    receipt: &LiveUpdateReceipt,
) -> Result<OwnEntry, ApplicationError> {
    type Row = (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let entry: Option<Row> = tx
        .query_row(
            "SELECT e.native_source_json,e.agent_declaration_json,e.accepted_receipt_json,e.agent_run_id \
             FROM owner_ydoc_outbox_entries e \
             JOIN owner_ydoc_outboxes o ON o.outbox_id = e.outbox_id \
             WHERE e.delivery_id = ?1 AND e.update_digest = ?2 \
               AND o.workspace_id = ?3 AND o.main_version_id = ?4 AND o.object_id = ?5 \
               AND (e.native_source_json IS NOT NULL OR e.agent_run_id IS NOT NULL)",
            params![
                receipt.delivery_id,
                receipt.update_digest,
                key.workspace_id,
                key.version_id,
                key.object_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(read_sql)?;
    // A group's frame carries the group's id; its rows share one declaration
    // and run.
    let entry = match entry {
        Some(entry) => Some(entry),
        None => crate::owner_outbox::own_group_context_in(
            tx,
            key,
            &receipt.delivery_id,
            &receipt.update_digest,
        )
        .map_err(|error| match error {
            crate::owner_outbox::OwnerOutboxError::Storage(error) => {
                ApplicationError::Storage(error)
            }
            _ => ApplicationError::Corrupt,
        })?
        .filter(|group| group.agent_run_id.is_some())
        .map(|group| {
            (
                None,
                group.declaration_json,
                group.receipt_json,
                group.agent_run_id,
            )
        }),
    };
    let Some((source, declaration, saved, run)) = entry else {
        return Ok((None, None));
    };
    // An acknowledged entry keeps the receipt the relay gave it; only that
    // acceptance applies as this entry.
    if let Some(saved) = saved {
        let saved: crate::owner_outbox::OwnerDeliveryReceipt =
            serde_json::from_str(&saved).map_err(|_| ApplicationError::Corrupt)?;
        if saved.journal_cursor != receipt.journal_cursor
            || saved.accepting_host_epoch != receipt.accepting_host_epoch
        {
            return Err(ApplicationError::Conflict);
        }
    }
    let declaration = crate::owner_outbox::stored_declaration(declaration)
        .map_err(|_| ApplicationError::Corrupt)?;
    match (source, run) {
        (Some(source), None) => {
            let source: crate::owner_outbox::OwnerOutboxNativeSource =
                serde_json::from_str(&source).map_err(|_| ApplicationError::Corrupt)?;
            let author = source
                .native_author()
                .map_err(|_| ApplicationError::Corrupt)?;
            Ok((
                Some(OwnDraft {
                    author,
                    declaration,
                }),
                None,
            ))
        }
        (None, Some(run)) => {
            let agent = declaration.ok_or(ApplicationError::Corrupt)?.agent_id;
            Ok((None, Some((agent, run))))
        }
        // A native update's run stays in its source.
        _ => Err(ApplicationError::Corrupt),
    }
}

/// The agent and run this computer's own native update recorded, when an agent
/// made it in a run.
fn own_agent_run(own: Option<&OwnDraft>) -> Option<(&str, &str)> {
    let (actor, attribution) = own?.author.as_ref()?;
    let attribution = attribution
        .as_ref()
        .filter(|a| a.actor_kind == dohc_engine_domain::ChangeActorKind::Agent)?;
    Some((actor.as_deref()?, attribution.agent_run_id.as_deref()?))
}

struct ApplicationRecord {
    event: AdmittedLiveUpdate,
    sequence: i64,
    coordinate: ApplicationHostCoordinate,
}

fn read_application(
    conn: &Connection,
    namespace: &str,
    receipt: &LiveUpdateReceipt,
) -> Result<Option<ApplicationRecord>, ApplicationError> {
    let mut query = conn.prepare("SELECT workspace_id,delivery_id,main_version_id,object_id,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,update_digest,update_byte_length,journal_cursor,accepting_host_epoch,principal_kind,principal_id,grant_id,grant_generation,received_at_ms,first_seen_count,local_ydoc_sequence,applied_host_id,applied_host_epoch,applied_instance_id,applied_connection_id,admitted_metadata_json FROM live_device_update_applications WHERE relay_database_namespace=?1 AND (delivery_id=?2 OR journal_cursor=?3)").map_err(read_sql)?;
    let mut rows = query
        .query(params![
            namespace,
            receipt.delivery_id,
            receipt.journal_cursor
        ])
        .map_err(read_sql)?;
    let Some(row) = rows.next().map_err(read_sql)? else {
        return Ok(None);
    };
    let workspace: String = row.get(0).map_err(read_sql)?;
    let delivery_id: String = row.get(1).map_err(read_sql)?;
    let selector_json: String = row.get(6).map_err(read_sql)?;
    let binding = LiveObjectBinding {
        workspace_id: workspace.clone(),
        main_version_id: row.get(2).map_err(read_sql)?,
        object_id: row.get(3).map_err(read_sql)?,
        lineage_claim_id: row.get(4).map_err(read_sql)?,
        current_path: row.get(5).map_err(read_sql)?,
        selector_paths: serde_json::from_str(&selector_json)
            .map_err(|_| ApplicationError::Corrupt)?,
        restore_fence_generation: row.get(7).map_err(read_sql)?,
    };
    let receipt = LiveUpdateReceipt {
        delivery_id: delivery_id.clone(),
        update_digest: row.get(8).map_err(read_sql)?,
        journal_cursor: row.get(10).map_err(read_sql)?,
        accepting_host_epoch: row.get(11).map_err(read_sql)?,
    };
    let length: i64 = row.get(9).map_err(read_sql)?;
    let authority: ServerDerivedLiveUpdateAuthority = serde_json::from_value(serde_json::json!({"principalKind":row.get::<_,String>(12).map_err(read_sql)?,"principalId":row.get::<_,String>(13).map_err(read_sql)?,"grantId":row.get::<_,Option<String>>(14).map_err(read_sql)?,"grantGeneration":row.get::<_,Option<i64>>(15).map_err(read_sql)?})).map_err(|_| ApplicationError::Corrupt)?;
    let retained_metadata: Option<String> = row.get(23).map_err(read_sql)?;
    let received_at_ms = row.get(16).map_err(read_sql)?;
    let count: i64 = row.get(17).map_err(read_sql)?;
    let sequence: i64 = row.get(18).map_err(read_sql)?;
    let coordinate = ApplicationHostCoordinate {
        host_id: row.get(19).map_err(read_sql)?,
        host_epoch: row.get(20).map_err(read_sql)?,
        instance_id: row.get(21).map_err(read_sql)?,
        connection_id: row.get(22).map_err(read_sql)?,
    };
    if rows.next().map_err(read_sql)?.is_some() {
        return Err(ApplicationError::Conflict);
    }
    let first_seen = read_ranges(conn, namespace, &workspace, &delivery_id, count)?;
    let update_bytes =
        get_binary_blob(conn, &receipt.update_digest)?.ok_or(ApplicationError::Corrupt)?;
    if i64::try_from(update_bytes.len()).ok() != Some(length) {
        return Err(ApplicationError::Corrupt);
    }
    let mut event = AdmittedLiveUpdate {
        metadata: AdmittedLiveUpdateMetadata {
            accepted: RelayAcceptedLiveUpdate {
                receipt,
                binding,
                authority,
                received_at_ms,
            },
            first_seen,
            canonical_version: None,
            author_snapshot: None,
            first_seen_deletes: None,
            checkpoint_coverage: None,
        },
        update_bytes,
    };
    if let Some(json) = retained_metadata {
        let metadata: AdmittedLiveUpdateMetadata =
            serde_json::from_str(&json).map_err(|_| ApplicationError::Corrupt)?;
        if metadata.accepted != event.metadata.accepted
            || metadata.first_seen != event.metadata.first_seen
        {
            return Err(ApplicationError::Corrupt);
        }
        event.metadata = metadata;
    }
    event.validate().map_err(|_| ApplicationError::Corrupt)?;
    coordinate
        .validate()
        .map_err(|_| ApplicationError::Corrupt)?;
    integer(sequence, 1, SAFE).map_err(|_| ApplicationError::Corrupt)?;
    Ok(Some(ApplicationRecord {
        event,
        sequence,
        coordinate,
    }))
}

fn read_ranges(
    conn: &Connection,
    namespace: &str,
    workspace: &str,
    delivery: &str,
    count: i64,
) -> Result<Vec<LiveUpdateStructRange>, ApplicationError> {
    integer(count, 0, SAFE).map_err(|_| ApplicationError::Corrupt)?;
    let mut query = conn.prepare("SELECT ordinal,client_id,start_clock,end_clock,workspace_id FROM live_device_application_first_seen WHERE relay_database_namespace=?1 AND delivery_id=?2 ORDER BY ordinal").map_err(read_sql)?;
    let mut rows = query
        .query(params![namespace, delivery])
        .map_err(read_sql)?;
    let mut ranges = Vec::new();
    while let Some(row) = rows.next().map_err(read_sql)? {
        if ranges.len() as u64 >= count as u64 {
            return Err(ApplicationError::Corrupt);
        }
        let ordinal: i64 = row.get(0).map_err(read_sql)?;
        if row.get::<_, String>(4).map_err(read_sql)? != workspace
            || usize::try_from(ordinal).ok() != Some(ranges.len())
        {
            return Err(ApplicationError::Corrupt);
        }
        ranges.push(LiveUpdateStructRange {
            client_id: row.get(1).map_err(read_sql)?,
            start_clock: row.get(2).map_err(read_sql)?,
            end_clock: row.get(3).map_err(read_sql)?,
        });
    }
    if i64::try_from(ranges.len()).ok() != Some(count) {
        return Err(ApplicationError::Corrupt);
    }
    canonical_ranges(&ranges).map_err(|_| ApplicationError::Corrupt)?;
    Ok(ranges)
}

fn check_provenance(
    conn: &Connection,
    namespace: &str,
    event: &AdmittedLiveUpdate,
) -> Result<(), ApplicationError> {
    let b = &event.metadata.accepted.binding;
    // Join by the namespace-wide delivery identity, then check the child's raw
    // workspace. A damaged child must not disappear behind a workspace filter.
    let native_sql = "SELECT a.delivery_id,a.first_seen_count,f.workspace_id,f.ordinal,f.client_id,f.start_clock,f.end_clock FROM live_device_update_applications a LEFT JOIN live_device_application_first_seen f ON f.relay_database_namespace=a.relay_database_namespace AND f.delivery_id=a.delivery_id WHERE a.relay_database_namespace=?1 AND a.workspace_id=?2 AND a.main_version_id=?3 AND a.object_id=?4 AND a.lineage_claim_id=?5 ORDER BY f.client_id,f.start_clock,a.delivery_id,f.ordinal";
    let mut query = conn.prepare(native_sql).map_err(read_sql)?;
    let mut rows = query
        .query(params![
            namespace,
            b.workspace_id,
            b.main_version_id,
            b.object_id,
            b.lineage_claim_id
        ])
        .map_err(read_sql)?;
    let mut parents =
        std::collections::HashMap::<String, (i64, i64, Option<LiveUpdateStructRange>)>::new();
    let mut previous: Option<LiveUpdateStructRange> = None;
    let mut candidates = event.metadata.first_seen.iter().peekable();
    let mut conflict = false;
    while let Some(row) = rows.next().map_err(read_sql)? {
        let delivery: String = row.get(0).map_err(read_sql)?;
        let count: i64 = row.get(1).map_err(read_sql)?;
        integer(count, 0, SAFE).map_err(|_| ApplicationError::Corrupt)?;
        let parent = parents.entry(delivery).or_insert((count, 0, None));
        let Some(workspace) = row.get::<_, Option<String>>(2).map_err(read_sql)? else {
            if count != 0 {
                return Err(ApplicationError::Corrupt);
            }
            continue;
        };
        let ordinal: i64 = row.get(3).map_err(read_sql)?;
        let range = LiveUpdateStructRange {
            client_id: row.get(4).map_err(read_sql)?,
            start_clock: row.get(5).map_err(read_sql)?,
            end_clock: row.get(6).map_err(read_sql)?,
        };
        range.validate().map_err(|_| ApplicationError::Corrupt)?;
        if workspace != b.workspace_id
            || ordinal != parent.1
            || parent.1 >= count
            || parent.2.as_ref().is_some_and(|prev| {
                prev.client_id == range.client_id && range.start_clock <= prev.end_clock
            })
            || previous.as_ref().is_some_and(|prev| {
                prev.client_id == range.client_id && range.start_clock < prev.end_clock
            })
        {
            return Err(ApplicationError::Corrupt);
        }
        parent.1 += 1;
        parent.2 = Some(range.clone());
        while candidates.peek().is_some_and(|candidate| {
            candidate.client_id < range.client_id
                || (candidate.client_id == range.client_id
                    && candidate.end_clock <= range.start_clock)
        }) {
            candidates.next();
        }
        conflict |= candidates.peek().is_some_and(|candidate| {
            candidate.client_id == range.client_id && candidate.start_clock < range.end_clock
        });
        previous = Some(range);
    }
    if parents.values().any(|(count, seen, _)| count != seen) {
        return Err(ApplicationError::Corrupt);
    }
    if conflict {
        return Err(ApplicationError::Conflict);
    }
    Ok(())
}

fn insert_application(
    tx: &Transaction<'_>,
    r: &Registration,
    event: &AdmittedLiveUpdate,
    sequence: i64,
) -> Result<(), ApplicationError> {
    // admitted_metadata_json contains the private link principal and grant. Never export it.
    // Author readers (A2b/B) must read only the author snapshot.
    let a = &event.metadata.accepted;
    let b = &a.binding;
    let c = &r.coordinate;
    let (kind, principal, grant, generation) = a.authority.fields();
    tx.execute("INSERT INTO live_device_update_applications (relay_database_namespace,workspace_id,delivery_id,main_version_id,object_id,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,update_digest,update_byte_length,journal_cursor,accepting_host_epoch,principal_kind,principal_id,grant_id,grant_generation,received_at_ms,first_seen_count,local_ydoc_sequence,applied_host_id,applied_host_epoch,applied_instance_id,applied_connection_id,admitted_metadata_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25)",
        params![r.namespace,b.workspace_id,a.receipt.delivery_id,b.main_version_id,b.object_id,b.lineage_claim_id,b.current_path,serde_json::to_string(&b.selector_paths).map_err(|_| invalid("selector JSON"))?,b.restore_fence_generation,a.receipt.update_digest,event.update_bytes.len() as i64,a.receipt.journal_cursor,a.receipt.accepting_host_epoch,kind,principal,grant,generation,a.received_at_ms,event.metadata.first_seen.len() as i64,sequence,c.host_id,c.host_epoch,c.instance_id,c.connection_id,serde_json::to_string(&event.metadata).map_err(|_| invalid("admitted metadata JSON"))?]).map_err(write_sql)?;
    for (ordinal, range) in event.metadata.first_seen.iter().enumerate() {
        tx.execute("INSERT INTO live_device_application_first_seen (relay_database_namespace,workspace_id,delivery_id,ordinal,client_id,start_clock,end_clock) VALUES (?1,?2,?3,?4,?5,?6,?7)", params![r.namespace,b.workspace_id,a.receipt.delivery_id,ordinal as i64,range.client_id,range.start_clock,range.end_clock]).map_err(write_sql)?;
    }
    Ok(())
}

impl From<CollabError> for ApplicationError {
    fn from(error: CollabError) -> Self {
        match error {
            CollabError::ConfiguredByteBudgetExceeded => Self::ConfiguredByteBudgetExceeded,
            error => Self::Collab(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ContentKind, Ydoc};
    use dohc_engine_storage::put_binary_blob_with_sha;
    use dohc_test_scratch::ScratchDir;

    struct Crash(dohc_engine_storage::FaultPoint);
    impl FaultInjector for Crash {
        fn poll(&self, point: dohc_engine_storage::FaultPoint) -> dohc_engine_storage::FaultAction {
            if point == self.0 {
                dohc_engine_storage::FaultAction::Crash
            } else {
                dohc_engine_storage::FaultAction::Continue
            }
        }
    }

    fn shared_parser(name: &str, mut input: Value) -> Result<Value, ApplicationError> {
        normalize_json_integers(&mut input);
        let output = match name {
            "parseAdmittedLiveUpdateMetadata" => {
                serde_json::to_value(parse_admitted_metadata(input)?)
            }
            "parseLiveUpdateHostApplicationAck" => {
                serde_json::to_value(parse_application_ack(input)?)
            }
            "parseLiveUpdateReceipt" => {
                let receipt: LiveUpdateReceipt =
                    serde_json::from_value(input).map_err(|_| invalid("receipt shape"))?;
                receipt.validate()?;
                serde_json::to_value(receipt)
            }
            "parseServerDerivedLiveUpdateAuthority" => {
                let authority: ServerDerivedLiveUpdateAuthority =
                    serde_json::from_value(input).map_err(|_| invalid("authority shape"))?;
                authority.validate()?;
                serde_json::to_value(authority)
            }
            "parseLiveUpdateStructRange" => {
                let range: LiveUpdateStructRange =
                    serde_json::from_value(input).map_err(|_| invalid("range shape"))?;
                range.validate()?;
                serde_json::to_value(range)
            }
            "parseRelayAcceptedLiveUpdate" => {
                let metadata =
                    parse_admitted_metadata(serde_json::json!({"accepted":input,"firstSeen":[]}))?;
                serde_json::to_value(metadata.accepted)
            }
            _ => panic!("unexpected selected parser: {name}"),
        };
        output.map_err(|_| invalid("serialize shared result"))
    }

    #[test]
    fn shared_typescript_vectors_cover_application_contracts_and_raw_integrity() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../packages/live-session-contract/vectors/live-update-admission-vectors.json"
        ))
        .unwrap();
        let selected = [
            "parseAdmittedLiveUpdateMetadata",
            "parseLiveUpdateHostApplicationAck",
            "parseLiveUpdateReceipt",
            "parseServerDerivedLiveUpdateAuthority",
            "parseLiveUpdateStructRange",
            "parseRelayAcceptedLiveUpdate",
        ];
        let mut counts = std::collections::BTreeMap::new();
        for section in ["accepted", "refused"] {
            for row in vectors[section].as_array().unwrap() {
                let parser = row["parser"].as_str().unwrap();
                if !selected.contains(&parser) {
                    continue;
                }
                *counts.entry(parser).or_insert(0) += 1;
                let result = shared_parser(parser, row["input"].clone());
                if section == "accepted" {
                    assert_eq!(result.unwrap(), row["expected"], "{}", row["case"]);
                } else {
                    assert!(result.is_err(), "{}", row["case"]);
                }
            }
        }
        for parser in selected {
            assert!(
                counts.get(parser).copied().unwrap_or(0) > 0,
                "unexercised {parser}"
            );
        }
        for row in vectors["jsonNumbers"].as_array().unwrap() {
            let input = serde_json::from_str(row["json"].as_str().unwrap()).unwrap();
            assert_eq!(
                shared_parser(row["parser"].as_str().unwrap(), input).unwrap(),
                row["expected"]
            );
        }
        for row in vectors["applicationBytes"].as_array().unwrap() {
            let bytes: Vec<u8> = serde_json::from_value(row["bytes"].clone()).unwrap();
            let parsed =
                parse_admitted_metadata(row["metadata"].clone()).is_ok() && !bytes.is_empty();
            assert_eq!(
                parsed,
                row["parserAccepted"].as_bool().unwrap(),
                "{}",
                row["case"]
            );
            let committed =
                AdmittedLiveUpdate::from_committed_metadata(row["metadata"].clone(), bytes);
            assert_eq!(
                committed.is_ok(),
                row["committedValid"].as_bool().unwrap(),
                "{}",
                row["case"]
            );
        }
    }

    /// The relay's author window reads the same vectors.
    #[test]
    fn shared_vectors_credit_only_deliveries_that_change_content() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../packages/live-session-contract/vectors/live-author-credit-vectors.json"
        ))
        .unwrap();
        for row in vectors["deliveries"].as_array().unwrap() {
            let (_dir, mut store, mut cache, _owner, handle) = fixture();
            let mut update = event("credit", 1, Ydoc::wire().plaintext_insert(0, "x"));
            if let Some(authority) = row.get("authority") {
                update.metadata.accepted.authority =
                    serde_json::from_value(authority.clone()).unwrap();
            }
            update.metadata.first_seen = serde_json::from_value(row["firstSeen"].clone()).unwrap();
            if row["canonicalVersion"] != 1 {
                update.metadata.canonical_version = Some(2);
                update.metadata.author_snapshot =
                    serde_json::from_value(row["authorSnapshot"].clone()).unwrap();
                update.metadata.first_seen_deletes =
                    serde_json::from_value(row["firstSeenDeletes"].clone()).unwrap();
            }
            ack(apply(&mut store, &mut cache, &handle, update));
            let credited = store
                .read_with(|conn| crate::author_coverage::interval_in(conn, &key(), i64::MAX))
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&credited.json()).unwrap(),
                row["credits"],
                "{}",
                row["case"]
            );
        }
    }

    #[test]
    fn shared_vectors_name_what_the_relay_first_sees() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../packages/live-session-contract/vectors/live-author-credit-vectors.json"
        ))
        .unwrap();
        let ranges = |value: &Value| -> Vec<LiveUpdateStructRange> {
            serde_json::from_value(value.clone()).unwrap()
        };
        let baseline: Vec<u8> =
            serde_json::from_value(vectors["firstSeen"]["baseline"].clone()).unwrap();
        let cases = vectors["firstSeen"]["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for row in cases {
            let accepted = Ydoc::wire();
            accepted.apply(&baseline).unwrap();
            for (index, delivery) in row["deliveries"].as_array().unwrap().iter().enumerate() {
                let update: Vec<u8> = serde_json::from_value(delivery["update"].clone()).unwrap();
                assert_eq!(
                    first_seen_for_test(&accepted, &update),
                    (
                        ranges(&delivery["firstSeen"]),
                        ranges(&delivery["firstSeenDeletes"])
                    ),
                    "{} #{index}",
                    row["case"]
                );
                accepted.apply(&update).unwrap();
            }
        }
    }

    fn binding() -> LiveObjectBinding {
        LiveObjectBinding {
            workspace_id: "workspace-1".into(),
            main_version_id: "main".into(),
            object_id: "object-1".into(),
            lineage_claim_id: hex_sha256(&Ydoc::wire().encode_full_state()),
            current_path: "notes/a.md".into(),
            selector_paths: vec!["notes/a.md".into()],
            restore_fence_generation: 7,
        }
    }
    fn coordinate(connection: &str) -> ApplicationHostCoordinate {
        ApplicationHostCoordinate {
            host_id: "host-1".into(),
            host_epoch: 2,
            instance_id: "instance-1".into(),
            connection_id: connection.into(),
        }
    }
    fn key() -> DocKey {
        DocKey::new("workspace-1", "main", "object-1").unwrap()
    }
    fn fixture() -> (
        ScratchDir,
        EngineStore,
        WriterDocCache,
        ApplicationOwner,
        ApplicationHandle,
    ) {
        let dir = ScratchDir::new_named("live-device-application").unwrap();
        let mut store = dohc_engine_testkit::open_empty_store(&dir.join("engine.db"), 0);
        dohc_engine_domain::VersionedTextStore::new(&mut store)
            .ensure_main_version("workspace-1", "main", 0, &NoFaults)
            .unwrap();
        store.write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO file_objects (workspace_id,object_id,created_at_ms) VALUES ('workspace-1','object-1',0)",[]).unwrap();
            Ok::<_,StorageError>(())
        }).unwrap();
        durable::ensure_marker(
            &mut store,
            &key(),
            ContentKind::Plaintext,
            Regime::Replicated,
            &NoFaults,
            0,
        )
        .unwrap();
        store.write_with(&NoFaults, |tx| {
            put_binary_blob_with_sha(tx,&Ydoc::wire().encode_full_state(),&binding().lineage_claim_id).unwrap();
            tx.execute("UPDATE ydoc_docs SET lineage_claim_id=?1,lineage_claim_status='exact',path='notes/a.md'",[binding().lineage_claim_id]).unwrap();
            Ok::<_,StorageError>(())
        }).unwrap();
        let mut owner = ApplicationOwner::new("workspace-1".into()).unwrap();
        let handle = owner
            .register(
                &mut store,
                "relay-A".into(),
                coordinate("connection-1"),
                binding(),
            )
            .unwrap();
        (dir, store, WriterDocCache::new(), owner, handle)
    }
    fn event(delivery: &str, cursor: i64, bytes: Vec<u8>) -> AdmittedLiveUpdate {
        AdmittedLiveUpdate {
            metadata: AdmittedLiveUpdateMetadata {
                accepted: RelayAcceptedLiveUpdate {
                    receipt: LiveUpdateReceipt {
                        delivery_id: delivery.into(),
                        update_digest: hex_sha256(&bytes),
                        journal_cursor: cursor,
                        accepting_host_epoch: 1,
                    },
                    binding: binding(),
                    authority: ServerDerivedLiveUpdateAuthority::Owner {
                        principal_id: "owner-1".into(),
                    },
                    received_at_ms: 10,
                },
                first_seen: Vec::new(),
                canonical_version: None,
                author_snapshot: None,
                first_seen_deletes: None,
                checkpoint_coverage: None,
            },
            update_bytes: bytes,
        }
    }
    fn apply(
        store: &mut EngineStore,
        cache: &mut WriterDocCache,
        handle: &ApplicationHandle,
        event: AdmittedLiveUpdate,
    ) -> ApplicationResult {
        apply_committed(
            store,
            cache,
            handle,
            event,
            &NoFaults,
            100_000_000,
            |_, _, _, _| Ok(()),
        )
        .unwrap()
    }
    fn ack(result: ApplicationResult) -> LiveUpdateHostApplicationAck {
        match result {
            ApplicationResult::Applied(ack, _) => ack,
            other => panic!("expected applied: {other:?}"),
        }
    }
    fn count(store: &EngineStore, table: &str) -> i64 {
        store
            .read_with(|conn| {
                conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
            })
            .unwrap()
    }
    fn document(store: &EngineStore) -> Ydoc {
        store
            .read_with(|conn| durable::load_doc_in(conn, &key()))
            .unwrap()
    }

    #[test]
    fn ack_read_refuses_foreign_binding_generation_namespace_and_corrupt_sequence() {
        let (_dir, mut store, mut cache, mut owner, handle) = fixture();
        let update = event("ack-bound", 1, Ydoc::wire().plaintext_insert(0, "bound"));
        let identity = LiveApplicationAckIdentity {
            delivery_id: update.metadata.accepted.receipt.delivery_id.clone(),
            update_digest: update.metadata.accepted.receipt.update_digest.clone(),
        };
        apply(&mut store, &mut cache, &handle, update);
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_device_update_applications SET local_ydoc_sequence=2",
                    [],
                )
                .unwrap();
                Ok::<_, StorageError>(())
            })
            .unwrap();
        assert!(matches!(
            read_application_ack(&store, &handle, &identity),
            Err(ApplicationError::Corrupt)
        ));
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_device_update_applications SET local_ydoc_sequence=1",
                    [],
                )
                .unwrap();
                Ok::<_, StorageError>(())
            })
            .unwrap();
        let mut generation = binding();
        generation.restore_fence_generation = 8;
        let replacement = owner
            .register(
                &mut store,
                "relay-A".into(),
                coordinate("connection-1"),
                generation,
            )
            .unwrap();
        assert!(matches!(
            read_application_ack(&store, &replacement, &identity),
            Err(ApplicationError::Conflict)
        ));
        let other_namespace = owner
            .register(
                &mut store,
                "relay-B".into(),
                coordinate("connection-2"),
                binding(),
            )
            .unwrap();
        assert!(read_application_ack(&store, &other_namespace, &identity)
            .unwrap()
            .is_none());
        let current = owner
            .register(
                &mut store,
                "relay-A".into(),
                coordinate("connection-3"),
                binding(),
            )
            .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_device_update_applications SET object_id='another-object'",
                    [],
                )
                .unwrap();
                Ok::<_, StorageError>(())
            })
            .unwrap();
        assert!(matches!(
            read_application_ack(&store, &current, &identity),
            Err(ApplicationError::Conflict)
        ));
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_device_application_bindings SET available=0",
                    [],
                )
                .unwrap();
                Ok::<_, StorageError>(())
            })
            .unwrap();
        assert!(matches!(
            read_application_ack(&store, &current, &identity),
            Err(ApplicationError::Interrupted)
        ));
    }

    fn reopen(store: EngineStore, dir: &ScratchDir) -> EngineStore {
        drop(store);
        EngineStore::open(&dir.join("engine.db"), 20).unwrap()
    }

    fn declared(agent_id: &str) -> Option<AgentDeclaration> {
        Some(AgentDeclaration {
            agent_id: agent_id.into(),
            on_behalf_of: Some("owner-1".into()),
            depth: 1,
        })
    }

    /// Give `update` the ranges a relay first sees in it after `prior`.
    fn sees(update: &mut AdmittedLiveUpdate, prior: &Ydoc) {
        let (structs, deletes) = first_seen_for_test(prior, &update.update_bytes);
        update.metadata.first_seen = structs;
        if update.metadata.canonical_version == Some(2) {
            update.metadata.first_seen_deletes = Some(deletes);
        }
    }

    fn snapshot(metadata: &mut AdmittedLiveUpdateMetadata, declaration: Option<AgentDeclaration>) {
        metadata.canonical_version = Some(2);
        metadata.author_snapshot =
            Some(declaration.into_iter().map(LiveAuthorEntry::from).collect());
        metadata.first_seen_deletes = Some(vec![]);
    }

    #[test]
    fn declared_delivery_replays_after_reopen_and_refuses_a_changed_declaration() {
        let (dir, mut store, mut cache, _owner, handle) = fixture();
        let source = Ydoc::wire();
        let mut agent = event("agent", 1, source.plaintext_insert(0, "agent"));
        snapshot(&mut agent.metadata, declared("trip-agent 旅行"));
        let person = event("person", 2, source.plaintext_insert(5, " person"));
        let first = ack(apply(&mut store, &mut cache, &handle, agent.clone()));
        ack(apply(&mut store, &mut cache, &handle, person.clone()));
        let refused =
            |store: &mut EngineStore, cache: &mut WriterDocCache, update: &AdmittedLiveUpdate| {
                apply_committed(
                    store,
                    cache,
                    &handle,
                    update.clone(),
                    &NoFaults,
                    100_000_000,
                    |_, _, _, _| Ok(()),
                )
            };
        let mut changed = vec![agent.clone(), agent.clone(), agent.clone(), person.clone()];
        snapshot(&mut changed[0].metadata, declared("other-agent"));
        snapshot(&mut changed[1].metadata, None);
        if let LiveAuthorEntry::Agent { depth, .. } =
            &mut changed[2].metadata.author_snapshot.as_mut().unwrap()[0]
        {
            *depth = Some(2);
        }
        snapshot(&mut changed[3].metadata, declared("trip-agent 旅行"));
        store = reopen(store, &dir);
        for update in &changed {
            assert!(matches!(
                refused(&mut store, &mut cache, update),
                Err(ApplicationError::Conflict)
            ));
        }
        let mut expected = first;
        expected.application_replayed = true;
        assert_eq!(ack(apply(&mut store, &mut cache, &handle, agent)), expected);
        assert!(ack(apply(&mut store, &mut cache, &handle, person)).application_replayed);
        let stored: String = store.read_with(|conn| conn.query_row(
            "SELECT admitted_metadata_json FROM live_device_update_applications WHERE delivery_id='agent'", [], |row| row.get(0)
        )).unwrap();
        let metadata: AdmittedLiveUpdateMetadata = serde_json::from_str(&stored).unwrap();
        assert_eq!(metadata.admitted_declaration(), declared("trip-agent 旅行"));
        store.write_with(&NoFaults, |tx| {
            tx.execute("UPDATE live_device_update_applications SET admitted_metadata_json='{}' WHERE delivery_id='agent'", []).unwrap();
            Ok::<_, StorageError>(())
        }).unwrap();
        assert!(matches!(
            refused(&mut store, &mut cache, &changed[1]),
            Err(ApplicationError::Corrupt)
        ));
    }

    #[test]
    fn automation_snapshot_requires_exact_draft_provenance() {
        let mut metadata = event("owner", 1, Ydoc::wire().plaintext_insert(0, "x")).metadata;
        let declaration = dohc_engine_domain::AutomationDeclaration {
            automation_id: "collection:Tasks#mark".into(),
            attribution: dohc_engine_domain::ChangeAttribution {
                actor_kind: dohc_engine_domain::ChangeActorKind::Automation,
                on_behalf_of: Some("presser".into()),
                depth: 1,
                run: None,
                agent_run_id: None,
            },
        };
        snapshot(&mut metadata, None);
        assert!(!metadata.matches_automation_declaration(Some(&declaration)));
        metadata.author_snapshot = Some(vec![LiveAuthorEntry::Automation {
            automation_id: declaration.automation_id.clone(),
            attribution: declaration.attribution.clone(),
        }]);
        metadata.validate_extensions().unwrap();
        assert!(metadata.matches_automation_declaration(Some(&declaration)));
        assert!(!metadata.matches_automation_declaration(None));
        let mut changed = declaration.clone();
        changed.attribution.on_behalf_of = Some("other".into());
        assert!(!metadata.matches_automation_declaration(Some(&changed)));
        metadata
            .author_snapshot
            .as_mut()
            .unwrap()
            .push(LiveAuthorEntry::from(declared("agent").unwrap()));
        assert!(metadata.validate_extensions().is_err());
    }

    fn warm_cache(store: &mut EngineStore, cache: &mut WriterDocCache) {
        durable::record_local_update(
            store,
            cache,
            &key(),
            &Ydoc::wire().plaintext_insert(0, "warm"),
            durable::LocalAppend::default(),
            &NoFaults,
            1,
            |_, _, _| Ok(()),
        )
        .unwrap();
        assert!(store
            .read_with(|conn| cache
                .doc_for_consumer(conn, &key())
                .map(|doc| doc.is_some()))
            .unwrap());
    }

    #[test]
    fn populated_verified_backup_restores_application_fragments_and_compacted_replay() {
        use dohc_engine_storage::backup::{create_verified_backup, BackupOutcome, FreeSpaceProbe};
        struct Space;
        impl FreeSpaceProbe for Space {
            fn available_bytes(&self, _: &std::path::Path) -> Result<u64, StorageError> {
                Ok(u64::MAX)
            }
        }
        let (dir, mut store, mut cache, _owner, handle) = fixture();
        let mut update = event("backup", 1, Ydoc::wire().plaintext_insert(0, "durable"));
        update.metadata.first_seen = vec![LiveUpdateStructRange {
            client_id: 17,
            start_clock: 0,
            end_clock: 7,
        }];
        update.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Named {
            principal_id: "person".into(),
            grant_id: "grant".into(),
            grant_generation: 3,
        };
        let first = ack(apply(&mut store, &mut cache, &handle, update.clone()));
        let mut other_owner = ApplicationOwner::new("workspace-1".into()).unwrap();
        let other_handle = other_owner
            .register(&mut store, "relay-B".into(), coordinate("other"), binding())
            .unwrap();
        ack(apply(&mut store, &mut cache, &other_handle, update.clone()));
        durable::maybe_compact(&mut store, &key(), 0, &NoFaults, 30).unwrap();
        let BackupOutcome::Verified(record) = create_verified_backup(
            &store,
            &dir.join("recovery"),
            "populated",
            "test",
            40,
            &Space,
            &NoFaults,
        )
        .unwrap() else {
            panic!("backup interrupted");
        };
        let mut restored = EngineStore::open(&record.backup_path, 50).unwrap();
        for table in [
            "live_device_application_bindings",
            "live_device_update_applications",
            "live_device_application_first_seen",
        ] {
            assert_eq!(count(&restored, table), 2);
        }
        assert_eq!(count(&restored, "ydoc_updates"), 0);
        assert_eq!(
            document(&restored).encode_full_state(),
            document(&store).encode_full_state()
        );
        let mut restored_owner = ApplicationOwner::new("workspace-1".into()).unwrap();
        let restored_handle = restored_owner
            .register(
                &mut restored,
                "relay-A".into(),
                coordinate("restored"),
                binding(),
            )
            .unwrap();
        let replay = ack(apply(
            &mut restored,
            &mut WriterDocCache::new(),
            &restored_handle,
            update.clone(),
        ));
        assert!(replay.application_replayed);
        assert_eq!(replay.local_ydoc_sequence, first.local_ydoc_sequence);
        let restored_other = restored_owner
            .register(
                &mut restored,
                "relay-B".into(),
                coordinate("restored-other"),
                binding(),
            )
            .unwrap();
        assert!(
            ack(apply(
                &mut restored,
                &mut WriterDocCache::new(),
                &restored_other,
                update
            ))
            .application_replayed
        );
    }

    #[test]
    fn relay_namespaces_isolate_delivery_cursor_and_fragment_identity() {
        let (_dir, mut store, mut cache, _owner, handle) = fixture();
        let mut update = event("same-delivery", 1, Ydoc::wire().plaintext_insert(0, "x"));
        update.metadata.first_seen = vec![LiveUpdateStructRange {
            client_id: 5,
            start_clock: 0,
            end_clock: 1,
        }];
        ack(apply(&mut store, &mut cache, &handle, update.clone()));
        let mut other = ApplicationOwner::new("workspace-1".into()).unwrap();
        let other_handle = other
            .register(&mut store, "relay-B".into(), coordinate("B"), binding())
            .unwrap();
        assert!(
            !ack(apply(&mut store, &mut cache, &other_handle, update.clone())).application_replayed
        );
        assert_eq!(count(&store, "live_device_update_applications"), 2);
        assert_eq!(count(&store, "live_device_application_first_seen"), 2);
        let mut collision = update.clone();
        collision.metadata.accepted.receipt.delivery_id = "different".into();
        assert!(matches!(
            apply_committed(
                &mut store,
                &mut cache,
                &handle,
                collision,
                &NoFaults,
                100_000_000,
                |_, _, _, _| Ok(())
            ),
            Err(ApplicationError::Conflict)
        ));
        store.write_with(&NoFaults, |tx| {
            assert!(tx.execute("INSERT INTO live_device_application_first_seen VALUES ('relay-C','workspace-1','same-delivery',0,5,0,1)",[]).is_err());
            Ok::<_,StorageError>(())
        }).unwrap();
        assert!(ack(apply(&mut store, &mut cache, &other_handle, update)).application_replayed);
    }

    #[test]
    fn every_immutable_accepted_field_prevents_a_conflicting_replay() {
        let (_dir, mut store, mut cache, _owner, handle) = fixture();
        let mut original = event("immutable", 1, Ydoc::wire().plaintext_insert(0, "x"));
        original.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Named {
            principal_id: "person".into(),
            grant_id: "grant".into(),
            grant_generation: 1,
        };
        ack(apply(&mut store, &mut cache, &handle, original.clone()));
        for (pointer, value) in [
            (
                "/accepted/receipt/deliveryId",
                serde_json::json!("different"),
            ),
            ("/accepted/receipt/journalCursor", serde_json::json!(2)),
            ("/accepted/receipt/acceptingHostEpoch", serde_json::json!(2)),
            (
                "/accepted/binding/workspaceId",
                serde_json::json!("different"),
            ),
            (
                "/accepted/binding/mainVersionId",
                serde_json::json!("different"),
            ),
            ("/accepted/binding/objectId", serde_json::json!("different")),
            (
                "/accepted/binding/lineageClaimId",
                serde_json::json!("different"),
            ),
            (
                "/accepted/binding/currentPath",
                serde_json::json!("notes/b.md"),
            ),
            (
                "/accepted/binding/selectorPaths",
                serde_json::json!(["notes/b.md"]),
            ),
            (
                "/accepted/binding/restoreFenceGeneration",
                serde_json::json!(8),
            ),
            (
                "/accepted/authority/principalKind",
                serde_json::json!("link"),
            ),
            (
                "/accepted/authority/principalId",
                serde_json::json!("different"),
            ),
            (
                "/accepted/authority/grantId",
                serde_json::json!("different"),
            ),
            ("/accepted/authority/grantGeneration", serde_json::json!(2)),
            ("/accepted/receivedAtMs", serde_json::json!(11)),
            (
                "/firstSeen",
                serde_json::json!([{"clientId":1,"startClock":0,"endClock":1}]),
            ),
        ] {
            let mut metadata = serde_json::to_value(&original.metadata).unwrap();
            *metadata.pointer_mut(pointer).unwrap() = value;
            let changed = AdmittedLiveUpdate::from_committed_metadata(
                metadata,
                original.update_bytes.clone(),
            )
            .unwrap();
            assert!(
                !matches!(
                    apply_committed(
                        &mut store,
                        &mut cache,
                        &handle,
                        changed,
                        &NoFaults,
                        100_000_000,
                        |_, _, _, _| Ok(())
                    ),
                    Ok(ApplicationResult::Applied(..))
                ),
                "{pointer}"
            );
        }
        let mut changed_bytes = original.clone();
        changed_bytes.update_bytes = vec![0, 0];
        changed_bytes.metadata.accepted.receipt.update_digest =
            hex_sha256(&changed_bytes.update_bytes);
        assert!(matches!(
            apply_committed(
                &mut store,
                &mut cache,
                &handle,
                changed_bytes,
                &NoFaults,
                100_000_000,
                |_, _, _, _| Ok(())
            ),
            Err(ApplicationError::Conflict)
        ));
        assert_eq!(count(&store, "ydoc_updates"), 1);
        assert_eq!(count(&store, "live_device_update_applications"), 1);
        assert!(ack(apply(&mut store, &mut cache, &handle, original)).application_replayed);
    }

    #[test]
    fn crash_before_commit_and_after_commit_before_ack_recover_distinctly() {
        use dohc_engine_storage::FaultPoint;
        for point in [
            FaultPoint::StorageBeforePersist,
            FaultPoint::StorageAfterCommitBeforeAck,
        ] {
            let (dir, mut store, mut cache, _owner, handle) = fixture();
            warm_cache(&mut store, &mut cache);
            let update = event("crash", 1, Ydoc::wire().plaintext_insert(0, "x"));
            assert!(matches!(
                apply_committed(
                    &mut store,
                    &mut cache,
                    &handle,
                    update.clone(),
                    &Crash(point),
                    100_000_000,
                    |_, _, _, _| Ok(())
                ),
                Err(ApplicationError::Interrupted)
            ));
            assert!(store
                .read_with(|conn| cache
                    .doc_for_consumer(conn, &key())
                    .map(|doc| doc.is_none()))
                .unwrap());
            store = reopen(store, &dir);
            let committed = point == FaultPoint::StorageAfterCommitBeforeAck;
            assert_eq!(
                count(&store, "live_device_update_applications"),
                i64::from(committed)
            );
            let result = ack(apply(&mut store, &mut cache, &handle, update));
            assert_eq!(result.application_replayed, committed);
            assert_eq!(count(&store, "live_device_update_applications"), 1);
        }
    }

    fn field_history_fixture() -> (
        ScratchDir,
        EngineStore,
        WriterDocCache,
        ApplicationOwner,
        ApplicationHandle,
    ) {
        use dohc_engine_domain::{
            AutomationChangeKind, AutomationSubscription, VersionedTextStore, WriteText,
        };
        let dir = ScratchDir::new_named("live-device-application-claims").unwrap();
        let mut store = EngineStore::open(&dir.join("engine.db"), 0).unwrap();
        let mut versions = VersionedTextStore::new(&mut store);
        versions
            .ensure_main_version("workspace-1", "main", 0, &NoFaults)
            .unwrap();
        for (object_id, path, text) in [
            (
                "schema-object",
                "notes/collection.yaml",
                "fields:\n  status:\n    type: text\n",
            ),
            (
                "object-1",
                "notes/a.md",
                "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nstatus: open\n---\n",
            ),
        ] {
            versions
                .write_text(
                    &WriteText {
                        workspace_id: "workspace-1".into(),
                        version_id: "main".into(),
                        object_id: object_id.into(),
                        path: path.into(),
                        text: text.into(),
                        moment_id: format!("moment:{object_id}"),
                        metadata_origin: "test".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 1,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .unwrap();
        }
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_domain::reconcile_collections_in_tx(tx, "workspace-1", "main")?;
                dohc_engine_domain::subscribe_automation_in_tx(
                    tx,
                    "workspace-1",
                    &AutomationSubscription {
                        automation_id: "collection:notes#watch".into(),
                        prefix: "notes".into(),
                        kinds: vec![AutomationChangeKind::Changed],
                        fields: None,
                    },
                    1,
                )
            })
            .unwrap();
        durable::ensure_marker(
            &mut store,
            &key(),
            ContentKind::Richdoc,
            Regime::Replicated,
            &NoFaults,
            0,
        )
        .unwrap();
        store.write_with(&NoFaults, |tx| {
            put_binary_blob_with_sha(tx,&Ydoc::wire().encode_full_state(),&binding().lineage_claim_id).unwrap();
            tx.execute("UPDATE ydoc_docs SET lineage_claim_id=?1,lineage_claim_status='exact',path='notes/a.md'",[binding().lineage_claim_id]).unwrap();
            Ok::<_,StorageError>(())
        }).unwrap();
        let mut owner = ApplicationOwner::new("workspace-1".into()).unwrap();
        let handle = owner
            .register(
                &mut store,
                "relay-A".into(),
                coordinate("connection-1"),
                binding(),
            )
            .unwrap();
        let cache = WriterDocCache::new();

        (dir, store, cache, owner, handle)
    }

    fn account_frame(
        delivery: &str,
        cursor: i64,
        bytes: Vec<u8>,
        agent: bool,
    ) -> AdmittedLiveUpdate {
        let mut update = event(delivery, cursor, bytes);
        update.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Named {
            principal_id: "guest-1".into(),
            grant_id: "grant-1".into(),
            grant_generation: 1,
        };
        update.metadata.canonical_version = Some(2);
        update.metadata.first_seen_deletes = Some(vec![]);
        let mut authors = vec![LiveAuthorEntry::Human {
            human_id: "guest-1".into(),
            human_name: "Ana".into(),
        }];
        if agent {
            authors.push(LiveAuthorEntry::Agent {
                agent_id: "agent-1".into(),
                agent_name: Some("Helper".into()),
                on_behalf_of: Some("guest-1".into()),
                depth: Some(0),
            });
        }
        update.metadata.author_snapshot = Some(authors);
        update
    }

    fn newest_field_author(
        store: &EngineStore,
    ) -> (Option<String>, Option<String>, Option<String>) {
        store.read_with(|conn| conn.query_row(
            "SELECT actor_kind,author_origin_id,on_behalf_of FROM collection_field_history ORDER BY history_id DESC LIMIT 1",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )).unwrap()
    }

    fn link_frame(delivery: &str, cursor: i64, bytes: Vec<u8>) -> AdmittedLiveUpdate {
        let mut update = account_frame(delivery, cursor, bytes, false);
        update.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Link {
            principal_id: "private-holder-1".into(),
            grant_id: "link-1".into(),
            grant_generation: 2,
        };
        update.metadata.author_snapshot = Some(vec![LiveAuthorEntry::Link {
            public_principal_id: "public-holder-1".into(),
            label: "Self claimed".into(),
        }]);
        update
    }

    fn removals_merging(
        order: &[&str],
        line: Vec<u8>,
        typed: Vec<u8>,
        own: Vec<u8>,
        deleted: Vec<u8>,
    ) -> Vec<(String, Option<String>, bool)> {
        let (_dir, mut store, mut cache, _owner, handle) = field_history_fixture();
        let relay = Ydoc::with_client_id(9);
        let mut frames = vec![("line", line)];
        for name in order {
            let bytes = match *name {
                "typed" => typed.clone(),
                "own" => own.clone(),
                "deleted" => deleted.clone(),
                other => panic!("no frame {other}"),
            };
            frames.push((name, bytes));
        }
        for (cursor, (name, bytes)) in frames.into_iter().enumerate() {
            let mut frame = account_frame(name, cursor as i64 + 1, bytes.clone(), false);
            if name == "deleted" {
                frame.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Named {
                    principal_id: "guest-2".into(),
                    grant_id: "grant-2".into(),
                    grant_generation: 1,
                };
                frame.metadata.author_snapshot = Some(vec![LiveAuthorEntry::Human {
                    human_id: "guest-2".into(),
                    human_name: "Ben".into(),
                }]);
            }
            sees(&mut frame, &relay);
            relay.apply(&bytes).unwrap();
            ack(apply(&mut store, &mut cache, &handle, frame));
        }
        let removals = store
            .read_with(|conn| dohc_engine_domain::merge_removals_in(conn, "workspace-1"))
            .unwrap();
        removals
            .into_iter()
            .map(|removal| {
                let author: Option<String> = store
                    .read_with(|conn| {
                        conn.query_row(
                            "SELECT author_json FROM moments WHERE moment_id=?1",
                            [&removal.moment_id],
                            |row| row.get(0),
                        )
                    })
                    .unwrap();
                assert_eq!(removal.object_id, "object-1");
                assert_eq!(removal.author_known, author.is_some());
                (removal.quote, author, removal.author_known)
            })
            .collect()
    }

    #[test]
    fn typing_a_collaborator_never_saw_survives_their_delete_in_a_format_two_note() {
        let fold = |doc: &Ydoc, file: &str| {
            doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, file)
                .unwrap()
        };
        let ana = Ydoc::with_client_id(2);
        use yrs::{Map as _, ReadTxn as _, Transact as _};
        let marked = yrs::Doc::new();
        let meta = marked.get_or_insert_map("meta");
        meta.insert(&mut marked.transact_mut(), "schemaVersion", 2.0);
        let marked = marked
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        ana.apply(&marked).unwrap();
        fold(&ana, "Hello\n\nKeep\n");
        let line = ana.encode_full_state();
        let ben = Ydoc::with_client_id(3);
        ben.apply(&line).unwrap();
        let typed = fold(&ana, "Hello world\n\nKeep\n");
        let deleted = fold(&ben, "Keep\n");
        for order in [["typed", "deleted"], ["deleted", "typed"]] {
            let merged = Ydoc::wire();
            merged.apply(&line).unwrap();
            for name in order {
                merged
                    .apply(if name == "typed" { &typed } else { &deleted })
                    .unwrap();
            }
            let read = merged.project(ContentKind::Richdoc).unwrap().content;
            assert!(read.contains("world") && read.contains("Keep"), "{read:?}");
            assert!(!read.contains("Hello"), "{read:?}");
            let removals = removals_merging(
                &order,
                line.clone(),
                typed.clone(),
                Vec::new(),
                deleted.clone(),
            );
            assert_eq!(removals, vec![]);
        }
    }

    #[test]
    #[ignore = "manual per-frame timing, 30 accepted link field edits"]
    fn field_history_link_frame_cost() {
        let (_dir, mut store, mut cache, _owner, handle) = field_history_fixture();
        let source = Ydoc::wire();
        let mut samples = Vec::new();
        for cursor in 1..=35 {
            let update = link_frame(
                &format!("cost-{cursor}"),
                cursor,
                source
                    .frontmatter_set("status", &format!("value-{cursor}"))
                    .unwrap(),
            );
            let start = std::time::Instant::now();
            ack(apply(&mut store, &mut cache, &handle, update));
            if cursor > 5 {
                samples.push(start.elapsed().as_nanos());
            }
        }
        samples.sort_unstable();
        println!(
            "field_history_link_frame_cost: n={} median_ns={}",
            samples.len(),
            (samples[14] + samples[15]) / 2
        );
    }

    #[test]
    fn field_history_credits_a_personal_agent_alone_on_behalf_of_its_owner() {
        let (_dir, mut store, mut cache, _owner, handle) = field_history_fixture();
        let mut update = account_frame(
            "personal",
            1,
            Ydoc::wire().frontmatter_set("status", "done").unwrap(),
            false,
        );
        update.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Personal {
            principal_id: "p-agent-1".into(),
        };
        update.metadata.author_snapshot = Some(vec![LiveAuthorEntry::Agent {
            agent_id: "p-agent-1".into(),
            agent_name: Some("Helper".into()),
            on_behalf_of: Some("owner-1".into()),
            depth: None,
        }]);
        sees(&mut update, &Ydoc::wire());
        ack(apply(&mut store, &mut cache, &handle, update.clone()));
        assert_eq!(
            newest_field_author(&store),
            (
                Some("agent".into()),
                Some("p-agent-1".into()),
                Some("owner-1".into())
            )
        );
        assert!(ack(apply(&mut store, &mut cache, &handle, update)).application_replayed);
        let authors = store
            .read_with(|conn| crate::author_coverage::interval_in(conn, &key(), 1))
            .unwrap()
            .json();
        // No person stands beside the agent.
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&authors).unwrap(),
            serde_json::json!([
                {"kind":"agent","agentId":"p-agent-1","agentName":"Helper","onBehalfOf":"owner-1"}
            ])
        );
    }

    #[test]
    fn field_history_without_a_confirmed_account_stays_unattributed() {
        for kind in [
            "wrong-person",
            "wrong-agent-person",
            "wrong-link-agent-principal",
        ] {
            let (_dir, mut store, mut cache, _owner, handle) = field_history_fixture();
            let mut update = account_frame(
                kind,
                1,
                Ydoc::wire().frontmatter_set("status", "done").unwrap(),
                true,
            );
            match kind {
                "wrong-person" => {
                    update.metadata.author_snapshot = Some(vec![LiveAuthorEntry::Human {
                        human_id: "client-declared".into(),
                        human_name: "False name".into(),
                    }]);
                }
                "wrong-agent-person" => {
                    if let LiveAuthorEntry::Agent { on_behalf_of, .. } =
                        &mut update.metadata.author_snapshot.as_mut().unwrap()[1]
                    {
                        *on_behalf_of = Some("client-declared".into());
                    }
                }
                "wrong-link-agent-principal" => {
                    update.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Link {
                        principal_id: "holder-1".into(),
                        grant_id: "link-1".into(),
                        grant_generation: 1,
                    };
                    update.metadata.author_snapshot = Some(vec![
                        LiveAuthorEntry::Link {
                            public_principal_id: "public-1".into(),
                            label: "Self claimed".into(),
                        },
                        LiveAuthorEntry::Agent {
                            agent_id: "agent-1".into(),
                            agent_name: None,
                            on_behalf_of: Some("holder-1".into()),
                            depth: None,
                        },
                    ]);
                }
                _ => unreachable!(),
            }
            ack(apply(&mut store, &mut cache, &handle, update));
            assert_eq!(newest_field_author(&store), (None, None, None), "{kind}");
        }
    }

    #[test]
    #[ignore = "manual per-frame timing, 30 accepted field edits"]
    fn field_history_frame_cost() {
        let (_dir, mut store, mut cache, _owner, handle) = field_history_fixture();
        let source = Ydoc::wire();
        let mut samples = Vec::new();
        for cursor in 1..=35 {
            let update = account_frame(
                &format!("cost-{cursor}"),
                cursor,
                source
                    .frontmatter_set("status", &format!("value-{cursor}"))
                    .unwrap(),
                true,
            );
            let start = std::time::Instant::now();
            ack(apply(&mut store, &mut cache, &handle, update));
            if cursor > 5 {
                samples.push(start.elapsed().as_nanos());
            }
        }
        samples.sort_unstable();
        println!(
            "field_history_frame_cost: n={} median_ns={}",
            samples.len(),
            (samples[14] + samples[15]) / 2
        );
    }
}
