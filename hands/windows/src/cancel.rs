//! Thread-safe cancellation gate shared between the stdio reader thread and the worker executing
//! a hands request. Only a global stop revokes all calls queued in the current epoch.

use serde_json::Value;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Token {
    pub epoch: u64,
    pub request_id: Option<String>,
}

struct State {
    active: Option<Token>,
    cancelled_ids: HashSet<String>,
}

static EPOCH: AtomicU64 = AtomicU64::new(0);
static STATE: OnceLock<Mutex<State>> = OnceLock::new();

fn state() -> &'static Mutex<State> {
    STATE.get_or_init(|| {
        Mutex::new(State {
            active: None,
            cancelled_ids: HashSet::new(),
        })
    })
}

pub fn id_key(id: Option<&Value>) -> Option<String> {
    match id? {
        Value::String(s) => Some(format!("s:{s}")),
        Value::Number(n) => Some(format!("n:{n}")),
        _ => None,
    }
}

pub fn current_epoch() -> u64 {
    EPOCH.load(Ordering::SeqCst)
}

pub fn begin(request_id: Option<String>, arrived_epoch: Option<u64>) -> Token {
    let mut g = state().lock().unwrap_or_else(|e| e.into_inner());
    let tok = Token {
        epoch: arrived_epoch.unwrap_or_else(|| EPOCH.load(Ordering::SeqCst)),
        request_id,
    };
    g.active = Some(tok.clone());
    tok
}

pub fn end(token: &Token) {
    let mut g = state().lock().unwrap_or_else(|e| e.into_inner());
    if g.active.as_ref() == Some(token) {
        g.active = None;
    }
    if let Some(id) = &token.request_id {
        g.cancelled_ids.remove(id);
    }
}

pub fn cancel_id(request_id: String) {
    let mut g = state().lock().unwrap_or_else(|e| e.into_inner());
    if g.cancelled_ids.len() >= 256 {
        g.cancelled_ids.clear();
    }
    g.cancelled_ids.insert(request_id);
}

pub fn stop_all() -> u64 {
    EPOCH.fetch_add(1, Ordering::SeqCst) + 1
}

pub fn is_current_cancelled() -> bool {
    let g = state().lock().unwrap_or_else(|e| e.into_inner());
    let Some(tok) = &g.active else {
        return false;
    };
    if tok.epoch != EPOCH.load(Ordering::SeqCst) {
        return true;
    }
    tok.request_id
        .as_ref()
        .is_some_and(|id| g.cancelled_ids.contains(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_one_id_leaves_the_next_queued_request_live() {
        // Keep this test in a separate process: the production gate is global.
        const CHILD: &str = "LSC_CANCEL_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "cancel::tests::cancelling_one_id_leaves_the_next_queued_request_live",
                ])
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let epoch = current_epoch();
        let active = begin(Some("n:1".into()), Some(epoch));
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            tx.send(("n:2".to_string(), current_epoch())).unwrap();
            cancel_id("n:1".into());
        })
        .join()
        .unwrap();
        assert!(is_current_cancelled());
        end(&active);
        let (id, queued_epoch) = rx.recv().unwrap();
        let next = begin(Some(id), Some(queued_epoch));
        assert!(!is_current_cancelled());
        stop_all();
        assert!(is_current_cancelled());
        end(&next);
    }
}
