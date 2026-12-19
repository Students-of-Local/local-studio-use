//! Track a request from arrival through completion. A cancel can only affect
//! work already registered by the reader, even when the client reuses an ID.
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::Duration;

#[derive(Default)]
struct State {
    epoch: u64,
    next: u64,
    active: Option<u64>,
    pending: HashMap<u64, (Option<String>, bool)>,
}

impl State {
    fn cancelled(&self) -> bool {
        self.active
            .and_then(|id| self.pending.get(&id))
            .is_some_and(|(_, stopped)| *stopped)
    }
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);
static WAKE: Condvar = Condvar::new();

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

fn id_key(id: &Value) -> Option<String> {
    match id {
        Value::String(_) | Value::Number(_) => Some(id.to_string()),
        _ => None,
    }
}

pub struct Ticket(u64);

pub fn register(id: &Value) -> Ticket {
    let mut g = state();
    g.next += 1;
    let n = g.next;
    g.pending.insert(n, (id_key(id), false));
    Ticket(n)
}

impl Ticket {
    pub fn begin(&self) {
        state().active = Some(self.0);
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let mut g = state();
        if g.active == Some(self.0) {
            g.active = None;
        }
        g.pending.remove(&self.0);
    }
}

pub fn cancel(id: Option<&Value>) {
    let mut g = state();
    if let Some(id) = id {
        let Some(key) = id_key(id) else { return };
        for (name, stopped) in g.pending.values_mut() {
            if name.as_ref() == Some(&key) {
                *stopped = true;
            }
        }
    } else if let Some(active) = g.active {
        if let Some((_, stopped)) = g.pending.get_mut(&active) {
            *stopped = true;
        }
    }
    WAKE.notify_all();
}

pub fn stop_all() -> u64 {
    let mut g = state();
    for (_, stopped) in g.pending.values_mut() {
        *stopped = true;
    }
    g.epoch += 1;
    WAKE.notify_all();
    g.epoch
}

pub fn is_current_cancelled() -> bool {
    state().cancelled()
}

pub fn pause(duration: Duration) {
    drop(WAKE.wait_timeout_while(state(), duration, |g| !g.cancelled()));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cancellation_is_scoped_to_registered_work_and_wakes_sleepers() {
        // Isolate the process-wide worker from concurrent engine tests.
        if std::env::var_os("LSC_TICKET_TEST_CHILD").is_none() {
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "cancel::tests::cancellation_is_scoped_to_registered_work_and_wakes_sleepers",
                ])
                .env("LSC_TICKET_TEST_CHILD", "1")
                .status()
                .unwrap();
            assert!(child.success());
            return;
        }
        cancel(Some(&json!(0)));
        let current = register(&json!(0));
        let queued: Vec<_> = (1..=300).map(|n| register(&json!(n))).collect();
        current.begin();
        for n in 1..=300 {
            cancel(Some(&json!(n)));
        }
        assert!(!is_current_cancelled());
        let start = std::time::Instant::now();
        let reader = std::thread::spawn(|| cancel(None));
        pause(Duration::from_secs(2));
        reader.join().unwrap();
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(is_current_cancelled());
        drop(current);
        for ticket in queued {
            ticket.begin();
            assert!(is_current_cancelled());
        }
        let reused = register(&json!(1));
        reused.begin();
        assert!(!is_current_cancelled());
        let next = register(&json!("1"));
        assert!(stop_all() > 0);
        assert!(is_current_cancelled());
        drop(reused);
        next.begin();
        assert!(is_current_cancelled());
        drop(next);
        assert!(state().pending.is_empty());
    }
}
