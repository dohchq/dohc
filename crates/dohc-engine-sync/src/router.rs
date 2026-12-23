use dohc_engine_collab::WriterDocCache;
use dohc_engine_storage::{EngineStore, FaultInjector};

use crate::{ApplyOutcome, ConflictApplyResult, LeaseProbe, ReplicationEnvelope, SyncError};

/// What one routed envelope produced beyond "it applied". A Y.Doc update
/// parked behind a live lease has its exact coordinate committed to
/// `ydoc_deferred_updates` with the ack, and lease
/// teardown/open (or the next non-leased update) replays it through
/// `drain_deferred_ydoc_for_key`. It requires no caller action, so the router
/// deliberately does not carry its transient `YdocApplyResult`. A terminal
/// refusal discovered by that drain is different and remains attached to the
/// routed outcome until the relay cursor commits.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RoutedApply {
    pub conflict: Option<ConflictApplyResult>,
    pub conflicts_opened: i64,
    pub materialization_changes: Vec<crate::MomentMaterializationChange>,
    pub record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    /// Group automation claims the applied messages took, for the
    /// post-commit `automation.claimed` wake.
    pub automation_claims: Vec<dohc_engine_domain::AutomationClaim>,
}

pub(crate) fn redelivered_materialization_changes(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<Vec<crate::MomentMaterializationChange>, SyncError> {
    match envelope.op_kind.as_str() {
        "moment.append" => {
            crate::moment_apply::redelivered_materialization_changes(store, envelope)
        }
        "ydoc.update" => crate::ydoc_apply::redelivered_materialization_changes(store, envelope),
        "conflict.resolve" => {
            crate::conflict_apply::redelivered_materialization_changes(store, envelope)
        }
        "secret.file.put" | "secret.file.delete" | "secret.version.fork" => {
            crate::secret_apply::redelivered_materialization_changes(store, envelope)
        }
        _ => Ok(Vec::new()),
    }
}

pub(crate) fn redelivered_conflicts_opened(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<i64, SyncError> {
    match envelope.op_kind.as_str() {
        "conflict.open" => crate::conflict_apply::redelivered_conflicts_opened(store, envelope),
        "moment.append" => crate::moment_apply::redelivered_conflicts_opened(store, envelope),
        "ydoc.update" => crate::ydoc_apply::redelivered_conflicts_opened(store, envelope),
        _ => Ok(0),
    }
}

#[derive(Clone, Copy)]
enum OwnedRoute {
    Chat,
    Secret,
    Ydoc,
    LiveAudit,
    Conflict,
    Workspace,
    Version,
    Moment,
    RelayRefused,
}

const OWNED_OP_ROUTES: &[(&str, OwnedRoute)] = &[
    ("chat.channel.create", OwnedRoute::Chat),
    ("chat.thread.create", OwnedRoute::Chat),
    ("chat.message.append", OwnedRoute::Chat),
    // Only the relay writes these: a deleted message's line at its coordinate,
    // and the delete from a `relay:message-delete:` origin.
    ("chat.message.tombstone", OwnedRoute::Chat),
    ("chat.message.delete", OwnedRoute::Chat),
    ("chat.decision.set", OwnedRoute::Chat),
    ("chat.attachment.add", OwnedRoute::Chat),
    ("chat.reaction.set", OwnedRoute::Chat),
    ("chat.follow.set", OwnedRoute::Chat),
    ("chat.feed.read.set", OwnedRoute::Chat),
    ("chat.thread.read.set", OwnedRoute::Chat),
    ("secret.file.put", OwnedRoute::Secret),
    ("secret.file.delete", OwnedRoute::Secret),
    ("secret.version.fork", OwnedRoute::Secret),
    ("ydoc.update", OwnedRoute::Ydoc),
    ("live.audit.base", OwnedRoute::LiveAudit),
    ("live.audit.application", OwnedRoute::LiveAudit),
    ("live.audit.settlement", OwnedRoute::LiveAudit),
    ("conflict.open", OwnedRoute::Conflict),
    ("conflict.resolve", OwnedRoute::Conflict),
    ("workspace.init", OwnedRoute::Workspace),
    ("version.create", OwnedRoute::Version),
    ("moment.append", OwnedRoute::Moment),
    // The relay's record of a coordinate it refused. It changes nothing and
    // only takes its origin's sequence.
    ("relay.refused", OwnedRoute::RelayRefused),
];

/// Whether this engine knows the op kind at all.
///
/// The share boundary asks so it can tell two refusals apart: a known kind a
/// share does not carry is a scope decision, and a kind this engine cannot
/// interpret is not — no grant admits it, and only the sender can fix it.
/// One list answers both, so a new op kind cannot drift into the wrong class.
pub(crate) fn is_owned_op_kind(kind: &str) -> bool {
    OWNED_OP_ROUTES.iter().any(|(owned, _)| *owned == kind)
}

/// The kinds this build knows to be owner-private: each changes only the named
/// account's own state, and each routes to the chat applier. Only these replay
/// from the log after an earlier build kept them quietly, so a content kind
/// never does. The relay registers the same kinds with `ownerPrivate: true`.
pub(crate) const OWNER_PRIVATE_KINDS: &[&str] = &["chat.feed.read.set", "chat.thread.read.set"];

#[cfg(test)]
pub(crate) fn routes_to_chat(kind: &str) -> bool {
    OWNED_OP_ROUTES
        .iter()
        .any(|(owned, route)| *owned == kind && matches!(route, OwnedRoute::Chat))
}

pub fn apply_replication_envelope(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
) -> Result<ApplyOutcome<RoutedApply>, SyncError> {
    apply_replication_envelope_in_batch(
        store,
        cache,
        envelope,
        faults,
        leases,
        false,
        None,
        &Default::default(),
        &[],
    )
}

/// `relay_namespace` names the feed a pull read `envelope` from, when the
/// pull's trusted configuration names one. `unadmitted` holds the pull's
/// documents whose base the relay can admit only after `envelope`. `pulled`
/// is the pull's work, `envelope` among it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_replication_envelope_in_batch(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
    batch_inactive: bool,
    relay_namespace: Option<&str>,
    unadmitted: &crate::ydoc_apply::UnadmittedBases,
    pulled: &[ReplicationEnvelope],
) -> Result<ApplyOutcome<RoutedApply>, SyncError> {
    if envelope
        .origin_id
        .starts_with(crate::moment_apply::COLLECTION_FILE_ORIGIN_PREFIX)
        && envelope.op_kind != "moment.append"
    {
        // Only a moment.append passes the direct-write author's path check, so no
        // other operation, such as a conflict resolution, may use this origin.
        return plain(crate::apply_envelope_with(
            store,
            envelope,
            faults,
            |_tx, _op| {
                Err(SyncError::InvalidInput {
                    reason: "relay collection-file origin carries only moment.append",
                })
            },
        ));
    }
    if envelope
        .origin_id
        .starts_with(crate::moment_apply::PERSONAL_COLLECTION_ORIGIN_PREFIX)
        && envelope.op_kind != "moment.append"
    {
        // A personal agent's Collection writes are moments only; moment apply
        // checks each one's author and path against the origin.
        return plain(crate::apply_envelope_with(
            store,
            envelope,
            faults,
            |_tx, _op| {
                Err(SyncError::InvalidInput {
                    reason: "relay personal-collection origin carries only moment.append",
                })
            },
        ));
    }
    if dohc_engine_domain::chats::replicated_source_origin(&envelope.origin_id)
        .starts_with(dohc_engine_domain::chats::PERSONAL_AGENT_ORIGIN_PREFIX)
        && !matches!(
            envelope.op_kind.as_str(),
            "chat.channel.create"
                | "chat.thread.create"
                | "chat.message.append"
                | "chat.message.tombstone"
        )
    {
        // A personal agent's origin carries only its DM, its new threads and
        // its posts, which the relay can delete; chat apply checks each of
        // those against the origin.
        return plain(crate::apply_envelope_with(
            store,
            envelope,
            faults,
            |_tx, _op| {
                Err(SyncError::InvalidInput {
                    reason: "personal agent origin carries only its chat",
                })
            },
        ));
    }
    if dohc_engine_domain::chats::replicated_source_origin(&envelope.origin_id)
        .starts_with(dohc_engine_domain::chats::MESSAGE_DELETE_ORIGIN_PREFIX)
        != (envelope.op_kind == dohc_engine_domain::chats::MESSAGE_DELETE_OP_KIND)
    {
        // The relay's delete origin carries only deletes, and a delete comes
        // only from it.
        return plain(crate::apply_envelope_with(
            store,
            envelope,
            faults,
            |_tx, _op| {
                Err(SyncError::InvalidInput {
                    reason: "only the relay's delete origin deletes a message",
                })
            },
        ));
    }
    let Some(route) = OWNED_OP_ROUTES
        .iter()
        .find_map(|(kind, route)| (*kind == envelope.op_kind).then_some(*route))
    else {
        // Forward compatibility: an older client cannot interpret a newer
        // peer's operation, but permanently wedging that origin prevents it
        // from receiving every later operation it *does* understand. The
        // owner's own private state is kept without a Notice and applies once
        // this build knows its kind; anything else is refused visibly.
        return plain(crate::apply::apply_envelope_with_mutation_outcome(
            store,
            envelope,
            faults,
            |tx, op| {
                if crate::owner_private::admit_quietly(tx, op)? {
                    Ok(crate::apply::MutationOutcome::<()>::RetainedQuietly)
                } else {
                    Err(SyncError::UnsupportedOperation)
                }
            },
        ));
    };
    if !matches!(
        route,
        OwnedRoute::Chat
            | OwnedRoute::Ydoc
            | OwnedRoute::LiveAudit
            | OwnedRoute::Moment
            | OwnedRoute::RelayRefused
    ) {
        // Other replicated routes can archive or replace Y.Doc lineages.
        cache.clear();
    }
    let result = match route {
        OwnedRoute::Chat => map_applied(
            crate::apply_chat_envelope(store, envelope, faults),
            |automation_claims| RoutedApply {
                automation_claims,
                ..RoutedApply::default()
            },
        ),
        OwnedRoute::LiveAudit => plain(crate::live_audit::apply_audit_envelope(
            store, envelope, faults,
        )),
        OwnedRoute::Secret => map_applied(
            crate::secret_apply::apply_secret_envelope_detailed(store, envelope, faults),
            |secret| RoutedApply {
                materialization_changes: secret.materialization_changes,
                ..RoutedApply::default()
            },
        ),
        OwnedRoute::Ydoc => map_applied(
            crate::ydoc_apply::apply_ydoc_envelope_in_batch(
                store,
                cache,
                envelope,
                faults,
                leases,
                batch_inactive,
                relay_namespace,
                unadmitted,
                pulled,
            ),
            |ydoc| RoutedApply {
                conflicts_opened: ydoc.conflicts_opened,
                record_facts: ydoc.record_facts,
                ..RoutedApply::default()
            },
        ),
        OwnedRoute::Conflict => map_applied(
            crate::apply_conflict_envelope(store, envelope, faults, leases),
            |mut conflict| {
                let conflicts_opened = i64::from(conflict.inserted == Some(true));
                RoutedApply {
                    record_facts: conflict.record_facts.take().into_iter().collect(),
                    conflict: Some(conflict),
                    conflicts_opened,
                    ..RoutedApply::default()
                }
            },
        ),
        OwnedRoute::Workspace => plain(crate::version_apply::apply_workspace_envelope(
            store, envelope, faults,
        )),
        OwnedRoute::Version => plain(crate::version_apply::apply_version_envelope(
            store, envelope, faults,
        )),
        OwnedRoute::Moment => {
            let drained = crate::ydoc_apply::drain_for_file_change(
                store,
                cache,
                envelope,
                faults,
                leases,
                batch_inactive,
            )?;
            map_applied(
                {
                    let tails = cache.released_tails(store);
                    crate::moment_apply::apply_moment_envelope_in_batch(
                        store,
                        envelope,
                        faults,
                        leases,
                        relay_namespace,
                        &tails,
                        cache.reader_resolver.as_deref(),
                    )
                },
                |moment| RoutedApply {
                    conflicts_opened: moment.conflicts_opened,
                    materialization_changes: moment.materialization_changes,
                    record_facts: moment.record_facts.into_iter().collect(),
                    ..RoutedApply::default()
                },
            )
            .map(|mut outcome| {
                if let crate::ApplyDisposition::Applied(routed) = &mut outcome.primary {
                    routed.conflicts_opened += drained.conflicts_opened;
                    routed.record_facts.splice(0..0, drained.record_facts);
                }
                outcome.sharing_declined.extend(drained.sharing_declined);
                outcome.refusals.extend(drained.refusals);
                outcome
            })
        }
        OwnedRoute::RelayRefused => plain(crate::apply_envelope_with(
            store,
            envelope,
            faults,
            |_tx, _op| Ok(()),
        )),
    };
    // A skipped moment never ran its mutation closure. Clear every other
    // outcome before a later envelope can observe an ABA-valid stale entry.
    if matches!(route, OwnedRoute::Moment)
        && !matches!(
            &result,
            Ok(ApplyOutcome {
                primary: crate::ApplyDisposition::Skipped,
                ..
            })
        )
    {
        cache.clear();
    }
    result
}

fn plain(
    result: Result<ApplyOutcome<()>, SyncError>,
) -> Result<ApplyOutcome<RoutedApply>, SyncError> {
    map_applied(result, |()| RoutedApply::default())
}

fn map_applied<T>(
    result: Result<ApplyOutcome<T>, SyncError>,
    wrap: impl FnOnce(T) -> RoutedApply,
) -> Result<ApplyOutcome<RoutedApply>, SyncError> {
    result.map(|outcome| outcome.map(wrap))
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};

    use super::OWNED_OP_ROUTES;
    use crate::{BlobKind, ReplicationEnvelope, relay::collect_blob_refs};

    #[derive(serde::Deserialize)]
    struct BlobReferenceVectors {
        vectors: Vec<BlobReferenceVector>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BlobReferenceVector {
        name: String,
        op_kind: String,
        workspace_id: String,
        recorded_at_ms: i64,
        payload: serde_json::Value,
        blobs: BTreeMap<String, BTreeSet<String>>,
    }

    #[test]
    fn shared_blob_reference_vectors_match_every_owned_op() {
        let vectors: BlobReferenceVectors =
            serde_json::from_str(include_str!("../tests/blob-references/vectors.json"))
                .expect("shared blob reference vectors");
        for (kind, _) in OWNED_OP_ROUTES {
            assert!(
                vectors.vectors.iter().any(|vector| vector.op_kind == *kind),
                "missing blob reference vector for {kind}"
            );
        }
        for vector in vectors.vectors {
            let expected: BTreeMap<String, BTreeSet<BlobKind>> = vector
                .blobs
                .into_iter()
                .map(|(sha, kinds)| {
                    let kinds = kinds
                        .into_iter()
                        .map(|kind| match kind.as_str() {
                            "text" => BlobKind::Text,
                            "binary" => BlobKind::Binary,
                            "ydoc" => BlobKind::Ydoc,
                            _ => panic!("unknown blob kind {kind}"),
                        })
                        .collect();
                    (sha, kinds)
                })
                .collect();
            let envelope = ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: vector.workspace_id,
                origin_id: "blob-reference-vector".into(),
                origin_seq: 0,
                relay_seq: None,
                op_kind: vector.op_kind,
                payload: vector.payload,
                recorded_at_ms: vector.recorded_at_ms,
            };
            assert_eq!(
                collect_blob_refs(&[envelope]).expect(&vector.name),
                expected,
                "{}",
                vector.name
            );
        }
    }
}
