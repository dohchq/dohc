use super::live_session::{LiveSessions, YdocSession};
use super::workspace::OpenWorkspace;
use crate::background_task::BackgroundTask;
use crate::{EngineEvents, lock};
use dohc_engine_collab::LeaseRegistry;
use dohc_engine_collab::markdown_write_obligations::{Kind, Obligation};
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::{
    CancellationToken, EngineDbIdentity, NoFaults, RuntimeError, WorkspaceRootGuard,
};
use dohc_engine_sync::SyncError;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

/// How long recovery waits before asking again after a reader failure that
/// clears on its own. Each ask uses one of the resolver's bounded retries, so
/// its final, unavailable answer ends them.
#[cfg(not(test))]
const READER_RETRY_BACKOFF: std::time::Duration = std::time::Duration::from_secs(4);
#[cfg(test)]
const READER_RETRY_BACKOFF: std::time::Duration = std::time::Duration::ZERO;

/// How long recovery waits before it asks the reader again about a note sync
/// set aside, after `failures` earlier waits. A note that is open waits as
/// long as after a first failure, however often it is found open.
fn set_aside_backoff(failures: usize) -> std::time::Duration {
    #[cfg(not(test))]
    const WAITS: [std::time::Duration; 4] = [
        std::time::Duration::from_secs(60),
        std::time::Duration::from_secs(5 * 60),
        std::time::Duration::from_secs(30 * 60),
        std::time::Duration::from_secs(60 * 60),
    ];
    #[cfg(test)]
    const WAITS: [std::time::Duration; 1] = [std::time::Duration::from_millis(50)];
    WAITS[failures.min(WAITS.len() - 1)]
}

pub(super) fn spawn(
    open: &Arc<OpenWorkspace>,
    handle: WorkspaceHandle,
    sessions: LiveSessions,
    leases: LeaseRegistry,
    writes: crate::capture_sink::SelfWriteSuppression,
    events: EngineEvents,
) -> BackgroundTask {
    let wake = open.actor.markdown_recovery_wake();
    let task = BackgroundTask::spawn(|cancel| {
        run(
            Arc::downgrade(open),
            handle,
            sessions,
            leases,
            writes,
            events,
            cancel,
            #[cfg(test)]
            None,
        )
    });
    wake.notify_one();
    task
}

#[allow(clippy::too_many_arguments)]
async fn run(
    open: Weak<OpenWorkspace>,
    handle: WorkspaceHandle,
    sessions: LiveSessions,
    leases: LeaseRegistry,
    writes: crate::capture_sink::SelfWriteSuppression,
    events: EngineEvents,
    cancel: CancellationToken,
    #[cfg(test)] passes: Option<
        tokio::sync::mpsc::UnboundedSender<Vec<dohc_engine_collab::DocKey>>,
    >,
) {
    let Some(initial) = open.upgrade() else {
        return;
    };
    let wake = initial.actor.markdown_recovery_wake();
    drop(initial);
    let mut attempted = HashMap::<i64, String>::new();
    // A missing folder affects the whole workspace. Wait outside both gates,
    // with one timer even if many notes are waiting. An earlier wake can try too.
    let mut retry_root = false;
    // Attempts the reader answered retryable whose backoff has passed.
    let retries_due = Arc::new(Mutex::new(Vec::<(i64, String)>::new()));
    // How often the reader failed each note's write sync set aside, as that
    // write is now. A note's writes are tried in order, so one count serves all.
    let mut set_aside_failures = HashMap::<Document, (String, usize)>::new();
    // The home asks for one check of a set-aside write at a time. Every home's
    // checks share a few places, which open notes and syncs need too.
    let checking = Arc::new(AtomicBool::new(false));
    // A workspace that opens with nothing held has nothing to announce.
    let mut reported_holds = Vec::new();
    loop {
        tokio::select! { biased;
            () = cancel.cancelled() => return,
            () = wake.notified() => {}
            () = tokio::time::sleep(set_aside_backoff(0)), if retry_root => {}
        }
        // Ask again each save whose backoff has passed, unless a later attempt
        // recorded another fingerprint and so has its own answer.
        for (order, fingerprint) in std::mem::take(&mut *lock(&retries_due)) {
            if attempted.get(&order) == Some(&fingerprint) {
                attempted.remove(&order);
            }
        }
        let Some(open) = open.upgrade() else {
            return;
        };
        let candidates = match open
            .actor
            .markdown_recovery_candidates(open.workspace_id.clone())
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("engine: Markdown recovery scan retained: {error}");
                continue;
            }
        };
        let holds: Vec<_> = candidates
            .iter()
            .filter_map(|candidate| {
                let owed = &candidate.obligation;
                owed.notice_checkpoint().map(|checkpoint| {
                    (
                        owed.order,
                        checkpoint.to_owned(),
                        owed.held_head_sha256.clone(),
                    )
                })
            })
            .collect();
        if reported_holds != holds {
            reported_holds = holds;
            events.emit_refusals_changed(&open.workspace_id);
        }
        let present: HashSet<_> = candidates.iter().map(|row| row.obligation.order).collect();
        attempted.retain(|order, _| present.contains(order));
        let documents: HashSet<_> = candidates
            .iter()
            .map(|row| document_of(&row.obligation))
            .collect();
        set_aside_failures.retain(|document, _| documents.contains(document));
        // A save another computer's live note replaces is never tried here, and
        // no other write waits behind it. Behind any other, a note's do.
        let not_ours = |owed: &Obligation| {
            owed.is_reopen_save() && (!open.is_local_owner() || open.projects_collections())
        };
        let mut waiting = HashSet::new();
        if candidates.iter().all(|candidate| {
            let owed = &candidate.obligation;
            let document = document_of(owed);
            if waiting.contains(&document) && !candidate.resolved {
                return true;
            }
            if !not_ours(owed) {
                waiting.insert(document);
            }
            (owed.kind == Kind::SyncProjection && checking.load(Ordering::Acquire))
                || attempted.get(&owed.order)
                    == Some(&candidate_fingerprint(
                        candidate,
                        &sessions,
                        &handle,
                        open.actor.markdown_recovery_epoch(),
                    ))
        }) {
            retry_root = false;
            #[cfg(test)]
            if let Some(passes) = &passes {
                let _ = passes.send(Vec::new());
            }
            continue;
        }
        let _capture = tokio::select! { biased;
            () = cancel.cancelled() => return,
            guard = open.capture_apply_gate.clone().lock_owned() => guard,
        };
        let _sessions = tokio::select! { biased;
            () = cancel.cancelled() => return,
            guard = open.session_ops.clone().lock_owned() => guard,
        };
        let now = match super::request::now_ms() {
            Ok(now) => now,
            Err(_) => continue,
        };
        let mut candidates = match open
            .actor
            .markdown_recovery_candidates(open.workspace_id.clone())
            .await
        {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("engine: Markdown recovery scan retained: {error}");
                continue;
            }
        };
        // Set-aside writes take turns, so one the reader keeps failing cannot
        // keep the check from the others. A note's writes keep their order.
        candidates.sort_by_key(|candidate| {
            let owed = &candidate.obligation;
            let failures = set_aside_failures
                .get(&document_of(owed))
                .map_or(0, |row| row.1);
            (
                matches!(owed.kind, Kind::CollectionAdoption | Kind::RelationCleanup),
                failures,
            )
        });
        #[cfg(test)]
        let mut pass_attempts = Vec::new();
        let mut blocked = HashSet::new();
        let mut root_unavailable = false;
        let mut reader_retries = Vec::new();
        let mut set_aside = Vec::new();
        let set_aside_documents: HashSet<_> = candidates
            .iter()
            .filter(|row| row.obligation.kind == Kind::SyncProjection)
            .map(|row| document_of(&row.obligation))
            .collect();
        for candidate in &candidates {
            if cancel.is_cancelled() {
                return;
            }
            let fingerprint = candidate_fingerprint(
                candidate,
                &sessions,
                &handle,
                open.actor.markdown_recovery_epoch(),
            );
            let owed = candidate.obligation.clone();
            if not_ours(&owed) {
                attempted.insert(owed.order, fingerprint);
                continue;
            }
            if candidate.resolved {
                if let Err(error) = open.actor.complete_markdown_obligation(owed, now).await {
                    eprintln!("engine: could not retire recovered save: {error}");
                }
                continue;
            }
            let document = document_of(&owed);
            // Not tried, so it is still due once the write before it is done.
            if blocked.contains(&document) {
                continue;
            }
            let active = sessions
                .scan(|id, session| {
                    owes(session, &handle, &owed).then(|| {
                        (
                            id.to_owned(),
                            session.path.clone(),
                            session.content_kind,
                            session.lineage_claim_id.clone(),
                            session
                                .last_settled_sha
                                .clone()
                                .or(session.open_head_sha.clone()),
                            session.restore_generation,
                            session.conversion_consent.clone(),
                        )
                    })
                })
                .pop();
            if attempted.get(&owed.order) == Some(&fingerprint) {
                blocked.insert(document);
                continue;
            }
            // The running check's end wakes recovery for the next write.
            if owed.kind == Kind::SyncProjection && checking.load(Ordering::Acquire) {
                blocked.insert(document);
                continue;
            }
            if owed.is_reopen_save() && active.is_some() {
                // The editor owns this save, including any conversion decision.
                attempted.insert(owed.order, fingerprint);
                continue;
            }
            if root_unavailable {
                blocked.insert(document);
                continue;
            }
            // A folder back at the same path may belong to a different home.
            // Leave this write due until we can bind the open actor's home.
            let Some(root_guard) = crate::capture_sink::CapturedRoot::bind(&open.root)
                .ok()
                .filter(|guard| {
                    EngineDbIdentity::of_existing(&open.root.join(".dohc/engine/engine.db"))
                        .is_ok_and(|identity| &identity == open.actor.identity())
                        && guard.validate(&open.root).is_ok()
                })
            else {
                root_unavailable = true;
                blocked.insert(document);
                continue;
            };
            let root_guard = Arc::new(root_guard);
            #[cfg(test)]
            pass_attempts.push(owed.key.clone());
            let outcome = if matches!(owed.kind, Kind::CollectionAdoption | Kind::RelationCleanup) {
                match open
                    .actor
                    .reconcile_collections_guarded(
                        open.workspace_id.clone(),
                        owed.key.version_id.clone(),
                        open.root.clone(),
                        leases.clone(),
                        Arc::new(writes.clone()),
                        now,
                        Arc::new(NoFaults),
                        cancel.clone(),
                        root_guard,
                    )
                    .await
                {
                    Ok(result) => {
                        crate::events::emit_automation_claimed(
                            &events,
                            &open.workspace_id,
                            &result.automation_claims,
                        );
                        match open
                            .actor
                            .markdown_recovery_candidates(open.workspace_id.clone())
                            .await
                        {
                            Ok(pending)
                                if !pending
                                    .iter()
                                    .any(|row| row.obligation.order == owed.order) =>
                            {
                                Ok(true)
                            }
                            Ok(_)
                                if !result.waits_for_pull
                                    && !result.markdown_obligation_candidates.iter().any(
                                        |(key, kind, operation)| {
                                            key == &owed.key
                                                && kind == &owed.kind
                                                && operation == &owed.operation_id
                                        },
                                    ) =>
                            {
                                open.actor
                                    .retire_markdown_collection_obligation(owed.clone(), now)
                                    .await
                                    .map(|()| true)
                            }
                            Ok(_) => Ok(false),
                            Err(error) => Err(error),
                        }
                    }
                    Err(error) => Err(error),
                }
            } else if owed.kind == Kind::Session && active.is_some() {
                let (id, path, kind, lineage, head, generation, consent) = active.unwrap();
                match open
                    .actor
                    .ydoc_settle(
                        open.root.clone(),
                        owed.key.clone(),
                        path,
                        kind,
                        lineage,
                        head,
                        id.clone(),
                        Arc::new(writes.clone()),
                        now,
                        Arc::new(NoFaults),
                        cancel.clone(),
                        generation,
                        consent,
                    )
                    .await
                {
                    Ok(dohc_engine_runtime::YdocSettleOutcome::Settled(settled)) => {
                        sessions.record_settled(&id, settled.sha256.clone());
                        open.actor
                            .complete_markdown_obligation(owed.clone(), now)
                            .await
                            .map(|()| true)
                    }
                    Ok(dohc_engine_runtime::YdocSettleOutcome::RemoteUpdatesPending { .. }) => {
                        notify_sessions(&sessions, &handle, &owed, &events, false);
                        Ok(false)
                    }
                    Err(error) => Err(error),
                }
            } else {
                open.actor
                    .recover_markdown_write(
                        owed.clone(),
                        open.root.clone(),
                        root_guard,
                        leases.clone(),
                        Arc::new(writes.clone()),
                        now,
                        cancel.clone(),
                    )
                    .await
            };
            // The actor checks the folder again before it writes.
            if matches!(&outcome, Err(RuntimeError::Identity { .. }))
                || matches!(&outcome, Err(RuntimeError::Sync(error))
                    if matches!(error.original(), SyncError::InvalidInput { reason: "workspace-folder-moved" }))
            {
                root_unavailable = true;
                blocked.insert(document);
                continue;
            }
            attempted.insert(owed.order, fingerprint.clone());
            // A check a set-aside write waits for ends without the gates this
            // pass holds. One the reader could not finish is asked for again
            // later, as is a write whose note is open.
            if owed.kind == Kind::SyncProjection {
                if let Some(check) = dohc_engine_runtime::pending_reader_preparation(&outcome) {
                    checking.store(true, Ordering::Release);
                    let (checking, due, wake, cancel) = (
                        checking.clone(),
                        retries_due.clone(),
                        wake.clone(),
                        cancel.clone(),
                    );
                    tokio::spawn(async move {
                        tokio::select! { biased;
                            () = cancel.cancelled() => return,
                            () = check.resolve() => {}
                        }
                        lock(&due).push((owed.order, fingerprint));
                        checking.store(false, Ordering::Release);
                        wake.notify_one();
                    });
                    blocked.insert(document);
                    continue;
                }
                if matches!(outcome, Ok(false)) {
                    set_aside.push((set_aside_backoff(0), (owed.order, fingerprint)));
                    blocked.insert(document);
                    continue;
                }
            }
            // An earlier save of the note is asked again too, or the write
            // behind it would never get its turn.
            if set_aside_documents.contains(&document)
                && matches!(&outcome, Err(error) if super::error::reader_unavailable(error))
            {
                let (failed, failures) = set_aside_failures.entry(document.clone()).or_default();
                if *failed != fingerprint {
                    (*failed, *failures) = (fingerprint.clone(), 0);
                }
                set_aside.push((set_aside_backoff(*failures), (owed.order, fingerprint)));
                *failures += 1;
                blocked.insert(document);
                continue;
            }
            match outcome {
                Ok(true) => {
                    if owed.is_reopen_save() {
                        open.request_collection_reconcile();
                    }
                    for other in &candidates {
                        if other.obligation.key == owed.key {
                            attempted.remove(&other.obligation.order);
                        }
                    }
                    notify_sessions(&sessions, &handle, &owed, &events, false);
                    if let Err(error) = open
                        .actor
                        .materialize_replay_pending_for_fence(
                            open.root.clone(),
                            open.workspace_id.clone(),
                            Arc::new(writes.clone()),
                            now,
                        )
                        .await
                    {
                        eprintln!("engine: Markdown recovery materialization retained: {error}");
                        blocked.insert(document);
                    }
                }
                Ok(false) => {
                    if owed.kind == Kind::AuditedSettle {
                        notify_sessions(&sessions, &handle, &owed, &events, true);
                    }
                    blocked.insert(document);
                }
                Err(error) => {
                    if super::error::reader_retryable(&error) {
                        reader_retries.push((owed.order, fingerprint));
                    } else if owed.is_reopen_save()
                        && !matches!(
                            error,
                            RuntimeError::MarkdownWriteHeld { .. } | RuntimeError::Cancelled
                        )
                        && let Err(report) = open.actor.report_unwritten_note(owed, now).await
                    {
                        eprintln!("engine: could not report pending save: {report}");
                    }
                    if !matches!(error, RuntimeError::MarkdownWriteHeld { .. }) {
                        eprintln!("engine: Markdown recovery retained: {error}");
                    }
                    blocked.insert(document);
                }
            }
        }
        if root_unavailable && !retry_root {
            eprintln!("engine: Markdown recovery waiting for the workspace folder");
        }
        retry_root = root_unavailable;
        // Only these saves are asked again. Waking every save would give one
        // the reader already gave up on a fresh count.
        if !reader_retries.is_empty() {
            let (due, wake, cancel) = (retries_due.clone(), wake.clone(), cancel.clone());
            tokio::spawn(async move {
                tokio::select! { biased;
                    () = cancel.cancelled() => {}
                    () = tokio::time::sleep(READER_RETRY_BACKOFF) => {
                        lock(&due).extend(reader_retries);
                        wake.notify_one();
                    }
                }
            });
        }
        for (backoff, retry) in set_aside {
            let (due, wake, cancel) = (retries_due.clone(), wake.clone(), cancel.clone());
            tokio::spawn(async move {
                tokio::select! { biased;
                    () = cancel.cancelled() => {}
                    () = tokio::time::sleep(backoff) => {
                        lock(&due).push(retry);
                        wake.notify_one();
                    }
                }
            });
        }
        #[cfg(test)]
        if let Some(passes) = &passes {
            let _ = passes.send(pass_attempts);
        }
    }
}

/// The version and object of the note a write is owed on.
type Document = (String, String);

fn document_of(owed: &Obligation) -> Document {
    (owed.key.version_id.clone(), owed.key.object_id.clone())
}

fn candidate_fingerprint(
    candidate: &dohc_engine_runtime::actor::MarkdownRecoveryCandidate,
    sessions: &LiveSessions,
    handle: &WorkspaceHandle,
    epoch: u64,
) -> String {
    let owed = &candidate.obligation;
    let consent = sessions
        .scan(|_, session| owes(session, handle, owed).then(|| session.conversion_consent.clone()))
        .pop()
        .flatten()
        .map(|grant| (Arc::as_ptr(&grant) as usize, grant.is_consumed()));
    format!("{}:{epoch}:{consent:?}", candidate.fingerprint)
}

/// Whether a session edits the note an obligation is owed on.
fn owes(session: &YdocSession, handle: &WorkspaceHandle, owed: &Obligation) -> bool {
    session.workspace == *handle
        && session.key == owed.key
        && session.lineage_claim_id.as_deref().unwrap_or("") == owed.lineage_claim_id
}

fn notify_sessions(
    sessions: &LiveSessions,
    handle: &WorkspaceHandle,
    owed: &Obligation,
    events: &EngineEvents,
    settlement_wanted: bool,
) {
    for id in sessions.scan(|id, session| owes(session, handle, owed).then(|| id.to_owned())) {
        if settlement_wanted {
            events.emit(
                "ydoc.remoteUpdate",
                serde_json::json!({"sessionId":id,"settlementWanted":true}),
            );
        } else {
            events.emit_ydoc_resync(&id);
        }
    }
}

#[cfg(test)]
#[path = "markdown_recovery_tests.rs"]
pub(crate) mod tests;
