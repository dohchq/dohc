use super::*;
use dohc_engine_domain::work_references::{TransactionalRecordId, WorkTarget};
use dohc_engine_testkit::open_store;

fn mapping(reference: &str, target: WorkTarget) -> WorkReferenceMapping {
    WorkReferenceMapping {
        reference: reference.to_owned(),
        target,
        created_at_ms: 1_000,
    }
}

fn boundary(surface: crate::ShareSurface) -> crate::ShareBoundary {
    crate::ShareBoundary {
        share_id: "share".to_owned(),
        channel_wire_id: (surface == crate::ShareSurface::SharedChannel).then(|| "wire".to_owned()),
        surface,
        granted: Some(crate::ShareGrant {
            reach: None,
            scope: crate::ShareScope::Paths(vec!["canvas-1".to_owned()]),
            version_id: None,
            access: crate::ShareAccess::Edit,
        }),
    }
}

// The relay sends a list's link to a share only to someone whose data grant
// reads it, so a received canvas keeps it. A shared chat keeps none, and a
// record's link stays out of every share.
#[test]
fn a_received_share_keeps_list_links_and_nothing_else_from_data() {
    let (_scratch, _path, store) = open_store();
    let list = mapping(
        "list",
        WorkTarget::TransactionalCollection {
            dataset_id: "dataset".to_owned(),
            table_id: "table".to_owned(),
        },
    );
    let record = mapping(
        "record",
        WorkTarget::TransactionalRecord {
            dataset_id: "dataset".to_owned(),
            table_id: "table".to_owned(),
            record_id: TransactionalRecordId::Number(7),
        },
    );
    let both = [list.clone(), record];
    let kept = |boundary: &crate::ShareBoundary| {
        received_work_reference_mappings(&store, "ws", boundary, &both)
            .unwrap()
            .into_iter()
            .map(|mapping| mapping.reference)
            .collect::<Vec<_>>()
    };
    assert_eq!(kept(&boundary(crate::ShareSurface::ShareView)), ["list"]);
    assert!(kept(&boundary(crate::ShareSurface::SharedChannel)).is_empty());
    let unscoped = crate::ShareBoundary {
        granted: None,
        ..boundary(crate::ShareSurface::ShareView)
    };
    assert!(kept(&unscoped).is_empty());
}

// A file's comments follow the live files, so a received share of one version
// keeps no link to a comment on its files. A received share of main keeps it.
#[test]
fn a_received_share_keeps_comment_links_only_on_main() {
    let (_scratch, _path, mut store) = open_store();
    dohc_engine_domain::VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1_000, &dohc_engine_storage::NoFaults)
        .expect("main version");
    crate::tests::seed_text_head(&mut store, "object-in", "canvas-1/Plan.md", "plan");
    store
        .write_with(&dohc_engine_storage::NoFaults, |tx| {
            tx.execute(
                "INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,linked_object_id,linked_path_hint,linked_at_ms,channel_id) \
                 VALUES ('ws','thread-in','Plan',1,1,'object-in',NULL,1,NULL)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_messages \
                 (workspace_id,thread_id,message_order,message_id,author_kind,author_display_name,body,created_at_ms) \
                 VALUES ('ws','thread-in',0,'m-in','human','Granter','hello',1)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed comment");
    let comments = [
        mapping(
            "thread",
            WorkTarget::Thread {
                thread_id: "thread-in".to_owned(),
                channel_id: None,
            },
        ),
        mapping(
            "message",
            WorkTarget::Message {
                message_id: "m-in".to_owned(),
                thread_id: "thread-in".to_owned(),
                channel_id: None,
            },
        ),
    ];
    let kept = |boundary: &crate::ShareBoundary| {
        received_work_reference_mappings(&store, "ws", boundary, &comments)
            .unwrap()
            .into_iter()
            .map(|mapping| mapping.reference)
            .collect::<Vec<_>>()
    };
    let live = boundary(crate::ShareSurface::ShareView);
    assert_eq!(kept(&live), ["thread", "message"]);
    let mut pinned = live.clone();
    if let Some(grant) = pinned.granted.as_mut() {
        grant.version_id = Some("v1".to_owned());
    }
    assert!(kept(&pinned).is_empty());
}
