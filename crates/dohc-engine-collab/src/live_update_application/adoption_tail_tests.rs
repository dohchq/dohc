fn agent_run(
    agent_run_id: String,
    on_behalf_of: Option<String>,
) -> dohc_engine_domain::ChangeAttribution {
    dohc_engine_domain::ChangeAttribution {
        actor_kind: dohc_engine_domain::ChangeActorKind::Agent,
        on_behalf_of,
        depth: 0,
        run: None,
        agent_run_id: Some(agent_run_id),
    }
}

fn agent_edit(
    f: &mut Fixture,
    cache: &mut WriterDocCache,
    edit: usize,
    attribution: &dohc_engine_domain::ChangeAttribution,
) -> Result<(), crate::CollabError> {
    let key = f.key.clone();
    let path = f.binding.current_path.clone();
    let update = f
        .doc
        .richdoc_append_paragraph(&format!("Private run {edit}."));
    let now = 20 + edit as i64;
    crate::record_local_update(
        &mut f.store,
        cache,
        &key,
        &update,
        crate::LocalAppend {
            actor_origin_id: Some("agent"),
            attribution: Some(attribution),
            ..Default::default()
        },
        &NoFaults,
        now,
        |tx, outcome, _| {
            owner_outbox::append_adopted_local_update_in_tx(
                tx,
                &key,
                &path,
                outcome.seq,
                &update,
                &Default::default(),
                now,
            )
        },
    )
    .map(|_| ())
}

/// Adopts the document, and the relay accepts and settles one edit, so a
/// release has an accepted state to return the Y.Doc to. No author is
/// reserved.
fn adopt_with_settled_edit(f: &mut Fixture) {
    f.adopt().unwrap();
    let covered = native_tail_edit(f, "# Covered\n", 11);
    native_tail_apply(f, covered.update.clone(), covered.delivery_id.clone(), 3);
    let covered = receipt_of(&covered.delivery_id, &covered.update_digest, 3);
    acknowledge_entry(f, &covered);
    settled(f, Some(covered), "covered").unwrap();
    assert!(f
        .store
        .read_with(|conn| crate::author_coverage::reserved_in(conn, &f.key))
        .unwrap()
        .is_empty());
}

fn settle_accepted_prefix(f: &mut Fixture) {
    f.store
        .write_with(&NoFaults, |tx| {
            crate::author_coverage::advance_accepted_prefix_in(tx, &f.key, false)
        })
        .unwrap();
}

const PRIVATE_EDIT_WRITES: [&str; 4] = [
    "ydoc_docs",
    "ydoc_updates",
    "ydoc_native_authors",
    "owner_ydoc_outbox_entries",
];

/// Agent runs with the longest identifiers each make a private edit on a
/// held lineage. The run whose author would pass the bytes one moment can
/// hold is refused and writes nothing, while a run with a private edit keeps
/// editing.
#[test]
fn a_held_lineage_refuses_the_agent_run_one_moment_has_no_bytes_for() {
    let mut f = Fixture::new();
    adopt_with_settled_edit(&mut f);
    // Each quote doubles when escaped.
    let long_run = |index: usize| {
        let id = dohc_engine_storage::MAX_IDENTIFIER_BYTES;
        agent_run(
            format!("{index:04}{}", "\"".repeat(id - 4)),
            Some("\"".repeat(id)),
        )
    };
    let entry = dohc_engine_domain::moment_author_json(Some("agent"), Some(&long_run(0)))
        .unwrap()
        .len()
        - "[]".len()
        + r#","depth":64"#.len();
    // The list adds its brackets and a comma between entries, and the
    // release reserves the unknown-author marker.
    let marker = r#"{"kind":"unattributed"}"#.len() + 1;
    let list = |runs: usize| 1 + runs * (entry + 1) + marker;
    let admitted = (crate::author_coverage::MAX_INTERVAL_AUTHOR_BYTES - 1 - marker) / (entry + 1);
    assert!(admitted < crate::author_coverage::MAX_INTERVAL_AUTHORS);
    assert!(list(admitted) <= crate::author_coverage::MAX_INTERVAL_AUTHOR_BYTES);
    assert!(list(admitted + 1) > crate::author_coverage::MAX_INTERVAL_AUTHOR_BYTES);
    let mut cache = WriterDocCache::new();
    for index in 0..admitted {
        agent_edit(&mut f, &mut cache, index, &long_run(index)).unwrap();
    }
    agent_edit(&mut f, &mut cache, admitted, &long_run(0)).unwrap();
    let before = rows(&f, &PRIVATE_EDIT_WRITES);
    let refused = agent_edit(
        &mut f,
        &mut WriterDocCache::new(),
        admitted + 1,
        &long_run(admitted),
    );
    assert!(
        matches!(refused, Err(crate::CollabError::AuthorCapacity)),
        "the run past one moment's bytes is refused"
    );
    assert_eq!(
        rows(&f, &PRIVATE_EDIT_WRITES),
        before,
        "a refused edit writes nothing"
    );
}

fn native_tail_edit(f: &mut Fixture, source: &str, now: i64) -> owner_outbox::OwnerOutboxEntry {
    native_tail_edit_for(f, source, now, Some("owner"))
}

fn native_tail_edit_for(
    f: &mut Fixture,
    source: &str,
    now: i64,
    local_person: Option<&str>,
) -> owner_outbox::OwnerOutboxEntry {
    let update = f
        .doc
        .rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, source)
        .unwrap();
    native_tail_record_at_depth(f, update, now, local_person, 1)
}

fn native_tail_record_at_depth(
    f: &mut Fixture,
    update: Vec<u8>,
    now: i64,
    local_person: Option<&str>,
    depth: u32,
) -> owner_outbox::OwnerOutboxEntry {
    let key = f.key.clone();
    let path = f.binding.current_path.clone();
    let attribution = dohc_engine_domain::ChangeAttribution {
        actor_kind: dohc_engine_domain::ChangeActorKind::Agent,
        on_behalf_of: local_person.map(str::to_owned),
        depth,
        run: None,
        agent_run_id: None,
    };
    crate::record_local_update(
        &mut f.store,
        &mut WriterDocCache::new(),
        &f.key,
        &update,
        crate::LocalAppend {
            restore_generation: (f.binding.restore_fence_generation > 0)
                .then_some(f.binding.restore_fence_generation),
            actor_origin_id: Some("native-agent"),
            attribution: Some(&attribution),
            ..Default::default()
        },
        &NoFaults,
        now,
        |tx, outcome, _| {
            owner_outbox::append_adopted_local_update_in_tx(
                tx,
                &key,
                &path,
                outcome.seq,
                &update,
                &Default::default(),
                now,
            )
        },
    )
    .unwrap();
    let outbox: String = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT outbox_id FROM owner_ydoc_outboxes WHERE restore_fence_generation=?1 AND current_path=?2",
                rusqlite::params![f.binding.restore_fence_generation, f.binding.current_path],
                |r| r.get(0),
            )
        })
        .unwrap();
    owner_outbox::read_pending(&f.store, "workspace", &outbox)
        .unwrap()
        .entries
        .last()
        .unwrap()
        .clone()
}

fn native_tail_event(
    f: &Fixture,
    bytes: Vec<u8>,
    delivery: String,
    cursor: i64,
) -> AdmittedLiveUpdate {
    let declared: Option<Option<String>> = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT agent_declaration_json FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [&delivery],
                |r| r.get(0),
            )
            .optional()
        })
        .unwrap();
    let agent_declaration: Option<AgentDeclaration> = declared
        .flatten()
        .map(|json| serde_json::from_str(&json).unwrap());
    AdmittedLiveUpdate {
        metadata: AdmittedLiveUpdateMetadata {
            accepted: RelayAcceptedLiveUpdate {
                receipt: LiveUpdateReceipt {
                    delivery_id: delivery,
                    update_digest: hex_sha256(&bytes),
                    journal_cursor: cursor,
                    accepting_host_epoch: 1,
                },
                binding: f.binding.clone(),
                authority: ServerDerivedLiveUpdateAuthority::Owner {
                    principal_id: "owner".into(),
                },
                received_at_ms: cursor,
            },
            first_seen: vec![],
            canonical_version: Some(2),
            author_snapshot: Some(
                (agent_declaration)
                    .into_iter()
                    .map(|declaration| {
                        crate::live_update_application::LiveAuthorEntry::from(AgentDeclaration {
                            on_behalf_of: Some("owner".into()),
                            ..declaration
                        })
                    })
                    .collect(),
            ),
            first_seen_deletes: Some(vec![]),
            checkpoint_coverage: None,
        },
        update_bytes: bytes.clone(),
    }
}

fn native_tail_apply(
    f: &mut Fixture,
    bytes: Vec<u8>,
    delivery: String,
    cursor: i64,
) -> LiveUpdateHostApplicationAck {
    let event = native_tail_event(f, bytes.clone(), delivery, cursor);
    let ApplicationResult::Applied(ack, _) = apply_committed(
        &mut f.store,
        &mut WriterDocCache::new(),
        &f.handle,
        event,
        &NoFaults,
        100_000_000,
        |_, _, _, _| Ok(()),
    )
    .unwrap() else {
        panic!("application refused")
    };
    f.doc.apply(&bytes).unwrap();
    ack
}

fn native_tail_inventory(store: &EngineStore) -> Value {
    store.read_with(|conn| {
        let mut q=conn.prepare("SELECT outbox_id,sequence,append_key,delivery_id,update_digest,update_blob_digest,byte_length,created_at_ms,pending,native_source_json FROM owner_ydoc_outbox_entries ORDER BY outbox_id,sequence").unwrap();
        let entries=q.query_map([],|r|Ok(serde_json::json!([r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,Option<String>>(5)?,r.get::<_,i64>(6)?,r.get::<_,i64>(7)?,r.get::<_,i64>(8)?,r.get::<_,Option<String>>(9)?]))).unwrap().collect::<Result<Vec<_>,_>>()?;
        Ok::<_,rusqlite::Error>(serde_json::json!(entries))
    }).unwrap()
}

#[test]
fn relay_bound_owner_agent_draft_refuses_other_principals_and_changed_agents() {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let source = native_tail_edit_for(&mut f, "agent edit", 11, Some("installation-person"));
    let original = native_tail_event(&f, source.update, source.delivery_id, 7);
    let before = native_tail_inventory(&f.store);
    for variant in ["named", "link", "wrong-person", "missing-person", "agent"] {
        let mut event = original.clone();
        let LiveAuthorEntry::Agent {
            agent_id,
            on_behalf_of,
            ..
        } = &mut event.metadata.author_snapshot.as_mut().unwrap()[0]
        else {
            panic!("expected agent")
        };
        match variant {
            "named" => {
                event.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Named {
                    principal_id: "recipient".into(),
                    grant_id: "grant".into(),
                    grant_generation: 1,
                };
                *on_behalf_of = Some("recipient".into());
            }
            "link" => {
                event.metadata.accepted.authority = ServerDerivedLiveUpdateAuthority::Link {
                    principal_id: "private-link".into(),
                    grant_id: "grant".into(),
                    grant_generation: 1,
                };
                *on_behalf_of = Some("public-link".into());
            }
            "wrong-person" => *on_behalf_of = Some("recipient".into()),
            "missing-person" => *on_behalf_of = None,
            "agent" => *agent_id = "other-agent".into(),
            _ => unreachable!(),
        }
        assert!(
            matches!(
                apply_committed(
                    &mut f.store,
                    &mut WriterDocCache::new(),
                    &f.handle,
                    event,
                    &NoFaults,
                    100_000_000,
                    |_, _, _, _| Ok(())
                ),
                Err(ApplicationError::Conflict)
            ),
            "{variant}"
        );
        assert_eq!(native_tail_inventory(&f.store), before);
        assert_eq!(
            f.store
                .table_row_count("live_device_update_applications")
                .unwrap(),
            0
        );
    }
}

/// An adopted owner's native agent edit declares the agent its journal row
/// recorded, as an editor's draft declares it, with no draft proof. A retry
/// reads back the same entry.
/// A person's or an automation's edit declares none.
#[test]
fn adopted_native_agent_edit_declares_its_recorded_agent() {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let entry = native_tail_edit(&mut f, "Agent pending", 11);
    let expected = dohc_engine_domain::AgentDeclaration {
        agent_id: "native-agent".into(),
        on_behalf_of: Some("owner".into()),
        depth: 1,
    };
    assert_eq!(entry.agent_declaration, Some(expected.clone()));
    let stored = |f: &Fixture| -> (Option<String>, Option<i64>, i64) {
        f.store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT agent_declaration_json,draft_binding_revision,json_extract(native_source_json,'$.nativeSequence') FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                    [&entry.delivery_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
            })
            .unwrap()
    };
    let (declaration, revision, native_sequence) = stored(&f);
    assert_eq!(declaration, Some(serde_json::to_string(&expected).unwrap()));
    assert_eq!(revision, None);
    let key = f.key.clone();
    f.store
        .write_with(&NoFaults, |tx| {
            owner_outbox::append_adopted_local_update_in_tx(
                tx,
                &key,
                "owner.md",
                native_sequence,
                &entry.update,
                &Default::default(),
                99,
            )
        })
        .unwrap();
    assert_eq!(stored(&f), (declaration, None, native_sequence));
    assert_eq!(
        f.store
            .table_row_count("owner_ydoc_outbox_entries")
            .unwrap(),
        1
    );

    for kind in [
        dohc_engine_domain::ChangeActorKind::Human,
        dohc_engine_domain::ChangeActorKind::Automation,
    ] {
        let mut f = Fixture::new();
        f.adopt().unwrap();
        let update = f
            .doc
            .rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, "Not an agent")
            .unwrap();
        let key = f.key.clone();
        let attribution = dohc_engine_domain::ChangeAttribution {
            actor_kind: kind,
            on_behalf_of: Some("owner".into()),
            depth: 0,
            run: None,
            agent_run_id: None,
        };
        crate::record_local_update(
            &mut f.store,
            &mut WriterDocCache::new(),
            &f.key,
            &update,
            crate::LocalAppend {
                actor_origin_id: Some("someone"),
                attribution: Some(&attribution),
                ..Default::default()
            },
            &NoFaults,
            11,
            |tx, outcome, _| {
                owner_outbox::append_adopted_local_update_in_tx(
                    tx,
                    &key,
                    "owner.md",
                    outcome.seq,
                    &update,
                    &Default::default(),
                    11,
                )
            },
        )
        .unwrap();
        let declared: Option<String> = f
            .store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT agent_declaration_json FROM owner_ydoc_outbox_entries",
                    [],
                    |r| r.get(0),
                )
            })
            .unwrap();
        assert_eq!(declared, None);
    }
}

fn apply_recipient_edit(
    f: &mut Fixture,
    other: &Ydoc,
    cursor: i64,
    text: &str,
) -> ApplicationResult {
    apply_recipient_update(f, other, cursor, text, false)
}

fn apply_recipient_update(
    f: &mut Fixture,
    other: &Ydoc,
    cursor: i64,
    text: &str,
    full_state: bool,
) -> ApplicationResult {
    let event = recipient_update(f, other, cursor, text, full_state);
    apply_committed(
        &mut f.store,
        &mut WriterDocCache::new(),
        &f.handle,
        event,
        &NoFaults,
        100_000_000,
        |_, _, _, _| Ok(()),
    )
    .unwrap()
}

fn recipient_update(
    f: &Fixture,
    other: &Ydoc,
    cursor: i64,
    text: &str,
    full_state: bool,
) -> AdmittedLiveUpdate {
    let before = other.state_vector();
    let edit = other.richdoc_append_paragraph(text);
    let bytes = if full_state {
        other.encode_full_state()
    } else {
        edit
    };
    let mut first_seen: Vec<_> = other
        .state_vector()
        .iter()
        .filter_map(|(client, clock)| {
            let start = before.get(client);
            (*clock > start).then_some(LiveUpdateStructRange {
                client_id: client.get() as i64,
                start_clock: i64::from(start),
                end_clock: i64::from(*clock),
            })
        })
        .collect();
    first_seen.sort_by_key(|range| range.client_id);
    AdmittedLiveUpdate {
        metadata: AdmittedLiveUpdateMetadata {
            accepted: RelayAcceptedLiveUpdate {
                receipt: LiveUpdateReceipt {
                    delivery_id: if cursor == 1 {
                        "recipient-edit".into()
                    } else {
                        format!("recipient-edit-{cursor}")
                    },
                    update_digest: hex_sha256(&bytes),
                    journal_cursor: cursor,
                    accepting_host_epoch: 1,
                },
                binding: f.binding.clone(),
                authority: ServerDerivedLiveUpdateAuthority::Named {
                    principal_id: "recipient".into(),
                    grant_id: "grant".into(),
                    grant_generation: 1,
                },
                received_at_ms: cursor,
            },
            first_seen,
            canonical_version: Some(2),
            author_snapshot: Some(vec![LiveAuthorEntry::Human {
                human_id: "recipient".into(),
                human_name: "Recipient".into(),
            }]),
            first_seen_deletes: Some(vec![]),
            checkpoint_coverage: None,
        },
        update_bytes: bytes,
    }
}

fn seed_outbox(f: &Fixture) -> String {
    f.store
        .read_with(|conn| {
            conn.query_row("SELECT outbox_id FROM owner_ydoc_outboxes", [], |r| {
                r.get(0)
            })
        })
        .unwrap()
}

fn refuse_seed(f: &mut Fixture, outbox: &str) {
    owner_outbox::quarantine(
        &mut f.store,
        "workspace",
        owner_outbox::OwnerOutboxQuarantineInput {
            outbox_id: outbox.to_owned(),
            reason: "invalid-update".into(),
            observed_binding: None,
        },
        8,
    )
    .unwrap();
}

fn read_recovery_checkpoint(
    f: &Fixture,
    outbox: &str,
    page: usize,
) -> Option<(serde_json::Value, Vec<u8>)> {
    let read = |cursor| {
        owner_outbox::read_pending_page(&f.store, "workspace", outbox, cursor, page)
            .unwrap_or_else(|error| panic!("recovery read failed: {error}"))
    };
    let mut header = Vec::new();
    let mut cursor = None;
    loop {
        let owner_outbox::OwnerOutboxPageResult::Page(part) = read(cursor) else {
            return None;
        };
        header.extend(part.bytes);
        match part.next_cursor {
            Some(next) if next.part == owner_outbox::OwnerOutboxReadPart::Header => {
                cursor = Some(next)
            }
            next => {
                cursor = next;
                break;
            }
        }
    }
    let header: serde_json::Value = serde_json::from_slice(&header).unwrap();
    let mut checkpoint = Vec::new();
    let mut cursor = Some(owner_outbox::OwnerOutboxReadCursor {
        snapshot: cursor.unwrap().snapshot,
        part: owner_outbox::OwnerOutboxReadPart::Checkpoint,
        sequence: 0,
        offset: 0,
    });
    while let Some(at) = cursor {
        let owner_outbox::OwnerOutboxPageResult::Page(part) = read(Some(at)) else {
            return None;
        };
        assert_eq!(
            Some(part.digest.as_str()),
            header["checkpointDigest"].as_str()
        );
        checkpoint.extend(part.bytes);
        cursor = part.next_cursor;
    }
    assert_eq!(
        Some(hex_sha256(&checkpoint).as_str()),
        header["checkpointDigest"].as_str()
    );
    Some((header, checkpoint))
}

fn checkpoint_text(bytes: &[u8]) -> String {
    let doc = Ydoc::wire();
    doc.apply(bytes).unwrap();
    doc.project(ContentKind::Richdoc).unwrap().content
}

#[test]
fn a_recovery_copy_of_a_refused_seed_holds_every_accepted_edit_after_it() {
    let mut f = Fixture::new();
    f.local_edit_before_adoption();
    f.adopt().unwrap();
    let outbox = seed_outbox(&f);
    let other = Ydoc::wire();
    other.apply(&f.cut.baseline_bytes).unwrap();
    assert!(matches!(
        apply_recipient_edit(&mut f, &other, 1, "Recipient text"),
        ApplicationResult::Applied(..)
    ));
    refuse_seed(&mut f, &outbox);
    let prepare = |f: &mut Fixture| {
        owner_outbox::prepare_recovery_checkpoint(&mut f.store, "workspace", &outbox)
    };
    let recorded = |f: &Fixture| -> (Option<String>, Option<i64>) {
        f.store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT recovery_checkpoint_digest,recovery_checkpoint_cursor FROM owner_ydoc_outboxes WHERE outbox_id=?1",
                    [&outbox],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap()
    };
    assert!(matches!(
        owner_outbox::read_pending_page(&f.store, "workspace", &outbox, None, 4096),
        Err(owner_outbox::OwnerOutboxError::RecoveryCheckpointOutdated)
    ));
    prepare(&mut f).unwrap();
    let (header, checkpoint) = read_recovery_checkpoint(&f, &outbox, 16).unwrap();
    let text = checkpoint_text(&checkpoint);
    assert!(text.contains("Recipient text"), "{text}");
    assert!(!text.contains("edited before connecting"), "{text}");
    assert_eq!(header["frozenAtRefusedSeed"], serde_json::json!(true));
    assert!(checkpoint.len() > 16, "the checkpoint spans pages");
    let first = recorded(&f);
    assert_eq!(first.1, Some(1));
    assert_eq!(first.0.as_deref(), header["checkpointDigest"].as_str());
    prepare(&mut f).unwrap();
    assert_eq!(recorded(&f), first);
    let header_cursor = owner_outbox::OwnerOutboxReadCursor {
        snapshot: {
            let owner_outbox::OwnerOutboxPageResult::Page(page) =
                owner_outbox::read_pending_page(&f.store, "workspace", &outbox, None, 4096)
                    .unwrap()
            else {
                panic!("unchanged queue");
            };
            page.cursor.snapshot
        },
        part: owner_outbox::OwnerOutboxReadPart::Checkpoint,
        sequence: 0,
        offset: 0,
    };
    assert!(matches!(
        apply_recipient_edit(&mut f, &other, 2, "Second recipient text"),
        ApplicationResult::Applied(..)
    ));
    assert!(matches!(
        owner_outbox::read_pending_page(&f.store, "workspace", &outbox, Some(header_cursor), 4096),
        Ok(owner_outbox::OwnerOutboxPageResult::ReadChanged)
    ));
    assert!(matches!(
        owner_outbox::read_pending_page(&f.store, "workspace", &outbox, None, 4096),
        Err(owner_outbox::OwnerOutboxError::RecoveryCheckpointOutdated)
    ));
    prepare(&mut f).unwrap();
    let (header, checkpoint) = read_recovery_checkpoint(&f, &outbox, 4096).unwrap();
    let second = recorded(&f);
    assert_eq!(second.1, Some(2));
    assert_ne!(second.0, first.0);
    assert_eq!(second.0.as_deref(), header["checkpointDigest"].as_str());
    let text = checkpoint_text(&checkpoint);
    assert!(
        text.contains("Recipient text") && text.contains("Second recipient text"),
        "{text}"
    );
    let replaced: i64 = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT count(*) FROM binary_blobs WHERE sha256=?1",
                [first.0.as_deref().unwrap()],
                |r| r.get(0),
            )
        })
        .unwrap();
    assert_eq!(
        replaced, 0,
        "the older checkpoint's bytes go once nothing names them"
    );
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO ydoc_deferred_updates(workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms) \
                 VALUES('workspace','main','object','recipient-origin',1,30)",
                [],
            )
            .map_err(write_sql)
        })
        .unwrap();
    assert!(matches!(
        owner_outbox::read_pending_page(&f.store, "workspace", &outbox, None, 4096),
        Err(owner_outbox::OwnerOutboxError::AcceptedStateIncomplete)
    ));
    assert!(matches!(
        prepare(&mut f),
        Err(owner_outbox::OwnerOutboxError::AcceptedStateIncomplete)
    ));
    assert_eq!(recorded(&f), second);
}

#[test]
fn a_storage_failure_keeps_the_binding_until_the_earlier_seeds_final_state_is_kept() {
    let mut f = Fixture::new();
    f.local_edit_before_adoption();
    f.adopt().unwrap();
    let outbox = seed_outbox(&f);
    let other = Ydoc::wire();
    other.apply(&f.cut.baseline_bytes).unwrap();
    assert!(matches!(
        apply_recipient_edit(&mut f, &other, 1, "Recipient text"),
        ApplicationResult::Applied(..)
    ));
    refuse_seed(&mut f, &outbox);
    let digest: String = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT state_sha256 FROM live_accepted_checkpoints ORDER BY event_count DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
        })
        .unwrap();
    let kept = f.store.get_binary_blob(&digest).unwrap().unwrap();
    let store_bytes = |f: &mut Fixture, bytes: &[u8]| {
        f.store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE binary_blobs SET bytes=?1 WHERE sha256=?2",
                    params![bytes, digest],
                )
                .map_err(write_sql)
            })
            .unwrap();
    };
    store_bytes(&mut f, &vec![0; kept.len()]);
    let (namespace, coordinate) = {
        let held = f.handle.registration.lock().unwrap();
        (held.namespace.clone(), held.coordinate.clone())
    };
    let mut moved = f.binding.clone();
    moved.lineage_claim_id = "c".repeat(64);
    let lineage = |f: &Fixture| -> String {
        f.store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT lineage_claim_id FROM live_device_application_bindings",
                    [],
                    |r| r.get(0),
                )
            })
            .unwrap()
    };
    let refused = f
        ._owner
        .register(
            &mut f.store,
            namespace.clone(),
            coordinate.clone(),
            moved.clone(),
        )
        .err();
    assert!(
        matches!(
            refused,
            Some(ApplicationError::Storage(
                dohc_engine_storage::StorageError::BlobIntegrity { .. }
            ))
        ),
        "{refused:?}"
    );
    assert_eq!(lineage(&f), f.binding.lineage_claim_id);
    store_bytes(&mut f, &kept);
    f._owner
        .register(&mut f.store, namespace, coordinate, moved)
        .unwrap();
    assert_eq!(lineage(&f), "c".repeat(64));
    let (header, checkpoint) = read_recovery_checkpoint(&f, &outbox, 4096).unwrap();
    assert_eq!(header["frozenAtRefusedSeed"], serde_json::json!(false));
    assert_eq!(
        header["recoveryCheckpointDigest"],
        header["checkpointDigest"]
    );
    let text = checkpoint_text(&checkpoint);
    assert!(text.contains("Recipient text"), "{text}");
    assert!(!text.contains("edited before connecting"), "{text}");
}
