use serde::{Deserialize, Serialize};

/// JavaScript's largest exactly representable integer. Every sequence crossing
/// the relay trait boundary is validated against this value.
pub const MAX_WIRE_INTEGER: i64 = (1_i64 << 53) - 1;
/// One PAGE of the continuous replication lane. Not the submit bound.
pub const MAX_PUSH_OPS_PER_BATCH: usize = 500;
/// Where an append stops taking ops. A workspace's stays within it unless its
/// first op alone is larger, and a share's can pass it by one op. It counts the
/// ops, not the references sent beside them. An append goes in one request,
/// which must finish in the 10 seconds a push leaves for it
/// (`PUSH_PRE_APPEND_BUDGET`): 512 KiB does at 0.42 Mbit/s, and a batch that
/// doesn't would be sent again unchanged. The relay itself takes 21 MiB.
pub(crate) const MAX_PUSH_BATCH_BYTES: usize = 512 * 1024;
/// What an op adds to an append beside its kind and payload, rounded up.
const PUSH_OP_OVERHEAD_BYTES: usize = 128;

pub(crate) fn push_op_bytes(op_kind: &str, payload_bytes: usize) -> usize {
    op_kind.len() + payload_bytes + PUSH_OP_OVERHEAD_BYTES
}
pub const MAX_PULL_OPS: usize = 500;
/// How many net-changed files one share submit carries.
///
/// Measured, not guessed (`AGENTS.md`, "Measure limits that reject work"):
/// healthy work reaches 1,434 changed files (one share of a repository-sized
/// folder), a week of ordinary work nets 519, and the relay stays linear past
/// 5,000. 2,500 is 1.7x above the measured healthy maximum with 4x margin
/// below where the relay starts to cost real time. The evidence is in
/// the share-submit bound test in packages/security-contract.
///
/// Must equal `MAX_SHARE_PROPOSAL_OPS` in
/// `packages/security-contract/src/shareProposalBound.ts`, which is what the
/// relay route enforces. `the_submit_bound_matches_the_relay_contract`
/// (`tests.rs`) reads that file and fails if the two drift.
pub const MAX_SHARE_PROPOSAL_OPS: usize = 2_500;
pub const MAX_BLOB_HAVE_BATCH: usize = 2_000;
/// Matches `services/sync-relay`'s per-operation canonical JSON limit.
pub const MAX_PAYLOAD_JSON_BYTES: usize = 256 * 1024;
pub(crate) const MAX_PULL_PAGES_PER_PASS: usize = 16;
pub(crate) const MAX_PULL_OPS_PER_PASS: usize = MAX_PULL_OPS;
pub(crate) const MAX_IDENTIFIER_BYTES: usize = 512;
pub(crate) const MAX_OP_KIND_BYTES: usize = 128;

/// One coordinate-addressed replication operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplicationEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settlement_admission: Option<SettlementAdmission>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admitted_author_snapshot: Option<serde_json::Value>,
    pub workspace_id: String,
    pub origin_id: String,
    pub origin_seq: i64,
    /// Global workspace-log position. Pull must supply it; push envelopes have
    /// no relay position before the relay commits them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_seq: Option<i64>,
    pub op_kind: String,
    pub payload: serde_json::Value,
    pub recorded_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", deny_unknown_fields)]
pub enum SettlementAdmission {
    Accepted {
        #[serde(rename = "settlementId")]
        settlement_id: String,
    },
    Refused {
        #[serde(rename = "settlementId")]
        settlement_id: String,
        reason: String,
    },
}
impl ReplicationEnvelope {
    pub(crate) fn validate(&self) -> Result<(), crate::SyncError> {
        bounded(
            &self.workspace_id,
            "workspace_id must be non-empty and bounded",
        )?;
        bounded(&self.origin_id, "origin_id must be non-empty and bounded")?;
        if self.origin_seq < 0 || self.origin_seq > MAX_WIRE_INTEGER {
            return Err(crate::SyncError::InvalidInput {
                reason: "origin_seq is outside the wire integer range",
            });
        }
        if self
            .relay_seq
            .is_some_and(|relay_seq| !(0..=MAX_WIRE_INTEGER).contains(&relay_seq))
        {
            return Err(crate::SyncError::InvalidInput {
                reason: "relay_seq is outside the wire integer range",
            });
        }
        if self.op_kind.is_empty() || self.op_kind.len() > MAX_OP_KIND_BYTES {
            return Err(crate::SyncError::InvalidInput {
                reason: "op_kind must be non-empty and bounded",
            });
        }
        let encoded =
            serde_json::to_vec(&self.payload).map_err(|_| crate::SyncError::InvalidInput {
                reason: "payload is not valid JSON",
            })?;
        if encoded.len() > MAX_PAYLOAD_JSON_BYTES {
            return Err(crate::SyncError::InvalidInput {
                reason: "payload exceeds the relay limit",
            });
        }
        Ok(())
    }

    pub(crate) fn payload_json(&self) -> Result<String, crate::SyncError> {
        serde_json::to_string(&self.payload).map_err(|_| crate::SyncError::InvalidInput {
            reason: "payload is not valid JSON",
        })
    }
}

/// The clause of `bounded` a value breaks, phrased for a refusal whose reader
/// never sees the value. `None` when the value passes.
///
/// `bounded` is written in terms of this so the rule and the report of which
/// part of it fired cannot drift apart. Reporting the length clause for an id
/// that is short but carries a control byte tells the reader a bound the id
/// satisfies, which reads as a contradiction and hides the real cause.
pub(crate) fn unbounded_clause(value: &str) -> Option<String> {
    if value.is_empty() {
        return Some("it is empty".to_owned());
    }
    if value.len() > MAX_IDENTIFIER_BYTES {
        return Some(format!(
            "at most {MAX_IDENTIFIER_BYTES} bytes, offered {} bytes",
            value.len()
        ));
    }
    if value.bytes().any(|byte| byte.is_ascii_control()) {
        return Some("it carries a control byte".to_owned());
    }
    None
}

pub(crate) fn bounded(value: &str, reason: &'static str) -> Result<(), crate::SyncError> {
    if unbounded_clause(value).is_some() {
        return Err(crate::SyncError::InvalidInput { reason });
    }
    Ok(())
}
