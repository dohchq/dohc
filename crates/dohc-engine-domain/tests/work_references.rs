use dohc_engine_domain::work_references::{
    MadeWorkReference, TransactionalRecordId, WorkReferenceMapping, WorkReferenceRegistration,
    WorkReferenceResolution, WorkTarget, WorkTargetInput, WorkTargetState,
    acknowledge_work_references, defer_work_reference_registrations, learn_work_references,
    make_work_reference, pending_work_references, resolve_work_reference,
};
use dohc_engine_domain::{DomainError, NoFaults, VersionedTextStore, WriteText};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::open_main_store;

const WS: &str = "refs-workspace";
const MAIN: &str = "main";
fn write(store: &mut EngineStore, version: &str, path: &str, object: &str, text: &str, at: i64) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                metadata_origin: "test".to_owned(),
                ..super::versioning::write(
                    WS,
                    version,
                    path,
                    text,
                    &format!("write-{at}"),
                    object,
                    at,
                )
            },
            &NoFaults,
        )
        .expect("write");
}

fn file_by_path(path: &str) -> WorkTargetInput {
    WorkTargetInput::File {
        version_id: None,
        object_id: None,
        path: Some(path.to_owned()),
    }
}

fn make(store: &mut EngineStore, input: &WorkTargetInput, at: i64) -> MadeWorkReference {
    make_work_reference(store, WS, input, at, &NoFaults).expect("make reference")
}

#[test]
fn a_reference_survives_reopen_and_asking_again_returns_it() {
    let (_scratch, db, mut store) = open_main_store(WS, 1);
    write(&mut store, MAIN, "notes/plan.md", "plan", "Plan", 2);
    let first = make(&mut store, &file_by_path("notes/plan.md"), 3);
    assert!(first.created);
    assert_eq!(first.reference.len(), 43);
    let by_object = make(
        &mut store,
        &WorkTargetInput::File {
            version_id: Some(MAIN.to_owned()),
            object_id: Some("plan".to_owned()),
            path: None,
        },
        4,
    );
    assert_eq!(
        by_object,
        MadeWorkReference {
            reference: first.reference.clone(),
            created: false
        }
    );
    drop(store);

    let mut store = EngineStore::open(&db, 5).expect("reopen");
    assert_eq!(
        resolve_work_reference(&store, WS, &first.reference).expect("resolve"),
        WorkReferenceResolution::Found {
            reference: first.reference.clone(),
            target: WorkTarget::File {
                version_id: MAIN.to_owned(),
                object_id: "plan".to_owned()
            },
            state: WorkTargetState::Live,
            path: Some("notes/plan.md".to_owned()),
            title: None,
            created_at_ms: 3,
            registration: WorkReferenceRegistration::Pending,
        }
    );
    let again = make(&mut store, &file_by_path("notes/plan.md"), 6);
    assert_eq!(again.reference, first.reference);
    assert!(!again.created);
    assert_eq!(store.table_row_count("work_references").expect("count"), 1);
    assert_eq!(
        store
            .table_row_count("work_reference_outbox")
            .expect("count"),
        1
    );
}

#[test]
fn outbox_changes_keep_retries_in_order_and_leave_other_workspaces_alone() {
    let (_scratch, _, mut store) = open_main_store(WS, 1);
    let mut enqueue = |workspace, id| {
        make_work_reference(
            &mut store,
            workspace,
            &WorkTargetInput::TransactionalRecord {
                dataset_id: "a978b451-6435-4ae0-995f-34bae39f98e3".into(),
                table_id: "72a541da-153d-4207-8b86-a8bf6442ea93".into(),
                record_id: TransactionalRecordId::Number(id),
            },
            id,
            &NoFaults,
        )
        .expect("enqueue")
        .reference
    };
    let foreign = enqueue("other", 2);
    let next_foreign = enqueue("other", 3);
    let [a, b, c, d] = [4, 5, 6, 7].map(|id| enqueue(WS, id));
    let missing = "M".repeat(43);

    acknowledge_work_references(
        &mut store,
        WS,
        &[foreign.clone(), b.clone(), missing.clone(), b],
    )
    .expect("acknowledge");
    defer_work_reference_registrations(
        &mut store,
        WS,
        &[foreign.clone(), a.clone(), missing, c.clone(), a.clone()],
    )
    .expect("defer");

    let pending = |workspace| {
        pending_work_references(&store, workspace)
            .expect("pending")
            .into_iter()
            .map(|mapping| mapping.reference)
            .collect::<Vec<_>>()
    };
    assert_eq!(pending(WS), [d, c, a]);
    assert_eq!(pending("other"), [foreign, next_foreign]);
}

#[test]
fn learned_records_keep_their_id_type_and_validation() {
    let (_scratch, _, mut store) = open_main_store(WS, 1);
    for (name, record_id, valid) in [
        ("A", TransactionalRecordId::Number(7), true),
        ("B", TransactionalRecordId::Text("7".into()), true),
        ("C", TransactionalRecordId::Number(1 << 53), false),
        ("D", TransactionalRecordId::Text(String::new()), false),
    ] {
        let mapping = WorkReferenceMapping {
            reference: name.repeat(43),
            target: WorkTarget::TransactionalRecord {
                dataset_id: "a978b451-6435-4ae0-995f-34bae39f98e3".into(),
                table_id: "72a541da-153d-4207-8b86-a8bf6442ea93".into(),
                record_id,
            },
            created_at_ms: 42,
        };
        learn_work_references(&mut store, WS, std::slice::from_ref(&mapping)).expect("learn");
        let result = resolve_work_reference(&store, WS, &mapping.reference);
        if valid {
            assert_eq!(
                result.expect("resolve"),
                WorkReferenceResolution::Found {
                    reference: mapping.reference,
                    target: mapping.target,
                    state: WorkTargetState::Unchecked,
                    path: None,
                    title: None,
                    created_at_ms: 42,
                    registration: WorkReferenceRegistration::Registered,
                }
            );
        } else {
            assert!(matches!(
                result,
                Err(DomainError::InvalidInput {
                    reason: "recordId is not a transactional record id"
                })
            ));
        }
    }
}

#[test]
fn an_unknown_or_foreign_reference_resolves_as_unknown() {
    let (_scratch, _, mut store) = open_main_store(WS, 1);
    write(&mut store, MAIN, "a.md", "a", "A", 2);
    let made = make(&mut store, &file_by_path("a.md"), 3).reference;
    for unknown in [
        String::new(),
        "short".to_owned(),
        "C".repeat(43),
        format!("{made}x"),
    ] {
        assert_eq!(
            resolve_work_reference(&store, WS, &unknown).expect("resolve"),
            WorkReferenceResolution::Unknown
        );
    }
    assert_eq!(
        resolve_work_reference(&store, "other-workspace", &made).expect("resolve"),
        WorkReferenceResolution::Unknown
    );
    for refused in [
        WorkTargetInput::File {
            version_id: None,
            object_id: Some("a".to_owned()),
            path: Some("a.md".to_owned()),
        },
        WorkTargetInput::File {
            version_id: None,
            object_id: None,
            path: None,
        },
        WorkTargetInput::DocumentRecord {
            version_id: None,
            record_id: "not-a-record".to_owned(),
        },
        WorkTargetInput::Message {
            message_id: "missing".to_owned(),
        },
    ] {
        assert!(
            make_work_reference(&mut store, WS, &refused, 4, &NoFaults).is_err(),
            "{refused:?}"
        );
    }
}
