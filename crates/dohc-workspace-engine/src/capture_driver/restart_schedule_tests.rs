use super::*;

#[test]
fn escalation_is_bounded_and_the_terminal_probe_still_runs() {
    assert!(!is_terminal(MAX_RESTART_ATTEMPTS - 1));
    assert!(is_terminal(MAX_RESTART_ATTEMPTS));
    assert!(is_terminal(u32::MAX));
    // A terminal driver keeps probing: the interval must be finite and
    // slow, never zero (a hot loop) and never absent (a graveyard).
    assert_eq!(restart_delay(MAX_RESTART_ATTEMPTS), TERMINAL_PROBE_INTERVAL);
    assert_eq!(restart_delay(u32::MAX), TERMINAL_PROBE_INTERVAL);
    assert!(TERMINAL_PROBE_INTERVAL > DRIVE_INTERVAL);
    // The terminal probe must be distinguishable from the capped backoff,
    // or deleting the terminal branch of `restart_delay` would leave every
    // assertion above satisfied by the cap alone.
    assert_ne!(
        TERMINAL_PROBE_INTERVAL, RESTART_BACKOFF_CAP,
        "a terminal probe indistinguishable from the cap is untestable"
    );
    assert_eq!(restart_delay(MAX_RESTART_ATTEMPTS - 1), RESTART_BACKOFF_CAP);
}
