use super::*;
use dohc_engine_collab::live_update_application::ApplicationHostCoordinate;
use dohc_engine_storage::text;

pub(super) const SETTLEMENT_OP: &str = "live.audit.settlement";

/// Imported audit identifies history; the authenticated owner binding supplies
/// the accepted cursor against which its publication is checked.
pub(crate) fn owner_settlement_cursor_in(
    conn: &Connection,
    owner: &dohc_engine_collab::owner_outbox::draft::OwnerDraftDescriptor,
    moment_id: &str,
    markdown_digest: &str,
) -> Result<Option<i64>, SyncError> {
    let mut stmt = conn
        .prepare(
            "SELECT json_extract(record_json,'$.binding'),json_extract(record_json,'$.terminalCursor')
             FROM live_audit_settlements
             WHERE workspace_id=?1 AND json_extract(record_json,'$.momentId')=?2 AND markdown_digest=?3
               AND json_extract(record_json,'$.relayDatabaseNamespace')=?4
             ORDER BY json_extract(record_json,'$.terminalCursor')",
        )
        .map_err(SyncError::corrupt)?;
    let mut rows = stmt
        .query(params![
            owner.binding.workspace_id,
            moment_id,
            markdown_digest,
            owner.relay_database_namespace,
        ])
        .map_err(SyncError::corrupt)?;
    while let Some(row) = rows.next().map_err(SyncError::corrupt)? {
        let binding: LiveObjectBinding =
            serde_json::from_str(&row.get::<_, String>(0).map_err(SyncError::corrupt)?)
                .map_err(SyncError::corrupt)?;
        if binding == owner.binding {
            return row.get(1).map(Some).map_err(SyncError::corrupt);
        }
    }
    Ok(None)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettlementRecord {
    settlement_id: String,
    relay_database_namespace: String,
    binding: LiveObjectBinding,
    host_coordinate: ApplicationHostCoordinate,
    previous_cursor: i64,
    terminal_cursor: i64,
    previous_ydoc_sequence: i64,
    local_ydoc_sequence: i64,
    application_count: i64,
    native_interval_digest: String,
    accepted_event_count: i64,
    accepted_interval_digest: String,
    moment_id: String,
    markdown_digest: String,
    source_state_vector_digest: String,
    accepted_state_blob_sha256: String,
    recorded_at_ms: i64,
    restore_operation_id: Option<super::Retired>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettlementPayload {
    format_version: u32,
    record_digest: String,
    record: SettlementRecord,
}

impl SettlementRecord {
    fn validate(&self, workspace: &str) -> Result<(), SyncError> {
        self.binding.validate_canonical().map_err(invalid)?;
        self.host_coordinate
            .validate()
            .map_err(SyncError::corrupt)?;
        crate::model::bounded(&self.moment_id, "invalid settlement moment")?;
        if self.binding.workspace_id != workspace
            || self.relay_database_namespace.is_empty()
            || self.relay_database_namespace.len() > 1024
            || self
                .relay_database_namespace
                .bytes()
                .any(|byte| byte.is_ascii_control())
            || [
                self.previous_cursor,
                self.terminal_cursor,
                self.previous_ydoc_sequence,
                self.local_ydoc_sequence,
                self.application_count,
                self.accepted_event_count,
                self.recorded_at_ms,
            ]
            .iter()
            .any(|n| !(0..=crate::MAX_WIRE_INTEGER).contains(n))
            || self.previous_cursor > self.terminal_cursor
            || self.previous_ydoc_sequence > self.local_ydoc_sequence
            || self.application_count > self.accepted_event_count
            || [
                &self.native_interval_digest,
                &self.accepted_interval_digest,
                &self.markdown_digest,
                &self.source_state_vector_digest,
                &self.accepted_state_blob_sha256,
            ]
            .iter()
            .any(|value| !digest(value))
        {
            return Err(invalid("invalid historical live settlement"));
        }
        let identity = serde_json::to_vec(&(
            &self.relay_database_namespace,
            &self.binding,
            self.previous_cursor,
            self.terminal_cursor,
            self.previous_ydoc_sequence,
            self.local_ydoc_sequence,
            &self.native_interval_digest,
            &self.moment_id,
            &self.markdown_digest,
            &self.source_state_vector_digest,
        ))
        .map_err(SyncError::corrupt)?;
        if self.settlement_id != format!("live-settlement-{}", hex_sha256(&identity)) {
            return Err(invalid("historical settlement identity differs"));
        }
        Ok(())
    }

    fn payload(&self) -> Result<serde_json::Value, SyncError> {
        serde_json::to_value(SettlementPayload {
            format_version: 1,
            record_digest: hex_sha256(
                serde_json::to_vec(&serde_json::to_value(self).map_err(SyncError::corrupt)?)
                    .map_err(SyncError::corrupt)?
                    .as_slice(),
            ),
            record: self.clone(),
        })
        .map_err(SyncError::corrupt)
    }
}

/// Native coverage retains its device-local fingerprint. Portable coverage names
/// two endpoints of the accepted-event hash chain, which commits to every event
/// between them without scanning or copying the interval during each sync.
fn accepted_interval(
    conn: &Connection,
    namespace: &str,
    binding: &LiveObjectBinding,
    previous: i64,
    terminal: i64,
) -> Result<(i64, String), SyncError> {
    let p = scope(namespace, binding);
    let json:Option<String>=conn.query_row(&format!("SELECT record_json FROM live_audit_base_publications WHERE {SCOPE} UNION ALL SELECT record_json FROM live_audit_bases WHERE {SCOPE} LIMIT 1"),p,|row|row.get(0)).optional().map_err(SyncError::corrupt)?;
    let base: BaseRecord = serde_json::from_str(&json.ok_or(SyncError::RetryableState {
        reason: "settlement event zero is unavailable",
    })?)
    .map_err(SyncError::corrupt)?;
    base.validate(&binding.workspace_id)?;
    if scope(&base.relay_database_namespace, &base.checkpoint.binding) != p {
        return Err(invalid("settlement event zero scope differs"));
    }
    let boundary = |cursor: i64| -> Result<(i64, i64, String), SyncError> {
        if cursor == 0 {
            return Ok((0, 0, base.checkpoint.evidence_digest.clone()));
        }
        conn.query_row(&format!("SELECT event_count,journal_cursor,evidence_digest FROM live_audit_events WHERE {SCOPE} AND journal_cursor=?6"),params![p[0],p[1],p[2],p[3],p[4],cursor],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).optional().map_err(SyncError::corrupt)?.ok_or(SyncError::RetryableState{reason:"settlement interval boundary is unavailable"})
    };
    let start = boundary(previous)?;
    let end = boundary(terminal)?;
    let count = end
        .0
        .checked_sub(start.0)
        .filter(|count| *count >= 0)
        .ok_or_else(|| invalid("settlement interval order differs"))?;
    let bytes = serde_json::to_vec(&("live-settlement-accepted-interval-v1", p, start, end))
        .map_err(SyncError::corrupt)?;
    Ok((count, hex_sha256(&bytes)))
}

fn require_projection(conn: &Connection, sha: &str) -> Result<(), SyncError> {
    let lengths: Option<(i64, i64)> = text::lengths(conn, sha)
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((length, actual)) = lengths else {
        return Err(SyncError::BlobInvalid);
    };
    if length != actual || !(0..=dohc_engine_domain::MAX_TEXT_BYTES as i64).contains(&length) {
        return Err(SyncError::BlobInvalid);
    }
    let mut hash = Sha256::new();
    for offset in (0..length).step_by(65_536) {
        let bytes: Vec<u8> =
            text::byte_range(conn, sha, offset + 1, 65_536).map_err(SyncError::corrupt)?;
        hash.update(bytes);
    }
    if dohc_engine_storage::hex(&hash.finalize()) != sha {
        return Err(SyncError::BlobInvalid);
    }
    Ok(())
}

fn read_native_metadata(
    conn: &Connection,
    workspace: &str,
    id: &str,
) -> Result<SettlementRecord, SyncError> {
    let record=conn.query_row("SELECT relay_database_namespace,binding_json,host_coordinate_json,previous_cursor,terminal_cursor,previous_ydoc_sequence,local_ydoc_sequence,application_count,interval_digest,moment_id,markdown_digest,source_state_vector_digest,recorded_at_ms FROM live_device_settlements WHERE workspace_id=?1 AND settlement_id=?2 AND restore_operation_id IS NULL",params![workspace,id],|row|{
        let binding=serde_json::from_str(&row.get::<_,String>(1)?).map_err(|error|rusqlite::Error::FromSqlConversionFailure(1,rusqlite::types::Type::Text,Box::new(error)))?;
        let host_coordinate=serde_json::from_str(&row.get::<_,String>(2)?).map_err(|error|rusqlite::Error::FromSqlConversionFailure(2,rusqlite::types::Type::Text,Box::new(error)))?;
        Ok(SettlementRecord{settlement_id:id.into(),relay_database_namespace:row.get(0)?,binding,host_coordinate,previous_cursor:row.get(3)?,terminal_cursor:row.get(4)?,previous_ydoc_sequence:row.get(5)?,local_ydoc_sequence:row.get(6)?,application_count:row.get(7)?,native_interval_digest:row.get(8)?,accepted_event_count:0,accepted_interval_digest:String::new(),moment_id:row.get(9)?,markdown_digest:row.get(10)?,source_state_vector_digest:row.get(11)?,accepted_state_blob_sha256:String::new(),recorded_at_ms:row.get(12)?,restore_operation_id:None})
    }).map_err(SyncError::corrupt)?;
    record.binding.validate_canonical().map_err(invalid)?;
    Ok(record)
}

fn read_native(
    conn: &Connection,
    workspace: &str,
    id: &str,
) -> Result<SettlementRecord, SyncError> {
    let mut record = read_native_metadata(conn, workspace, id)?;
    let (count, digest) = accepted_interval(
        conn,
        &record.relay_database_namespace,
        &record.binding,
        record.previous_cursor,
        record.terminal_cursor,
    )?;
    record.accepted_state_blob_sha256 = conn.query_row(
        "SELECT state_blob_sha256 FROM live_settlement_publication_states WHERE settlement_id=?1",
        [id], |row| row.get(0),
    ).map_err(SyncError::corrupt)?;
    record.accepted_event_count = count;
    record.accepted_interval_digest = digest;
    record.validate(workspace)?;
    require_projection(conn, &record.markdown_digest)?;
    Ok(record)
}

pub fn journal_live_settlement_in_tx(
    tx: &Transaction<'_>,
    workspace: &str,
    id: &str,
    now_ms: i64,
) -> Result<Option<i64>, SyncError> {
    if !crate::workspace_replicates_with_relay_in_tx(tx, workspace)? {
        return Ok(None);
    }
    let pending:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM live_device_settlements s JOIN live_audit_pending_exports p ON p.workspace_id=s.workspace_id AND p.relay_database_namespace=s.relay_database_namespace AND p.main_version_id=s.main_version_id AND p.object_id=s.object_id AND p.lineage_claim_id=s.lineage_claim_id WHERE s.workspace_id=?1 AND s.settlement_id=?2)",params![workspace,id],|row|row.get(0)).map_err(SyncError::corrupt)?;
    if pending {
        return Ok(None);
    }
    journal_ready_in_tx(tx, workspace, id, now_ms)
}

pub(super) fn journal_ready_in_tx(
    tx: &Transaction<'_>,
    workspace: &str,
    id: &str,
    now_ms: i64,
) -> Result<Option<i64>, SyncError> {
    if !crate::workspace_replicates_with_relay_in_tx(tx, workspace)? {
        return Ok(None);
    }
    let unavailable:Option<String>=tx.query_row("SELECT moment_id FROM live_device_settlements s WHERE s.workspace_id=?1 AND s.settlement_id=?2 AND NOT EXISTS(SELECT 1 FROM live_settlement_publication_states p WHERE p.settlement_id=s.settlement_id)",params![workspace,id],|r|r.get(0)).optional().map_err(SyncError::corrupt)?;
    if let Some(moment) = unavailable {
        let terminal: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM live_settlement_attribution_unavailable WHERE workspace_id=?1 AND moment_id=?2 AND settlement_id=?3 AND reason='terminal-owner-source')",params![workspace,moment,id],|r|r.get(0)).map_err(SyncError::corrupt)?;
        let before = if terminal {
            publication_source_before_in_tx(tx, &read_native_metadata(tx, workspace, id)?)?
        } else {
            None
        };
        return crate::outbound::journal_saved_settlement_moment_in_tx(
            tx,
            workspace,
            &moment,
            before.as_ref(),
        )
        .map(Some);
    }
    let record = read_native(tx, workspace, id)?;
    let payload = record.payload()?;
    let prior:Option<(String,i64)>=tx.query_row("SELECT origin_id,origin_seq FROM live_audit_settlement_publications WHERE workspace_id=?1 AND settlement_id=?2",params![workspace,id],|row|Ok((row.get(0)?,row.get(1)?))).optional().map_err(SyncError::corrupt)?;
    if let Some((origin, sequence)) = prior {
        let saved:String=tx.query_row("SELECT payload_json FROM replication_log WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3 AND op_kind=?4",params![workspace,origin,sequence,SETTLEMENT_OP],|row|row.get(0)).map_err(SyncError::corrupt)?;
        if serde_json::from_str::<serde_json::Value>(&saved).map_err(SyncError::corrupt)? != payload
        {
            return Err(invalid("published settlement changed"));
        }
        return Ok(Some(sequence));
    }
    let (origin, sequence) =
        crate::journal_local_op_coordinate_in_tx(tx, workspace, SETTLEMENT_OP, &payload, now_ms)?;
    tx.execute("INSERT INTO live_audit_settlement_publications(settlement_id,workspace_id,relay_database_namespace,main_version_id,object_id,lineage_claim_id,terminal_cursor,markdown_digest,origin_id,origin_seq) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![id,workspace,record.relay_database_namespace,record.binding.main_version_id,record.binding.object_id,record.binding.lineage_claim_id,record.terminal_cursor,record.markdown_digest,origin,sequence]).map_err(SyncError::persist)?;
    let published: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM replication_log WHERE workspace_id=?1 AND op_kind='moment.append' AND json_extract(payload_json,'$.momentId')=?2)",
        params![workspace, record.moment_id], |row| row.get(0),
    ).map_err(SyncError::corrupt)?;
    if !published {
        match publication_source_before_in_tx(tx, &record)? {
            Some(before) => crate::outbound::journal_moment_append_from_in_tx(
                tx,
                workspace,
                &record.moment_id,
                &before,
                crate::outbound::mark_unproven_hosted_authors,
            )?,
            None => crate::journal_moment_append_in_tx(tx, workspace, &record.moment_id)?,
        }
        tx.execute(
        "UPDATE replication_log SET payload_json=json_set(json_remove(payload_json,'$.authors','$.attributionUnavailable'),'$.settlementReference',json(?3)) WHERE workspace_id=?1 AND op_kind='moment.append' AND json_extract(payload_json,'$.momentId')=?2 AND imported=0",
        params![workspace,record.moment_id,serde_json::to_string(&payload).map_err(SyncError::corrupt)?],
        ).map_err(SyncError::persist)?;
    }
    Ok(Some(sequence))
}

/// At cursor 0, publication starts at the admitted source. The local moment
/// keeps the actual prior file for rollback.
fn publication_source_before_in_tx(
    tx: &Transaction<'_>,
    record: &SettlementRecord,
) -> Result<Option<crate::outbound::PortableBefore>, SyncError> {
    let b = &record.binding;
    if record.previous_cursor == 0
        && let origin_record::OriginRecord::Bootstrap { source, .. } =
            origin_record::read_for_settlement(tx, &record.relay_database_namespace, b)?
    {
        source.validate().map_err(SyncError::corrupt)?;
        return tx.query_row(
            concat!("SELECT m.moment_id,m.version_id,m.object_id,m.path,m.after_blob_sha256,t.byte_length,m.recorded_at_ms,m.metadata_origin,m.metadata_summary,m.metadata_correlation_id
             FROM moments m JOIN blobs t ON t.sha256=m.after_blob_sha256
             WHERE ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " AND m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 AND m.path=?4
               AND m.moment_id=?5 AND m.after_content_kind='text'
               AND m.recorded_at_ms=?6 AND m.metadata_origin='sync'"),
            params![b.workspace_id,b.main_version_id,b.object_id,b.current_path,
                source.bootstrap_moment_id,source.baseline_registered_at_ms],
            portable_before_from_row,
        ).map(Some).map_err(SyncError::corrupt);
    }
    if record.previous_cursor == 0
        && let Some(before) = relay_event_zero_before_in_tx(tx, record)?
    {
        return Ok(Some(before));
    }
    // An unavailable interval does not advance the relay's verified chain.
    // The next proof starts at its prior accepted cut and names that artifact.
    let skipped: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM live_device_settlements s JOIN live_settlement_attribution_unavailable u ON u.workspace_id=s.workspace_id AND u.settlement_id=s.settlement_id WHERE s.workspace_id=?1 AND s.relay_database_namespace=?2 AND s.main_version_id=?3 AND s.object_id=?4 AND s.lineage_claim_id=?5 AND s.terminal_cursor>?6 AND s.terminal_cursor<?7)",params![b.workspace_id,record.relay_database_namespace,b.main_version_id,b.object_id,b.lineage_claim_id,record.previous_cursor,record.terminal_cursor],|r|r.get(0)).map_err(SyncError::corrupt)?;
    if skipped && record.previous_cursor > 0 {
        let accepted = tx.query_row(concat!("SELECT m.moment_id,m.version_id,m.object_id,m.path,m.after_blob_sha256,t.byte_length,m.recorded_at_ms,m.metadata_origin,m.metadata_summary,m.metadata_correlation_id FROM live_device_settlements s JOIN live_settlement_publication_states p USING(settlement_id) JOIN moments m ON ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " AND m.workspace_id=s.workspace_id AND m.moment_id=s.moment_id JOIN blobs t ON t.sha256=s.markdown_digest WHERE s.workspace_id=?1 AND s.relay_database_namespace=?2 AND s.main_version_id=?3 AND s.object_id=?4 AND s.lineage_claim_id=?5 AND s.terminal_cursor=?6 AND m.after_blob_sha256=s.markdown_digest"),params![b.workspace_id,record.relay_database_namespace,b.main_version_id,b.object_id,b.lineage_claim_id,record.previous_cursor],portable_before_from_row).optional().map_err(SyncError::corrupt)?;
        if let Some(before) = accepted {
            return Ok(Some(before));
        }
        // An empty handover writes the cut but leaves no settlement row.
        // The first unavailable interval from that exact cut kept its preimage.
        let mut statement = tx
            .prepare(
                "SELECT s.moment_id,a.binding_json FROM live_owner_activations a
             JOIN live_device_settlements s ON s.relay_database_namespace=a.relay_database_namespace
               AND s.workspace_id=a.workspace_id AND s.main_version_id=a.main_version_id
               AND s.object_id=a.object_id AND s.lineage_claim_id=a.lineage_claim_id
               AND s.binding_json=?7 AND s.previous_cursor=a.terminal_cursor
             JOIN live_settlement_attribution_unavailable u ON u.workspace_id=s.workspace_id
               AND u.settlement_id=s.settlement_id AND u.moment_id=s.moment_id
             WHERE a.workspace_id=?1 AND a.relay_database_namespace=?2 AND a.main_version_id=?3
               AND a.object_id=?4 AND a.lineage_claim_id=?5 AND a.terminal_cursor=?6
               AND a.evidence_digest IS NOT NULL AND s.terminal_cursor<?8
             ORDER BY s.terminal_cursor",
            )
            .map_err(SyncError::corrupt)?;
        let mut rows = statement
            .query(params![
                b.workspace_id,
                record.relay_database_namespace,
                b.main_version_id,
                b.object_id,
                b.lineage_claim_id,
                record.previous_cursor,
                serde_json::to_string(b).map_err(SyncError::corrupt)?,
                record.terminal_cursor
            ])
            .map_err(SyncError::corrupt)?;
        let moment: String = loop {
            let Some(row) = rows.next().map_err(SyncError::corrupt)? else {
                return Err(SyncError::corrupt(rusqlite::Error::QueryReturnedNoRows));
            };
            let json: String = row.get(1).map_err(SyncError::corrupt)?;
            let historical: LiveObjectBinding =
                serde_json::from_str(&json).map_err(SyncError::corrupt)?;
            historical.validate_canonical().map_err(invalid)?;
            if historical == *b {
                break row.get(0).map_err(SyncError::corrupt)?;
            }
        };
        let (payload, _) =
            crate::outbound::published_moment_append_payload_in_tx(tx, &b.workspace_id, &moment)?;
        return Ok(Some(crate::outbound::PortableBefore::bootstrap(&payload)));
    }
    // Past cursor 0 the relay starts this proof at the Markdown of the
    // handover cut, not at the adoption's source. The settlement that covered
    // no edits there wrote that projection, so the moment's own preimage names it.
    if record.previous_cursor > 0 {
        return Ok(None);
    }
    // The adopted activation whose cut this settlement follows, released or
    // not. Activations at cursor 0 must share one source, or a text-preserving
    // rename-back chain between their sources.
    let mut statement = tx.prepare(
        concat!("SELECT DISTINCT m.moment_id,m.version_id,m.object_id,m.path,a.source_digest,a.source_byte_length,m.recorded_at_ms,m.metadata_origin,m.metadata_summary,m.metadata_correlation_id,m.moment_order
         FROM live_owner_activations a
         JOIN moments m ON ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " AND m.workspace_id=a.workspace_id AND m.version_id=a.main_version_id AND m.object_id=a.object_id AND m.moment_id=a.source_moment_id
           AND m.path=?7 AND m.after_content_kind='text' AND m.after_blob_sha256=a.source_digest
         JOIN blobs t ON t.sha256=a.source_digest AND t.byte_length=a.source_byte_length
         WHERE a.relay_database_namespace=?1 AND a.workspace_id=?2 AND a.main_version_id=?3 AND a.object_id=?4 AND a.lineage_claim_id=?5
           AND a.evidence_digest IS NOT NULL AND a.binding_json=?6 AND a.terminal_cursor=?8
           AND (?10 OR NOT EXISTS(SELECT 1 FROM live_device_settlements s WHERE s.relay_database_namespace=?1 AND s.workspace_id=?2 AND s.main_version_id=?3 AND s.object_id=?4 AND s.lineage_claim_id=?5 AND s.terminal_cursor<?9))
         ORDER BY m.moment_order ASC"),
    ).map_err(SyncError::corrupt)?;
    let mut before = statement
        .query_map(
            params![
                record.relay_database_namespace,
                b.workspace_id,
                b.main_version_id,
                b.object_id,
                b.lineage_claim_id,
                serde_json::to_string(b).map_err(SyncError::corrupt)?,
                b.current_path,
                record.previous_cursor,
                record.terminal_cursor,
                skipped
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(4)?,
                    portable_before_from_row(row)?,
                ))
            },
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    if before.len() > 1 {
        let key = DocKey::new(&b.workspace_id, &b.main_version_id, &b.object_id)
            .map_err(SyncError::corrupt)?;
        for pair in before.windows(2) {
            let (prev_moment, _, _) = &pair[0];
            let (next_moment, next_digest, _) = &pair[1];
            if !dohc_engine_collab::live_update_application::moment_renames_from_in(
                tx,
                &key,
                &b.current_path,
                &b.current_path,
                next_digest,
                next_moment,
                prev_moment,
            )? {
                return Err(invalid(
                    "settlement follows activations with different sources",
                ));
            }
        }
    }
    Ok(before.pop().map(|(_, _, portable)| portable))
}

/// Ordinary activation can adopt an edited replica. The first portable
/// moment starts at the relay's original base, including a confirmed hosted seed.
fn relay_event_zero_before_in_tx(
    tx: &Transaction<'_>,
    record: &SettlementRecord,
) -> Result<Option<crate::outbound::PortableBefore>, SyncError> {
    let b = &record.binding;
    let json: String = tx
        .query_row(
            &format!("SELECT record_json FROM live_audit_base_publications WHERE {SCOPE}"),
            scope(&record.relay_database_namespace, b),
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let base: BaseRecord = serde_json::from_str(&json).map_err(SyncError::corrupt)?;
    base.validate(&b.workspace_id)?;
    let base_binding = &base.checkpoint.binding;
    let moved_base = base_binding.workspace_id == b.workspace_id
        && base_binding.main_version_id == b.main_version_id
        && base_binding.object_id == b.object_id
        && base_binding.lineage_claim_id == b.lineage_claim_id
        && base_binding.restore_fence_generation == b.restore_fence_generation
        && base_binding.current_path != b.current_path;
    if base.relay_database_namespace != record.relay_database_namespace
        || (*base_binding != *b && !moved_base)
    {
        return Err(invalid("settlement event zero binding differs"));
    }
    require_base_coordinate(tx, &base)?;
    let (imported, disposition, path): (bool, String, String) = tx.query_row(
        "SELECT imported,apply_disposition,CASE op_kind WHEN 'conflict.resolve' THEN json_extract(payload_json,'$.paths['||json_extract(payload_json,'$.transition.result.pathRef')||']') ELSE json_extract(payload_json,'$.path') END FROM replication_log
         WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
        params![b.workspace_id,base.base_coordinate.origin_id,base.base_coordinate.origin_seq],
        |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
    ).map_err(SyncError::corrupt)?;
    let key = DocKey::new(&b.workspace_id, &b.main_version_id, &b.object_id)
        .map_err(SyncError::corrupt)?;
    if !imported
        && !dohc_engine_collab::is_lineage_origin_in(
            tx,
            &key,
            true,
            ContentKind::Richdoc,
            &b.lineage_claim_id,
            &base.base_coordinate.origin_id,
            base.base_coordinate.origin_seq,
        )
        .map_err(SyncError::corrupt)?
    {
        return Ok(None);
    }
    if disposition != "applied" {
        return Err(invalid("settlement event zero was not applied at its path"));
    }
    let moved_origin = path != base_binding.current_path;
    if moved_base || moved_origin {
        let mut needed = std::collections::HashSet::new();
        if path != b.current_path {
            needed.insert(path.as_str());
        }
        if base_binding.current_path != b.current_path {
            needed.insert(base_binding.current_path.as_str());
        }
        let proved = dohc_engine_collab::live_update_application::paths_renamed_from_in(
            tx,
            &key,
            &b.current_path,
            &needed,
            1024,
        )
        .map_err(SyncError::corrupt)?;
        if path != b.current_path && !proved.contains(&path) {
            return Err(invalid("settlement event zero was not applied at its path"));
        }
        if base_binding.current_path != b.current_path
            && !proved.contains(&base_binding.current_path)
        {
            return Err(SyncError::corrupt(rusqlite::Error::QueryReturnedNoRows));
        }
    }
    require_base_blob(tx, &base)?;
    let bytes: Vec<u8> = tx
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE sha256=?1",
            [&base.checkpoint.state_digest],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(&bytes).map_err(SyncError::corrupt)?;
    let projected = doc
        .project(ContentKind::Richdoc)
        .map_err(SyncError::corrupt)?
        .content;
    let markdown = doc
        .preserved_markdown_source(&projected)
        .unwrap_or(projected);
    let digest = hex_sha256(markdown.as_bytes());
    if !moved_base && !moved_origin {
        return tx.query_row(
            concat!("SELECT m.moment_id,m.version_id,m.object_id,m.path,m.after_blob_sha256,t.byte_length,m.recorded_at_ms,m.metadata_origin,m.metadata_summary,m.metadata_correlation_id
             FROM moments m JOIN blobs t ON t.sha256=m.after_blob_sha256
             WHERE ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " AND m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 AND m.path=?4
               AND m.after_content_kind='text' AND m.after_blob_sha256=?5 AND t.byte_length=?6
             ORDER BY m.moment_order LIMIT 1"),
            params![b.workspace_id,b.main_version_id,b.object_id,b.current_path,digest,markdown.len() as i64],
            portable_before_from_row,
        ).map(Some).map_err(SyncError::corrupt);
    }
    let _origin_moment: String = tx
        .query_row(
            concat!(
                "SELECT m.moment_id FROM moments m JOIN blobs t ON t.sha256=m.after_blob_sha256
             WHERE ",
                dohc_engine_domain::exclude_capture_recovery_sql!("m"),
                " AND m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 AND m.path=?4
               AND m.after_content_kind='text' AND m.after_blob_sha256=?5 AND t.byte_length=?6
             ORDER BY m.moment_order LIMIT 1"
            ),
            params![
                b.workspace_id,
                b.main_version_id,
                b.object_id,
                path,
                digest,
                markdown.len() as i64
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    Ok(None)
}

pub(super) fn apply_settlement_envelope(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
) -> Result<ApplyOutcome<()>, SyncError> {
    apply_envelope_with_mutation_outcome(store, envelope, faults, |tx, op| {
        let (record, json, record_digest) = imported_record(&op.payload, &op.workspace_id)?;
        if accepted_interval(
            tx,
            &record.relay_database_namespace,
            &record.binding,
            record.previous_cursor,
            record.terminal_cursor,
        )? != (
            record.accepted_event_count,
            record.accepted_interval_digest.clone(),
        ) {
            return Err(invalid("historical settlement interval differs"));
        }
        require_projection(tx, &record.markdown_digest)?;
        let prior: Option<String> = tx
            .query_row(
                "SELECT record_digest FROM live_audit_settlements WHERE settlement_id=?1",
                [&record.settlement_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        if let Some(prior) = prior {
            if prior == record_digest {
                return Ok(MutationOutcome::Applied(()));
            }
            tx.execute("INSERT INTO live_audit_settlement_conflicts(workspace_id,origin_id,origin_seq,record_digest,record_json,markdown_digest) VALUES (?1,?2,?3,?4,?5,?6)",params![op.workspace_id,op.origin_id,op.origin_seq,record_digest,json,record.markdown_digest]).map_err(SyncError::persist)?;
            return Ok(MutationOutcome::RefusedRetainingMutation {
                reason: "historical settlement identity contains different evidence".into(),
            });
        }
        tx.execute("INSERT INTO live_audit_settlements(settlement_id,workspace_id,record_digest,record_json,markdown_digest) VALUES (?1,?2,?3,?4,?5)",params![record.settlement_id,op.workspace_id,record_digest,json,record.markdown_digest]).map_err(SyncError::persist)?;
        Ok(MutationOutcome::Applied(()))
    })
}

/// Import's checks that need no store: a canonical current-format payload
/// whose record carries its own ID, and the digest of its record JSON.
fn imported_record(
    payload: &serde_json::Value,
    workspace: &str,
) -> Result<(SettlementRecord, String, String), SyncError> {
    let parsed: SettlementPayload = serde_json::from_value(payload.clone())
        .map_err(|_| invalid("invalid historical settlement payload"))?;
    if parsed.format_version != 1
        || serde_json::to_value(&parsed).map_err(SyncError::corrupt)? != *payload
    {
        return Err(invalid("noncanonical historical settlement payload"));
    }
    let record = parsed.record;
    record.validate(workspace)?;
    let json = serde_json::to_string(&serde_json::to_value(&record).map_err(SyncError::corrupt)?)
        .map_err(SyncError::corrupt)?;
    if hex_sha256(json.as_bytes()) != parsed.record_digest {
        return Err(invalid("historical settlement digest differs"));
    }
    Ok((record, json, parsed.record_digest))
}

#[cfg(test)]
pub(super) fn check_imported_payload(
    payload: &serde_json::Value,
    workspace: &str,
) -> Result<(), SyncError> {
    imported_record(payload, workspace).map(|_| ())
}

fn portable_before_from_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<crate::outbound::PortableBefore> {
    Ok(crate::outbound::PortableBefore::published(
        &serde_json::json!({
            "operation":"write", "momentId":row.get::<_,String>(0)?, "versionId":row.get::<_,String>(1)?, "objectId":row.get::<_,String>(2)?,
            "payloadAfterPath":row.get::<_,String>(3)?, "payloadAfterBlobSha256":row.get::<_,String>(4)?, "payloadAfterContentKind":"text", "payloadAfterByteLength":row.get::<_,i64>(5)?, "recordedAtMs":row.get::<_,i64>(6)?,
            "metadata":{"origin":row.get::<_,String>(7)?, "summary":row.get::<_,Option<String>>(8)?, "correlationId":row.get::<_,Option<String>>(9)?}
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal_local_op_in_tx;
    use dohc_engine_domain::{VersionedTextStore, WriteText};
    use dohc_engine_storage::{EngineStore, NoFaults, TxnOutcome};

    const SOURCES: [(&str, &str); 3] = [
        ("first-source", "First source."),
        ("second-source", "Second source."),
        ("third-source", "Third source."),
    ];

    /// The before-image payload the settlement after `previous` emits.
    fn before_payload(
        store: &mut EngineStore,
        binding: &LiveObjectBinding,
        previous: i64,
    ) -> Result<Option<serde_json::Value>, SyncError> {
        let record = SettlementRecord {
            settlement_id: "settlement".into(),
            relay_database_namespace: "relay".into(),
            binding: binding.clone(),
            host_coordinate: ApplicationHostCoordinate {
                host_id: "host".into(),
                host_epoch: 1,
                instance_id: "instance".into(),
                connection_id: "connection".into(),
            },
            previous_cursor: previous,
            terminal_cursor: previous + 1,
            previous_ydoc_sequence: 1,
            local_ydoc_sequence: 2,
            application_count: 1,
            native_interval_digest: String::new(),
            accepted_event_count: 1,
            accepted_interval_digest: String::new(),
            moment_id: "settled".into(),
            markdown_digest: String::new(),
            source_state_vector_digest: String::new(),
            accepted_state_blob_sha256: String::new(),
            recorded_at_ms: 30,
            restore_operation_id: None,
        };
        let outcome = store.write_with(&NoFaults, |tx| {
            Ok::<_, SyncError>(publication_source_before_in_tx(tx, &record)?.map(|before| {
                let mut payload = serde_json::json!({});
                before.apply_to(&mut payload);
                payload
            }))
        })?;
        match outcome {
            TxnOutcome::Committed(payload) => Ok(payload),
            TxnOutcome::Crashed { .. } => panic!("no fault was injected"),
        }
    }

    /// The digest the settlement after `previous` names as its before-image.
    fn before(
        store: &mut EngineStore,
        binding: &LiveObjectBinding,
        previous: i64,
    ) -> Result<Option<String>, SyncError> {
        Ok(before_payload(store, binding, previous)?.map(|payload| {
            payload["payloadBeforeBlobSha256"]
                .as_str()
                .unwrap()
                .to_owned()
        }))
    }

    #[test]
    fn a_note_keeps_saving_when_an_earlier_save_needs_review() {
        let (_scratch, _, mut store) = dohc_engine_testkit::open_store();
        let mut text = VersionedTextStore::new(&mut store);
        text.ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        for (moment, body) in [
            ("accepted", "Accepted note."),
            ("saved-copy", "Unaccepted note."),
        ] {
            text.write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "note.md".into(),
                    text: body.into(),
                    moment_id: moment.into(),
                    metadata_origin: "ydoc".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        }
        let binding = LiveObjectBinding {
            workspace_id: "ws".into(),
            main_version_id: "main".into(),
            object_id: "object".into(),
            lineage_claim_id: hex_sha256(b"lineage"),
            current_path: "note.md".into(),
            selector_paths: vec!["note.md".into()],
            restore_fence_generation: 0,
        };
        let adopted = serde_json::to_string(&binding).unwrap();
        let current = adopted.clone();
        let accepted = hex_sha256(b"Accepted note.");
        store.write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_binary_blob(tx, b"lineage")?;
            tx.execute(
                "INSERT INTO live_owner_adoptions VALUES ('relay','first','ws','main','object',?1,?2,
                 'accepted',?3,14,1,1,'evidence','coverage',0,1,3,'null','{}',1,1)",
                params![binding.lineage_claim_id, adopted, accepted],
            ).map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,workspace_id,
                 main_version_id,object_id,lineage_claim_id,origin_adoption_id,binding_json,source_moment_id,
                 source_digest,source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,
                 host_coordinate_json,evidence_digest,coverage_digest,covered_outbox_sequence,
                 local_ydoc_sequence,terminal_cursor,terminal_receipt_json,max_pending_bytes,max_pending_age_ms)
                 VALUES ('relay','first','ws','main','object',?1,'first',?2,'accepted',?3,14,1,1,
                 '{}','evidence','coverage',0,1,3,'null',1,1)",
                params![binding.lineage_claim_id, adopted, accepted],
            ).map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO live_device_settlements (settlement_id,relay_database_namespace,workspace_id,
                 main_version_id,object_id,lineage_claim_id,previous_cursor,terminal_cursor,
                 previous_ydoc_sequence,local_ydoc_sequence,application_count,interval_digest,moment_id,
                 markdown_digest,source_state_vector_digest,binding_json,host_coordinate_json,recorded_at_ms)
                 VALUES ('unavailable','relay','ws','main','object',?1,3,4,1,2,1,?1,
                 'saved-copy',?2,?1,?3,'{}',20)",
                params![binding.lineage_claim_id, hex_sha256(b"Unaccepted note."), current],
            ).map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO live_settlement_attribution_unavailable VALUES
                 ('ws','saved-copy','unavailable','terminal-owner-source')", [],
            ).map_err(SyncError::persist)?;
            let record: SettlementRecord = serde_json::from_value(serde_json::json!({
                "settlementId": "next", "relayDatabaseNamespace": "relay", "binding": binding,
                "hostCoordinate": {"hostId":"host","hostEpoch":1,"instanceId":"instance","connectionId":"connection"},
                "previousCursor":3,"terminalCursor":5,"previousYdocSequence":1,"localYdocSequence":3,
                "applicationCount":2,"nativeIntervalDigest":"","acceptedEventCount":2,
                "acceptedIntervalDigest":"","momentId":"next","markdownDigest":"",
                "sourceStateVectorDigest":"","acceptedStateBlobSha256":"","recordedAtMs":30,
                "restoreOperationId":null
            })).unwrap();
            let before = publication_source_before_in_tx(tx, &record)?.unwrap();
            let mut payload = serde_json::json!({});
            before.apply_to(&mut payload);
            assert_eq!(payload["payloadBeforeBlobSha256"], accepted);
            assert_eq!(payload["beforeLatestMomentId"], "accepted");
            Ok::<_, SyncError>(())
        }).unwrap();
    }
    /// A positive cut keeps the settlement moment's recorded before-image,
    /// regardless of released, current, or competing activation sources.
    #[test]
    fn a_positive_cut_keeps_the_settlement_moments_recorded_before_image() {
        let (_scratch, _, mut store) = dohc_engine_testkit::open_store();
        let mut text = VersionedTextStore::new(&mut store);
        text.ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        for (moment, body) in SOURCES {
            text.write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "note.md".into(),
                    text: body.into(),
                    moment_id: moment.into(),
                    metadata_origin: "ydoc".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        }
        let lineage = store
            .write_with(&NoFaults, |tx| {
                Ok::<_, SyncError>(dohc_engine_storage::put_binary_blob(tx, b"lineage")?)
            })
            .unwrap();
        let TxnOutcome::Committed(lineage) = lineage else {
            panic!("no fault was injected")
        };
        let binding = LiveObjectBinding {
            workspace_id: "ws".into(),
            main_version_id: "main".into(),
            object_id: "object".into(),
            lineage_claim_id: lineage,
            current_path: "note.md".into(),
            selector_paths: vec!["note.md".into()],
            restore_fence_generation: 0,
        };
        let binding_json = serde_json::to_string(&binding).unwrap();
        // `source` indexes SOURCES; a released activation keeps its cut.
        let activate = |store: &mut EngineStore,
                        id: &str,
                        predecessor: Option<&str>,
                        source: usize,
                        cursor: i64| {
            let (moment, body) = SOURCES[source];
            store
                .write_with(&NoFaults, |tx| {
                    if let Some(predecessor) = predecessor {
                        tx.execute(
                            "UPDATE live_owner_activations SET released_at_ms=20,released_restore_generation=0,
                                released_accepted_cursor=terminal_cursor,carried_manifest_json='[]',
                                released_boundary_json=json_object('terminalReceipt',json(terminal_receipt_json),
                                  'eventCount',0,'historyEvidenceDigest',evidence_digest)
                             WHERE activation_id=?1",
                            [predecessor],
                        )
                        .map_err(SyncError::persist)?;
                    } else {
                        tx.execute(
                            "INSERT INTO live_owner_adoptions VALUES ('relay',?1,'ws','main','object',?2,?3,?4,?5,?6,1,1,
                                'evidence','coverage',0,1,?7,'null','{}',1,1)",
                            params![id, binding.lineage_claim_id, binding_json, moment,
                                hex_sha256(body.as_bytes()), body.len() as i64, cursor],
                        )
                        .map_err(SyncError::persist)?;
                    }
                    tx.execute(
                        "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,workspace_id,
                            main_version_id,object_id,lineage_claim_id,origin_adoption_id,predecessor_activation_id,
                            binding_json,source_moment_id,source_digest,source_byte_length,
                            baseline_moment_relay_sequence,baseline_registered_at_ms,host_coordinate_json,
                            evidence_digest,coverage_digest,covered_outbox_sequence,local_ydoc_sequence,
                            terminal_cursor,terminal_receipt_json,max_pending_bytes,max_pending_age_ms)
                         VALUES ('relay',?1,'ws','main','object',?2,'first',?3,?4,?5,?6,?7,1,1,'{}',
                            'evidence','coverage',0,1,?8,'null',1,1)",
                        params![id, binding.lineage_claim_id, predecessor, binding_json, moment,
                            hex_sha256(body.as_bytes()), body.len() as i64, cursor],
                    )
                    .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .unwrap();
        };
        activate(&mut store, "first", None, 0, 5);
        activate(&mut store, "second", Some("first"), 1, 9);
        assert_eq!(
            before(&mut store, &binding, 5).unwrap(),
            None,
            "the released predecessor does not override the before-image"
        );
        assert_eq!(
            before(&mut store, &binding, 9).unwrap(),
            None,
            "the current activation does not override the before-image"
        );
        assert_eq!(before(&mut store, &binding, 7).unwrap(), None);
        activate(&mut store, "third", Some("second"), 2, 9);
        assert_eq!(
            before(&mut store, &binding, 9).unwrap(),
            None,
            "competing activation sources do not override the before-image"
        );
    }

    fn cursor_zero_store(
        sources: &[usize],
    ) -> (
        dohc_engine_testkit::ScratchDir,
        EngineStore,
        LiveObjectBinding,
    ) {
        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        let mut text = VersionedTextStore::new(&mut store);
        text.ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        for (moment, body) in SOURCES {
            text.write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "note.md".into(),
                    text: body.into(),
                    moment_id: moment.into(),
                    metadata_origin: "ydoc".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        }
        let vector: serde_json::Value = serde_json::from_str(include_str!(
            "../../../dohc-engine-collab/tests/owner-source/owner-source-seed.json"
        ))
        .unwrap();
        let base_bytes: Vec<u8> = serde_json::from_value(vector["bytes"].clone()).unwrap();
        let lineage = store
            .write_with(&NoFaults, |tx| {
                Ok::<_, SyncError>(dohc_engine_storage::put_binary_blob(tx, &base_bytes)?)
            })
            .unwrap();
        let TxnOutcome::Committed(lineage) = lineage else {
            panic!("no fault was injected")
        };
        let binding = LiveObjectBinding {
            workspace_id: "ws".into(),
            main_version_id: "main".into(),
            object_id: "object".into(),
            lineage_claim_id: lineage,
            current_path: "note.md".into(),
            selector_paths: vec!["note.md".into()],
            restore_fence_generation: 0,
        };
        let binding_json = serde_json::to_string(&binding).unwrap();
        // `source` indexes SOURCES; a released activation keeps its cut.
        let activate = |store: &mut EngineStore,
                        id: &str,
                        predecessor: Option<&str>,
                        source: usize,
                        cursor: i64| {
            let (moment, body) = SOURCES[source];
            store
                .write_with(&NoFaults, |tx| {
                    if let Some(predecessor) = predecessor {
                        tx.execute(
                            "UPDATE live_owner_activations SET released_at_ms=20,released_restore_generation=0,
                                released_accepted_cursor=terminal_cursor,carried_manifest_json='[]',
                                released_boundary_json=json_object('terminalReceipt',json(terminal_receipt_json),
                                  'eventCount',0,'historyEvidenceDigest',evidence_digest)
                             WHERE activation_id=?1",
                            [predecessor],
                        )
                        .map_err(SyncError::persist)?;
                    } else {
                        tx.execute(
                            "INSERT INTO live_owner_adoptions VALUES ('relay',?1,'ws','main','object',?2,?3,?4,?5,?6,1,1,
                                'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,1,?7,'null','{\"hostId\":\"host\",\"hostEpoch\":1,\"instanceId\":\"instance\",\"connectionId\":\"connection\"}',1,1)",
                            params![id, binding.lineage_claim_id, binding_json, moment,
                                hex_sha256(body.as_bytes()), body.len() as i64, cursor],
                        )
                        .map_err(SyncError::persist)?;
                    }
                    tx.execute(
                        "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,workspace_id,
                            main_version_id,object_id,lineage_claim_id,origin_adoption_id,predecessor_activation_id,
                            binding_json,source_moment_id,source_digest,source_byte_length,
                            baseline_moment_relay_sequence,baseline_registered_at_ms,host_coordinate_json,
                            evidence_digest,coverage_digest,covered_outbox_sequence,local_ydoc_sequence,
                            terminal_cursor,terminal_receipt_json,max_pending_bytes,max_pending_age_ms)
                         VALUES ('relay',?1,'ws','main','object',?2,'activation-0',?3,?4,?5,?6,?7,1,1,'{}',
                            'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,1,?8,'null',1,1)",
                        params![id, binding.lineage_claim_id, predecessor, binding_json, moment,
                            hex_sha256(body.as_bytes()), body.len() as i64, cursor],
                    )
                    .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .unwrap();
        };
        for (index, source) in sources.iter().enumerate() {
            let id = format!("activation-{index}");
            let predecessor = index.checked_sub(1).map(|i| format!("activation-{i}"));
            activate(&mut store, &id, predecessor.as_deref(), *source, 0);
        }
        crate::journal_local_replication_op(
            &mut store,
            "ws",
            "origin",
            "epoch",
            "stream",
            "workspace.init",
            &serde_json::json!({}),
            1,
            &NoFaults,
        )
        .unwrap();
        store.write_with(&NoFaults, |tx| {
            let key = DocKey::new("ws", "main", "object").unwrap();
            let base_sequence = journal_local_op_in_tx(tx, "ws", "ydoc.update",
                &crate::ydoc_update_payload(&key, "note.md", ContentKind::Richdoc,
                    &binding.lineage_claim_id, &binding.lineage_claim_id, None, None, true), 1)?;
            let origin = origin_record::read(tx, "relay", &binding)?;
            let base = BaseRecord {
                relay_database_namespace: "relay".into(),
                checkpoint: NativeAcceptedCheckpoint {
                    canonical_version: None,
                    event_count: 0,
                    terminal: None,
                    binding: binding.clone(),
                    state_digest: binding.lineage_claim_id.clone(),
                    evidence_digest: hex_sha256(&serde_json::to_vec(&(
                        "accepted-history-v1", scope("relay", &binding),
                    )).unwrap()),
                },
                origin_stamp: origin.stamp(tx, &binding)?,
                origin,
                base_byte_length: base_bytes.len(),
                base_coordinate: super::super::BaseCoordinate {
                    origin_id: "origin".into(),
                    origin_seq: base_sequence,
                },
            };
            base.validate("ws")?;
            let sequence = journal_local_op_in_tx(tx, "ws", BASE_OP, &base.payload()?, 1)?;
            tx.execute("INSERT INTO live_audit_base_publications
                (relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,
                 record_json,base_blob_sha256,origin_id,origin_seq)
                VALUES ('relay','ws','main','object',?1,?2,?1,'origin',?3)",
                params![binding.lineage_claim_id, base.canonical_json()?, sequence])
                .map_err(SyncError::persist)?;
            let imported: bool = tx.query_row(
                "SELECT imported FROM replication_log WHERE workspace_id='ws' AND origin_id='origin' AND origin_seq=?1",
                [base_sequence], |row| row.get(0)).map_err(SyncError::corrupt)?;
            assert!(!imported, "event zero was published locally");
            Ok::<_, SyncError>(())
        }).unwrap();
        (scratch, store, binding)
    }

    #[test]
    fn a_cursor_zero_settlement_takes_its_before_image_from_the_activation_source() {
        let (_scratch, mut store, binding) = cursor_zero_store(&[1]);
        assert_eq!(
            before(&mut store, &binding, 0).unwrap(),
            Some(hex_sha256(SOURCES[1].1.as_bytes()))
        );
    }

    #[test]
    fn a_cursor_zero_settlement_rejects_activations_with_different_sources() {
        let (_scratch, mut store, binding) = cursor_zero_store(&[0, 1]);
        assert!(matches!(
            before(&mut store, &binding, 0),
            Err(SyncError::InvalidInput {
                reason: "settlement follows activations with different sources",
            })
        ));
    }

    #[test]
    fn a_cursor_zero_settlement_follows_rename_back_activations() {
        use dohc_engine_domain::RenameTextFile;

        let (_scratch, mut store, binding) = cursor_zero_store(&[2]);
        let body = SOURCES[2].1;
        let digest = hex_sha256(body.as_bytes());
        for (from, to, id, now) in [
            ("note.md", "moved.md", "rename-out", 10),
            ("moved.md", "note.md", "rename-back", 11),
        ] {
            VersionedTextStore::new(&mut store)
                .rename_text_file(
                    &RenameTextFile {
                        workspace_id: "ws".into(),
                        version_id: "main".into(),
                        from_path: from.into(),
                        to_path: to.into(),
                        moment_id: id.into(),
                        request_id: None,
                        metadata_origin: "user".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: now,
                    },
                    &NoFaults,
                )
                .unwrap();
        }
        let binding_json = serde_json::to_string(&binding).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_owner_activations SET released_at_ms=20,released_restore_generation=0,\
                     released_accepted_cursor=terminal_cursor,carried_manifest_json='[]',\
                     released_boundary_json=json_object('terminalReceipt',json(terminal_receipt_json),\
                     'eventCount',0,'historyEvidenceDigest',evidence_digest) \
                     WHERE activation_id='activation-0'",
                    [],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,\
                     workspace_id,main_version_id,object_id,lineage_claim_id,origin_adoption_id,\
                     predecessor_activation_id,binding_json,source_moment_id,source_digest,\
                     source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,\
                     host_coordinate_json,evidence_digest,coverage_digest,covered_outbox_sequence,\
                     local_ydoc_sequence,terminal_cursor,terminal_receipt_json,max_pending_bytes,\
                     max_pending_age_ms) VALUES ('relay','activation-1','ws','main','object',?1,\
                     'activation-0','activation-0',?2,'rename-back',?3,?4,1,1,'{}',\
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',\
                     'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,1,0,\
                     'null',1,1)",
                    params![
                        binding.lineage_claim_id,
                        binding_json,
                        digest,
                        body.len() as i64
                    ],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let emitted = before_payload(&mut store, &binding, 0).unwrap().unwrap();
        assert_eq!(emitted["beforeLatestMomentId"], "rename-back");
        assert_eq!(emitted["payloadBeforeBlobSha256"], digest);

        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "note.md".into(),
                    text: body.into(),
                    moment_id: "same-digest-write".into(),
                    request_id: None,
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 12,
                },
                &NoFaults,
            )
            .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_owner_activations SET source_moment_id='same-digest-write' \
                     WHERE activation_id='activation-1'",
                    [],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        assert!(matches!(
            before_payload(&mut store, &binding, 0),
            Err(SyncError::InvalidInput {
                reason: "settlement follows activations with different sources",
            })
        ));
    }

    #[test]
    fn a_cursor_zero_settlement_follows_a_moved_owner_activation() {
        use dohc_engine_domain::RenameTextFile;

        let (_scratch, mut store, original_binding) = cursor_zero_store(&[2]);
        let body = SOURCES[2].1;
        let digest = hex_sha256(body.as_bytes());
        VersionedTextStore::new(&mut store)
            .rename_text_file(
                &RenameTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    from_path: "note.md".into(),
                    to_path: "moved.md".into(),
                    moment_id: "rename-to-moved".into(),
                    request_id: None,
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                },
                &NoFaults,
            )
            .unwrap();
        let moved_binding = LiveObjectBinding {
            current_path: "moved.md".into(),
            selector_paths: vec!["moved.md".into()],
            ..original_binding.clone()
        };
        let moved_json = serde_json::to_string(&moved_binding).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_owner_activations SET released_at_ms=20,released_restore_generation=0,\
                     released_accepted_cursor=terminal_cursor,carried_manifest_json='[]',\
                     released_boundary_json=json_object('terminalReceipt',json(terminal_receipt_json),\
                     'eventCount',0,'historyEvidenceDigest',evidence_digest) \
                     WHERE activation_id='activation-0'",
                    [],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,\
                     workspace_id,main_version_id,object_id,lineage_claim_id,origin_adoption_id,\
                     predecessor_activation_id,binding_json,source_moment_id,source_digest,\
                     source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,\
                     host_coordinate_json,evidence_digest,coverage_digest,covered_outbox_sequence,\
                     local_ydoc_sequence,terminal_cursor,terminal_receipt_json,max_pending_bytes,\
                     max_pending_age_ms) VALUES ('relay','activation-1','ws','main','object',?1,\
                     'activation-0','activation-0',?2,'rename-to-moved',?3,?4,1,1,'{}',\
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',\
                     'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,1,0,\
                     'null',1,1)",
                    params![
                        moved_binding.lineage_claim_id,
                        moved_json,
                        digest,
                        body.len() as i64
                    ],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let emitted = before_payload(&mut store, &moved_binding, 0)
            .unwrap()
            .unwrap();
        assert_eq!(emitted["beforeLatestMomentId"], "rename-to-moved");
        assert_eq!(emitted["beforePath"], "moved.md");
        assert_eq!(emitted["payloadBeforePath"], "moved.md");
        assert_eq!(emitted["payloadBeforeBlobSha256"], digest);

        let (_scratch_imported, mut imported_store, imported_binding) = cursor_zero_store(&[2]);
        let base_text: String = imported_store
            .read_with(|conn| {
                let bytes: Vec<u8> = conn
                    .query_row(
                        "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                        [&imported_binding.lineage_claim_id],
                        |r| r.get(0),
                    )
                    .map_err(SyncError::corrupt)?;
                let doc = dohc_engine_collab::Ydoc::wire();
                doc.apply(&bytes).map_err(SyncError::corrupt)?;
                let projected = doc
                    .project(ContentKind::Richdoc)
                    .map_err(SyncError::corrupt)?
                    .content;
                Ok::<_, SyncError>(
                    doc.preserved_markdown_source(&projected)
                        .unwrap_or(projected),
                )
            })
            .unwrap();
        let base_digest = hex_sha256(base_text.as_bytes());
        let base_len = base_text.len() as i64;
        VersionedTextStore::new(&mut imported_store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "note.md".into(),
                    text: base_text,
                    moment_id: "imported-base-moment".into(),
                    request_id: None,
                    metadata_origin: "sync".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 11,
                },
                &NoFaults,
            )
            .unwrap();
        VersionedTextStore::new(&mut imported_store)
            .rename_text_file(
                &RenameTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    from_path: "note.md".into(),
                    to_path: "moved.md".into(),
                    moment_id: "rename-imported-to-moved".into(),
                    request_id: None,
                    metadata_origin: "sync".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 12,
                },
                &NoFaults,
            )
            .unwrap();
        imported_store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE replication_log SET imported=1,apply_disposition='applied' \
                     WHERE workspace_id='ws' AND op_kind='ydoc.update'",
                    [],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE live_owner_activations SET released_at_ms=20,released_restore_generation=0,\
                     released_accepted_cursor=terminal_cursor,carried_manifest_json='[]',\
                     released_boundary_json=json_object('terminalReceipt',json(terminal_receipt_json),\
                     'eventCount',0,'historyEvidenceDigest',evidence_digest) \
                     WHERE activation_id='activation-0'",
                    [],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,\
                     workspace_id,main_version_id,object_id,lineage_claim_id,origin_adoption_id,\
                     predecessor_activation_id,binding_json,source_moment_id,source_digest,\
                     source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,\
                     host_coordinate_json,evidence_digest,coverage_digest,covered_outbox_sequence,\
                     local_ydoc_sequence,terminal_cursor,terminal_receipt_json,max_pending_bytes,\
                     max_pending_age_ms) VALUES ('relay','activation-1','ws','main','object',?1,\
                     'activation-0','activation-0',?2,'rename-imported-to-moved',?3,?4,1,1,'{}',\
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',\
                     'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,1,0,\
                     'null',1,1)",
                    params![
                        moved_binding.lineage_claim_id,
                        moved_json,
                        base_digest,
                        base_len
                    ],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let imported_emitted = before_payload(&mut imported_store, &moved_binding, 0)
            .unwrap()
            .unwrap();
        assert_eq!(
            imported_emitted["beforeLatestMomentId"],
            "rename-imported-to-moved"
        );
        assert_eq!(imported_emitted["beforePath"], "moved.md");
        assert_eq!(imported_emitted["payloadBeforeBlobSha256"], base_digest);

        let (_scratch_edited, mut edited_store, edited_binding) = cursor_zero_store(&[2]);
        let edited_text = "Edited before move.";
        let edited_digest = hex_sha256(edited_text.as_bytes());
        let base_text_edited: String = edited_store
            .read_with(|conn| {
                let bytes: Vec<u8> = conn
                    .query_row(
                        "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                        [&edited_binding.lineage_claim_id],
                        |r| r.get(0),
                    )
                    .map_err(SyncError::corrupt)?;
                let doc = dohc_engine_collab::Ydoc::wire();
                doc.apply(&bytes).map_err(SyncError::corrupt)?;
                let projected = doc
                    .project(ContentKind::Richdoc)
                    .map_err(SyncError::corrupt)?
                    .content;
                Ok::<_, SyncError>(
                    doc.preserved_markdown_source(&projected)
                        .unwrap_or(projected),
                )
            })
            .unwrap();
        VersionedTextStore::new(&mut edited_store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "note.md".into(),
                    text: base_text_edited,
                    moment_id: "imported-origin-moment".into(),
                    request_id: None,
                    metadata_origin: "sync".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 11,
                },
                &NoFaults,
            )
            .unwrap();
        VersionedTextStore::new(&mut edited_store)
            .rename_text_file(
                &RenameTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    from_path: "note.md".into(),
                    to_path: "moved.md".into(),
                    moment_id: "rename-cycle-out".into(),
                    request_id: None,
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 12,
                },
                &NoFaults,
            )
            .unwrap();
        VersionedTextStore::new(&mut edited_store)
            .rename_text_file(
                &RenameTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    from_path: "moved.md".into(),
                    to_path: "note.md".into(),
                    moment_id: "rename-cycle-back".into(),
                    request_id: None,
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 13,
                },
                &NoFaults,
            )
            .unwrap();
        VersionedTextStore::new(&mut edited_store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "note.md".into(),
                    text: edited_text.into(),
                    moment_id: "ordinary-edit-before-move".into(),
                    request_id: None,
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 14,
                },
                &NoFaults,
            )
            .unwrap();
        VersionedTextStore::new(&mut edited_store)
            .rename_text_file(
                &RenameTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    from_path: "note.md".into(),
                    to_path: "moved.md".into(),
                    moment_id: "rename-edited-to-moved".into(),
                    request_id: None,
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 15,
                },
                &NoFaults,
            )
            .unwrap();
        edited_store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE replication_log SET imported=1,apply_disposition='applied' \
                     WHERE workspace_id='ws' AND op_kind='ydoc.update'",
                    [],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE live_owner_activations SET released_at_ms=20,released_restore_generation=0,\
                     released_accepted_cursor=terminal_cursor,carried_manifest_json='[]',\
                     released_boundary_json=json_object('terminalReceipt',json(terminal_receipt_json),\
                     'eventCount',0,'historyEvidenceDigest',evidence_digest) \
                     WHERE activation_id='activation-0'",
                    [],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,\
                     workspace_id,main_version_id,object_id,lineage_claim_id,origin_adoption_id,\
                     predecessor_activation_id,binding_json,source_moment_id,source_digest,\
                     source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,\
                     host_coordinate_json,evidence_digest,coverage_digest,covered_outbox_sequence,\
                     local_ydoc_sequence,terminal_cursor,terminal_receipt_json,max_pending_bytes,\
                     max_pending_age_ms) VALUES ('relay','activation-1','ws','main','object',?1,\
                     'activation-0','activation-0',?2,'rename-edited-to-moved',?3,?4,1,1,'{}',\
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',\
                     'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,1,0,\
                     'null',1,1)",
                    params![
                        moved_binding.lineage_claim_id,
                        moved_json,
                        edited_digest,
                        edited_text.len() as i64
                    ],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let edited_emitted = before_payload(&mut edited_store, &moved_binding, 0)
            .unwrap()
            .unwrap();
        assert_eq!(
            edited_emitted["beforeLatestMomentId"],
            "rename-edited-to-moved"
        );
        assert_eq!(edited_emitted["beforePath"], "moved.md");
        assert_eq!(edited_emitted["payloadBeforeBlobSha256"], edited_digest);
    }

    #[test]
    fn a_cursor_zero_settlement_follows_a_note_renamed_before_its_first_activation() {
        use dohc_engine_domain::RenameTextFile;

        let (_scratch, mut store, base_binding) = cursor_zero_store(&[2]);
        let base_text: String = store
            .read_with(|conn| {
                let bytes: Vec<u8> = conn
                    .query_row(
                        "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                        [&base_binding.lineage_claim_id],
                        |r| r.get(0),
                    )
                    .map_err(SyncError::corrupt)?;
                let doc = dohc_engine_collab::Ydoc::wire();
                doc.apply(&bytes).map_err(SyncError::corrupt)?;
                let projected = doc
                    .project(ContentKind::Richdoc)
                    .map_err(SyncError::corrupt)?
                    .content;
                Ok::<_, SyncError>(
                    doc.preserved_markdown_source(&projected)
                        .unwrap_or(projected),
                )
            })
            .unwrap();
        let write = |store: &mut EngineStore, path: &str, text: &str, moment_id: &str, now: i64| {
            VersionedTextStore::new(store)
                .write_text(
                    &WriteText {
                        workspace_id: "ws".into(),
                        version_id: "main".into(),
                        object_id: "object".into(),
                        path: path.into(),
                        text: text.into(),
                        moment_id: moment_id.into(),
                        request_id: None,
                        metadata_origin: "sync".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: now,
                    },
                    &NoFaults,
                )
                .unwrap();
        };
        let rename = |store: &mut EngineStore, from: &str, to: &str, moment_id: &str, now: i64| {
            VersionedTextStore::new(store)
                .rename_text_file(
                    &RenameTextFile {
                        workspace_id: "ws".into(),
                        version_id: "main".into(),
                        from_path: from.into(),
                        to_path: to.into(),
                        moment_id: moment_id.into(),
                        request_id: None,
                        metadata_origin: "user".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: now,
                    },
                    &NoFaults,
                )
                .unwrap();
        };

        let first_edit = "Edited at original path.";
        let final_text = "Edited at middle path.";
        let final_digest = hex_sha256(final_text.as_bytes());
        write(&mut store, "note.md", &base_text, "origin-base-moment", 11);
        write(&mut store, "note.md", first_edit, "edit-at-origin", 12);
        rename(&mut store, "note.md", "mid.md", "rename-origin-to-mid", 13);
        write(&mut store, "mid.md", final_text, "edit-at-mid", 14);
        rename(&mut store, "mid.md", "final.md", "rename-mid-to-final", 15);

        let final_binding = LiveObjectBinding {
            current_path: "final.md".into(),
            selector_paths: vec!["final.md".into()],
            ..base_binding.clone()
        };
        let final_binding_json = serde_json::to_string(&final_binding).unwrap();
        let update_base_publication =
            |store: &mut EngineStore, published_binding: &LiveObjectBinding| {
                store
                .write_with(&NoFaults, |tx| {
                    let existing_json: String = tx
                        .query_row(
                            "SELECT record_json FROM live_audit_base_publications WHERE workspace_id='ws'",
                            [],
                            |r| r.get(0),
                        )
                        .map_err(SyncError::corrupt)?;
                    let mut record: BaseRecord =
                        serde_json::from_str(&existing_json).map_err(SyncError::corrupt)?;
                    record.checkpoint.binding = published_binding.clone();
                    record.checkpoint.evidence_digest = hex_sha256(
                        &serde_json::to_vec(&(
                            "accepted-history-v1",
                            scope("relay", published_binding),
                        ))
                        .unwrap(),
                    );
                    record.origin = origin_record::read(tx, "relay", published_binding)?;
                    record.origin_stamp = record.origin.stamp(tx, published_binding)?;
                    record.validate("ws")?;
                    tx.execute(
                        "UPDATE live_audit_base_publications SET record_json=?1 WHERE workspace_id='ws'",
                        [record.canonical_json()?],
                    )
                    .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .unwrap();
            };

        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE replication_log SET imported=1,apply_disposition='applied' \
                     WHERE workspace_id='ws' AND op_kind='ydoc.update'",
                    [],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE live_owner_adoptions SET binding_json=?1,source_moment_id='rename-mid-to-final',\
                     source_digest=?2,source_byte_length=?3 WHERE adoption_id='activation-0'",
                    params![final_binding_json, final_digest, final_text.len() as i64],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE live_owner_activations SET binding_json=?1,source_moment_id='rename-mid-to-final',\
                     source_digest=?2,source_byte_length=?3 WHERE activation_id='activation-0'",
                    params![final_binding_json, final_digest, final_text.len() as i64],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        update_base_publication(&mut store, &final_binding);

        let emitted = before_payload(&mut store, &final_binding, 0)
            .unwrap()
            .unwrap();
        assert_eq!(emitted["beforeLatestMomentId"], "rename-mid-to-final");
        assert_eq!(emitted["beforePath"], "final.md");
        assert_eq!(emitted["payloadBeforePath"], "final.md");
        assert_eq!(emitted["payloadBeforeBlobSha256"], final_digest);

        let mid_binding = LiveObjectBinding {
            current_path: "mid.md".into(),
            selector_paths: vec!["mid.md".into()],
            ..base_binding.clone()
        };
        let mid_binding_json = serde_json::to_string(&mid_binding).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE live_owner_adoptions SET binding_json=?1,source_moment_id='edit-at-mid',\
                     source_digest=?2,source_byte_length=?3 WHERE adoption_id='activation-0'",
                    params![mid_binding_json, final_digest, final_text.len() as i64],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE live_owner_activations SET binding_json=?1,source_moment_id='edit-at-mid',\
                     source_digest=?2,source_byte_length=?3,released_at_ms=20,released_restore_generation=0,\
                     released_accepted_cursor=terminal_cursor,carried_manifest_json='[]',\
                     released_boundary_json=json_object('terminalReceipt',json(terminal_receipt_json),\
                     'eventCount',0,'historyEvidenceDigest',evidence_digest) WHERE activation_id='activation-0'",
                    params![mid_binding_json, final_digest, final_text.len() as i64],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,\
                     workspace_id,main_version_id,object_id,lineage_claim_id,origin_adoption_id,\
                     predecessor_activation_id,binding_json,source_moment_id,source_digest,\
                     source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,\
                     host_coordinate_json,evidence_digest,coverage_digest,covered_outbox_sequence,\
                     local_ydoc_sequence,terminal_cursor,terminal_receipt_json,max_pending_bytes,\
                     max_pending_age_ms) VALUES ('relay','activation-1','ws','main','object',?1,\
                     'activation-0','activation-0',?2,'rename-mid-to-final',?3,?4,1,1,'{}',\
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',\
                     'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,1,0,\
                     'null',1,1)",
                    params![
                        final_binding.lineage_claim_id,
                        final_binding_json,
                        final_digest,
                        final_text.len() as i64
                    ],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        update_base_publication(&mut store, &mid_binding);

        let moved_twice_emitted = before_payload(&mut store, &final_binding, 0)
            .unwrap()
            .unwrap();
        assert_eq!(
            moved_twice_emitted["beforeLatestMomentId"],
            "rename-mid-to-final"
        );
        assert_eq!(moved_twice_emitted["beforePath"], "final.md");
        assert_eq!(moved_twice_emitted["payloadBeforeBlobSha256"], final_digest);

        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE replication_log SET payload_json=json_set(payload_json,'$.path','unrelated.md') \
                     WHERE workspace_id='ws' AND op_kind='ydoc.update'",
                    [],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        assert!(matches!(
            before_payload(&mut store, &final_binding, 0),
            Err(SyncError::InvalidInput {
                reason: "settlement event zero was not applied at its path",
            })
        ));
    }
}
