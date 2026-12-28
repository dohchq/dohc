use super::*;

/// A pull can retry. It must never fall back to checking for absence
/// followed by an overwriting rename, even when returning a staged file.
pub(super) struct Exclusive;
impl AtomicReplacer for Exclusive {
    fn place(&self, from: &Path, to: &Path) -> std::io::Result<Placement> {
        move_file_no_replace(from, to).map(|()| Placement::Atomic)
    }

    fn displace(&self, from: &Path, to: &Path) -> std::io::Result<()> {
        move_file_no_replace(from, to).map_err(|err| {
            if err.kind() == ErrorKind::CrossesDevices {
                std::io::Error::new(ErrorKind::Unsupported, err)
            } else {
                err
            }
        })
    }
}

pub struct PullOriginal {
    pub sha256: String,
    pub rescue: bool,
    pub stamp: Option<String>,
}

/// Run the usual checked projection with only exclusive renames.
pub fn materialize_checked_pull(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    original: &PullOriginal,
    options: &MaterializeOptions<'_>,
    prepared: &PreparedTemps,
) -> Result<JobOutcome, MaterializeError> {
    let exclusive = MaterializeOptions {
        replacer: &Exclusive,
        ..*options
    };
    materialize_with_kept_original(store, root, job, original, &exclusive, prepared)
}

/// Check both the spelling in the pull and the one the filesystem resolves.
pub fn pull_target_held(
    store: &EngineStore,
    root: &Path,
    workspace_id: &str,
    path: &str,
    holds: &PlacementHolds,
) -> Result<bool, MaterializeError> {
    let root = std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    placement_is_held(store, &root, workspace_id, path, None, Some(holds))
}

/// The queued projection expects an empty name. Only this actor turn may
/// empty it, and only by keeping the checked original. An interrupted job
/// therefore has no authority to remove a file it finds on replay.
pub(super) fn materialize_with_kept_original(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    original: &PullOriginal,
    options: &MaterializeOptions<'_>,
    prepared: &PreparedTemps,
) -> Result<JobOutcome, MaterializeError> {
    #[cfg(not(windows))]
    let sha = original.sha256.as_str();
    require_materialization_owner(store)?;
    if job.preimage != Preimage::Absent
        || classify_engine_file_path(&job.target_path) != PathClassification::Tracked
    {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let (root, target) =
        placement_target(store, root, job, options)?.ok_or(MaterializeError::StaleTarget)?;
    ensure_target_symlink_free(&root, &target)?;
    if store.path_is_displaced(&job.workspace_id, &job.target_path)? {
        recover_path_displacements(store, &root, &job.workspace_id, &job.target_path, options)?;
        return Err(MaterializeError::StaleTarget);
    }
    let guard =
        open_displaced(&target).map_err(|err| terminal_lock_classification(err, &target))?;
    let meta = guard
        .metadata()
        .map_err(|err| MaterializeError::io(&target, &err))?;
    if !meta.is_file()
        || metadata_is_reparse_point(&meta)
        || meta.len() > MAX_MATERIALIZE_BYTES as u64
        || crate::identity::link_count(&guard) != Some(1)
    {
        return Err(MaterializeError::StaleTarget);
    }
    #[cfg(not(windows))]
    let identity = disk_identity(&guard).ok_or(MaterializeError::StaleTarget)?;
    #[cfg(not(windows))]
    let dir = checked_staging_dir(store.database_path(), &root, true)?;
    let tmp = temp_sibling(&target, &job.job_id);
    let write = job.operation == MaterializationOperation::Write;
    if write && !prepared.take(&job.job_id, &tmp, &target) {
        let content = store
            .get_materialization_blob(&job.content_sha256)?
            .ok_or_else(|| MaterializeError::MissingBlob {
                job_id: job.job_id.clone(),
                sha256: job.content_sha256.clone(),
            })?;
        let file = write_temp(&target, &tmp, &content, false)?;
        flush_temp_file(store, &file, &tmp, options.policy)?;
    }
    #[cfg(windows)]
    let result = private_draft::stage(store, &root, job, original, options, &tmp);
    #[cfg(not(windows))]
    let result = (|| {
        // A dedicated identity makes this independent of a later re-use of
        // the same projection job. No digest, even the empty file's, can
        // qualify the staged original for disposal during recovery.
        let job_id = format!(
            "pull-original_{}",
            hex_sha256(format!("{}:{}:{identity}", job.job_id, options.now_ms).as_bytes())
        );
        let taken = store
            .list_displacements_for_job(&job_id)?
            .into_iter()
            .map(|row| row.displaced_name)
            .collect::<Vec<_>>();
        let displaced_name = unused_staged_name(&dir, &job_id, &taken)?;
        let moved = Moved::open(
            store,
            DisplacementSpec {
                job_id,
                workspace_id: job.workspace_id.clone(),
                target_path: job.target_path.clone(),
                displaced_name,
                expected_sha256: String::new(),
                content_sha256: None,
                now_ms: options.now_ms,
            },
            &dir,
        )?;
        if should_crash(
            options.faults,
            FaultPoint::MaterializeAfterDisplacementJournal,
        ) {
            return Ok(JobOutcome::Crashed(
                FaultPoint::MaterializeAfterDisplacementJournal,
            ));
        }
        move_exclusively(&target, &moved.path, Some((sha, &identity)))?;
        if should_crash(
            options.faults,
            FaultPoint::MaterializeAfterDisplaceBeforePlace,
        ) {
            return Ok(JobOutcome::Crashed(
                FaultPoint::MaterializeAfterDisplaceBeforePlace,
            ));
        }
        sync_staged(store, &dir, options.policy)?;
        let inspected = moved.inspect(store)?;
        if !matches!(&inspected,Inspected::Unknown{sha256} if sha256==sha) {
            return Err(MaterializeError::StaleTarget);
        }
        // Commit to keeping the original before publishing anything. After
        // a crash an empty target can also mean the user moved the incoming
        // file away. In that case returning the draft would publish it.
        store.resolve_displacement(
            moved.displacement_id,
            keep_resolution(&inspected),
            None,
            options.now_ms,
        )?;
        if write {
            move_exclusively(&tmp, &target, None)?;
        } else if entry_exists(&target)? {
            return Err(MaterializeError::StaleTarget);
        }
        if should_crash(
            options.faults,
            FaultPoint::MaterializeAfterRenameBeforeComplete,
        ) {
            return Ok(JobOutcome::Crashed(
                FaultPoint::MaterializeAfterRenameBeforeComplete,
            ));
        }
        sync_parent_dir(store, target.parent(), options.policy)?;
        store.mark_materialization_complete(&job.job_id, options.now_ms)?;
        Ok(JobOutcome::Completed)
    })();
    if result.is_err() {
        if write {
            let _ = std::fs::remove_file(&tmp);
        }
        // Recover without replacing a new occupant. If recovery itself fails
        // the open row still protects the path on restart.
        recover_path_displacements(store, &root, &job.workspace_id, &job.target_path, options)?;
    }
    result
}
