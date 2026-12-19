//! Thread-safe cancellation gate shared between the stdio reader thread and the worker executing
//! a hands request. `notifications/cancelled` (for one JSON-RPC request id) marks the request.
//! `hands/stop` advances the epoch before the next action can be queued.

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

pub fn begin(request_id: Option<String>, epoch: u64) -> Token {
    let mut g = state().lock().unwrap_or_else(|e| e.into_inner());
    let tok = Token { epoch, request_id };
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
    fn cancel_and_stop_bump_immediately() {
        let tok = begin(Some("n:77".into()), current_epoch());
        assert!(!is_current_cancelled());
        cancel_id("n:99".into());
        assert!(!is_current_cancelled());
        cancel_id("n:77".into());
        assert!(is_current_cancelled());
        end(&tok);

        let tok2 = begin(Some("n:78".into()), current_epoch());
        assert!(!is_current_cancelled());
        let queued = current_epoch();
        let e = stop_all();
        assert!(e >= 1);
        assert!(is_current_cancelled());
        end(&tok2);

        let pending = begin(Some("n:79".into()), queued);
        assert!(
            is_current_cancelled(),
            "stop must also revoke queued actions"
        );
        end(&pending);
        let fresh = begin(Some("n:80".into()), current_epoch());
        assert!(!is_current_cancelled());
        end(&fresh);
    }
}
