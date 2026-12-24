const ROOT_ADOPTION: &str = "SELECT json_array(relay_database_namespace,adoption_id,workspace_id,main_version_id,object_id,lineage_claim_id,binding_json,source_moment_id,source_digest,source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,evidence_digest,coverage_digest,covered_outbox_sequence,local_ydoc_sequence,terminal_cursor,terminal_receipt_json,host_coordinate_json,max_pending_bytes,max_pending_age_ms) FROM live_owner_adoptions";

fn root_adoption(f: &Fixture) -> String {
    f.store
        .read_with(|conn| conn.query_row(ROOT_ADOPTION, [], |row| row.get(0)))
        .unwrap()
}

fn chain_tail(f: &Fixture, namespace: &str) -> Result<Option<String>, ApplicationError> {
    f.store.read_with(|conn| {
        owner_activations::released_chain_tail(conn, namespace, &f.key, &f.binding.lineage_claim_id)
    })
}

fn binding_activation(f: &Fixture) -> (Option<String>, i64) {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT activation_id,available FROM live_device_application_bindings WHERE object_id='object'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap()
}

/// A released activation of `object` in `namespace` that never adopted. It
/// records no baseline, as a capture has none before its relay registers it.
fn release_unadopted(
    f: &mut Fixture,
    namespace: &str,
    object: &str,
    id: &str,
    predecessor: Option<&str>,
) {
    let binding = serde_json::to_string(&f.binding).unwrap();
    let (moment, digest, length) = (
        f.cut.source_moment_id.clone(),
        f.cut.source_digest.clone(),
        f.cut.source_byte_length,
    );
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,workspace_id,
                    main_version_id,object_id,lineage_claim_id,predecessor_activation_id,binding_json,
                    source_moment_id,source_digest,source_byte_length,host_coordinate_json,released_at_ms,
                    released_restore_generation,released_accepted_cursor,released_boundary_json,carried_manifest_json)
                 VALUES (?1,?2,'workspace','main',?3,?4,?5,?6,?7,?8,?9,'{}',20,0,0,'null','[]')",
                params![namespace, id, object, f.binding.lineage_claim_id, predecessor, binding, moment, digest, length],
            )
            .map_err(write_sql)?;
            Ok::<_, ApplicationError>(())
        })
        .unwrap();
}
