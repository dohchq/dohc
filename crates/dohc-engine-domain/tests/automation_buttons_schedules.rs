use dohc_engine_domain::{
    AutomationChangeKind, AutomationClaim, AutomationPress, AutomationPressed,
    AutomationScheduleClaim, AutomationScheduleClaimed, AutomationScheduleMark, AutomationSettle,
    AutomationTrigger, DomainError, MAX_AUTOMATION_SCHEDULE_RUNS, NoFaults, PressActor,
    claim_automation_schedule, claim_next_pending_automation, list_automation_schedule_marks,
    press_automation, settle_automation_claim,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-buttons-schedules";
const PAY: &str = "collection:Invoices#mark-paid";
const REPORT: &str = "collection:Invoices#weekday-report";
const INVOICE: &str = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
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
