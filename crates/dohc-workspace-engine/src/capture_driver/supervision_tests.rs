use super::*;

/// Drive a sequence of tick observations the way `drive` does, returning
/// the delay the loop would wait before each subsequent pass. This is the
/// layer the real defects lived at: asserting on `RestartTracker` alone
/// missed both, because the loop chose its delay independently.
fn run(observations: &[TickObservation]) -> (Vec<std::time::Duration>, DriverStatus) {
    let status = DriverStatus::default();
    let mut restart = RestartTracker::default();
    let mut delays = Vec::new();
    for observation in observations {
        let _ = restart.observe(*observation, &status);
        delays.push(restart.delay());
    }
    (delays, status)
}

#[test]
fn a_watch_that_dies_every_tick_backs_off_instead_of_rescanning_hot() {
    // A watch that dies right after every start must back off. Without the
    // sleep on the drop-and-restart path, it rebuilds the layer (actor +
    // watcher + full baseline scan) every 500ms forever.
    let (delays, status) = run(&[TickObservation::WatchLost; 4]);
    assert_eq!(
        delays,
        vec![
            std::time::Duration::from_millis(500),
            std::time::Duration::from_secs(1),
            std::time::Duration::from_secs(2),
            std::time::Duration::from_secs(4),
        ],
        "each repeated watch loss must widen the gap before the rebuild"
    );
    assert!(status.degraded());
}

#[test]
fn degradation_is_not_cleared_by_a_start_that_has_not_proven_itself() {
    let status = DriverStatus::default();
    let mut restart = RestartTracker::default();
    for _ in 0..MAX_RESTART_ATTEMPTS {
        restart.observe(TickObservation::WatchLost, &status);
    }
    assert!(status.snapshot().terminal);
    // This is the condition the loop consults before clearing `degraded`
    // on a successful start.
    assert!(
        restart.failures() > 0,
        "a driver mid-streak must not advertise a clean start"
    );
    restart.observe(TickObservation::Healthy { clean: true }, &status);
    assert!(!status.snapshot().terminal);
    assert!(
        !status.degraded(),
        "a clean tick must clear degradation, or one blip latches it forever"
    );
}
