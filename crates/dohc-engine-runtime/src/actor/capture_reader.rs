use super::*;
use crate::actor::HeldReader;
use dohc_engine_collab::reader_resolver::{self, PreparedFold};
use dohc_engine_files::materialize::{PublicationTarget, read_publication_target};
use dohc_engine_sync::PreparedNativeFold;
use rusqlite::OptionalExtension;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

// A reader that misses a capture's deadline has likely hung. Later captures on
// the actor skip it for this long instead of each waiting out a deadline, and
// their notes take the fallback the missed note took.
const HUNG_READER_COOLDOWN: Duration = Duration::from_secs(30);

fn hung_until(actor: &ActorHandle) -> std::sync::MutexGuard<'_, Option<Instant>> {
    actor
        .reader_hung_until
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn reader_ready(actor: &ActorHandle) -> bool {
    actor.reader_configured.load(Ordering::Acquire)
        && hung_until(actor).is_none_or(|until| Instant::now() >= until)
}

pub(super) fn stale() -> RuntimeError {
    dohc_engine_sync::SyncError::RetryableState {
        reason: "outside-fold-stale",
    }
    .into()
}

pub(super) fn is_stale<T>(result: &Result<T, RuntimeError>) -> bool {
    matches!(
        result,
        Err(RuntimeError::Sync(
            dohc_engine_sync::SyncError::RetryableState {
                reason: "outside-fold-stale"
            }
        ))
    )
}

pub(super) fn file_matches(root: &std::path::Path, input: &CaptureIngest) -> bool {
    matches!(read_publication_target(root, &input.path), Ok(PublicationTarget::Bytes(bytes))
        if bytes == input.text.as_bytes())
}

#[derive(Default)]
pub(super) struct PreparedFolds {
    pub(super) reader: Vec<PreparedFold>,
    pub(super) native: Vec<PreparedNativeFold>,
}

impl PreparedFolds {
    pub(super) fn is_empty(&self) -> bool {
        self.reader.is_empty() && self.native.is_empty()
    }
}

pub(super) fn indexing(
    indexing: CaptureIndexing,
    root: PathBuf,
    folds: Arc<PreparedFolds>,
) -> CaptureIndexing {
    if folds.is_empty() {
        indexing
    } else {
        CaptureIndexing::Reader {
            indexing: Box::new(indexing),
            root,
            folds,
        }
    }
}

// Admit only a subset whose native and editor readings agree. Everything uncertain
// uses the reader; Strict remains the only Markdown parse on the native path.
fn needs_reader(source: &str) -> bool {
    if source.ends_with('\r') {
        return true;
    }
    let mut fenced = false;
    let mut list = false;
    let mut list_gap = false;
    for line in source.as_bytes().split(|byte| *byte == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.starts_with(b"```") {
            if line == b"```" {
                fenced = !fenced;
            } else if !fenced
                && line[3..].iter().all(u8::is_ascii_alphanumeric)
                && !line[3..].is_empty()
            {
                fenced = true;
            } else {
                return true;
            }
            list = false;
            continue;
        }
        if fenced {
            if line.contains(&b'\r') {
                return true;
            }
            continue;
        }
        if line.is_empty() {
            list_gap |= list;
            list = false;
            continue;
        }
        // Indentation includes item bodies and quote overflow. A continuation
        // after a flat item can also be an item body without any indentation.
        if line[0].is_ascii_whitespace() || line.ends_with(b"  ") {
            return true;
        }
        let mut digits = 0;
        let mut item = line.starts_with(b"- ") || line.starts_with(b"+ ");
        for (index, byte) in line.iter().enumerate() {
            if index == digits && byte.is_ascii_digit() {
                digits += 1;
            }
            if index == digits && matches!(byte, b'.' | b')') {
                item = line.get(index + 1) == Some(&b' ');
            }
            // marked's inline grammar plus dohc's wikilinks, atoms, highlight,
            // math and table metadata. Backticks here are inline, not fenced.
            if matches!(
                byte,
                b'*' | b'_'
                    | b'['
                    | b'<'
                    | b'>'
                    | b'~'
                    | b'\\'
                    | b'&'
                    | b':'
                    | b'@'
                    | b'='
                    | b'$'
                    | b'{'
                    | b'|'
                    | b'`'
                    | b'\0'..=b'\x1f'
            ) || (*byte == b'.'
                && index >= 3
                && line[index - 3..index].eq_ignore_ascii_case(b"www"))
                || (*byte == 0xee || *byte == 0xef)
            {
                return true;
            }
        }
        if item
            && line
                .get(if digits == 0 { 2 } else { digits + 2 })
                .is_none_or(|byte| matches!(byte, b' ' | b'#' | b'-' | b'+' | b'0'..=b'9'))
        {
            return true;
        }
        // A line of only dashes can underline a setext heading.
        let dashes = line.trim_ascii_end().iter().all(|byte| *byte == b'-');
        if list && !item || list_gap && item || dashes || line == b"+" {
            return true;
        }
        list = item;
        list_gap = false;
    }
    fenced
}

fn eligible(inputs: &[CaptureIngest]) -> Vec<CaptureIngest> {
    inputs
        .iter()
        .filter(|input| {
            input.path.rsplit_once('.').is_some_and(|(_, extension)| {
                ["md", "markdown", "mdx"]
                    .iter()
                    .any(|kind| extension.eq_ignore_ascii_case(kind))
            }) && input.text.len() <= reader_resolver::MAX_FOLD_SOURCE_BYTES
                && needs_reader(&input.text)
        })
        .cloned()
        .collect()
}

fn fold_key_in(conn: &Connection, input: &CaptureIngest) -> Result<Option<DocKey>, RuntimeError> {
    let hold = capture_file_holds::hold_in(conn, &input.workspace_id, &input.path)?;
    // Capture refuses a note whose switch write is pending, so it gets no fold.
    if hold.is_none()
        && switch_placement_waits(
            conn,
            &input.workspace_id,
            &input.path,
            input.text.as_bytes(),
        )?
    {
        return Ok(None);
    }
    let version = hold.map_or(input.version_id.clone(), |hold| hold.source_version_id);
    let object: Option<(String, String)> = conn
        .query_row(
            "SELECT object_id,blob_sha256 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND path=?3",
            params![input.workspace_id, version, input.path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(StorageError::corrupt_public)?;
    let Some((object, sha)) = object else {
        return Ok(None);
    };
    if sha == dohc_engine_storage::hex_sha256(input.text.as_bytes()) {
        return Ok(None);
    }
    Ok(Some(DocKey::new(&input.workspace_id, version, object)?))
}

/// The reader one capture pass prepares its notes with, opened at the first.
/// Opening one reads and checks the whole schema, which takes longer than
/// recording a small note, so a pass keeps it. It holds no transaction between
/// notes, so each read sees the store as it is then and no checkpoint waits
/// for it.
#[derive(Default)]
pub struct CaptureReader(Option<HeldReader>);

fn prepare_native(
    actor: &ActorHandle,
    inputs: &[CaptureIngest],
    leases: &LeaseRegistry,
    reader: &mut CaptureReader,
) -> Vec<PreparedNativeFold> {
    let store = match reader.0.take() {
        Some(store) => store,
        None => match HeldReader::open(actor.location()) {
            Ok(store) => store,
            Err(_) => return Vec::new(),
        },
    };
    let mut failed = false;
    let folds = inputs
        .iter()
        .filter_map(|input| {
            let fold = store.read_with(|conn| {
                let Some(key) = fold_key_in(conn, input)?.filter(|key| !leases.is_held(key)) else {
                    return Ok::<_, RuntimeError>(None);
                };
                Ok(PreparedNativeFold::prepare_in(
                    conn,
                    &key,
                    &input.path,
                    &input.text,
                )?)
            });
            #[cfg(test)]
            tests::after_native_fold(actor);
            failed |= fold.is_err();
            fold.ok().flatten()
        })
        .collect();
    // After a failed read the next note opens a reader of its own.
    if !failed {
        reader.0 = Some(store);
    }
    folds
}

pub(super) async fn prepare(
    actor: &ActorHandle,
    inputs: Arc<[CaptureIngest]>,
    root: &std::path::Path,
    deadline: &mut Option<std::time::Instant>,
) -> Arc<PreparedFolds> {
    let reader = if reader_ready(actor) {
        prepare_eligible(actor, eligible(&inputs), root, deadline).await
    } else {
        Vec::new()
    };
    Arc::new(PreparedFolds {
        reader,
        native: Vec::new(),
    })
}

async fn prepare_eligible(
    actor: &ActorHandle,
    eligible: Vec<CaptureIngest>,
    root: &std::path::Path,
    deadline: &mut Option<std::time::Instant>,
) -> Vec<PreparedFold> {
    if eligible.is_empty() {
        return Vec::new();
    }
    let deadline = *deadline
        .get_or_insert_with(|| std::time::Instant::now() + std::time::Duration::from_secs(5));
    let Ok((resolver, preparations)) = actor
        .run(move |store, cache| {
            let resolver = cache.reader_resolver.clone();
            let mut preparations = Vec::new();
            if resolver.is_some() {
                for input in eligible {
                    let preparation = store
                        .read_with(|conn| {
                            let Some(key) = fold_key_in(conn, &input)? else {
                                return Ok::<_, RuntimeError>(None);
                            };
                            Ok(reader_resolver::prepare_fold(
                                conn,
                                &key,
                                &input.path,
                                &input.text,
                            )?)
                        })
                        .ok()
                        .flatten();
                    if let Some(preparation) = preparation {
                        preparations.push((preparation, input));
                    }
                }
            }
            Ok((resolver, preparations))
        })
        .await
    else {
        return Vec::new();
    };
    let mut folds = Vec::new();
    // A reader that answered a note here is alive; missing the deadline after
    // that means the batch ran out of time.
    let mut answered = false;
    if let Some(resolver) = resolver {
        for (preparation, input) in preparations {
            if !file_matches(root, &input) {
                continue;
            }
            let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
                break;
            };
            match tokio::time::timeout(remaining, preparation.construct(&resolver)).await {
                Ok(Some(fold)) => folds.push(fold),
                // The resolver's own timeout can answer None as this one runs out.
                Ok(None) if Instant::now() < deadline => {}
                _ => {
                    if !answered {
                        *hung_until(actor) = Some(Instant::now() + HUNG_READER_COOLDOWN);
                    }
                    break;
                }
            }
            answered = true;
        }
    }
    #[cfg(test)]
    let _ = tests::after_prepare(actor, root).await;
    folds
}

pub(super) fn prepare_blocking(
    actor: &ActorHandle,
    inputs: Arc<[CaptureIngest]>,
    leases: &LeaseRegistry,
    root: &std::path::Path,
    deadline: &mut Option<std::time::Instant>,
    reader: &mut CaptureReader,
) -> Arc<PreparedFolds> {
    Arc::new(PreparedFolds {
        native: prepare_native(actor, &inputs, leases, reader),
        reader: prepare_reader_blocking(actor, &inputs, root, deadline),
    })
}

fn prepare_reader_blocking(
    actor: &ActorHandle,
    inputs: &[CaptureIngest],
    root: &std::path::Path,
    deadline: &mut Option<std::time::Instant>,
) -> Vec<PreparedFold> {
    if !reader_ready(actor) {
        return Vec::new();
    }
    let eligible = eligible(inputs);
    if eligible.is_empty() {
        return Vec::new();
    }
    // The capture worker is outside Tokio. The actor's writer never enters this runtime.
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
    else {
        return Vec::new();
    };
    runtime.block_on(prepare_eligible(actor, eligible, root, deadline))
}

#[cfg(test)]
#[path = "capture_reader_tests.rs"]
mod tests;
