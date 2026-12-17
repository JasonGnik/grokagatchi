//! One outstanding refresh per provider, shared by the feed and HTTP callers.
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[derive(Clone, Default)]
pub(super) struct Poll(Arc<Mutex<Schedule>>);

#[derive(Default)]
struct Schedule {
    running: bool,
    next_ms: i64,
    backoff_ms: i64,
}

impl Poll {
    pub fn start(
        &self,
        now: i64,
        interval: i64,
        refresh: impl FnOnce() -> bool + Send + 'static,
    ) -> Option<std::thread::JoinHandle<()>> {
        let mut state = self.0.lock().unwrap();
        if state.running || now < state.next_ms {
            return None;
        }
        state.running = true;
        let poll = self.clone();
        let spawned = std::thread::Builder::new().spawn(move || {
            let started = Instant::now();
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(refresh));
            let elapsed = started.elapsed().as_millis() as i64;
            let mut state = poll.0.lock().unwrap();
            state.running = false;
            if matches!(outcome, Ok(true)) {
                state.backoff_ms = 0;
                state.next_ms = now.saturating_add(interval);
            } else {
                // Don't spend the retry delay inside a slow network request.
                state.backoff_ms = (state.backoff_ms * 2).clamp(15_000, 900_000);
                state.next_ms = now
                    .saturating_add(elapsed)
                    .saturating_add(interval.max(state.backoff_ms));
            }
            drop(state);
            if let Err(payload) = outcome {
                std::panic::resume_unwind(payload);
            }
        });
        if spawned.is_err() {
            state.running = false;
            state.next_ms = now.saturating_add(interval.max(15_000));
        }
        spawned.ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_back_off_and_success_resets_the_delay() {
        let poll = Poll::default();
        let run = |now, ok| poll.start(now, 1000, move || ok).unwrap().join().unwrap();
        run(0, false);
        assert!(poll.start(14_999, 1000, || true).is_none());
        run(20_000, false);
        assert!(poll.start(49_999, 1000, || true).is_none());
        run(55_000, true);
        run(56_000, false);
        run(76_000, true);
    }
}
