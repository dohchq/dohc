use super::{VersionedTextStore, get_version, map_version_row};
use crate::{DomainError, MomentOp, SecretMomentRecord, SecretOp, VersionRecord};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryMomentPosition {
    pub recorded_at_ms: i64,
    pub moment_order: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryMarkerPosition {
    pub created_at_ms: i64,
    pub version_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryCursor {
    pub format: u32,
    pub engine_uuid: String,
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: Option<String>,
    pub operation_id: Option<String>,
    pub path_prefix: Option<String>,
    pub text_fence: i64,
    pub protected_fence: i64,
    // Version rows are append-only. Their rowid fences imported old-dated forks too.
    pub marker_fence: i64,
    pub text: Option<HistoryMomentPosition>,
    pub protected: Option<HistoryMomentPosition>,
    pub marker: Option<HistoryMarkerPosition>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryMomentMetadata {
    pub moment_order: i64,
    pub moment_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub before_path: Option<String>,
    pub recorded_at_ms: i64,
    pub operation: MomentOp,
    pub after_content_kind: String,
    pub after_byte_length: Option<i64>,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub sync_record_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryPageRead {
    pub active_version: VersionRecord,
    pub cursor: HistoryCursor,
    // Each stream includes a limit+1 probe. RPC advances only rows it emits.
    pub moments: Vec<HistoryMomentMetadata>,
    pub protected_moments: Vec<SecretMomentRecord>,
    pub version_markers: Vec<VersionRecord>,
}

/// One Main page's change over a window of History.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryDayPage {
    pub object_id: String,
    pub path: String,
    /// Zero for a page made in the window; `None` when the earlier body is unknown.
    pub before_byte_length: Option<i64>,
    /// `None` when the page was deleted or is not text at the end of the window.
    pub after_byte_length: Option<i64>,
    /// Each distinct credited author, or `None` past `DAY_PAGE_AUTHORS`.
    pub author_jsons: Option<Vec<Option<String>>>,
}

const DAY_PAGE_AUTHORS: usize = 8;
const DAY_PAGE_WINDOW_MS: i64 = 26 * 3_600_000;

impl VersionedTextStore<'_> {
    /// Main's objects changed only on this computer in `[start_ms, end_ms)` whose last path is
    /// Markdown. An object any other imported moment touched in the window is left out; a local
    /// settlement keeps the author its relay copy credits, as in History.
    pub fn history_day_pages(
        &self,
        workspace_id: &str,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<HistoryDayPage>, DomainError> {
        if start_ms < 0 || end_ms <= start_ms || end_ms - start_ms > DAY_PAGE_WINDOW_MS {
            return Err(DomainError::InvalidInput {
                reason: "history day window must be under 26 hours",
            });
        }
        let author = credited_author("m", None);
        // The ninth column is NULL for a local moment, 0 for the relay's copy of the local
        // moment before it, and 1 for any other imported moment.
        let sql = format!(
            "SELECT m.object_id,m.path,m.operation,COALESCE(m.after_content_kind,'text'), \
             b.byte_length,COALESCE(m.before_present,0),pb.byte_length,{author}, \
             CASE WHEN {imported} THEN NOT {relayed} END, \
             m.moment_order,m.before_blob_sha256,m.after_blob_sha256,m.metadata_origin \
             FROM moments m INDEXED BY idx_moments_history_time \
             LEFT JOIN blobs b ON b.sha256=m.after_blob_sha256 \
             LEFT JOIN blobs pb ON pb.sha256=m.payload_before_blob_sha256 \
             WHERE m.workspace_id=?1 AND m.version_id='main' \
             AND m.recorded_at_ms>=?2 AND m.recorded_at_ms<?3 \
             ORDER BY m.recorded_at_ms,m.moment_order",
            imported = imported("m"),
            relayed = relay_of_previous("m"),
        );
        // ?2 lists [object, order, later order] gaps in a page's chain of local moments.
        let synced_between = format!(
            "SELECT DISTINCT json_extract(g.value,'$[0]') FROM json_each(?2) g \
             WHERE EXISTS (SELECT 1 FROM moments m \
             WHERE m.workspace_id=?1 AND m.object_id=json_extract(g.value,'$[0]') \
             AND m.moment_order>json_extract(g.value,'$[1]') \
             AND m.moment_order<json_extract(g.value,'$[2]') \
             AND m.version_id='main' AND {} AND NOT {})",
            imported("m"),
            relay_of_previous("m"),
        );
        self.store.read_with(|conn| {
            let mut stmt = conn.prepare(&sql).map_err(DomainError::sql_corrupt)?;
            let mut rows = stmt
                .query(params![workspace_id, start_ms, end_ms])
                .map_err(DomainError::sql_corrupt)?;
            let mut pages: Vec<HistoryDayPage> = Vec::new();
            let mut index = std::collections::HashMap::<String, usize>::new();
            let mut synced = std::collections::HashSet::<String>::new();
            // Beside each page, its local moments today: order, and its text before and after.
            type Link = (i64, Option<String>, Option<String>);
            let mut chains: Vec<Vec<Link>> = Vec::new();
            while let Some(r) = rows.next().map_err(DomainError::sql_corrupt)? {
                // Kept text is no file change. Over a 10,000-moment day, SQL's `NOT IN` for this
                // measured about a millisecond slower.
                let origin = r
                    .get_ref(12)
                    .and_then(|origin| Ok(origin.as_str()?))
                    .map_err(DomainError::sql_corrupt)?;
                if super::is_capture_recovery_origin(origin) {
                    continue;
                }
                let object_id: String = r.get(0).map_err(DomainError::sql_corrupt)?;
                match r
                    .get::<_, Option<bool>>(8)
                    .map_err(DomainError::sql_corrupt)?
                {
                    Some(true) => {
                        synced.insert(object_id);
                        continue;
                    }
                    Some(false) => continue,
                    None => {}
                }
                let operation: String = r.get(2).map_err(DomainError::sql_corrupt)?;
                let kind: String = r.get(3).map_err(DomainError::sql_corrupt)?;
                let after: Option<i64> = r.get(4).map_err(DomainError::sql_corrupt)?;
                let author: Option<String> = r.get(7).map_err(DomainError::sql_corrupt)?;
                let slot = match index.get(&object_id) {
                    Some(slot) => *slot,
                    None => {
                        let before_present: i64 = r.get(5).map_err(DomainError::sql_corrupt)?;
                        let before: Option<i64> = r.get(6).map_err(DomainError::sql_corrupt)?;
                        index.insert(object_id.clone(), pages.len());
                        pages.push(HistoryDayPage {
                            object_id,
                            path: String::new(),
                            // 2 records a file that existed before the moment.
                            before_byte_length: if before_present == 2 { before } else { Some(0) },
                            after_byte_length: None,
                            author_jsons: Some(Vec::new()),
                        });
                        chains.push(Vec::new());
                        pages.len() - 1
                    }
                };
                let left: Option<String> = r.get(11).map_err(DomainError::sql_corrupt)?;
                chains[slot].push((
                    r.get(9).map_err(DomainError::sql_corrupt)?,
                    r.get(10).map_err(DomainError::sql_corrupt)?,
                    // A delete records the removed text as its after side but leaves no file.
                    (operation != "delete").then_some(left).flatten(),
                ));
                let page = &mut pages[slot];
                page.path = r.get(1).map_err(DomainError::sql_corrupt)?;
                page.after_byte_length = (operation != "delete" && kind == "text")
                    .then_some(after)
                    .flatten();
                if let Some(authors) = &mut page.author_jsons
                    && !authors.contains(&author)
                {
                    authors.push(author);
                    if authors.len() > DAY_PAGE_AUTHORS {
                        page.author_jsons = None;
                    }
                }
            }
            // Each local moment usually starts from the text the one before it left. Where it
            // doesn't, or the one before was a delete, a synced moment stamped outside the day,
            // such as an edit from a clock that runs behind, may sit between them, and its bytes
            // would count as this computer's. A rolled-back delete breaks the chain too, with
            // nothing synced between, so the page drops only when a synced moment is there.
            let mut gaps = Vec::new();
            for (page, mut chain) in pages.iter().zip(chains) {
                if synced.contains(&page.object_id) {
                    continue;
                }
                chain.sort_unstable_by_key(|link| link.0);
                gaps.extend(
                    chain
                        .windows(2)
                        .filter(|pair| pair[0].2.is_none() || pair[1].1 != pair[0].2)
                        .map(|pair| serde_json::json!([page.object_id, pair[0].0, pair[1].0])),
                );
            }
            if !gaps.is_empty() {
                let mut stmt = conn
                    .prepare(&synced_between)
                    .map_err(DomainError::sql_corrupt)?;
                let mut rows = stmt
                    .query(params![
                        workspace_id,
                        serde_json::Value::from(gaps).to_string()
                    ])
                    .map_err(DomainError::sql_corrupt)?;
                while let Some(r) = rows.next().map_err(DomainError::sql_corrupt)? {
                    synced.insert(r.get(0).map_err(DomainError::sql_corrupt)?);
                }
            }
            pages.retain(|page| {
                !synced.contains(&page.object_id)
                    && std::path::Path::new(&page.path)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
            });
            Ok(pages)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn history_page(
        &self,
        workspace_id: &str,
        version_id: Option<&str>,
        object_id: Option<&str>,
        operation_id: Option<&str>,
        path_prefix: Option<&str>,
        limit: usize,
        cursor: Option<HistoryCursor>,
    ) -> Result<HistoryPageRead, DomainError> {
        if !(1..=50).contains(&limit)
            || object_id == Some("")
            || (path_prefix.is_some() && (object_id.is_some() || operation_id.is_some()))
        {
            return Err(DomainError::InvalidInput {
                reason: "invalid history page scope or limit",
            });
        }
        if let Some(prefix) = path_prefix {
            validate_path_prefix(prefix)?;
        }
        if let Some(operation) = operation_id {
            super::validate_identifier(operation, "operation_id")?;
            if !operation.starts_with(super::OPERATION_ID_PREFIX) {
                return Err(DomainError::InvalidInput {
                    reason: "invalid operation id",
                });
            }
        }
        let active_version = self.get_active_version(workspace_id)?;
        let selected_version_id = version_id.unwrap_or(&active_version.version_id).to_owned();
        let version_id = selected_version_id.as_str();
        let engine_uuid = self.store.engine_uuid().map_err(DomainError::from)?;
        let scoped_no_protected = object_id.is_some() || operation_id.is_some();
        let scoped_no_markers = scoped_no_protected || path_prefix.is_some();
        self.store.read_with(|conn| {
            get_version(conn, workspace_id, version_id)?.ok_or(DomainError::VersionNotFound)?;
            let cursor = match cursor {
                Some(cursor) => {
                    let valid_position = |position: &Option<HistoryMomentPosition>, fence: i64| {
                        position
                            .as_ref()
                            .is_none_or(|p| p.moment_order >= 0 && p.moment_order <= fence)
                    };
                    let protected_streams_empty = !scoped_no_protected
                        || (cursor.protected_fence == -1 && cursor.protected.is_none());
                    let marker_streams_empty = !scoped_no_markers
                        || (cursor.marker_fence == -1 && cursor.marker.is_none());
                    if cursor.format != 1
                        || cursor.engine_uuid != engine_uuid
                        || cursor.workspace_id != workspace_id
                        || cursor.version_id != version_id
                        || cursor.object_id.as_deref() != object_id
                        || cursor.operation_id.as_deref() != operation_id
                        || cursor.path_prefix.as_deref() != path_prefix
                        || cursor.text_fence < -1
                        || cursor.protected_fence < -1
                        || cursor.marker_fence < -1
                        || !valid_position(&cursor.text, cursor.text_fence)
                        || !valid_position(&cursor.protected, cursor.protected_fence)
                        || !protected_streams_empty
                        || !marker_streams_empty
                    {
                        return Err(DomainError::InvalidInput {
                            reason: "history cursor scope or store changed; refresh history",
                        });
                    }
                    cursor
                }
                None => {
                    HistoryCursor {
                        format: 1,
                        engine_uuid,
                        workspace_id: workspace_id.to_owned(),
                        version_id: version_id.to_owned(),
                        object_id: object_id.map(str::to_owned),
                        operation_id: operation_id.map(str::to_owned),
                        path_prefix: path_prefix.map(str::to_owned),
                        text_fence: conn
                            .query_row(
                                text_fence_query(object_id.is_some()),
                                rusqlite::params_from_iter(
                                    [Some(workspace_id), Some(version_id)]
                                        .into_iter()
                                        .chain(object_id.map(Some)),
                                ),
                                |r| r.get(0),
                            )
                            .map_err(DomainError::sql_corrupt)?,
                        protected_fence: if scoped_no_protected {
                            -1
                        } else {
                            conn.query_row(
                                "SELECT COALESCE(MAX(moment_order),-1) FROM secret_moments \
                             WHERE workspace_id=?1 AND version_id=?2",
                                params![workspace_id, version_id],
                                |r| r.get(0),
                            )
                            .map_err(DomainError::sql_corrupt)?
                        },
                        marker_fence: if scoped_no_markers {
                            -1
                        } else {
                            conn.query_row(
                            "SELECT COALESCE(MAX(rowid),-1) FROM versions WHERE workspace_id=?1",
                            [workspace_id], |r| r.get(0),
                        ).map_err(DomainError::sql_corrupt)?
                        },
                        text: None,
                        protected: None,
                        marker: None,
                    }
                }
            };
            let moments = read_text(conn, &cursor, limit + 1)?;
            let protected_moments = if scoped_no_protected {
                Vec::new()
            } else {
                read_protected(conn, &cursor, limit + 1)?
            };
            let version_markers = if scoped_no_markers {
                Vec::new()
            } else {
                read_markers(conn, &cursor, limit + 1)?
            };
            Ok(HistoryPageRead {
                active_version,
                cursor,
                moments,
                protected_moments,
                version_markers,
            })
        })
    }
}

fn validate_path_prefix(prefix: &str) -> Result<(), DomainError> {
    if prefix.is_empty()
        || prefix.len() > 4096
        || prefix.contains(['\0', '\\'])
        || prefix.starts_with('/')
        || prefix.ends_with('/')
        || prefix.as_bytes().get(1) == Some(&b':')
    {
        return Err(DomainError::InvalidInput {
            reason: "invalid history path prefix",
        });
    }
    for segment in prefix.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || dohc_engine_files::floor::segment_is_ignored(
                &dohc_engine_files::floor::reserved_key(segment),
            )
        {
            return Err(DomainError::InvalidInput {
                reason: "invalid history path prefix",
            });
        }
    }
    Ok(())
}

fn push_path_prefix_sql(
    binds: &mut Vec<Box<dyn rusqlite::ToSql>>,
    column: &str,
    prefix: &str,
) -> String {
    let eq_idx = binds.len() + 1;
    let lo_idx = eq_idx + 1;
    let hi_idx = eq_idx + 2;
    binds.push(Box::new(prefix.to_owned()));
    binds.push(Box::new(format!("{prefix}/")));
    binds.push(Box::new(format!("{prefix}0")));
    format!("({column}=?{eq_idx} OR ({column}>=?{lo_idx} AND {column}<?{hi_idx}))")
}

fn text_fence_query(object: bool) -> &'static str {
    if object {
        "SELECT COALESCE(MAX(moment_order),-1) FROM moments WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3"
    } else {
        "SELECT COALESCE(MAX(moment_order),-1) FROM moments WHERE workspace_id=?1 AND version_id=?2"
    }
}

fn read_text(
    conn: &Connection,
    cursor: &HistoryCursor,
    limit: usize,
) -> Result<Vec<HistoryMomentMetadata>, DomainError> {
    let (sql, binds) = text_query(cursor, limit);
    let mut stmt = conn.prepare(&sql).map_err(DomainError::sql_corrupt)?;
    let refs = binds.iter().map(|b| b.as_ref()).collect::<Vec<_>>();
    let rows = stmt
        .query_map(refs.as_slice(), map_history_text_row)
        .map_err(DomainError::sql_corrupt)?;
    rows.map(|r| r.map_err(DomainError::sql_corrupt)?).collect()
}

fn text_query(cursor: &HistoryCursor, limit: usize) -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
    // The admission fence must not make SQLite sort all eligible rows before LIMIT.
    let index = if cursor.operation_id.is_some() {
        "idx_moments_operation_correlation"
    } else if cursor.object_id.is_some() {
        "idx_moments_object_history_time"
    } else {
        "idx_moments_history_time"
    };
    let author = credited_author("m", Some("?3"));
    // No payload column is selected, including for oversized live-document blobs.
    let mut sql = format!(
        "SELECT m.moment_order,m.moment_id,m.version_id,m.object_id,m.path,m.recorded_at_ms,m.operation, \
         COALESCE(m.after_content_kind,'text'),COALESCE(b.byte_length,bb.byte_length), \
         m.metadata_origin,m.metadata_summary,m.metadata_correlation_id,{author}, \
         COALESCE(m.sync_record_only,0),m.payload_before_path \
         FROM moments m INDEXED BY {index} \
         LEFT JOIN blobs b ON b.sha256=m.after_blob_sha256 \
         LEFT JOIN binary_blobs bb ON bb.sha256=m.after_binary_sha256 \
         WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.moment_order<=?3 \
         AND NOT EXISTS (SELECT 1 FROM materialization_jobs j \
         WHERE j.workspace_id=m.workspace_id AND j.job_id='restore-delete-mat_'||m.moment_id)",
    );
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> = vec![
        Box::new(cursor.workspace_id.clone()),
        Box::new(cursor.version_id.clone()),
        Box::new(cursor.text_fence),
    ];
    if let Some(object_id) = &cursor.object_id {
        sql.push_str(&format!(" AND m.object_id=?{}", binds.len() + 1));
        binds.push(Box::new(object_id.clone()));
    }
    if let Some(prefix) = &cursor.path_prefix {
        let path_match = push_path_prefix_sql(&mut binds, "m.path", prefix);
        let before_match = push_path_prefix_sql(&mut binds, "m.payload_before_path", prefix);
        sql.push_str(&format!(" AND ({path_match} OR {before_match})"));
    }
    if let Some(operation_id) = &cursor.operation_id {
        sql.push_str(&format!(
            " AND m.metadata_correlation_id=?{} AND coalesce(m.sync_record_only,0)=0
            AND NOT EXISTS (SELECT 1 FROM replication_log r WHERE r.workspace_id=m.workspace_id
                AND r.imported=1 AND r.op_kind='moment.append'
                AND json_extract(r.payload_json,'$.momentId')=m.moment_id)",
            binds.len() + 1
        ));
        binds.push(Box::new(operation_id.clone()));
    } else {
        sql.push_str(
            " AND NOT COALESCE((m.operation='write' \
                AND m.payload_before_path=m.payload_after_path \
                AND m.payload_before_content_kind=m.payload_after_content_kind \
                AND m.payload_before_blob_sha256=m.payload_after_blob_sha256), 0)",
        );
        sql.push_str(&format!(
            " AND NOT (COALESCE(m.sync_record_only,0)=1 AND EXISTS (SELECT 1 FROM moments l \
                WHERE l.workspace_id=m.workspace_id AND l.moment_order=(SELECT MAX(p.moment_order) \
                    FROM moments p WHERE p.workspace_id=m.workspace_id AND p.object_id=m.object_id \
                    AND p.moment_order<m.moment_order) \
                AND {}))",
            relay_copy("l", "m")
        ));
    }
    if let Some(position) = &cursor.text {
        sql.push_str(&format!(
            " AND (m.recorded_at_ms,m.moment_order)<(?{},?{})",
            binds.len() + 1,
            binds.len() + 2
        ));
        binds.push(Box::new(position.recorded_at_ms));
        binds.push(Box::new(position.moment_order));
    }
    sql.push_str(&format!(
        " ORDER BY m.recorded_at_ms DESC,m.moment_order DESC LIMIT ?{}",
        binds.len() + 1
    ));
    binds.push(Box::new(limit as i64));
    (sql, binds)
}

/// `moment` arrived by sync.
fn imported(moment: &str) -> String {
    // `+moment_id` drops the column's text affinity, so `replication_log_moment` serves this.
    // Without it SQLite scans the log once per moment.
    format!(
        "EXISTS (SELECT 1 FROM replication_log r WHERE r.workspace_id={moment}.workspace_id \
         AND r.imported=1 AND r.op_kind='moment.append' \
         AND json_extract(r.payload_json,'$.momentId')=+{moment}.moment_id)"
    )
}

/// `moment` is the relay's copy of the object's moment before it.
fn relay_of_previous(moment: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM moments l WHERE l.workspace_id={moment}.workspace_id \
         AND l.moment_order=(SELECT MAX(p.moment_order) FROM moments p \
             WHERE p.workspace_id={moment}.workspace_id AND p.object_id={moment}.object_id \
             AND p.moment_order<{moment}.moment_order) \
         AND {})",
        relay_copy("l", moment)
    )
}

fn relay_copy(local: &str, relay: &str) -> String {
    format!(
        "CASE WHEN {local}.metadata_origin='ydoc' AND COALESCE({local}.sync_record_only,0)=0 \
         AND {local}.operation='write' \
         AND instr(COALESCE({local}.author_json,''),'\"kind\":\"unattributed\"')>0 \
         AND {relay}.sync_record_only=1 AND {relay}.operation='write' \
         AND {relay}.author_json IS NOT NULL \
         AND instr({relay}.author_json,'\"kind\":\"unattributed\"')=0 \
         AND {relay}.version_id={local}.version_id AND {relay}.object_id={local}.object_id \
         AND {relay}.path={local}.path AND {relay}.before_present={local}.before_present \
         AND {relay}.payload_before_blob_sha256 IS {local}.payload_before_blob_sha256 \
         AND {relay}.payload_after_blob_sha256={local}.payload_after_blob_sha256 \
         THEN EXISTS (SELECT 1 FROM live_settlement_publication_admissions a \
             WHERE a.workspace_id={relay}.workspace_id AND a.moment_id={relay}.moment_id \
             AND json_extract(a.admission_json,'$.status')='accepted') ELSE 0 END"
    )
}

pub(crate) fn credited_author(local: &str, through: Option<&str>) -> String {
    let through = through.map_or(String::new(), |bound| {
        format!("AND r.moment_order<={bound}")
    });
    format!(
        "COALESCE((SELECT r.author_json FROM moments r WHERE r.workspace_id={local}.workspace_id \
             AND r.moment_order=(SELECT MIN(n.moment_order) FROM moments n \
                 WHERE n.workspace_id={local}.workspace_id AND n.object_id={local}.object_id \
                 AND n.moment_order>{local}.moment_order) \
             {through} AND {}),{local}.author_json)",
        relay_copy(local, "r")
    )
}

fn map_history_text_row(
    r: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<HistoryMomentMetadata, DomainError>> {
    let operation: String = r.get(6)?;
    let mut moment = HistoryMomentMetadata {
        moment_order: r.get(0)?,
        moment_id: r.get(1)?,
        version_id: r.get(2)?,
        object_id: r.get(3)?,
        path: r.get(4)?,
        before_path: r.get(14)?,
        recorded_at_ms: r.get(5)?,
        operation: MomentOp::Write,
        after_content_kind: r.get(7)?,
        after_byte_length: r.get(8)?,
        metadata_origin: r.get(9)?,
        metadata_summary: r.get(10)?,
        metadata_correlation_id: r.get(11)?,
        author_json: r.get(12)?,
        sync_record_only: r.get::<_, i64>(13)? != 0,
    };
    Ok(MomentOp::from_db(&operation).map(|operation| {
        moment.operation = operation;
        moment
    }))
}

fn protected_query(
    cursor: &HistoryCursor,
    limit: usize,
) -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
    let mut sql = String::from(
        "SELECT moment_order,moment_id,workspace_id,version_id,path,recorded_at_ms,operation,metadata_origin,metadata_summary,metadata_correlation_id \
         FROM secret_moments INDEXED BY idx_secret_moments_history_time \
         WHERE workspace_id=?1 AND version_id=?2 AND moment_order<=?3",
    );
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> = vec![
        Box::new(cursor.workspace_id.clone()),
        Box::new(cursor.version_id.clone()),
        Box::new(cursor.protected_fence),
    ];
    if let Some(prefix) = &cursor.path_prefix {
        let path_match = push_path_prefix_sql(&mut binds, "path", prefix);
        sql.push_str(&format!(" AND {path_match}"));
    }
    if let Some(p) = &cursor.protected {
        sql.push_str(&format!(
            " AND (recorded_at_ms,moment_order)<(?{},?{})",
            binds.len() + 1,
            binds.len() + 2
        ));
        binds.push(Box::new(p.recorded_at_ms));
        binds.push(Box::new(p.moment_order));
    }
    sql.push_str(&format!(
        " ORDER BY recorded_at_ms DESC,moment_order DESC LIMIT ?{}",
        binds.len() + 1
    ));
    binds.push(Box::new(limit as i64));
    (sql, binds)
}

fn read_protected(
    conn: &Connection,
    cursor: &HistoryCursor,
    limit: usize,
) -> Result<Vec<SecretMomentRecord>, DomainError> {
    let (sql, binds) = protected_query(cursor, limit);
    let refs = binds.iter().map(|b| b.as_ref()).collect::<Vec<_>>();
    let mut stmt = conn.prepare(&sql).map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(refs.as_slice(), |r| {
            let operation: String = r.get(6)?;
            let mut moment = SecretMomentRecord {
                moment_order: r.get(0)?,
                moment_id: r.get(1)?,
                workspace_id: r.get(2)?,
                version_id: r.get(3)?,
                path: r.get(4)?,
                recorded_at_ms: r.get(5)?,
                operation: SecretOp::Write,
                metadata_origin: r.get(7)?,
                metadata_summary: r.get(8)?,
                metadata_correlation_id: r.get(9)?,
            };
            Ok(SecretOp::from_db(&operation).map(|operation| {
                moment.operation = operation;
                moment
            }))
        })
        .map_err(DomainError::sql_corrupt)?;
    rows.map(|r| r.map_err(DomainError::sql_corrupt)?).collect()
}
fn read_markers(
    conn: &Connection,
    cursor: &HistoryCursor,
    limit: usize,
) -> Result<Vec<VersionRecord>, DomainError> {
    let mut sql = String::from(
        "SELECT workspace_id,version_id,kind,name,created_at_ms,fork_version_id,fork_moment_id,archived_at_ms FROM versions WHERE workspace_id=?1 AND rowid<=?2",
    );
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> = vec![
        Box::new(cursor.workspace_id.clone()),
        Box::new(cursor.marker_fence),
    ];
    if let Some(p) = &cursor.marker {
        sql.push_str(" AND (created_at_ms,version_id)<(?3,?4)");
        binds.push(Box::new(p.created_at_ms));
        binds.push(Box::new(p.version_id.clone()));
    }
    sql.push_str(&format!(
        " ORDER BY created_at_ms DESC,version_id DESC LIMIT ?{}",
        binds.len() + 1
    ));
    binds.push(Box::new(limit as i64));
    let refs = binds.iter().map(|b| b.as_ref()).collect::<Vec<_>>();
    let mut stmt = conn.prepare(&sql).map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(refs.as_slice(), map_version_row)
        .map_err(DomainError::sql_corrupt)?;
    rows.map(|r| r.map_err(DomainError::sql_corrupt)?).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_text_query_uses_the_time_index_without_a_sort() {
        let dir = dohc_engine_testkit::ScratchDir::new().unwrap();
        let store = dohc_engine_storage::EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&dir).unwrap(),
            1,
        )
        .unwrap();
        for position in [
            None,
            Some(HistoryMomentPosition {
                recorded_at_ms: 100,
                moment_order: 10,
            }),
        ] {
            let cursor = HistoryCursor {
                format: 1,
                engine_uuid: "test".into(),
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: None,
                operation_id: None,
                path_prefix: None,
                text_fence: 100,
                protected_fence: -1,
                marker_fence: -1,
                text: position,
                protected: None,
                marker: None,
            };
            let (sql, binds) = text_query(&cursor, 51);
            let plans: Vec<String> = store
                .read_with(|conn| {
                    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                    let refs = binds.iter().map(|b| b.as_ref()).collect::<Vec<_>>();
                    stmt.query_map(refs.as_slice(), |r| r.get(3))?
                        .collect::<Result<Vec<String>, rusqlite::Error>>()
                })
                .unwrap();
            assert!(
                plans.iter().any(|p| p.contains("idx_moments_history_time")),
                "{plans:?}"
            );
            assert!(
                !plans.iter().any(|p| p.contains("TEMP B-TREE")),
                "{plans:?}"
            );
        }
    }

    #[test]
    fn object_history_page_and_fence_search_object_indexes_without_scanning() {
        let dir = dohc_engine_testkit::ScratchDir::new().unwrap();
        let store = dohc_engine_storage::EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&dir).unwrap(),
            1,
        )
        .unwrap();
        for position in [
            None,
            Some(HistoryMomentPosition {
                recorded_at_ms: 100,
                moment_order: 10,
            }),
        ] {
            let cursor = HistoryCursor {
                format: 1,
                engine_uuid: "test".into(),
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: Some("object".into()),
                operation_id: None,
                path_prefix: None,
                text_fence: 100,
                protected_fence: -1,
                marker_fence: -1,
                text: position,
                protected: None,
                marker: None,
            };
            let (sql, binds) = text_query(&cursor, 51);
            let plans: Vec<String> = store
                .read_with(|conn| {
                    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                    let refs = binds.iter().map(|b| b.as_ref()).collect::<Vec<_>>();
                    stmt.query_map(refs.as_slice(), |r| r.get(3))?
                        .collect::<Result<Vec<String>, rusqlite::Error>>()
                })
                .unwrap();
            assert!(
                plans.iter().any(|p| p
                    .contains("SEARCH m USING INDEX idx_moments_object_history_time")
                    && p.contains("object_id=?")),
                "{plans:?}"
            );
            assert!(
                !plans
                    .iter()
                    .any(|p| p.contains("SCAN m") || p.contains("TEMP B-TREE")),
                "{plans:?}"
            );
        }
        let plans: Vec<String> = store
            .read_with(|conn| {
                let mut stmt =
                    conn.prepare(&format!("EXPLAIN QUERY PLAN {}", text_fence_query(true)))?;
                stmt.query_map(params!["ws", "main", "object"], |r| r.get(3))?
                    .collect::<Result<Vec<String>, rusqlite::Error>>()
            })
            .unwrap();
        assert!(
            plans.iter().any(|p| p.contains("SEARCH moments USING")
                && p.contains("idx_moments_object")
                && p.contains("object_id=?")),
            "{plans:?}"
        );
        assert!(
            !plans.iter().any(|p| p.contains("SCAN moments")),
            "{plans:?}"
        );
    }

    #[test]
    fn path_prefix_history_queries_use_time_indexes_without_a_sort() {
        let dir = dohc_engine_testkit::ScratchDir::new().unwrap();
        let store = dohc_engine_storage::EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&dir).unwrap(),
            1,
        )
        .unwrap();
        for position in [
            None,
            Some(HistoryMomentPosition {
                recorded_at_ms: 100,
                moment_order: 10,
            }),
        ] {
            let cursor = HistoryCursor {
                format: 1,
                engine_uuid: "test".into(),
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: None,
                operation_id: None,
                path_prefix: Some("apps/island".into()),
                text_fence: 100,
                protected_fence: 100,
                marker_fence: -1,
                text: position.clone(),
                protected: position,
                marker: None,
            };
            let (sql, binds) = text_query(&cursor, 51);
            let plans: Vec<String> = store
                .read_with(|conn| {
                    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                    let refs = binds.iter().map(|b| b.as_ref()).collect::<Vec<_>>();
                    stmt.query_map(refs.as_slice(), |r| r.get(3))?
                        .collect::<Result<Vec<String>, rusqlite::Error>>()
                })
                .unwrap();
            assert!(
                plans.iter().any(|p| p.contains("idx_moments_history_time")),
                "{plans:?}"
            );
            assert!(
                !plans.iter().any(|p| p.contains("TEMP B-TREE")),
                "{plans:?}"
            );

            let (sql, binds) = protected_query(&cursor, 51);
            let plans: Vec<String> = store
                .read_with(|conn| {
                    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                    let refs = binds.iter().map(|b| b.as_ref()).collect::<Vec<_>>();
                    stmt.query_map(refs.as_slice(), |r| r.get(3))?
                        .collect::<Result<Vec<String>, rusqlite::Error>>()
                })
                .unwrap();
            assert!(
                plans
                    .iter()
                    .any(|p| p.contains("idx_secret_moments_history_time")),
                "{plans:?}"
            );
            assert!(
                !plans.iter().any(|p| p.contains("TEMP B-TREE")),
                "{plans:?}"
            );
        }
    }

    #[test]
    fn validate_path_prefix_accepts_relative_folders_and_rejects_unsafe_paths() {
        for ok in ["notes", "apps/workshop-island", "a/b/c..d", "dir/file.md"] {
            assert!(validate_path_prefix(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            ".",
            "..",
            "../outside",
            "notes/../secret",
            "/leading",
            "trailing/",
            "a//b",
            "a\\b",
            "C:apps",
            "a\0b",
            ".dohc",
            "apps/.dohc/state",
        ] {
            assert!(validate_path_prefix(bad).is_err(), "{bad}");
        }
    }
}
