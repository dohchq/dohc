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
