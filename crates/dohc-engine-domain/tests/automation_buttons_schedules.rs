use dohc_engine_domain::{
    AutomationChangeKind, AutomationClaim, AutomationClaimState, AutomationPress,
    AutomationPressed, AutomationScheduleClaim, AutomationScheduleClaimed, AutomationScheduleMark,
    AutomationSettle, AutomationTrigger, ChangeActorKind, DomainError,
    MAX_AUTOMATION_SCHEDULE_RUNS, NoFaults, PressActor, claim_automation_schedule,
    claim_next_pending_automation, list_automation_schedule_marks, press_automation,
    settle_automation_claim,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-buttons-schedules";
const PAY: &str = "collection:Invoices#mark-paid";
const REPORT: &str = "collection:Invoices#weekday-report";
const INVOICE: &str = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_INVOICE: &str = "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const ADA: &str = "user:ada";
const BO: &str = "user:bo";

fn open_store(scratch: &ScratchDir) -> EngineStore {
    let db = engine_db_path(scratch).expect("engine db path");
    dohc_engine_testkit::open_empty_store(&db, 1)
}

fn press_on(
    store: &mut EngineStore,
    automation_id: &str,
    pressed_by: &str,
    press_id: &str,
    record_id: &str,
    now_ms: i64,
) -> Result<AutomationPressed, DomainError> {
    press_automation(
        store,
        WS,
        &AutomationPress {
            press_id: press_id.to_owned(),
            automation_id: automation_id.to_owned(),
            record_id: record_id.to_owned(),
            pressed_by: pressed_by.to_owned(),
            by: PressActor::Human,
        },
        now_ms,
        &NoFaults,
    )
}

fn press_as(
    store: &mut EngineStore,
    pressed_by: &str,
    press_id: &str,
    record_id: &str,
    now_ms: i64,
) -> Result<AutomationPressed, DomainError> {
    press_on(store, PAY, pressed_by, press_id, record_id, now_ms)
}

fn press(
    store: &mut EngineStore,
    press_id: &str,
    record_id: &str,
    now_ms: i64,
) -> Result<AutomationPressed, DomainError> {
    press_as(store, ADA, press_id, record_id, now_ms)
}

fn claimed(pressed: AutomationPressed) -> AutomationClaim {
    match pressed {
        AutomationPressed::Claimed(claim) => claim,
        other => panic!("expected a new claim, got {other:?}"),
    }
}

fn joined(pressed: AutomationPressed) -> AutomationClaim {
    match pressed {
        AutomationPressed::Joined(claim) => claim,
        other => panic!("expected to join, got {other:?}"),
    }
}

fn run(store: &mut EngineStore, settle: AutomationSettle, now_ms: i64) -> AutomationClaim {
    let (claim, _) = claim_next_pending_automation(store, WS, "collection:", now_ms, &NoFaults)
        .expect("claim next")
        .expect("a pending claim");
    settle_automation_claim(store, WS, &claim.claim_id, &settle, now_ms, &NoFaults).expect("settle")
}

fn schedule(
    store: &mut EngineStore,
    hash: &str,
    run: &[i64],
    through_ms: i64,
) -> Result<AutomationScheduleClaimed, DomainError> {
    claim_automation_schedule(
        store,
        WS,
        &AutomationScheduleClaim {
            automation_id: REPORT.to_owned(),
            schedule_hash: hash.to_owned(),
            run: run.to_vec(),
            through_ms,
        },
        through_ms,
        &NoFaults,
    )
}

fn mark(hash: &str, through_ms: i64) -> AutomationScheduleMark {
    AutomationScheduleMark {
        automation_id: REPORT.to_owned(),
        schedule_hash: hash.to_owned(),
        through_ms,
    }
}

fn press_rows(store: &EngineStore) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM automation_presses", [], |row| {
                row.get(0)
            })
        })
        .expect("count presses")
}

#[test]
fn a_press_claims_once_and_joins_an_unfinished_run_of_its_button() {
    let scratch = ScratchDir::new().expect("scratch");
    let mut store = open_store(&scratch);

    let first = claimed(press(&mut store, "press-1", INVOICE, 10).expect("press"));
    assert_eq!(
        first.trigger,
        AutomationTrigger::Key {
            key: "press:press-1".to_owned()
        }
    );
    assert_eq!(first.record_id.as_deref(), Some(INVOICE));
    assert_eq!(first.collection_path, None);
    assert_eq!(first.depth, 0);
    assert_eq!(first.change.kind, AutomationChangeKind::Button);
    assert_eq!(first.change.actor_kind, Some(ChangeActorKind::Human));
    assert_eq!(first.change.on_behalf_of.as_deref(), Some(ADA));
    assert_eq!(first.state, AutomationClaimState::Pending);

    let resent = joined(press(&mut store, "press-1", INVOICE, 11).expect("resend"));
    assert_eq!(resent.claim_id, first.claim_id);
    let double = joined(press(&mut store, "press-2", INVOICE, 12).expect("double click"));
    assert_eq!(double.claim_id, first.claim_id);
    let other = claimed(press(&mut store, "press-3", OTHER_INVOICE, 13).expect("other record"));
    assert_ne!(other.claim_id, first.claim_id);

    let (running, _) = claim_next_pending_automation(&mut store, WS, "collection:", 14, &NoFaults)
        .expect("claim next")
        .expect("pending");
    assert_eq!(running.claim_id, first.claim_id);
    let during = joined(press(&mut store, "press-4", INVOICE, 15).expect("while running"));
    assert_eq!(during.claim_id, first.claim_id);
    settle_automation_claim(
        &mut store,
        WS,
        &first.claim_id,
        &AutomationSettle::Done,
        16,
        &NoFaults,
    )
    .expect("settle");
    let next = claimed(press(&mut store, "press-5", INVOICE, 17).expect("after the run"));
    assert_ne!(next.claim_id, first.claim_id);
    let remembered = joined(press(&mut store, "press-1", INVOICE, 18).expect("remembered"));
    assert_eq!(remembered.claim_id, first.claim_id);
    assert_eq!(remembered.state, AutomationClaimState::Done);

    assert!(matches!(
        press(&mut store, "press-1", OTHER_INVOICE, 19),
        Err(DomainError::InvalidInput { .. })
    ));
    let malformed = press_automation(
        &mut store,
        WS,
        &AutomationPress {
            press_id: "press-6".to_owned(),
            automation_id: "collection:triage".to_owned(),
            record_id: INVOICE.to_owned(),
            pressed_by: ADA.to_owned(),
            by: PressActor::Human,
        },
        20,
        &NoFaults,
    );
    assert!(matches!(malformed, Err(DomainError::InvalidInput { .. })));
}

#[test]
fn another_persons_press_never_joins_a_claim_that_acts_for_someone_else() {
    let scratch = ScratchDir::new().expect("scratch");
    let mut store = open_store(&scratch);
    let adas = claimed(press(&mut store, "press-ada", INVOICE, 10).expect("Ada presses"));
    let presses = press_rows(&store);

    assert_eq!(
        press_as(&mut store, BO, "press-bo", INVOICE, 11).expect("Bo presses"),
        AutomationPressed::Busy
    );
    assert_eq!(press_rows(&store), presses, "a busy press records nothing");
    assert!(
        matches!(
            press_as(&mut store, BO, "press-ada", INVOICE, 12),
            Err(DomainError::InvalidInput { .. })
        ),
        "Ada's press id is not Bo's"
    );

    run(&mut store, AutomationSettle::Done, 13);
    let bos = claimed(press_as(&mut store, BO, "press-bo", INVOICE, 14).expect("Bo again"));
    assert_ne!(bos.claim_id, adas.claim_id);
    assert_eq!(bos.change.on_behalf_of.as_deref(), Some(BO));
}

#[test]
fn a_schedule_claims_each_due_time_once_behind_a_forward_mark() {
    let scratch = ScratchDir::new().expect("scratch");
    let mut store = open_store(&scratch);

    assert!(
        matches!(
            schedule(&mut store, "weekdays-9", &[1_000], 2_000),
            Err(DomainError::InvalidInput { .. })
        ),
        "a new schedule sets its mark first"
    );
    assert_eq!(
        schedule(&mut store, "weekdays-9", &[], 1_000).expect("start"),
        AutomationScheduleClaimed {
            claims: Vec::new(),
            mark: mark("weekdays-9", 1_000),
        }
    );
    for (run, through_ms) in [
        (&[1_000][..], 2_000),
        (&[2_500][..], 2_000),
        (&[1_500][..], 900),
    ] {
        assert!(
            matches!(
                schedule(&mut store, "weekdays-9", run, through_ms),
                Err(DomainError::InvalidInput { .. })
            ),
            "{run:?} through {through_ms}"
        );
    }
    assert_eq!(
        schedule(&mut store, "weekdays-9", &[], 900).expect("resync"),
        AutomationScheduleClaimed {
            claims: Vec::new(),
            mark: mark("weekdays-9", 1_000),
        }
    );
    let over = (0..=MAX_AUTOMATION_SCHEDULE_RUNS as i64)
        .map(|index| 1_001 + index)
        .collect::<Vec<_>>();
    assert!(matches!(
        schedule(&mut store, "weekdays-9", &over, 5_000),
        Err(DomainError::InvalidInput { .. })
    ));

    let stepped = schedule(&mut store, "weekdays-9", &[1_500, 2_000], 2_000).expect("run");
    assert_eq!(stepped.mark, mark("weekdays-9", 2_000));
    let claims = stepped.claims;
    assert_eq!(claims.len(), 2);
    assert_eq!(
        claims[0].trigger,
        AutomationTrigger::Key {
            key: "schedule:1500".to_owned()
        }
    );
    assert_eq!(claims[0].record_id, None);
    assert_eq!(claims[0].collection_path, None);
    assert_eq!(claims[0].change.kind, AutomationChangeKind::Schedule);
    assert_eq!(claims[0].change.actor_kind, None);
    assert_eq!(claims[0].depth, 0);
    assert!(matches!(
        schedule(&mut store, "weekdays-9", &[2_000], 3_000),
        Err(DomainError::InvalidInput { .. })
    ));
    assert_eq!(
        list_automation_schedule_marks(&store, WS).expect("marks"),
        vec![mark("weekdays-9", 2_000)]
    );

    assert!(matches!(
        schedule(&mut store, "weekdays-10", &[3_000], 3_000),
        Err(DomainError::InvalidInput { .. })
    ));
    schedule(&mut store, "weekdays-10", &[], 1_200).expect("restart");
    schedule(&mut store, "weekdays-9", &[], 1_200).expect("change back");
    assert_eq!(
        schedule(&mut store, "weekdays-9", &[1_500], 1_600)
            .expect("repeat")
            .claims,
        Vec::new()
    );
}
