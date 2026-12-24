use super::*;
use crate::{RoomPushMode, SharedChannelPush, SharedPostState};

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
            .push_shared_channel(
                &mut engine,
                "ws",
                "share",
                "channel-wire",
                SharedChannelPush::Joined,
                &[],
                &NoFaults
            )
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
            .push_shared_channel(
                &mut engine,
                "ws",
                "share",
                "channel-wire",
                SharedChannelPush::Joined,
                &[],
                &NoFaults
            )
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

/// A received canvas with a Comment thread on each of its two files, and a
/// relay that numbers its share log as the real one does.
fn received_canvas_with_a_file() -> (
    ScratchDir,
    std::path::PathBuf,
    EngineStore,
    RelaySyncClient<PagedShareRelay>,
) {
    received_canvas_on(PagedShareRelay::new([], []))
}

fn received_canvas_on(
    relay: PagedShareRelay,
) -> (
    ScratchDir,
    std::path::PathBuf,
    EngineStore,
    RelaySyncClient<PagedShareRelay>,
) {
    let (scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "INSERT OR IGNORE INTO versioned_workspaces (workspace_id,main_version_id) \
                 VALUES ('ws','main'); \
                 INSERT OR IGNORE INTO versions (workspace_id,version_id,kind,name,created_at_ms) \
                 VALUES ('ws','main','main','Main',1); \
                 INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws','object-plan',1),('ws','object-spec',1); \
                 INSERT INTO path_aliases (workspace_id,version_id,path,object_id) \
                 VALUES ('ws','main','canvas-1/Plan.md','object-plan'), \
                 ('ws','main','canvas-1/Spec.md','object-spec'); \
                 INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,linked_object_id,linked_at_ms) \
                 VALUES ('ws','t-plan','',1,1,'object-plan',1),('ws','t-spec','',1,1,'object-spec',1);",
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("received canvas fixture");
    (scratch, path, engine, RelaySyncClient::new(relay))
}

fn canvas_grant(access: ShareAccess) -> ShareGrant {
    ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(vec!["canvas-1".to_owned()]),
        version_id: None,
        access,
    }
}

fn comment_on_plan(engine: &mut EngineStore, message: &str, at: i64) {
    comment_on(engine, "t-plan", message, at);
}

fn comment_on(engine: &mut EngineStore, thread: &str, message: &str, at: i64) {
    journal_local_replication_op(
        engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "chat.message.append",
        &json!({"threadId": thread, "messageId": message}),
        at,
        &NoFaults,
    )
    .expect("journal a comment");
}

/// Twelve comments of 100,000 letters: more than one request carries in time
/// over a link of 0.25 Mbit/s, which carries `SLOW_LINK_CARRIES` in 30 seconds.
fn long_comments_on_plan(engine: &mut EngineStore) -> Vec<(i64, String)> {
    (0..12)
        .map(|index| {
            let message = format!("m-long-{index}");
            journal_local_replication_op(
                engine,
                "ws",
                "local",
                "epoch-1",
                "stream-1",
                "chat.message.append",
                &json!({
                    "threadId": "t-plan", "messageId": message, "body": "a".repeat(100_000)
                }),
                2_000 + index,
                &NoFaults,
            )
            .expect("journal a long comment");
            (index, message)
        })
        .collect()
}

const SLOW_LINK_CARRIES: usize = 250_000 / 8 * 30;

/// The batch this view's push records as sent without an answer, if any.
fn unanswered_record(engine: &EngineStore) -> Option<(i64, i64, i64)> {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT unanswered_after,unanswered_through,unanswered_dense \
                 FROM shared_channel_push_state WHERE workspace_id='ws' AND share_id='share'",
                [],
                |row| {
                    Ok(match (row.get(0)?, row.get(1)?, row.get(2)?) {
                        (Some(after), Some(through), Some(dense)) => Some((after, through, dense)),
                        _ => None,
                    })
                },
            )
            .optional()
            .map(Option::flatten)
            .map_err(SyncError::corrupt)
        })
        .expect("read the push state")
}

fn push_at(
    engine: &mut EngineStore,
    client: &RelaySyncClient<PagedShareRelay>,
    grant: &ShareGrant,
) -> Result<SharedChannelPushOutcome, RelayError> {
    client.push_share_view_groups(engine, "ws", "share", grant, &NoFaults)
}

fn fail_next_push(client: &RelaySyncClient<PagedShareRelay>, error: RelayError) {
    *client.transport().fail_next_push.lock().expect("next push") = Some(error);
}

/// The messages of the comments this view set aside as unsent.
fn set_aside_messages(engine: &EngineStore) -> Vec<String> {
    engine
        .read_with(|conn| {
            let mut statement = conn
                .prepare(
                    "SELECT json_extract(r.payload_json,'$.messageId') \
                     FROM replication_pending_refusals p JOIN replication_log r \
                     ON r.workspace_id=p.workspace_id AND r.origin_id=p.origin_id \
                     AND r.origin_seq=p.origin_seq \
                     WHERE p.workspace_id='ws' ORDER BY p.origin_seq",
                )
                .map_err(SyncError::corrupt)?;
            let rows = statement
                .query_map([], |row| row.get(0))
                .map_err(SyncError::corrupt)?
                .collect::<Result<Vec<String>, _>>()
                .map_err(SyncError::corrupt)?;
            Ok::<_, SyncError>(rows)
        })
        .expect("read the set-aside comments")
}

/// The messages the relay holds from this view, in its sequence.
fn held_messages(client: &RelaySyncClient<PagedShareRelay>) -> Vec<(i64, String)> {
    client
        .transport()
        .share_log("share", "local")
        .into_iter()
        .map(|op| {
            (
                op.origin_seq,
                op.payload["messageId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            )
        })
        .collect()
}

/// The relay takes a comment but its answer is lost. Then the owner lowers
/// the share to View, and this view hears of it from its pin or from the
/// relay's read-only refusal. Returns what that push set aside.
fn comment_taken_unanswered_then_lowered(
    engine: &mut EngineStore,
    client: &RelaySyncClient<PagedShareRelay>,
    lowered_by_relay: bool,
) -> SharedChannelPushOutcome {
    let push = |engine: &mut EngineStore, access| {
        client.push_share_view_groups(engine, "ws", "share", &canvas_grant(access), &NoFaults)
    };
    comment_on_plan(engine, "m-taken", 2_000);
    client
        .transport()
        .lose_next_answer
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        push(engine, ShareAccess::Comment).map(|outcome| outcome.pushed),
        Err(RelayError::Partitioned),
        "the relay took the comment and its answer was lost"
    );
    assert_eq!(held_messages(client), [(0, "m-taken".to_owned())]);
    comment_on_plan(engine, "m-never-sent", 2_100);
    if lowered_by_relay {
        client
            .transport()
            .read_only
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    let level = if lowered_by_relay {
        ShareAccess::Comment
    } else {
        ShareAccess::View
    };
    let lowered = push(engine, level).expect("at View the push sets comments aside");
    client
        .transport()
        .read_only
        .store(false, std::sync::atomic::Ordering::SeqCst);
    lowered
}

/// A comment the relay took, whose answer was lost, reached the owner. When
/// the share then drops to View, this view never calls it unsent, whether its
/// pin or the relay's read-only refusal tells it of View. A comment it never
/// sent is still set aside, and Notices says so.
#[test]
fn a_comment_the_relay_took_unanswered_is_never_called_unsent() {
    for lowered_by_relay in [false, true] {
        let (_scratch, _path, mut engine, client) = received_canvas_with_a_file();
        let lowered = comment_taken_unanswered_then_lowered(&mut engine, &client, lowered_by_relay);
        assert_eq!(
            set_aside_messages(&engine),
            ["m-never-sent"],
            "only the comment the relay never took is set aside \
             (lowered by the relay: {lowered_by_relay})"
        );
        assert_eq!((lowered.pushed, lowered.set_aside), (0, 1));
    }
}

/// After a comment the relay took unanswered and a spell at View, the share is
/// back at Comment. The next comment reaches the owner, and the one the relay
/// took is not delivered twice.
#[test]
fn a_comment_after_one_the_relay_took_unanswered_still_reaches_the_owner() {
    for lowered_by_relay in [false, true] {
        let (_scratch, _path, mut engine, client) = received_canvas_with_a_file();
        comment_taken_unanswered_then_lowered(&mut engine, &client, lowered_by_relay);
        comment_on_plan(&mut engine, "m-after", 3_000);
        client
            .push_share_view_groups(
                &mut engine,
                "ws",
                "share",
                &canvas_grant(ShareAccess::Comment),
                &NoFaults,
            )
            .unwrap_or_else(|error| {
                panic!(
                    "back at Comment the next comment goes (lowered by the relay: \
                     {lowered_by_relay}): {error:?}"
                )
            });
        assert_eq!(
            held_messages(&client),
            [(0, "m-taken".to_owned()), (1, "m-after".to_owned())],
            "each comment reaches the owner once (lowered by the relay: {lowered_by_relay})"
        );
    }
}

/// A comment whose send got no answer may have reached the owner, so a share
/// lowered to View leaves it quiet, never called unsent. Back at Comment it
/// goes first, once, and a comment set aside at View stays unsent.
#[test]
fn a_comment_sent_without_an_answer_waits_quietly_at_view_and_goes_once_at_comment() {
    let (_scratch, _path, mut engine, client) = received_canvas_with_a_file();
    comment_on_plan(&mut engine, "m-offline", 2_000);
    fail_next_push(&client, RelayError::Partitioned);
    assert_eq!(
        push_at(&mut engine, &client, &canvas_grant(ShareAccess::Comment))
            .map(|outcome| outcome.pushed),
        Err(RelayError::Partitioned)
    );
    assert!(held_messages(&client).is_empty(), "the relay never got it");
    assert!(unanswered_record(&engine).is_some());

    comment_on_plan(&mut engine, "m-at-view", 2_100);
    let at_view =
        push_at(&mut engine, &client, &canvas_grant(ShareAccess::View)).expect("push at View");
    assert_eq!((at_view.pushed, at_view.set_aside), (0, 1));
    assert_eq!(set_aside_messages(&engine), ["m-at-view"]);

    let back = push_at(&mut engine, &client, &canvas_grant(ShareAccess::Comment))
        .expect("push back at Comment");
    assert_eq!((back.pushed, back.set_aside), (1, 0));
    assert_eq!(held_messages(&client), [(0, "m-offline".to_owned())]);
    assert_eq!(set_aside_messages(&engine), ["m-at-view"]);
    assert_eq!(unanswered_record(&engine), None);

    comment_on_plan(&mut engine, "m-after", 3_000);
    push_at(&mut engine, &client, &canvas_grant(ShareAccess::Comment)).expect("next push");
    assert_eq!(
        held_messages(&client),
        [(0, "m-offline".to_owned()), (1, "m-after".to_owned())]
    );
}

/// Any answer from the relay means it stored nothing, so a comment it answered
/// is set aside as unsent when the share drops to View. With no answer, or a
/// server error a gateway may send after the relay stored it, the comment
/// stays quiet instead.
#[test]
fn only_a_send_with_no_answer_keeps_a_comment_from_being_set_aside() {
    let cases = [
        (RelayError::Unauthorized, true),
        (RelayError::Forbidden, true),
        (RelayError::Conflict, true),
        (RelayError::ShareUnavailable, true),
        (RelayError::ShareAccessRateLimited, true),
        (RelayError::ServerBusy, true),
        (RelayError::QuotaExceeded, true),
        (RelayError::PayloadTooLarge, true),
        (RelayError::HttpStatus(429), true),
        (RelayError::UnknownServerCode("new_code".to_owned()), true),
        (RelayError::Partitioned, false),
        (RelayError::ServerInternal, false),
        (RelayError::HttpStatus(502), false),
        (RelayError::InvalidResponse, false),
    ];
    for (error, answered) in cases {
        let (_scratch, _path, mut engine, client) = received_canvas_with_a_file();
        comment_on_plan(&mut engine, "m-first", 2_000);
        fail_next_push(&client, error.clone());
        assert_eq!(
            push_at(&mut engine, &client, &canvas_grant(ShareAccess::Comment))
                .map(|outcome| outcome.pushed),
            Err(error.clone())
        );
        assert_eq!(
            unanswered_record(&engine).is_none(),
            answered,
            "{error:?} records the comment as unanswered: {}",
            !answered
        );
        push_at(&mut engine, &client, &canvas_grant(ShareAccess::View)).expect("push at View");
        let expected: &[&str] = if answered { &["m-first"] } else { &[] };
        assert_eq!(set_aside_messages(&engine), expected, "after {error:?}");
    }
}

/// A comment sent without an answer, which the relay now refuses, is set
/// aside as refused when it goes again, and the comments after it still go.
#[test]
fn a_refused_resend_of_an_unanswered_comment_sets_it_aside_and_later_ones_go() {
    let mut relay = PagedShareRelay::new([], []);
    relay.refused_threads.insert("t-spec".to_owned());
    let (_scratch, _path, mut engine, client) = received_canvas_on(relay);
    comment_on(&mut engine, "t-spec", "m-spec", 2_000);
    fail_next_push(&client, RelayError::Partitioned);
    assert!(push_at(&mut engine, &client, &canvas_grant(ShareAccess::Comment)).is_err());
    comment_on_plan(&mut engine, "m-plan", 2_100);
    let next = push_at(&mut engine, &client, &canvas_grant(ShareAccess::Comment))
        .expect("the resend and the next comment");
    assert_eq!((next.pushed, next.set_aside), (1, 1));
    assert_eq!(set_aside_messages(&engine), ["m-spec"]);
    assert_eq!(held_messages(&client), [(0, "m-plan".to_owned())]);
    assert_eq!(unanswered_record(&engine), None);
}

/// A share's push sends no more at once than a slow link carries in time, for
/// a share that records each batch and for a membership, which records none.
#[test]
fn long_comments_reach_the_owner_over_a_slow_link() {
    let workspace = ShareGrant {
        scope: crate::ShareScope::Workspace,
        ..canvas_grant(ShareAccess::Comment)
    };
    for grant in [canvas_grant(ShareAccess::Comment), workspace] {
        let mut relay = PagedShareRelay::new([], []);
        relay.largest_push = Some((SLOW_LINK_CARRIES, RelayError::Partitioned));
        let (_scratch, _path, mut engine, client) = received_canvas_on(relay);
        let comments = long_comments_on_plan(&mut engine);
        let pushed = push_at(&mut engine, &client, &grant).expect("a slow link carries them");
        assert_eq!((pushed.pushed, pushed.set_aside), (12, 0));
        assert_eq!(held_messages(&client), comments);
        assert_eq!(unanswered_record(&engine), None);
    }
}

/// A version of dohc that sent every waiting comment at once may have recorded
/// more than a slow link carries. They go again one at a time.
#[test]
fn a_recorded_batch_too_large_for_a_slow_link_goes_one_at_a_time() {
    let mut relay = PagedShareRelay::new([], []);
    relay.largest_push = Some((SLOW_LINK_CARRIES, RelayError::Partitioned));
    let (_scratch, _path, mut engine, client) = received_canvas_on(relay);
    let comments = long_comments_on_plan(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO shared_channel_push_state \
                 (workspace_id,share_id,pushed_seq,dense_seq,\
                 unanswered_after,unanswered_through,unanswered_dense) \
                 VALUES ('ws','share',12,11,0,12,-1)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("a batch sent without an answer");
    let pushed = push_at(&mut engine, &client, &canvas_grant(ShareAccess::Comment))
        .expect("a slow link carries them");
    assert_eq!((pushed.pushed, pushed.set_aside), (12, 0));
    assert_eq!(held_messages(&client), comments);
    assert_eq!(unanswered_record(&engine), None);
}

/// A whole-workspace view keeps the push it had: a send without an answer
/// records nothing, and the next push sends the same comment again under the
/// same number, which the relay skips.
#[test]
fn a_membership_push_without_an_answer_records_nothing_and_resends() {
    let (_scratch, _path, mut engine, client) = received_canvas_with_a_file();
    let workspace = ShareGrant {
        reach: None,
        scope: crate::ShareScope::Workspace,
        version_id: None,
        access: ShareAccess::Comment,
    };
    comment_on_plan(&mut engine, "m-member", 2_000);
    client
        .transport()
        .lose_next_answer
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        push_at(&mut engine, &client, &workspace).map(|outcome| outcome.pushed),
        Err(RelayError::Partitioned)
    );
    assert_eq!(unanswered_record(&engine), None);
    let again = push_at(&mut engine, &client, &workspace).expect("the next push");
    assert_eq!(
        (again.pushed, again.set_aside),
        (0, 0),
        "the relay skips its copy"
    );
    assert_eq!(held_messages(&client), [(0, "m-member".to_owned())]);
}

#[test]
fn a_shared_channel_with_nothing_to_send_pushes_nothing() {
    let (_scratch, _path, mut engine) = open_store();
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let push = |engine: &mut EngineStore| {
        client.push_shared_channel(
            engine,
            "ws",
            "share",
            "channel-wire",
            SharedChannelPush::Joined,
            &[],
            &NoFaults,
        )
    };
    let outcome = push(&mut engine).expect("a home that never synced has nothing to send");
    assert_eq!((outcome.pushed, outcome.set_aside), (0, 0));
    seed_identity(&mut engine);
    let outcome = push(&mut engine).expect("a home with no posts has nothing to send");
    assert_eq!((outcome.pushed, outcome.set_aside), (0, 0));
    let pushes = client
        .transport()
        .shared_pushes
        .lock()
        .expect("shared push calls");
    assert!(pushes.is_empty());
}

#[test]
fn a_withheld_post_is_set_aside_and_never_sent_later() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let post = |engine: &mut EngineStore, at: i64| {
        journal_local_replication_op(
            engine,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "chat.message.append",
            &json!({"threadId": "thread", "messageId": format!("m-{at}")}),
            at,
            &NoFaults,
        )
        .expect("journal a post")
    };
    post(&mut engine, 1_001);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let withheld = client
        .push_shared_channel(
            &mut engine,
            "ws",
            "share",
            "channel-wire",
            room(true),
            &names(&["m-1001"]),
            &NoFaults,
        )
        .expect("withhold the waiting post");
    assert_eq!((withheld.pushed, withheld.set_aside), (0, 1));
    assert_eq!(states(&withheld), [("m-1001", SharedPostState::Withheld)]);
    let reasons: Vec<String> = engine
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT reason_message FROM replication_pending_refusals WHERE workspace_id='ws'",
            )?;
            statement
                .query_map([], |row| row.get(0))?
                .collect::<Result<Vec<_>, _>>()
        })
        .expect("refusals");
    assert_eq!(reasons, [crate::relay::SHARE_CHAT_WITHHELD]);

    // The Room takes this view's posts again: only a post written after goes.
    post(&mut engine, 1_002);
    let pushed = client
        .push_shared_channel(
            &mut engine,
            "ws",
            "share",
            "channel-wire",
            room(false),
            &names(&["m-1001", "m-1002"]),
            &NoFaults,
        )
        .expect("push after the Room takes posts again");
    assert_eq!((pushed.pushed, pushed.set_aside), (1, 0));
    assert_eq!(
        states(&pushed),
        [
            ("m-1001", SharedPostState::Withheld),
            ("m-1002", SharedPostState::Sent)
        ]
    );
    let pushes = client
        .transport()
        .shared_pushes
        .lock()
        .expect("shared push calls");
    assert_eq!(pushes.len(), 1);
    assert_eq!(pushes[0].ops.len(), 1);
    assert_eq!(
        pushes[0].ops[0].origin_seq, 0,
        "the withheld post took no relay sequence"
    );
    assert_eq!(pushes[0].ops[0].recorded_at_ms, 1_002);
}

#[test]
fn a_room_push_names_each_message_the_relay_refused() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread", "t-refused"]);
    // A reaction names the message it's on, and isn't that message.
    for (at, (kind, thread, message)) in [
        ("chat.message.append", "thread", "m-sent"),
        ("chat.message.append", "t-refused", "m-refused"),
        ("chat.reaction.set", "t-refused", "m-reacted"),
    ]
    .into_iter()
    .enumerate()
    {
        journal_local_replication_op(
            &mut engine,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            kind,
            &json!({"threadId": thread, "messageId": message}),
            1_000 + i64::try_from(at).expect("index"),
            &NoFaults,
        )
        .expect("journal a post");
    }
    let mut relay = PagedShareRelay::new([], []);
    relay.refused_threads.insert("t-refused".to_owned());
    let client = RelaySyncClient::new(relay);
    let outcome = client
        .push_shared_channel(
            &mut engine,
            "ws",
            "share",
            "channel-wire",
            room(false),
            &names(&["m-sent", "m-refused", "m-reacted"]),
            &NoFaults,
        )
        .expect("push past the refused post");
    assert_eq!((outcome.pushed, outcome.set_aside), (1, 2));
    assert_eq!(
        states(&outcome),
        [
            ("m-sent", SharedPostState::Sent),
            ("m-refused", SharedPostState::Refused)
        ]
    );
}

fn seed_room(engine: &mut EngineStore, threads: &[&str]) {
    seed_identity(engine);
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
            for thread in threads {
                tx.execute(
                    "INSERT INTO chat_threads \
                     (workspace_id,thread_id,title,created_at_ms,updated_at_ms,channel_id) \
                     VALUES ('ws',?1,'Thread',1,1,'channel')",
                    [thread],
                )
                .map_err(SyncError::persist)?;
            }
            Ok::<_, SyncError>(())
        })
        .expect("shared channel fixture");
}

fn room_op(engine: &mut EngineStore, op_kind: &str, payload: serde_json::Value, at: i64) {
    journal_local_replication_op(
        engine, "ws", "local", "epoch-1", "stream-1", op_kind, &payload, at, &NoFaults,
    )
    .expect("journal a Room op");
}

fn room_post(engine: &mut EngineStore, thread: &str, message: &str, at: i64) {
    room_op(
        engine,
        "chat.message.append",
        json!({"threadId": thread, "messageId": message}),
        at,
    );
}

fn push_room(
    engine: &mut EngineStore,
    client: &RelaySyncClient<PagedShareRelay>,
    withhold: bool,
) -> Result<SharedChannelPushOutcome, RelayError> {
    push_room_naming(engine, client, withhold, &[])
}

fn push_room_naming(
    engine: &mut EngineStore,
    client: &RelaySyncClient<PagedShareRelay>,
    withhold: bool,
    posts: &[&str],
) -> Result<SharedChannelPushOutcome, RelayError> {
    client.push_shared_channel(
        engine,
        "ws",
        "share",
        "channel-wire",
        room(withhold),
        &names(posts),
        &NoFaults,
    )
}

/// A Room push for a post or Try again.
fn room(withhold: bool) -> SharedChannelPush {
    SharedChannelPush::Room {
        mode: RoomPushMode::Send,
        withhold,
    }
}

fn names(posts: &[&str]) -> Vec<String> {
    posts.iter().map(|post| (*post).to_owned()).collect()
}

fn states(outcome: &SharedChannelPushOutcome) -> Vec<(&str, SharedPostState)> {
    outcome
        .posts
        .iter()
        .map(|post| (post.message_id.as_str(), post.state))
        .collect()
}

/// The relay takes a Room post and its answer is lost. The Room then goes
/// read-only for this person, and a send withholds.
fn room_post_taken_unanswered_then_withheld() -> (
    ScratchDir,
    EngineStore,
    RelaySyncClient<PagedShareRelay>,
    SharedChannelPushOutcome,
) {
    let (scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-taken", 1_001);
    client
        .transport()
        .lose_next_answer
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        push_room(&mut engine, &client, false).map(|outcome| (outcome.pushed, outcome.failed)),
        Ok((0, Some(RelayError::Partitioned)))
    );
    assert_eq!(held_messages(&client), [(0, "m-taken".to_owned())]);
    let withheld = push_room_naming(&mut engine, &client, true, &["m-taken"]).expect("withhold");
    (scratch, engine, client, withheld)
}

#[test]
fn a_room_post_the_relay_took_unanswered_is_never_set_aside() {
    let (_scratch, engine, _client, withheld) = room_post_taken_unanswered_then_withheld();
    assert_eq!(
        (states(&withheld), set_aside_messages(&engine)),
        (
            vec![("m-taken", SharedPostState::Unanswered)],
            Vec::<String>::new()
        ),
        "the owner may already have m-taken"
    );
}

#[test]
fn a_room_post_after_one_the_relay_took_unanswered_still_reaches_the_owner() {
    let (_scratch, mut engine, client, _withheld) = room_post_taken_unanswered_then_withheld();
    room_post(&mut engine, "thread", "m-after", 1_002);
    push_room(&mut engine, &client, false).expect("the push back at Comment");
    room_post(&mut engine, "thread", "m-later", 1_003);
    push_room(&mut engine, &client, false).expect("the next push");
    assert_eq!(
        held_messages(&client),
        [
            (0, "m-taken".to_owned()),
            (1, "m-after".to_owned()),
            (2, "m-later".to_owned())
        ],
        "each post reaches the owner once"
    );
}

/// A Room post sent without an answer that the relay refuses when it goes
/// again is named as refused.
#[test]
fn a_refused_resend_of_an_unanswered_room_post_names_it() {
    let mut relay = PagedShareRelay::new([], []);
    relay.refused_threads.insert("t-refused".to_owned());
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread", "t-refused"]);
    let client = RelaySyncClient::new(relay);
    room_post(&mut engine, "t-refused", "m-refused", 1_001);
    fail_next_push(&client, RelayError::Partitioned);
    assert_eq!(
        push_room(&mut engine, &client, false).map(|outcome| outcome.failed),
        Ok(Some(RelayError::Partitioned))
    );
    room_post(&mut engine, "thread", "m-next", 1_002);
    let next = push_room_naming(&mut engine, &client, false, &["m-refused", "m-next"])
        .expect("the resend and the next post");
    assert_eq!((next.pushed, next.set_aside), (1, 1));
    assert_eq!(
        states(&next),
        [
            ("m-refused", SharedPostState::Refused),
            ("m-next", SharedPostState::Sent)
        ]
    );
    assert_eq!(held_messages(&client), [(0, "m-next".to_owned())]);
}

/// The first post in an empty Room starts its thread. Withheld, it never
/// reaches the owner, but the thread does once the Room takes posts again,
/// so a later post in it is not refused.
#[test]
fn a_post_after_a_withheld_first_post_still_reaches_the_owner() {
    let mut relay = PagedShareRelay::new([], []);
    relay.threads_required = true;
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(relay);
    room_op(
        &mut engine,
        "chat.thread.create",
        json!({"threadId": "thread", "channelWireId": "channel-wire", "title": ""}),
        1_000,
    );
    room_post(&mut engine, "thread", "m-withheld", 1_000);
    push_room(&mut engine, &client, true).expect("withhold the first post");
    room_post(&mut engine, "thread", "m-next", 1_001);
    let next = push_room(&mut engine, &client, false).expect("the next post");
    assert_eq!((next.pushed, next.set_aside), (2, 0));
    let held: Vec<(String, String)> = client
        .transport()
        .share_log("share", "local")
        .into_iter()
        .map(|op| {
            (
                op.op_kind,
                op.payload["messageId"]
                    .as_str()
                    .or(op.payload["threadId"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
            )
        })
        .collect();
    assert_eq!(
        held,
        [
            ("chat.thread.create".to_owned(), "thread".to_owned()),
            ("chat.message.append".to_owned(), "m-next".to_owned()),
        ]
    );
}

/// A withheld top-level post is its thread's create, the post and any
/// reaction on it. Notices tells of all of it once.
#[test]
fn a_withheld_post_makes_one_notice() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_op(
        &mut engine,
        "chat.thread.create",
        json!({"threadId": "thread", "channelWireId": "channel-wire", "title": ""}),
        1_000,
    );
    room_post(&mut engine, "thread", "m-withheld", 1_000);
    room_op(
        &mut engine,
        "chat.reaction.set",
        json!({"threadId": "thread", "messageId": "m-withheld", "emoji": "👍"}),
        1_001,
    );
    let withheld = push_room(&mut engine, &client, true).expect("withhold");
    assert_eq!(withheld.set_aside, 2);
    let notices = crate::list_refusal_notices(&engine, "ws").expect("notices");
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert_eq!(notices[0].refusal_coordinates.len(), 2);
}

fn push_room_as(
    engine: &mut EngineStore,
    client: &RelaySyncClient<PagedShareRelay>,
    mode: RoomPushMode,
    withhold: bool,
    posts: &[&str],
) -> Result<SharedChannelPushOutcome, RelayError> {
    client.push_shared_channel(
        engine,
        "ws",
        "share",
        "channel-wire",
        SharedChannelPush::Room { mode, withhold },
        &names(posts),
        &NoFaults,
    )
}

fn react(engine: &mut EngineStore, at: i64) {
    room_op(
        engine,
        "chat.reaction.set",
        json!({"threadId": "thread", "messageId": "m-owner", "emoji": "👍"}),
        at,
    );
}

/// Each op the relay holds from this view: its kind, and the message or
/// thread it names.
fn relay_ops(client: &RelaySyncClient<PagedShareRelay>) -> Vec<(String, String)> {
    client
        .transport()
        .share_log("share", "local")
        .into_iter()
        .map(|op| {
            let named = op.payload["messageId"]
                .as_str()
                .or(op.payload["threadId"].as_str())
                .unwrap_or_default()
                .to_owned();
            (op.op_kind, named)
        })
        .collect()
}

fn op(kind: &str, named: &str) -> (String, String) {
    (kind.to_owned(), named.to_owned())
}

fn push_requests(client: &RelaySyncClient<PagedShareRelay>) -> usize {
    client
        .transport()
        .shared_pushes
        .lock()
        .expect("shared push calls")
        .len()
}

/// A post whose send failed, then a reaction. The reaction's push sends
/// nothing, whatever this device remembers of the failure: the journal says
/// the post never went. The post's next send takes both.
#[test]
fn a_reaction_sends_nothing_while_an_older_post_waits_to_send() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-failed", 1_000);
    fail_next_push(&client, RelayError::Unauthorized);
    let _ = push_room(&mut engine, &client, false);
    let tried = push_requests(&client);
    react(&mut engine, 1_001);

    let held = push_room_as(
        &mut engine,
        &client,
        RoomPushMode::UnlessPostsWait,
        false,
        &["m-failed"],
    )
    .expect("a held reaction");
    assert_eq!(push_requests(&client), tried, "the reaction sent nothing");
    assert_eq!(states(&held), [("m-failed", SharedPostState::Unsent)]);

    push_room(&mut engine, &client, false).expect("Try again");
    assert_eq!(
        relay_ops(&client),
        [
            op("chat.message.append", "m-failed"),
            op("chat.reaction.set", "m-owner")
        ]
    );
}

/// A post the relay may hold, since its answer was lost, also holds a later
/// reaction back.
#[test]
fn a_reaction_sends_nothing_while_an_older_post_waits_for_its_answer() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-lost", 1_000);
    client
        .transport()
        .lose_next_answer
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = push_room(&mut engine, &client, false);
    let tried = push_requests(&client);
    react(&mut engine, 1_001);

    let held = push_room_as(
        &mut engine,
        &client,
        RoomPushMode::UnlessPostsWait,
        false,
        &["m-lost"],
    )
    .expect("a held reaction");
    assert_eq!(push_requests(&client), tried, "the reaction sent nothing");
    assert_eq!(states(&held), [("m-lost", SharedPostState::Unanswered)]);
}

/// With every earlier post sent, a reaction goes at once.
#[test]
fn a_reaction_with_no_older_post_waiting_goes() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-sent", 1_000);
    push_room(&mut engine, &client, false).expect("the post");
    react(&mut engine, 1_001);

    push_room_as(
        &mut engine,
        &client,
        RoomPushMode::UnlessPostsWait,
        false,
        &[],
    )
    .expect("the reaction");
    assert_eq!(
        relay_ops(&client),
        [
            op("chat.message.append", "m-sent"),
            op("chat.reaction.set", "m-owner")
        ]
    );
}

/// A write the Room refused sets posts aside only when the Room takes none.
/// Should the Room take posts again by the time it runs, it sends nothing.
#[test]
fn set_aside_only_never_sends_even_when_the_room_takes_posts() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-failed", 1_000);
    fail_next_push(&client, RelayError::Unauthorized);
    let _ = push_room(&mut engine, &client, false);
    let tried = push_requests(&client);

    let taking = push_room_as(
        &mut engine,
        &client,
        RoomPushMode::SetAsideOnly,
        false,
        &["m-failed"],
    )
    .expect("the Room takes posts again");
    assert_eq!(push_requests(&client), tried, "nothing was sent");
    assert_eq!(states(&taking), [("m-failed", SharedPostState::Unsent)]);
    assert_eq!(set_aside_messages(&engine), Vec::<String>::new());

    let withheld = push_room_as(
        &mut engine,
        &client,
        RoomPushMode::SetAsideOnly,
        true,
        &["m-failed"],
    )
    .expect("the Room takes no posts");
    assert_eq!(push_requests(&client), tried, "nothing was sent");
    assert_eq!(states(&withheld), [("m-failed", SharedPostState::Withheld)]);
}

/// A Room push the relay fails still says where each post stands: one it
/// refused before storing is unsent, and one whose answer was lost may be
/// with the owner.
#[test]
fn a_failed_room_push_still_says_where_each_post_stands() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-first", 1_000);
    fail_next_push(&client, RelayError::Unauthorized);
    let refused = push_room_naming(&mut engine, &client, false, &["m-first"])
        .expect("a failure still answers");
    assert_eq!(
        (refused.failed.clone(), states(&refused)),
        (
            Some(RelayError::Unauthorized),
            vec![("m-first", SharedPostState::Unsent)]
        )
    );

    room_post(&mut engine, "thread", "m-second", 1_001);
    client
        .transport()
        .lose_next_answer
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let lost = push_room_naming(&mut engine, &client, false, &["m-first", "m-second"])
        .expect("a lost answer still answers");
    assert_eq!(
        (lost.failed.clone(), states(&lost)),
        (
            Some(RelayError::Partitioned),
            vec![
                ("m-first", SharedPostState::Unanswered),
                ("m-second", SharedPostState::Unanswered)
            ]
        )
    );
}

/// A joined channel's push still fails as it did.
#[test]
fn a_joined_channel_push_the_relay_fails_still_fails() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-first", 1_000);
    client
        .transport()
        .read_only
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let joined = client.push_shared_channel(
        &mut engine,
        "ws",
        "share",
        "channel-wire",
        SharedChannelPush::Joined,
        &[],
        &NoFaults,
    );
    assert_eq!(joined, Err(RelayError::ShareReadOnly));
    assert_eq!(set_aside_messages(&engine), Vec::<String>::new());
}

/// The Room went read-only after the desktop last asked. The relay refuses
/// the push as read-only, and each post the relay never took is set aside
/// for good, as a received canvas's Comments are. The post whose answer was
/// lost may be with the owner, so it waits and goes once the Room takes posts.
#[test]
fn a_room_the_relay_calls_read_only_sets_aside_the_posts_it_never_took() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let relay = client.transport();
    room_post(&mut engine, "thread", "m-lost", 1_000);
    relay
        .lose_next_answer
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = push_room(&mut engine, &client, false);
    room_post(&mut engine, "thread", "m-older", 1_001);
    fail_next_push(&client, RelayError::Unauthorized);
    let _ = push_room(&mut engine, &client, false);

    relay
        .read_only
        .store(true, std::sync::atomic::Ordering::SeqCst);
    room_post(&mut engine, "thread", "m-new", 1_002);
    let lowered = push_room_naming(&mut engine, &client, false, &["m-lost", "m-older", "m-new"])
        .expect("the relay's read-only answer");
    assert_eq!(
        states(&lowered),
        [
            ("m-lost", SharedPostState::Unanswered),
            ("m-older", SharedPostState::Withheld),
            ("m-new", SharedPostState::Withheld)
        ]
    );
    assert_eq!(set_aside_messages(&engine), ["m-older", "m-new"]);

    relay
        .read_only
        .store(false, std::sync::atomic::Ordering::SeqCst);
    room_post(&mut engine, "thread", "m-later", 1_003);
    push_room(&mut engine, &client, false).expect("back at Comment");
    assert_eq!(
        relay_ops(&client),
        [
            op("chat.message.append", "m-lost"),
            op("chat.message.append", "m-later")
        ]
    );
}

/// A Room the relay calls closed while a post is on its way takes nothing:
/// the post is set aside for good, and the next post reaches the owner.
#[test]
fn a_room_the_relay_calls_closed_sets_aside_the_posts_it_never_took() {
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    room_post(&mut engine, "thread", "m-first", 1_000);
    fail_next_push(&client, RelayError::ShareUnavailable);

    let closed = push_room_naming(&mut engine, &client, false, &["m-first"])
        .expect("the relay's closed answer");
    assert_eq!(
        (closed.failed.clone(), states(&closed)),
        (None, vec![("m-first", SharedPostState::Withheld)])
    );
    assert_eq!(set_aside_messages(&engine), ["m-first"]);

    room_post(&mut engine, "thread", "m-next", 1_001);
    push_room(&mut engine, &client, false).expect("the Room takes posts again");
    assert_eq!(relay_ops(&client), [op("chat.message.append", "m-next")]);
}

/// A comment's thread set aside at View is set aside with it: a later push at
/// Comment sends no empty thread.
#[test]
fn a_comment_set_aside_at_view_sends_no_empty_thread_later() {
    let (_scratch, _path, mut engine, client) = received_canvas_with_a_file();
    let push = |engine: &mut EngineStore, access| {
        client.push_share_view_groups(engine, "ws", "share", &canvas_grant(access), &NoFaults)
    };
    journal_local_replication_op(
        &mut engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "chat.thread.create",
        &json!({"threadId": "t-new", "title": "", "linkedObjectId": "object-plan"}),
        2_000,
        &NoFaults,
    )
    .expect("journal a file thread");
    push(&mut engine, ShareAccess::View).expect("at View");
    push(&mut engine, ShareAccess::Comment).expect("back at Comment");
    assert_eq!(relay_ops(&client), Vec::<(String, String)>::new());
}

/// A Room thread whose first post was set aside goes with the next post, once,
/// however many withholds came between.
#[test]
fn a_thread_started_after_a_withheld_post_is_journaled_once() {
    let mut relay = PagedShareRelay::new([], []);
    relay.threads_required = true;
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread", "later"]);
    let client = RelaySyncClient::new(relay);
    room_post(&mut engine, "thread", "m-withheld", 1_000);
    room_op(
        &mut engine,
        "chat.thread.create",
        json!({"threadId": "later", "channelWireId": "channel-wire", "title": ""}),
        1_001,
    );
    push_room(&mut engine, &client, true).expect("withhold");
    let creates: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_log WHERE workspace_id='ws' \
                 AND op_kind='chat.thread.create' AND imported=0",
                [],
                |row| row.get(0),
            )
        })
        .expect("own thread creates");
    assert_eq!(creates, 1, "the create still waits to send, so no copy");

    room_post(&mut engine, "later", "m-next", 1_002);
    push_room(&mut engine, &client, false).expect("the next post");
    assert_eq!(
        relay_ops(&client),
        [
            op("chat.thread.create", "later"),
            op("chat.message.append", "m-next")
        ]
    );
}

#[test]
fn three_withholds_leave_one_thread_create_to_send() {
    let mut relay = PagedShareRelay::new([], []);
    relay.threads_required = true;
    let (_scratch, _path, mut engine) = open_store();
    seed_room(&mut engine, &["thread"]);
    let client = RelaySyncClient::new(relay);
    room_op(
        &mut engine,
        "chat.thread.create",
        json!({"threadId": "thread", "channelWireId": "channel-wire", "title": ""}),
        1_000,
    );
    room_post(&mut engine, "thread", "m-withheld", 1_000);
    for _ in 0..3 {
        push_room(&mut engine, &client, true).expect("withhold");
    }
    let creates: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_log WHERE workspace_id='ws' \
                 AND op_kind='chat.thread.create' AND imported=0",
                [],
                |row| row.get(0),
            )
        })
        .expect("own thread creates");
    assert_eq!(creates, 2, "the thread's create, and one copy to send");

    room_post(&mut engine, "thread", "m-next", 1_001);
    push_room(&mut engine, &client, false).expect("the next post");
    assert_eq!(
        relay_ops(&client),
        [
            op("chat.thread.create", "thread"),
            op("chat.message.append", "m-next")
        ]
    );
}
