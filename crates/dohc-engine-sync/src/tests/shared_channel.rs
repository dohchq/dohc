use super::*;

#[test]
fn share_view_and_shared_channel_fail_closed_outside_boundary() {
    let (_scratch, _path, mut engine) = open_store();
    let view = ShareBoundary {
        share_id: "share-view".to_owned(),
        surface: ShareSurface::ShareView,
        channel_wire_id: None,
        granted: Some(ShareGrant {
            reach: None,
            scope: crate::ShareScope::Paths(vec!["shared/docs".to_owned()]),
            version_id: None,
            access: ShareAccess::View,
        }),
    };
    let secret = envelope(
        "peer",
        0,
        "moment.append",
        json!({"versionId":"main","path":"shared/docs/.env"}),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &view, &secret, &NoFaults),
        Err(SyncError::ShareBoundaryViolation)
    ));
    let channel = ShareBoundary {
        share_id: "share-channel".to_owned(),
        surface: ShareSurface::SharedChannel,
        channel_wire_id: Some("wire-allowed".to_owned()),
        granted: None,
    };
    let private = envelope(
        "peer",
        0,
        "chat.follow.set",
        json!({"ownerUserId":"u","targetKind":"channel","targetId":"x","state":"following","atMs":1}),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &channel, &private, &NoFaults),
        Err(SyncError::ShareBoundaryViolation)
    ));
    let read_mark = envelope(
        "peer",
        1,
        "chat.thread.read.set",
        json!({"accountUserId":"u","threadId":"t","lastReadCreatedAtMs":1,"lastReadMessageId":"m","atMs":1}),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &channel, &read_mark, &NoFaults),
        Err(SyncError::ShareBoundaryViolation)
    ));
}

#[test]
fn shared_channel_correctly_scoped_ops_apply() {
    let (_scratch, _path, mut engine) = open_store();
    let boundary = ShareBoundary {
        share_id: "share-allowed".to_owned(),
        surface: ShareSurface::SharedChannel,
        channel_wire_id: Some("wire-allowed".to_owned()),
        granted: None,
    };
    let channel = envelope(
        "allowed-channel",
        0,
        "chat.channel.create",
        json!({
            "channelId": "c-allow",
            "name": "Allowed",
            "slug": "allowed",
            "kind": "channel",
            "createdAtMs": 1,
            "wireId": "wire-allowed"
        }),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &boundary, &channel, &NoFaults),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    let thread = envelope(
        "allowed-channel",
        1,
        "chat.thread.create",
        json!({
            "threadId": "t-allow",
            "title": "Allowed thread",
            "createdAtMs": 2,
            "channelWireId": "wire-allowed"
        }),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &boundary, &thread, &NoFaults),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    let message = envelope(
        "allowed-channel",
        2,
        "chat.message.append",
        json!({
            "messageId": "m-allow",
            "threadId": "t-allow",
            "authorKind": "human",
            "authorDisplayName": "User",
            "body": "Inside the grant",
            "createdAtMs": 3
        }),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &boundary, &message, &NoFaults),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    let rows: Vec<(String, String)> = engine
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT message_id,text FROM engine_search_chat_messages_fts \
                 WHERE workspace_id='ws' AND thread_id='t-allow' ORDER BY message_id",
            )?;
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .expect("shared-channel search rows");
    assert_eq!(
        rows,
        vec![
            (
                CHAT_THREAD_HEADER_MESSAGE_ID.to_owned(),
                "Allowed thread".to_owned()
            ),
            ("m-allow".to_owned(), "User\nInside the grant".to_owned())
        ]
    );
}

#[test]
fn shared_channel_push_resumes_from_durable_physical_and_dense_positions() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO chat_channels \
                 (workspace_id,channel_id,name,slug,kind,created_at_ms,updated_at_ms) \
                 VALUES ('ws','channel','Channel','channel','channel',1,1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_channel_wire_ids (workspace_id,wire_id,channel_id) \
                 VALUES ('ws','channel-wire','channel')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,channel_id) \
                 VALUES ('ws','thread','Thread',1,1,'channel')",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("shared channel fixture");
    assert_eq!(
        journal_local_replication_op(
            &mut engine,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "chat.message.append",
            &json!({"threadId": "thread"}),
            1_001,
            &NoFaults,
        )
        .expect("journal first eligible op"),
        TxnOutcome::Committed(1)
    );
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    assert_eq!(
        client
            .push_shared_channel(&mut engine, "ws", "share", "channel-wire", &NoFaults)
            .expect("first shared push")
            .pushed,
        1
    );

    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "DELETE FROM chat_threads WHERE workspace_id='ws' AND thread_id='thread'",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("remove historical eligibility fixture");
    assert_eq!(
        journal_local_replication_op(
            &mut engine,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "chat.channel.create",
            &json!({"wireId": "channel-wire"}),
            1_002,
            &NoFaults,
        )
        .expect("journal next eligible op"),
        TxnOutcome::Committed(2)
    );
    assert_eq!(
        client
            .push_shared_channel(&mut engine, "ws", "share", "channel-wire", &NoFaults)
            .expect("incremental shared push")
            .pushed,
        1
    );

    let pushes = client
        .transport()
        .shared_pushes
        .lock()
        .expect("shared push calls");
    assert_eq!(pushes.len(), 2);
    assert_eq!(pushes[0].ops[0].origin_seq, 0);
    assert_eq!(
        pushes[1].ops[0].origin_seq, 1,
        "rescanning from -1 recomputes the removed op as ineligible and reuses dense zero"
    );
    drop(pushes);
    let state: (i64, Option<i64>) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT pushed_seq,dense_seq FROM shared_channel_push_state \
                 WHERE workspace_id='ws' AND share_id='share'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .expect("durable shared push state");
    assert_eq!(state, (2, Some(1)));
}

fn share_op(
    origin_seq: i64,
    op_kind: &str,
    payload: serde_json::Value,
) -> ShareReplicationEnvelope {
    ShareReplicationEnvelope {
        origin_id: "member".to_owned(),
        origin_seq,
        op_kind: op_kind.to_owned(),
        payload,
        recorded_at_ms: 2_000,
    }
}

/// A named recipient stores a shared op under `shared:<shareId>:<source>`.
/// A link post's new thread and the post still read as the link holder's,
/// and a named member's ops that claim a link thread or a link are refused.
#[test]
fn a_shared_link_thread_and_post_apply_only_from_the_link_origin() {
    let (_scratch, _path, mut engine) = open_store();
    let boundary = ShareBoundary {
        share_id: "share-allowed".to_owned(),
        surface: ShareSurface::SharedChannel,
        channel_wire_id: Some("wire-allowed".to_owned()),
        granted: None,
    };
    let member = "relay:share-member:x";
    let link = "relay:share-link:p";
    let thread = |thread_id: &str, title: &str| {
        json!({
            "threadId": thread_id,
            "title": title,
            "createdAtMs": 2,
            "channelWireId": "wire-allowed",
            "lane": "chat"
        })
    };
    let link_post = |message_id: &str, thread_id: &str| {
        json!({
            "messageId": message_id,
            "threadId": thread_id,
            "authorKind": "link",
            "authorDisplayName": "Sam",
            "linkGrantId": "grant-1",
            "linkPrincipalId": "p",
            "body": "Hi",
            "createdAtMs": 3
        })
    };
    let apply = |engine: &mut EngineStore, origin: &str, seq: i64, kind: &str, payload| {
        apply_shared_envelope(
            engine,
            &boundary,
            &envelope(origin, seq, kind, payload),
            &NoFaults,
        )
    };
    let applied = || ApplyOutcome::new(ApplyDisposition::Applied(Vec::new()));
    let group = json!({
        "channelId": "c-allow",
        "name": "Allowed",
        "slug": "allowed",
        "kind": "channel",
        "createdAtMs": 1,
        "wireId": "wire-allowed"
    });
    assert_eq!(
        apply(&mut engine, "owner", 0, "chat.channel.create", group).expect("Group"),
        applied()
    );

    let squat = thread("link-thread:squat", "Taken");
    assert_invalid_refusal!(apply(&mut engine, member, 0, "chat.thread.create", squat));
    let own = thread("t-member", "Plans");
    assert_eq!(
        apply(&mut engine, member, 1, "chat.thread.create", own).expect("member thread"),
        applied()
    );
    let forged = link_post("link-message:forged", "t-member");
    assert_invalid_refusal!(apply(&mut engine, member, 2, "chat.message.append", forged));

    let link_thread = thread("link-thread:p-1", "");
    assert_eq!(
        apply(&mut engine, link, 0, "chat.thread.create", link_thread).expect("link thread"),
        applied()
    );
    let post = link_post("link-message:p-1", "link-thread:p-1");
    assert_eq!(
        apply(&mut engine, link, 1, "chat.message.append", post).expect("link post"),
        applied()
    );

    type MessageRow = (String, String, Option<String>);
    let (threads, messages): (Vec<String>, Vec<MessageRow>) = engine
        .read_with(|conn| {
            let threads = conn
                .prepare(
                    "SELECT thread_id FROM chat_threads \
                     WHERE thread_id IN ('link-thread:squat', 'link-thread:p-1', 't-member') \
                     ORDER BY thread_id",
                )?
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let messages = conn
                .prepare(
                    "SELECT message_id, author_kind, link_principal_id FROM chat_messages \
                     WHERE thread_id IN ('link-thread:p-1', 't-member') ORDER BY message_id",
                )?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok::<_, rusqlite::Error>((threads, messages))
        })
        .expect("shared rows");
    assert_eq!(
        threads,
        vec!["link-thread:p-1".to_owned(), "t-member".to_owned()]
    );
    assert_eq!(
        messages,
        vec![(
            "link-message:p-1".to_owned(),
            "link".to_owned(),
            Some("p".to_owned())
        )]
    );
}

#[test]
fn shared_channel_mappings_admit_only_chat_in_the_receiving_channel() {
    use dohc_engine_domain::work_references::{WorkReferenceResolution, resolve_work_reference};
    let (_scratch, path, mut engine) = open_store();
    let response = |wire: &str, channel: &str, thread: &str, message: &str, mappings| {
        SharedChannelResponse {
            work_references: mappings,
            next_reference_after: Some("tail".into()),
            reference_has_more: false,
            own_origin_id: None,
            ops: vec![
                share_op(
                    0,
                    "chat.channel.create",
                    json!({"channelId":channel,"wireId":wire,"name":wire,"slug":wire,"kind":"channel","createdAtMs":1}),
                ),
                share_op(
                    1,
                    "chat.thread.create",
                    json!({"threadId":thread,"channelWireId":wire,"title":"Plans","createdAtMs":2}),
                ),
                share_op(
                    2,
                    "chat.message.append",
                    json!({"messageId":message,"threadId":thread,"authorKind":"human","authorDisplayName":"Reader","body":"Plans","createdAtMs":3}),
                ),
            ],
            next_cursor: 3,
            has_more: false,
            push: None,
        }
    };
    let first = RelaySyncClient::new(PagedShareRelay::new(
        [(
            0,
            response("wire-other", "c-other", "t-other", "m-other", vec![]),
        )],
        [],
    ));
    first
        .pull_shared_channel(&mut engine, "ws", "other-share", "wire-other", &NoFaults)
        .unwrap();
    let mappings = [("A","m-allowed","t-allowed"),("B","m-other","t-other")].map(|(r,m,t)|
        serde_json::from_value(json!({"reference":r.repeat(43),"createdAtMs":1,"target":{"kind":"message","messageId":m,"threadId":t,"channelId":"owner-coordinate"}})).unwrap()).to_vec();
    let mappings = [
        mappings,
        [
            json!({"kind":"chat","channelId":"owner-coordinate"}),
            json!({"kind":"thread","threadId":"t-allowed","channelId":"owner-coordinate"}),
            json!({"kind":"thread","threadId":"t-other","channelId":"owner-coordinate"}),
        ]
        .into_iter()
        .zip(["C", "D", "E"])
        .map(|(target, r)| {
            serde_json::from_value(
                json!({"reference":r.repeat(43),"createdAtMs":1,"target":target}),
            )
            .unwrap()
        })
        .collect(),
    ]
    .concat();
    let mut first_page = response(
        "wire-allowed",
        "c-allowed",
        "t-allowed",
        "m-allowed",
        vec![],
    );
    first_page.has_more = true;
    let terminal = SharedChannelResponse {
        work_references: mappings,
        next_reference_after: Some("tail".into()),
        reference_has_more: true,
        own_origin_id: None,
        ops: Vec::new(),
        next_cursor: 4,
        has_more: false,
        push: None,
    };
    let last = SharedChannelResponse {
        work_references: Vec::new(),
        reference_has_more: false,
        ..terminal.clone()
    };
    let client = RelaySyncClient::new(PagedShareRelay::new(
        [(0, first_page), (3, terminal), (4, last)],
        [],
    ));
    client
        .pull_shared_channel(
            &mut engine,
            "ws",
            "allowed-share",
            "wire-allowed",
            &NoFaults,
        )
        .unwrap();
    assert!(matches!(
        resolve_work_reference(&engine, "ws", &"A".repeat(43)).unwrap(),
        WorkReferenceResolution::Unknown
    ));
    drop(engine);
    let mut engine = EngineStore::open(&path, 2).unwrap();
    let second = client
        .pull_shared_channel(
            &mut engine,
            "ws",
            "allowed-share",
            "wire-allowed",
            &NoFaults,
        )
        .unwrap();
    assert!(second.has_more);
    assert!(matches!(
        resolve_work_reference(&engine, "ws", &"A".repeat(43)).unwrap(),
        WorkReferenceResolution::Found { .. }
    ));
    assert!(matches!(
        resolve_work_reference(&engine, "ws", &"B".repeat(43)).unwrap(),
        WorkReferenceResolution::Unknown
    ));
    engine
        .read_with(|conn| {
            let target: String = conn.query_row(
                "SELECT target_json FROM learned_work_references WHERE reference=?1",
                ["A".repeat(43)],
                |row| row.get(0),
            )?;
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&target).unwrap()["channelId"],
                "c-allowed"
            );
            for reference in ["C", "D"] {
                let target: String = conn.query_row(
                    "SELECT target_json FROM learned_work_references WHERE reference=?1",
                    [reference.repeat(43)],
                    |row| row.get(0),
                )?;
                assert_eq!(
                    serde_json::from_str::<serde_json::Value>(&target).unwrap()["channelId"],
                    "c-allowed"
                );
            }
            let refused: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM learned_work_references WHERE reference=?1)",
                ["E".repeat(43)],
                |row| row.get(0),
            )?;
            assert!(!refused);
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
    assert_eq!(
        dohc_engine_domain::work_references::work_reference_page_after(
            &engine,
            "ws",
            "channel:allowed-share"
        )
        .unwrap()
        .as_deref(),
        Some("tail")
    );
    let third = client
        .pull_shared_channel(
            &mut engine,
            "ws",
            "allowed-share",
            "wire-allowed",
            &NoFaults,
        )
        .unwrap();
    assert!(!third.has_more);
    assert_eq!(
        *client.transport().reference_pulls.lock().unwrap(),
        [(true, None), (true, None), (true, Some("tail".into()))]
    );
}

/// A whole-workspace share view sends its own posts in Groups, and no other
/// chat: no channel create, no post in General, a direct message, an agent's
/// chat or a thread on neither a Group nor a file. View sends nothing, and a view that never posted
/// has no identity to send from.
#[test]
fn a_membership_view_pushes_only_its_posts_in_groups() {
    let (_scratch, _path, mut engine) = open_store();
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let grant = |access| ShareGrant {
        reach: None,
        scope: crate::ShareScope::Workspace,
        version_id: None,
        access,
    };
    assert_eq!(
        client
            .push_share_view_groups(
                &mut engine,
                "ws",
                "share",
                &grant(ShareAccess::Comment),
                &NoFaults
            )
            .expect("a view that never posted sends nothing")
            .pushed,
        0
    );
    seed_identity(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            for (channel, kind, wire, thread) in [
                ("group", "channel", "wire-group", "t-group"),
                ("general", "channel", dohc_engine_domain::GENERAL_CHANNEL_WIRE_ID, "t-general"),
                ("dm", "dm", "wire-dm", "t-dm"),
                ("agent", "agent", "channel_wire_agent_v1", "t-agent"),
            ] {
                tx.execute(
                    "INSERT INTO chat_channels \
                     (workspace_id,channel_id,name,slug,kind,created_at_ms,updated_at_ms) \
                     VALUES ('ws',?1,?1,?1,?2,1,1)",
                    params![channel, kind],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO chat_channel_wire_ids (workspace_id,wire_id,channel_id) \
                     VALUES ('ws',?1,?2)",
                    params![wire, channel],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO chat_threads \
                     (workspace_id,thread_id,title,created_at_ms,updated_at_ms,channel_id) \
                     VALUES ('ws',?1,'',1,1,?2)",
                    params![thread, channel],
                )
                .map_err(SyncError::persist)?;
            }
            tx.execute(
                "INSERT INTO chat_threads (workspace_id,thread_id,title,created_at_ms,updated_at_ms) \
                 VALUES ('ws','t-file','',1,1)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("membership chat fixture");
    let ops = [
        (
            "chat.channel.create",
            json!({"wireId": "wire-new", "kind": "channel"}),
        ),
        (
            "chat.thread.create",
            json!({"threadId": "t-new", "channelWireId": "wire-group"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-group", "messageId": "m-group"}),
        ),
        (
            "chat.reaction.set",
            json!({"threadId": "t-group", "messageId": "m-group"}),
        ),
        (
            "chat.thread.create",
            json!({"threadId": "t-new-dm", "channelWireId": "wire-dm"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-general", "messageId": "m-general"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-dm", "messageId": "m-dm"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-agent", "messageId": "m-agent"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-file", "messageId": "m-file"}),
        ),
        (
            "chat.decision.set",
            json!({"threadId": "t-group", "messageId": "m-group"}),
        ),
    ];
    for (index, (kind, payload)) in ops.iter().enumerate() {
        journal_local_replication_op(
            &mut engine,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            kind,
            payload,
            1_000 + i64::try_from(index).expect("index"),
            &NoFaults,
        )
        .expect("journal a local chat op");
    }
    assert!(
        client
            .push_share_view_groups(
                &mut engine,
                "ws",
                "share",
                &grant(ShareAccess::View),
                &NoFaults
            )
            .is_err(),
        "View posts nothing"
    );
    // A member's lane opens on the highest level its reach lists anywhere.
    // The engine sends every Group post on it and leaves levels to the relay.
    // This test relay takes them all; a real one refuses a Group post at View,
    // and the engine sets it aside with a Notice, as the refusal test below
    // shows. Skipping it here would move the cursor past it and lose it.
    let listed = |level| ShareGrant {
        reach: Some(crate::ShareReach {
            signature: "r1".to_owned(),
            visibility_signature: "v1".to_owned(),
            root_level: Some(ShareAccess::View),
            folders: [("Plans".to_owned(), level)].into(),
            group_default: ShareAccess::View,
            groups: Default::default(),
        }),
        ..grant(ShareAccess::View)
    };
    assert!(
        client
            .push_share_view_groups(
                &mut engine,
                "ws",
                "share",
                &listed(ShareAccess::View),
                &NoFaults
            )
            .is_err(),
        "View everywhere posts nothing"
    );
    assert_eq!(
        client
            .push_share_view_groups(
                &mut engine,
                "ws",
                "share",
                &listed(ShareAccess::Comment),
                &NoFaults
            )
            .expect("Comment in one folder opens the lane for a View member")
            .pushed,
        4
    );
    assert_eq!(
        client
            .push_share_view_groups(
                &mut engine,
                "ws",
                "share",
                &grant(ShareAccess::Comment),
                &NoFaults
            )
            .expect("Comment sends its Group posts")
            .pushed,
        0,
        "the posts went already"
    );
    let pushes = client
        .transport()
        .shared_pushes
        .lock()
        .expect("shared push calls");
    assert_eq!(pushes.len(), 1);
    let sent: Vec<_> = pushes[0]
        .ops
        .iter()
        .map(|op| {
            (
                op.op_kind.as_str(),
                op.origin_seq,
                op.payload.get("threadId").cloned(),
            )
        })
        .collect();
    assert_eq!(
        sent,
        [
            ("chat.thread.create", 0, Some(json!("t-new"))),
            ("chat.message.append", 1, Some(json!("t-group"))),
            ("chat.reaction.set", 2, Some(json!("t-group"))),
            ("chat.decision.set", 3, Some(json!("t-group"))),
        ]
    );
    drop(pushes);

    // The reverse: a Comment member under a View rule everywhere still posts
    // in its Groups, which take the member level, not the files' level. The
    // relay lists that level as the reach's Group default.
    journal_local_replication_op(
        &mut engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "chat.message.append",
        &json!({"threadId": "t-group", "messageId": "m-later"}),
        2_000,
        &NoFaults,
    )
    .expect("journal a later Group post");
    let mut ruled = ShareGrant {
        access: ShareAccess::Comment,
        ..listed(ShareAccess::View)
    };
    if let Some(reach) = ruled.reach.as_mut() {
        reach.group_default = ShareAccess::Comment;
    }
    assert_eq!(
        client
            .push_share_view_groups(&mut engine, "ws", "share", &ruled, &NoFaults)
            .expect("a Comment member under a View rule sends its Group posts")
            .pushed,
        1
    );
}

/// A received canvas is a path share. At Comment or Edit it sends its own
/// Comments on the files it holds, naming each new Comment's file by its path
/// here, and never a post in a channel: the canvas's Room has its own share.
/// A version share sends nothing. At View it sends nothing and sets aside the
/// Comments it has not sent, so Notices tells of each. So does a push the
/// relay refuses as read-only because the share went to View first.
#[test]
fn a_path_share_view_pushes_only_its_comments_on_files_it_holds() {
    let (_scratch, _path, mut engine) = open_store();
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let grant = |access, version_id: Option<&str>| ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(vec!["canvas-1".to_owned()]),
        version_id: version_id.map(str::to_owned),
        access,
    };
    let push = |engine: &mut EngineStore, granted: &ShareGrant| {
        client.push_share_view_groups(engine, "ws", "share", granted, &NoFaults)
    };
    assert_eq!(
        push(&mut engine, &grant(ShareAccess::Comment, None))
            .expect("a view that never commented sends nothing")
            .pushed,
        0
    );
    seed_identity(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO versioned_workspaces (workspace_id,main_version_id) \
                 VALUES ('ws','main')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT OR IGNORE INTO versions (workspace_id,version_id,kind,name,created_at_ms) \
                 SELECT workspace_id,main_version_id,'main','Main',1 FROM versioned_workspaces \
                 WHERE workspace_id='ws'",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws','object-plan',1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO path_aliases (workspace_id,version_id,path,object_id) \
                 SELECT 'ws',main_version_id,'canvas-1/Plan.md','object-plan' \
                 FROM versioned_workspaces WHERE workspace_id='ws'",
                [],
            )
            .map_err(SyncError::persist)?;
            for (thread, object) in [("t-plan", "object-plan"), ("t-gone", "object-gone")] {
                tx.execute(
                    "INSERT INTO chat_threads \
                     (workspace_id,thread_id,title,created_at_ms,updated_at_ms,linked_object_id,linked_at_ms) \
                     VALUES ('ws',?1,'',1,1,?2,1)",
                    params![thread, object],
                )
                .map_err(SyncError::persist)?;
            }
            tx.execute(
                "INSERT INTO chat_channels \
                 (workspace_id,channel_id,name,slug,kind,created_at_ms,updated_at_ms) \
                 VALUES ('ws','room','room','room','channel',1,1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_channel_wire_ids (workspace_id,wire_id,channel_id) \
                 VALUES ('ws','wire-room','room')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,channel_id) \
                 VALUES ('ws','t-room','',1,1,'room')",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("path share chat fixture");
    let ops = [
        (
            "chat.thread.create",
            json!({"threadId": "t-new", "linkedObjectId": "object-plan", "linkedPathHint": "Plan.md"}),
        ),
        (
            "chat.thread.create",
            json!({"threadId": "t-new-gone", "linkedObjectId": "object-gone"}),
        ),
        (
            "chat.thread.create",
            json!({"threadId": "t-new-room", "channelWireId": "wire-room"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-plan", "messageId": "m-plan"}),
        ),
        (
            "chat.reaction.set",
            json!({"threadId": "t-plan", "messageId": "m-plan"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-gone", "messageId": "m-gone"}),
        ),
        (
            "chat.message.append",
            json!({"threadId": "t-room", "messageId": "m-room"}),
        ),
        ("chat.channel.create", json!({"wireId": "wire-new"})),
    ];
    for (index, (kind, payload)) in ops.iter().enumerate() {
        journal_local_replication_op(
            &mut engine,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            kind,
            payload,
            1_000 + i64::try_from(index).expect("index"),
            &NoFaults,
        )
        .expect("journal a local chat op");
    }
    assert!(
        push(&mut engine, &grant(ShareAccess::Comment, Some("v1"))).is_err(),
        "a version share sends nothing"
    );
    assert_eq!(
        push(&mut engine, &grant(ShareAccess::Comment, None))
            .expect("Comment sends its Comments")
            .pushed,
        3
    );
    let pushes = client
        .transport()
        .shared_pushes
        .lock()
        .expect("shared push calls");
    assert_eq!(pushes.len(), 1);
    let sent: Vec<_> = pushes[0]
        .ops
        .iter()
        .map(|op| {
            (
                op.op_kind.as_str(),
                op.origin_seq,
                op.payload.get("threadId").cloned(),
            )
        })
        .collect();
    assert_eq!(
        sent,
        [
            ("chat.thread.create", 0, Some(json!("t-new"))),
            ("chat.message.append", 1, Some(json!("t-plan"))),
            ("chat.reaction.set", 2, Some(json!("t-plan"))),
        ]
    );
    let create = &pushes[0].ops[0].payload;
    assert_eq!(create["linkedPath"], "canvas-1/Plan.md");
    assert!(create.get("linkedObjectId").is_none() && create.get("linkedPathHint").is_none());
    drop(pushes);

    // The owner lowers the share to View just as this view comments again,
    // beside a Room post, which a path share never sends or sets aside.
    let journal_late = |engine: &mut EngineStore, posts: &[(&str, &str)], at: i64| {
        for (index, (thread, message)) in posts.iter().enumerate() {
            journal_local_replication_op(
                engine,
                "ws",
                "local",
                "epoch-1",
                "stream-1",
                "chat.message.append",
                &json!({"threadId": thread, "messageId": message}),
                at + i64::try_from(index).expect("index"),
                &NoFaults,
            )
            .expect("journal a late post");
        }
    };
    journal_late(
        &mut engine,
        &[("t-plan", "m-late"), ("t-room", "m-room-late")],
        2_000,
    );
    let lowered = push(&mut engine, &grant(ShareAccess::View, None))
        .expect("View sets the unsent comments aside");
    assert_eq!((lowered.pushed, lowered.set_aside), (0, 1));
    // The relay hears of View before this view does: it refuses the push as
    // read-only, and the comment is set aside the same way.
    journal_late(&mut engine, &[("t-plan", "m-later")], 2_100);
    client
        .transport()
        .read_only
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let refused = push(&mut engine, &grant(ShareAccess::Comment, None))
        .expect("a read-only refusal sets the unsent comment aside");
    assert_eq!((refused.pushed, refused.set_aside), (0, 1));
    client
        .transport()
        .read_only
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        client
            .transport()
            .shared_pushes
            .lock()
            .expect("shared push calls")
            .len(),
        1,
        "View sends nothing"
    );
    let reasons: Vec<String> = engine
        .read_with(|conn| {
            let mut statement = conn
                .prepare(
                    "SELECT reason_message FROM replication_pending_refusals \
                     WHERE workspace_id='ws' ORDER BY origin_seq",
                )
                .map_err(SyncError::corrupt)?;
            let rows = statement
                .query_map([], |row| row.get(0))
                .map_err(SyncError::corrupt)?
                .collect::<Result<Vec<String>, _>>()
                .map_err(SyncError::corrupt)?;
            Ok::<_, SyncError>(rows)
        })
        .expect("read the set-aside comments");
    assert_eq!(reasons, [crate::SHARE_COMMENT_LEVEL_LOWERED; 2]);
    assert_eq!(
        push(&mut engine, &grant(ShareAccess::View, None))
            .expect("a second look at View")
            .set_aside,
        0,
        "each comment is set aside once"
    );
    // Back at Comment, the set-aside comments stay set aside, and the next
    // comment takes the relay sequence after the last one sent.
    assert_eq!(
        push(&mut engine, &grant(ShareAccess::Comment, None))
            .expect("Comment again")
            .pushed,
        0
    );
    journal_local_replication_op(
        &mut engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "chat.message.append",
        &json!({"threadId": "t-plan", "messageId": "m-after"}),
        3_000,
        &NoFaults,
    )
    .expect("journal a comment at Comment again");
    assert_eq!(
        push(&mut engine, &grant(ShareAccess::Comment, None))
            .expect("Comment sends the new comment")
            .pushed,
        1
    );
    let pushes = client
        .transport()
        .shared_pushes
        .lock()
        .expect("shared push calls");
    let after: Vec<_> = pushes[1..]
        .iter()
        .flat_map(|push| push.ops.iter())
        .map(|op| (op.origin_seq, op.payload.get("messageId").cloned()))
        .collect();
    assert_eq!(after, [(3, Some(json!("m-after")))]);
}
