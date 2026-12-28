use super::*;
use std::io::Write;

/// Keep the exact recovery record open without sharing write or delete
/// access until the replacement finishes. An unreadable or changed copy
/// gives no permission to remove the file.
fn hold_copy(
    root: &Path,
    path: &str,
    version: &str,
    id: &str,
    expected: &[u8],
) -> Result<(SecretParentGuard, std::fs::File), MaterializeError> {
    use std::os::windows::fs::OpenOptionsExt;
    use zeroize::{Zeroize, Zeroizing};
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct CopyRecord {
        path: String,
        id: String,
        version_id: String,
        text: String,
        #[serde(rename = "createdAtMs")]
        _created_at_ms: i64,
    }
    let refused = || MaterializeError::RecoveryUnavailable;
    if id.len() != 36
        || !id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
            }
        })
    {
        return Err(refused());
    }
    let folder = root.join(".dohc/local/protected-copies");
    let file_path = folder.join(format!("{id}.json"));
    let guard = SecretParentGuard::open_existing(root, &file_path, &folder)?.ok_or_else(refused)?;
    let file = std::fs::File::options()
        .read(true)
        .share_mode(1)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&file_path)
        .map_err(|_| refused())?;
    let meta = file.metadata().map_err(|_| refused())?;
    // Each input byte can occupy at most six bytes in JSON. Allow the
    // escaped path and record metadata in addition to the expected text.
    let limit = 6 * (expected.len() + MAX_CANONICAL_WORKSPACE_PATH_BYTES) + 1024;
    if !meta.is_file() || metadata_is_reparse_point(&meta) || meta.len() > limit as u64 {
        return Err(refused());
    }
    let mut bytes = Zeroizing::new(vec![0u8; meta.len() as usize]);
    (&file).read_exact(&mut bytes).map_err(|_| refused())?;
    let mut record: CopyRecord = serde_json::from_slice(&bytes).map_err(|_| refused())?;
    let matches = record.text.as_bytes() == expected;
    record.text.zeroize();
    if !matches || record.path != path || record.id != id || record.version_id != version {
        return Err(refused());
    }
    Ok((guard, file))
}

const STAGING_NAME: &str = ".protected-pull.tmp";

/// Only the newly bound owner, before starting capture, or the serialized
/// placement itself may retire the private staging file. Its bytes always
/// come from encrypted History and can be recreated even while offline.
pub fn clear_protected_staging(root: &Path) -> Result<(), MaterializeError> {
    let root = std::fs::canonicalize(root).map_err(|e| MaterializeError::io(root, &e))?;
    let private = root.join(".dohc/local");
    let name = OsStr::new(STAGING_NAME);
    let tmp = private.join(name);
    let local = SecretParentGuard::open_existing(&root, &tmp, &private)?
        .ok_or(MaterializeError::PermissionsNotKept)?;
    remove_staging(&local, name, &tmp)
}

fn remove_staging(
    local: &SecretParentGuard,
    name: &OsStr,
    tmp: &Path,
) -> Result<(), MaterializeError> {
    match local.remove_file(name, tmp) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(terminal_lock_classification(e, tmp)),
    }
}

/// The owner has retained the observed bytes in protected History or in
/// protected copies. Never put their digest in a job or journal. A different
/// occupant needs a new inspection and a new decision about what to keep.
pub fn place_protected_pull(
    root: &Path,
    path: &str,
    observed: Option<&[u8]>,
    incoming: Option<&[u8]>,
    copy: Option<(&str, &str)>,
) -> Result<(), MaterializeError> {
    let root = std::fs::canonicalize(root).map_err(|e| MaterializeError::io(root, &e))?;
    let target = resolve_target(&root, path)?;
    let relative = target
        .strip_prefix(&root)
        .map_err(|_| MaterializeError::UnsafeTargetPath)?;
    if classify_engine_file_path(&relative.to_string_lossy().replace('\\', "/"))
        != PathClassification::Secret
    {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let folder = target.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
    // The workspace actor serializes protected placements. Use a single
    // reserved name in its private local directory so retry after a crash
    // also cleans up the previous temp, even for a different file.
    let private = root.join(".dohc/local");
    let name = OsStr::new(STAGING_NAME);
    let tmp = private.join(name);
    let local = SecretParentGuard::open_existing(&root, &tmp, &private)?
        .ok_or(MaterializeError::PermissionsNotKept)?;
    remove_staging(&local, name, &tmp)?;
    let _parent = if incoming.is_some() {
        SecretParentGuard::open_or_create(&root, &target, folder)?
    } else if let Some(parent) = SecretParentGuard::open_existing(&root, &target, folder)? {
        parent
    } else {
        return Ok(());
    };
    if let Some(expected) = incoming
        && observed == incoming
        && other_leaf_spelling(&target).is_none()
    {
        return match read_current_no_follow(&target)? {
            CurrentTarget::Present(bytes) if bytes == expected => Ok(()),
            _ => Err(MaterializeError::StaleTarget),
        };
    }
    let _proof = match (copy, observed) {
        (Some((version, id)), Some(expected)) => {
            Some(hold_copy(&root, path, version, id, expected)?)
        }
        _ => None,
    };
    let mut cleanup = SecretPlaintextTempCleanup {
        parent: &local,
        path: &tmp,
        name,
        armed: false,
    };
    if let Some(bytes) = incoming {
        let acl = dohc_windows_files::Dacl::private_file_in(&private)
            .map_err(|_| MaterializeError::PermissionsNotKept)?
            .ok_or(MaterializeError::PermissionsNotKept)?;
        let mut file = dohc_windows_files::create_new_with_dacl(&tmp, Some(&acl))
            .map_err(|e| terminal_lock_classification(e, &tmp))?;
        cleanup.armed = true;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| MaterializeError::io(&tmp, &e))?;
    }
    if let Some(expected) = observed {
        retry_while_locked(&target, &target, &StdBackoff, MAX_REPLACE_ATTEMPTS, || {
            // Open the actual leaf, including non-ASCII case variants.
            // The parent is pinned, and the handle still has to match
            // both this name and the bytes we retained.
            let stored = other_leaf_spelling(&target).map(|name| target.with_file_name(name));
            match dohc_windows_files::in_place::remove_if_unchanged(
                stored.as_deref().unwrap_or(&target),
                expected,
            ) {
                Ok(true) => Ok(Attempt::Done(())),
                Ok(false) => Err(MaterializeError::StaleTarget),
                Err(e) if is_transient_lock(&e) => Ok(Attempt::Locked(e)),
                Err(e) => Err(terminal_lock_classification(e, &target)),
            }
        })?;
    }
    if incoming.is_some() {
        move_exclusively(&tmp, &target, None)?;
        cleanup.disarm();
    } else if entry_exists(&target)? {
        return Err(MaterializeError::StaleTarget);
    }
    Ok(())
}
