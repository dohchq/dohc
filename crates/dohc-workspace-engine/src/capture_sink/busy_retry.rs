use dohc_engine_files::CancellationToken;
use dohc_engine_runtime::{CheckpointCycle, RuntimeError};
use dohc_engine_storage::{CheckpointWait, StorageError};
use std::cell::Cell;
use std::time::{Duration, Instant};

const BUSY_RETRY_LIMIT: Duration = Duration::from_secs(5);
// A running checkpoint restarts the limit above, so this bounds the whole wait.
// Copying a 7,000-frame WAL back took up to 3.9 s on a loaded 4-core Linux VM.
const BUSY_RETRY_CEILING: Duration = Duration::from_secs(15);
const BUSY_RETRY_INTERVAL: Duration = Duration::from_millis(10);

/// Share a contention budget across the pass; a non-busy result ends the episode.
/// The episode starts at its first busy result. Time while a checkpoint is
/// still copying pages does not count against the limit, since only an idle or
/// finished cycle shows persistent contention. The ceiling bounds it either way.
#[derive(Default)]
pub(super) struct CaptureBatchRetry {
    pub(super) cancel: CancellationToken,
    checkpoint: Option<CheckpointCycle>,
    deadline: Cell<Option<Instant>>,
    ceiling: Cell<Option<Instant>>,
    exhausted: Cell<bool>,
    #[cfg(test)]
    pub(super) wait: Option<Box<dyn Fn(Duration) + Send>>,
}

impl CaptureBatchRetry {
    pub(super) fn new(cancel: CancellationToken, checkpoint: CheckpointCycle) -> Self {
        Self {
            cancel,
            checkpoint: Some(checkpoint),
            ..Self::default()
        }
    }
    /// Single-file writes share the pass's contention state with batch writes.
    pub(super) fn observe<T>(&self, result: Result<T, RuntimeError>) -> Result<T, RuntimeError> {
        if !matches!(&result, Err(error) if crate::rpc::error::store_busy(error)) {
            self.deadline.set(None);
            self.ceiling.set(None);
            self.exhausted.set(false);
        }
        result
    }

    /// Let healthy single-file work end contention even after the retry budget expires.
    pub(super) fn run_single<T>(
        &self,
        attempt: impl FnMut() -> Result<T, RuntimeError>,
    ) -> Result<T, RuntimeError> {
        self.retry(true, attempt)
    }

    pub(super) fn run<T>(
        &self,
        attempt: impl FnMut() -> Result<T, RuntimeError>,
    ) -> Result<T, RuntimeError> {
        self.retry(false, attempt)
    }

    fn retry<T>(
        &self,
        probe: bool,
        attempt: impl FnMut() -> Result<T, RuntimeError>,
    ) -> Result<T, RuntimeError> {
        let checkpoint = || {
            self.checkpoint
                .as_ref()
                .map_or(CheckpointWait::Finished, |cycle| cycle())
        };
        self.run_with(probe, attempt, Instant::now, checkpoint, |duration| {
            #[cfg(test)]
            if let Some(wait) = &self.wait {
                wait(duration);
                return;
            }
            std::thread::sleep(duration);
        })
    }

    /// `probe` makes one attempt even after the budget is spent.
    fn run_with<T>(
        &self,
        mut probe: bool,
        mut attempt: impl FnMut() -> Result<T, RuntimeError>,
        now: impl Fn() -> Instant,
        checkpoint: impl Fn() -> CheckpointWait,
        mut wait: impl FnMut(Duration),
    ) -> Result<T, RuntimeError> {
        #[cfg(feature = "harness")]
        let mut phase =
            dohc_engine_storage::capture_phase::Phase::new("capture_busy_retry", None, 0, true);
        loop {
            if self.cancel.is_cancelled() {
                #[cfg(feature = "harness")]
                phase.finish("cancelled");
                return self.observe(Err(RuntimeError::Cancelled));
            }
            // Only the ceiling is checked here. The limit is checked after the
            // store says whether a checkpoint is still running.
            let spent =
                self.exhausted.get() || self.ceiling.get().is_some_and(|ceiling| now() >= ceiling);
            if !std::mem::take(&mut probe) && spent {
                #[cfg(feature = "harness")]
                phase.finish("busy-budget-exhausted");
                return Err(RuntimeError::Storage(StorageError::FileLocked));
            }
            #[cfg(feature = "harness")]
            dohc_engine_storage::capture_phase::count("retry_attempts", 1);
            match attempt() {
                Err(error) if crate::rpc::error::store_busy(&error) => {
                    #[cfg(feature = "harness")]
                    dohc_engine_storage::capture_phase::count("FileLocked_hits", 1);
                    if self.exhausted.get() {
                        #[cfg(feature = "harness")]
                        phase.finish("busy-budget-exhausted");
                        return Err(error);
                    }
                    let busy_at = now();
                    let ceiling = self.ceiling.get().unwrap_or(busy_at + BUSY_RETRY_CEILING);
                    let mut deadline = self.deadline.get().unwrap_or(busy_at + BUSY_RETRY_LIMIT);
                    if matches!(checkpoint(), CheckpointWait::Running) {
                        deadline = now() + BUSY_RETRY_LIMIT;
                    }
                    self.ceiling.set(Some(ceiling));
                    self.deadline.set(Some(deadline));
                    let remaining = deadline.min(ceiling).saturating_duration_since(now());
                    if remaining.is_zero() {
                        self.exhausted.set(true);
                        #[cfg(feature = "harness")]
                        phase.finish("busy-budget-exhausted");
                        return Err(error);
                    }
                    #[cfg(feature = "harness")]
                    let _wait_phase =
                        dohc_engine_storage::capture_phase::Measure::new("retry_wait");
                    wait(remaining.min(BUSY_RETRY_INTERVAL));
                }
                result => {
                    #[cfg(feature = "harness")]
                    phase.finish(if result.is_ok() {
                        "success"
                    } else {
                        "non-busy-error"
                    });
                    return self.observe(result);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steady_contention_bounds_the_whole_pass_and_is_cancellable() {
        let retry = CaptureBatchRetry::default();
        let start = Instant::now();
        let clock = Cell::new(start);
        let attempts = Cell::new(0);
        let mut first_batch_attempts = 0;
        for batch in 0..5 {
            assert!(matches!(
                retry.run_with(
                    false,
                    || {
                        attempts.set(attempts.get() + 1);
                        Err::<(), _>(RuntimeError::Storage(StorageError::FileLocked))
                    },
                    || clock.get(),
                    || CheckpointWait::Finished,
                    |wait| {
                        assert_eq!(batch, 0, "later batches must not extend the pass's wait");
                        clock.set(clock.get() + wait);
                    },
                ),
                Err(RuntimeError::Storage(StorageError::FileLocked))
            ));
            assert_eq!(clock.get() - start, BUSY_RETRY_LIMIT);
            if batch == 0 {
                first_batch_attempts = attempts.get();
                assert!(first_batch_attempts > 0);
            } else {
                assert_eq!(
                    attempts.get(),
                    first_batch_attempts,
                    "exhaustion must stop actor attempts too"
                );
            }
        }
        let retry = CaptureBatchRetry::default();
        assert!(matches!(
            retry.run_with(
                false,
                || Err::<(), _>(RuntimeError::Storage(StorageError::FileLocked)),
                || start,
                || CheckpointWait::Finished,
                |_| retry.cancel.cancel(),
            ),
            Err(RuntimeError::Cancelled)
        ));
    }
}
