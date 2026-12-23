use super::ActorHandle;
use crate::error::RuntimeError;
use crate::search::{
    GranularChatMessageSearchBatch, SearchError, SearchIndexStep, SearchOptions, SearchPageBatch,
    SearchResultKey, page_needs_index, query_chat_messages_granular_bounded,
    read_engine_search_policy, search_indexed_page, step_search_index,
};
use dohc_engine_storage::{FaultInjector, NoFaults, StorageError, TxnOutcome};
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

impl ActorHandle {
    #[allow(clippy::too_many_arguments)]
    pub async fn search_page(
        &self,
        root_dir: PathBuf,
        workspace_id: String,
        version_id: String,
        query: String,
        limit: Option<i64>,
        _now_ms: i64,
        expected_generation: Option<u64>,
        after: Option<SearchResultKey>,
        options: SearchOptions,
        token: CancellationToken,
    ) -> Result<SearchPageBatch, RuntimeError> {
        loop {
            let (root, workspace, version) =
                (root_dir.clone(), workspace_id.clone(), version_id.clone());
            let (query, options) = (query.clone(), options.clone());
            let page_token = token.clone();
            let page = self
                .run(move |store, _| {
                    if page_token.is_cancelled() {
                        return Err(RuntimeError::Cancelled);
                    }
                    store
                        .read_with(|conn| {
                            // One policy for both: the index must be complete
                            // under the policy that filters the page.
                            let policy = read_engine_search_policy(&root);
                            if page_needs_index(conn, &policy, &workspace, &version, &query, limit)?
                            {
                                return Ok(None);
                            }
                            search_indexed_page(
                                conn,
                                &policy,
                                &workspace,
                                &version,
                                &query,
                                limit,
                                expected_generation,
                                after,
                                &options,
                            )
                            .map(Some)
                        })
                        .map_err(RuntimeError::from)
                })
                .await?;
            if let Some(page) = page {
                return Ok(page);
            }
            self.build_search_index(
                root_dir.clone(),
                workspace_id.clone(),
                version_id.clone(),
                Arc::new(NoFaults),
                &token,
            )
            .await?;
        }
    }

    /// Build a version's search index in short steps, one actor turn each, so
    /// that a save waits for at most one of them. A second caller waits for the
    /// first build and then finds the index certified. The build waits for a
    /// checkpoint once the WAL is half full, so saves keep their room in it.
    ///
    /// A cancelled caller stops waiting and starts nothing, but a build that has
    /// started runs to its end: the next search needs it, and a home that takes
    /// longer than one request's deadline would otherwise never have it ready.
    pub(crate) async fn build_search_index(
        &self,
        root_dir: PathBuf,
        workspace_id: String,
        version_id: String,
        faults: Arc<dyn FaultInjector>,
        token: &CancellationToken,
    ) -> Result<(), RuntimeError> {
        let _only_build = tokio::select! {
            biased;
            () = token.cancelled() => return Err(RuntimeError::Cancelled),
            only_build = self.search_build.lock() => only_build,
        };
        let target = Arc::new((root_dir, workspace_id, version_id));
        let mut build = None;
        let mut refused_since = None;
        loop {
            let (target, faults) = (Arc::clone(&target), Arc::clone(&faults));
            let from = build.clone();
            let step = self
                .run(move |store, _| {
                    let (root_dir, workspace_id, version_id) = &*target;
                    let step = store.write_background_with(&NoFaults, |conn| {
                        step_search_index(
                            conn,
                            root_dir,
                            workspace_id,
                            version_id,
                            from,
                            faults.as_ref(),
                        )
                    })?;
                    match step {
                        TxnOutcome::Committed(step) => Ok((step, store.measure_wal_pressure()?)),
                        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
                    }
                })
                .await;
            match step {
                Ok((SearchIndexStep::Done, _)) => return Ok(()),
                Ok((SearchIndexStep::More(next), pressed)) => {
                    build = Some(next);
                    refused_since = None;
                    if pressed {
                        let cycle = self.checkpoint_cycle();
                        tokio::task::spawn_blocking(move || cycle())
                            .await
                            .map_err(|_| RuntimeError::ActorUnavailable)?;
                    }
                }
                Err(RuntimeError::Search(SearchError::Store(StorageError::FileLocked))) => {
                    let cycle = self.checkpoint_cycle();
                    Self::wait_undo_checkpoint(
                        &CancellationToken::new(),
                        &mut refused_since,
                        Arc::new(move || cycle()),
                    )
                    .await?;
                }
                Err(error) => return Err(error),
            }
        }
    }

    pub async fn search_query_chat_messages_granular(
        &self,
        workspace_id: String,
        query: String,
        limit: i64,
        materialized_byte_budget: usize,
    ) -> Result<GranularChatMessageSearchBatch, RuntimeError> {
        self.run(move |store, _| {
            store
                .read_with(|conn| {
                    query_chat_messages_granular_bounded(
                        conn,
                        &workspace_id,
                        &query,
                        limit,
                        materialized_byte_budget,
                    )
                })
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn ensure_search_index(
        &self,
        root_dir: PathBuf,
        workspace_id: String,
        version_id: String,
        _now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<(), RuntimeError> {
        self.build_search_index(root_dir, workspace_id, version_id, faults, &token)
            .await
    }
}

pub(super) fn search_domain(error: crate::search::SearchError) -> dohc_engine_domain::DomainError {
    match error {
        crate::search::SearchError::Storage(error) => {
            dohc_engine_domain::DomainError::Storage(StorageError::persist_public(error))
        }
        crate::search::SearchError::Store(error) => dohc_engine_domain::DomainError::Storage(error),
        crate::search::SearchError::Corrupt(reason)
        | crate::search::SearchError::Bounds(reason) => {
            dohc_engine_domain::DomainError::StateCorrupt { reason }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_testkit::{ScratchDir, engine_db_path};

    #[tokio::test]
    async fn a_cancelled_search_stops_waiting_for_another_build() {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        let other_build = actor.search_build.lock().await;
        let token = CancellationToken::new();

        let (search, ()) = tokio::join!(
            actor.search_page(
                scratch.path().to_path_buf(),
                "w".to_owned(),
                "main".to_owned(),
                "needle".to_owned(),
                None,
                1,
                None,
                None,
                SearchOptions::default(),
                token.clone(),
            ),
            async {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                token.cancel();
            },
        );

        assert!(matches!(search, Err(RuntimeError::Cancelled)));
        drop(other_build);
        drop(actor);
        supervisor.close(&db).unwrap();
    }
}
