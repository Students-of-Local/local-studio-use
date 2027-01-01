//! The 17 protocol verbs plus `close`, their schemas for tools/list, and the argument checks that run before anything
//! touches the desktop (docs/hands-protocol.md, "Argument checks").

use crate::envelope::{bad, Code, HResult, HandsError};
use serde_json::{json, Map, Value};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Str,
    Int,
    Bool,
    Strings,
    Objects,
}

pub struct Param {
    pub name: &'static str,
    pub kind: Kind,
    pub help: &'static str,
    pub required: bool,
}

pub struct Tool {
    pub name: &'static str,
    pub summary: &'static str,
    pub params: Vec<Param>,
    pub read_only: bool,
}

const fn p(name: &'static str, kind: Kind, help: &'static str) -> Param {
    Param {
        name,
        kind,
        help,
        required: false,
    }
}

const fn req(name: &'static str, kind: Kind, help: &'static str) -> Param {
    Param {
        name,
        kind,
        help,
        required: true,
    }
}

const REF_HELP: &str =
    "A ref like @s8f3k2p9:e5, or a row number from your latest snapshot, like 5.";
const WAIT_HELP: &str = "Seconds to wait, 0 to 120 (default 10), while the person is using the app; the action goes ahead once the app is free. 0 answers in_use at once.";

/// Verbs a `run_steps` step may name.
pub const STEP_TOOLS: [&str; 11] = [
    "click",
    "type",
    "set_value",
    "press",
    "click_at",
    "drag",
    "scroll",
    "select",
    "toggle",
    "menu",
    "wait_for",
];

/// Verbs that manage windows. A connector is refused them whether or not they are listed.
pub const MANAGING: [&str; 6] = ["arrange", "move", "close", "switch", "focus", "frame"];

pub fn all() -> Vec<Tool> {
    use Kind::*;
    let mut tools = vec![
        Tool {
            name: "windows",
            read_only: true,
            params: vec![],
            summary: "List the windows an agent may use now, with their ids (HWND): windows of apps an agent opened (open), and with Full Access every visible non-cloaked top-level window. A window of the app the person is using carries in_use: true; reads work immediately, and actions wait.",
        },
        Tool {
            name: "snapshot",
            read_only: true,
            summary: "Read one window through Windows UI Automation (cached single-pass subtree walk), one row per element: [N] role \"name\" =value (states), indented under its parent. Act on row N with ref \"N\" or the full ref in the header. After acting, pass since: \"latest\" to see only what changed. Example: {\"window\":4211,\"query\":\"Save\"}",
            params: vec![
                p("app", Str, "App name (as windows lists it). With several windows, the newest is read; pass window to choose."),
                p("window", Int, "Window id (HWND) from windows, open or a previous snapshot."),
                p("query", Str, "Only rows whose role, name or value has this text (any case; several with |), with their parents."),
                p("since", Str, "latest: only rows added (+), changed (~) or removed (-) since your last read of this window."),
                p("max_elements", Int, "At most this many rows (default 400); a last line says how to get the rest."),
                p("format", Str, "rows (default) or json (the tree)."),
                p("interactive", Bool, "Only elements you can act on."),
                p("compact", Bool, "Leave out rows that only name a group."),
                p("root", Str, "Ref from a previous snapshot; read only that element's subtree."),
                p("depth", Int, "How deep to read (default 30)."),
                p("screenshot", Bool, "Also return a PrintWindow capture of the window (longest side 1280), with how pixels map to window points."),
                p("zoom", Str, "With screenshot: only this region, x,y,width,height in window points, like \"0,0,400,300\"."),
                p("annotate", Bool, "With screenshot: overlay numbered Local Studio cobalt Set-of-Marks badges on interactive elements in the MCP image and return matching marks[]."),
            ],
        },
        Tool {
            name: "find",
            read_only: true,
            summary: "Search one window's UI Automation tree and return matching elements with refs. To click an element by label, click with window and text does both.",
            params: vec![
                p("app", Str, "App name."),
                p("window", Int, "Window id."),
                p("role", Str, "Role, like button, textfield or checkbox."),
                p("name", Str, "Part of the accessible name."),
                p("text", Str, "Part of any text the element shows (name or value)."),
                p("value", Str, "Part of its value."),
                p("limit", Int, "At most this many matches (default 20)."),
            ],
        },
        Tool {
            name: "get",
            read_only: true,
            summary: "Read one property of an element from the live window: value, text, title, role, bounds or states.",
            params: vec![
                req("ref", Str, REF_HELP),
                p("property", Str, "value (default), text, title, role, bounds or states."),
                p("copy", Bool, "Also hold the text on this session's agent clipboard, for type with paste: true. Never touches the Windows clipboard."),
            ],
        },
        Tool {
            name: "shot",
            read_only: false,
            summary: "Capture one window in the background via PrintWindow (PW_RENDERFULLCONTENT) without raising it, saved as PNG in Local Studio's shots folder. Over MCP the picture comes back fitted to 1280 pixels, labeled untrusted, with pixel-to-point mapping. Example: {\"window\":4211,\"zoom\":\"0,0,400,300\"}",
            params: vec![
                req("window", Int, "Window id."),
                p("out", Str, "A file name (no folder) for the PNG."),
                p("zoom", Str, "Only this region of the window, x,y,width,height in window points, like \"0,0,400,300\". Crops the MCP image; the saved file stays whole."),
                p("cursor", Bool, "Draw the pointer. Not offered on Windows: the capture is the window surface itself."),
                p("annotate", Bool, "Overlay numbered Local Studio cobalt Set-of-Marks badges on interactive elements in the MCP image and return matching marks[]."),
            ],
        },
        Tool {
            name: "click",
            read_only: false,
            summary: "Click an element by ref or label in the background using UI Automation patterns (Invoke, Toggle, SelectionItem, ExpandCollapse) or background PostMessageW without moving the cursor or stealing focus. Example: {\"ref\":\"12\"} or {\"window\":4211,\"text\":\"Save\"}",
            params: vec![
                p("ref", Str, "A ref like @s8f3k2p9:e5, or a row number from your latest snapshot. Or pass window and text instead."),
                p("window", Int, "With text: the window id."),
                p("text", Str, "With window: the label of the element to click."),
                p("role", Str, "With text: only elements of this role, when the text matches more than one."),
                p("button", Str, "left (default) or right."),
                p("item", Str, "With button right: optional context menu item."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "type",
            read_only: false,
            summary: "Type text into an element by ref or by label in a window (no snapshot needed) in the background via UI Automation ValuePattern or WM_CHAR PostMessageW, never moving the cursor or stealing focus. Prints the value read back.",
            params: vec![
                p("ref", Str, "A ref like @s8f3k2p9:e5, or a row number from your latest snapshot. Or pass window and label instead."),
                p("window", Int, "With label: the window id."),
                p("label", Str, "With window: the label of the element to type into."),
                p("role", Str, "With label: narrow to a role when the label matches more than one."),
                p("text", Str, "The text."),
                p("paste", Bool, "Type what this session copied (get with copy: true) instead of text."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "set_value",
            read_only: false,
            summary: "Replace an element's whole value (text field, slider, spin button) by ref or by label in a window via UI Automation ValuePattern or RangeValuePattern. Prints the value read back.",
            params: vec![
                p("ref", Str, "A ref like @s8f3k2p9:e5, or a row number from your latest snapshot. Or pass window and label instead."),
                p("window", Int, "With label: the window id."),
                p("label", Str, "With window: the label of the element to update."),
                p("role", Str, "With label: narrow to a role when the label matches more than one."),
                req("value", Str, "The new value."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "press",
            read_only: false,
            summary: "Send key actions to an element by ref in the background: prefers UIA patterns (Invoke, Value edit) and falls back to targeted PostMessageW WM_KEYDOWN/WM_CHAR/WM_KEYUP without SetForegroundWindow.",
            params: vec![
                req("ref", Str, REF_HELP),
                req("key", Str, "Key names like Return or BackSpace, or characters like shift+a. Separate up to 64 keys with spaces. Ctrl, Alt and Win chords are unsupported."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "click_at",
            read_only: false,
            summary: "Click a window-local point in the background: invokes the UIA element under the point when available, or posts WM_LBUTTONDOWN/WM_LBUTTONUP (or right button) directly to the HWND without moving the user's cursor or raising the window.",
            params: vec![
                req("window", Int, "Window id."),
                req("x", Int, "Points from the window's left edge."),
                req("y", Int, "Points from the window's top edge."),
                p("count", Int, "1 to 3 (2 for double click)."),
                p("button", Str, "left (default) or right."),
                p("item", Str, "With button right: optional context menu item."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "drag",
            read_only: false,
            summary: "Drag from one window-local point to another using background PostMessageW (WM_LBUTTONDOWN, interpolated WM_MOUSEMOVE, WM_LBUTTONUP) without moving the user's pointer or raising the window.",
            params: vec![
                req("window", Int, "Window id."),
                req("x", Int, "Start x."),
                req("y", Int, "Start y."),
                req("x2", Int, "End x."),
                req("y2", Int, "End y."),
                p("steps", Int, "Intermediate moves (default 8)."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "scroll",
            read_only: false,
            summary: "Scroll the view containing an element by ref or by label in a window (no snapshot needed) in the background using UI Automation ScrollPattern or background WM_MOUSEWHEEL/WM_MOUSEHWHEEL.",
            params: vec![
                p("ref", Str, "A ref like @s8f3k2p9:e5, or a row number from your latest snapshot. Or pass window and label instead."),
                p("window", Int, "With label: the window id."),
                p("label", Str, "With window: the label of the scrollable element."),
                p("role", Str, "With label: narrow to a role when the label matches more than one."),
                req("direction", Str, "up, down, left or right."),
                p("amount", Int, "Notches (default 3)."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "select",
            read_only: false,
            summary: "Choose an option in a list, combo box or menu by ref or by label in a window (no snapshot needed) via UI Automation SelectionItemPattern.",
            params: vec![
                p("ref", Str, "A ref like @s8f3k2p9:e5, or a row number from your latest snapshot. Or pass window and label instead."),
                p("window", Int, "With label: the window id."),
                p("label", Str, "With window: the label of the list, combo box or menu."),
                p("role", Str, "With label: narrow to a role when the label matches more than one."),
                req("option", Str, "The text of the option to choose."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "toggle",
            read_only: false,
            summary: "Flip a checkbox, switch, toggle button or expander by ref or by label in a window (no snapshot needed) via UI Automation TogglePattern or ExpandCollapsePattern. Prints the state read back.",
            params: vec![
                p("ref", Str, "A ref like @s8f3k2p9:e5, or a row number from your latest snapshot. Or pass window and label instead."),
                p("window", Int, "With label: the window id."),
                p("label", Str, "With window: the label of the checkbox, switch or expander."),
                p("role", Str, "With label: narrow to a role when the label matches more than one."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "wait_for",
            read_only: true,
            summary: "Wait in the background until an element matching text, query or role appears (or disappears with gone: true) in a window. Interruptible via notifications/cancelled or hands/stop.",
            params: vec![
                req("window", Int, "Window id."),
                p("text", Str, "Element label or value to wait for."),
                p("query", Str, "Snapshot query (any case, several with |) to wait for."),
                p("role", Str, "Optional role filter."),
                p("gone", Bool, "Wait until no matching element remains (default false)."),
                p("timeout_ms", Int, "Milliseconds to wait, 50 to 30000 (default 5000)."),
            ],
        },
        Tool {
            name: "menu",
            read_only: false,
            summary: "Run a menu-bar command of the window by its titles through UI Automation. Example: {\"window\":4211,\"path\":\"File > New\"}",
            params: vec![
                req("window", Int, "Window id."),
                req("path", Str, "Menu titles from the menu bar down, separated by >."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "run_steps",
            read_only: false,
            summary: "Several actions in one call, then one read of what changed in the last window. Every step is checked before any runs, and the run stops at the first step that fails, isn't verified or raises a dialog. Steps: click, type, set_value, press, click_at, drag, scroll, select, toggle, menu, wait_for (at most 32).",
            params: vec![
                req("steps", Objects, "The actions in order, each {tool, args} with the tool's own arguments."),
                p("wait", Int, WAIT_HELP),
            ],
        },
        Tool {
            name: "open",
            read_only: false,
            summary: "Start an app for agent work without stealing the user's focus (launches minimized/inactive and restores the previous foreground window if focus shifts). Default access opens built-in utilities plus apps listed in hands.json; personal data apps answer needs_sandbox.",
            params: vec![
                req("app", Str, "App name on PATH, built-in utility name, or allowlisted executable path."),
                p("targets", Strings, "Files in the agent handoff folder to open in it."),
                p("new_window", Bool, "true (default): fresh process. false: reuse a window this session opened in the app."),
                p("wait", Int, "Seconds to wait for the window (default 7; capped at 7)."),
            ],
        },
        Tool {
            name: "close",
            read_only: false,
            summary: "Close a window this session opened with open via background WM_CLOSE. Refuses windows the user is actively using or did not open in this session.",
            params: vec![
                req("window", Int, "Window id that your open returned."),
            ],
        },
    ];
    for t in tools.iter_mut() {
        if !t.read_only
            && t.name != "shot"
            && t.name != "close"
            && !t.params.iter().any(|x| x.name == "wait")
        {
            t.params.push(p("wait", Int, WAIT_HELP));
        }
    }
    tools
}

pub fn schema(t: &Tool) -> Value {
    let mut props = Map::new();
    for x in &t.params {
        let v = match x.kind {
            Kind::Str => json!({"type": "string", "description": x.help}),
            Kind::Int => json!({"type": "integer", "description": x.help}),
            Kind::Bool => json!({"type": "boolean", "description": x.help}),
            Kind::Strings => {
                json!({"type": "array", "items": {"type": "string"}, "description": x.help})
            }
            Kind::Objects => {
                json!({"type": "array", "items": {"type": "object"}, "description": x.help})
            }
        };
        props.insert(x.name.to_string(), v);
    }
    let required: Vec<&str> = t
        .params
        .iter()
        .filter(|x| x.required)
        .map(|x| x.name)
        .collect();
    let mut s = json!({"type": "object", "properties": props, "additionalProperties": false});
    if !required.is_empty() {
        s["required"] = json!(required);
    }
    s
}

pub fn list() -> Value {
    let tools: Vec<Value> = all()
        .iter()
        .map(|t| {
            json!({
                "name": t.name,
                "description": t.summary,
                "inputSchema": schema(t),
                "annotations": {"readOnlyHint": t.read_only, "openWorldHint": false}
            })
        })
        .collect();
    json!({ "tools": tools })
}

pub fn is_acting(name: &str) -> bool {
    all()
        .iter()
        .any(|t| t.name == name && !t.read_only && t.name != "shot")
}

/// `computer_click-at` -> `click_at`.
pub fn normalize(raw: &str) -> String {
    raw.strip_prefix("computer_")
        .unwrap_or(raw)
        .replace('-', "_")
}

/// The arguments with strings normalized, or `bad_arguments`. Runs before anything touches the desktop.
pub fn check(name: &str, input: &Map<String, Value>) -> HResult<Map<String, Value>> {
    let tools = all();
    let Some(t) = tools.iter().find(|t| t.name == name) else {
        return Err(bad(format!("unknown tool {name}")).suggest(format!(
            "usage: tools are {}",
            tools.iter().map(|t| t.name).collect::<Vec<_>>().join(", ")
        )));
    };
    let mut out = Map::new();
    for (k, v) in input {
        let Some(param) = t.params.iter().find(|x| x.name == k) else {
            return Err(bad(format!("unknown argument {k}")).suggest(format!(
                "usage: {} takes {}",
                t.name,
                t.params
                    .iter()
                    .map(|x| x.name)
                    .collect::<Vec<_>>()
                    .join(", ")
            )));
        };
        let v = match param.kind {
            Kind::Int => {
                if !(v.is_i64() || v.is_u64()) {
                    return Err(bad(format!("{k} takes a number")));
                }
                v.clone()
            }
            Kind::Bool => {
                if !v.is_boolean() {
                    return Err(bad(format!("{k} takes true or false")));
                }
                v.clone()
            }
            Kind::Str => match v {
                Value::String(_) => v.clone(),
                Value::Number(_) | Value::Bool(_) => Value::String(v.to_string()),
                _ => return Err(bad(format!("{k} takes text"))),
            },
            Kind::Strings => {
                if !v
                    .as_array()
                    .is_some_and(|a| a.iter().all(|x| x.is_string()))
                {
                    return Err(bad(format!("{k} takes a list of strings")));
                }
                v.clone()
            }
            Kind::Objects => {
                if !v
                    .as_array()
                    .is_some_and(|a| a.iter().all(|x| x.is_object()))
                {
                    return Err(bad(format!("{k} takes a list of objects")));
                }
                v.clone()
            }
        };
        out.insert(k.clone(), v);
    }
    for x in &t.params {
        if x.required && !out.contains_key(x.name) {
            return Err(bad(format!("{} is missing", x.name)));
        }
    }
    let has = |k: &str| out.contains_key(k);
    let s = |k: &str| out.get(k).and_then(|v| v.as_str()).map(str::to_string);
    if name == "type" && has("text") == (out.get("paste").and_then(Value::as_bool) == Some(true)) {
        return Err(bad("pass text or paste: true, not both").suggest(
            "usage: {\"ref\":\"7\",\"text\":\"hello\"} or {\"ref\":\"7\",\"paste\":true}",
        ));
    }
    if name == "click" {
        if has("ref") && (has("text") || has("role") || has("window")) {
            return Err(bad("pass ref, or window and text, not both")
                .suggest("usage: {\"ref\":\"12\"} or {\"window\":4211,\"text\":\"Save\"}"));
        }
        if !(has("ref") || (has("text") && has("window"))) {
            return Err(bad("ref is missing (or pass window and text)")
                .suggest("usage: {\"ref\":\"12\"} or {\"window\":4211,\"text\":\"Save\"}"));
        }
    }
    if matches!(name, "type" | "set_value" | "scroll" | "select" | "toggle") {
        if has("ref") && (has("label") || has("role") || has("window")) {
            return Err(bad("pass ref, or window and label, not both")
                .suggest("usage: {\"ref\":\"7\"} or {\"window\":4211,\"label\":\"Save\"}"));
        }
        if !(has("ref") || (has("label") && has("window"))) {
            return Err(bad("ref is missing (or pass window and label)")
                .suggest("usage: {\"ref\":\"7\"} or {\"window\":4211,\"label\":\"Save\"}"));
        }
    }
    if name == "wait_for" {
        if !has("text") && !has("query") && !has("role") {
            return Err(bad("pass text, query or role to wait for")
                .suggest("usage: {\"window\":4211,\"text\":\"Export\",\"timeout_ms\":5000}"));
        }
        if let Some(ms) = out.get("timeout_ms").and_then(Value::as_i64) {
            if !(50..=30_000).contains(&ms) {
                return Err(bad(format!(
                    "timeout_ms is milliseconds from 50 to 30000, not {ms}"
                )));
            }
        }
    }
    if name == "snapshot" && !has("app") && !has("window") && !has("root") {
        return Err(bad("say which window or root: app, window or root")
            .suggest("usage: {\"window\":4211} or {\"root\":\"@s1:e5\"}; windows lists the ids"));
    }
    if name == "snapshot" && has("root") && has("since") {
        return Err(bad("snapshot cannot combine root and since"));
    }
    if name == "find" && !has("app") && !has("window") {
        return Err(bad("say which window: app or window")
            .suggest("usage: {\"window\":4211}; windows lists the ids"));
    }
    if name == "snapshot" {
        if let Some(f) = s("format") {
            if f != "rows" && f != "json" {
                return Err(bad(format!("format is rows or json, not {f}")));
            }
        }
        if let Some(v) = s("since") {
            if v != "latest" {
                return Err(bad(format!("since takes \"latest\", not {v}")));
            }
        }
        if let Some(n) = out.get("max_elements").and_then(Value::as_i64) {
            if n < 1 {
                return Err(bad(format!("max_elements is 1 or more, not {n}")));
            }
        }
    }
    if let Some(w) = out.get("wait") {
        let n = w.as_i64().unwrap_or(-1);
        if !(0..=120).contains(&n) {
            return Err(bad(format!("wait is seconds from 0 to 120, not {w}")));
        }
    }
    if let Some(d) = s("direction") {
        if !["up", "down", "left", "right"].contains(&d.as_str()) {
            return Err(bad(format!(
                "direction is up, down, left or right, not {d}"
            )));
        }
    }
    if let Some(b) = s("button") {
        if b != "left" && b != "right" {
            return Err(bad(format!("button is left or right, not {b}")));
        }
    }
    if let Some(pr) = s("property") {
        if !["value", "text", "title", "role", "bounds", "states"].contains(&pr.as_str()) {
            return Err(bad(format!(
                "property is value, text, title, role, bounds or states, not {pr}"
            )));
        }
    }
    if let Some(c) = out.get("count").and_then(Value::as_i64) {
        if !(1..=3).contains(&c) {
            return Err(bad(format!("count is 1 to 3, not {c}")));
        }
    }
    if let Some(o) = s("out") {
        if !is_safe_out_filename(&o) {
            return Err(bad(format!(
                "out is a plain file name with no folder or drive prefix, not {o}"
            )));
        }
    }
    if let Some(z) = s("zoom") {
        parse_zoom(&z)?;
    }
    if name == "press" {
        let keys = s("key").unwrap_or_default();
        crate::guard::supported_keys(&keys)?;
    }
    if name == "run_steps" {
        let steps = out["steps"].as_array().cloned().unwrap_or_default();
        if steps.is_empty() {
            return Err(bad("steps is missing: pass a list of {tool, args}"));
        }
        if steps.len() > 32 {
            return Err(bad(format!("at most 32 steps, not {}", steps.len())));
        }
        for (i, step) in steps.iter().enumerate() {
            let Some(raw) = step.get("tool").and_then(Value::as_str) else {
                return Err(bad(format!("step {} has no tool", i + 1)));
            };
            let verb = normalize(raw);
            if !STEP_TOOLS.contains(&verb.as_str()) {
                return Err(bad(format!(
                    "step {}: {raw} can't be a step; steps are {}",
                    i + 1,
                    STEP_TOOLS.join(", ")
                )));
            }
            let args = match step.get("args") {
                None | Some(Value::Null) => Map::new(),
                Some(Value::Object(m)) => m.clone(),
                Some(_) => return Err(bad(format!("step {} ({verb}): args is an object", i + 1))),
            };
            if let Err(e) = check(&verb, &args) {
                return Err(bad(format!("step {} ({verb}): {}", i + 1, e.message)));
            }
        }
    }
    Ok(out)
}

/// `x,y,width,height` in window points.
pub fn parse_zoom(z: &str) -> HResult<(i32, i32, i32, i32)> {
    let parts = z
        .split(',')
        .map(|x| x.trim().parse::<i32>())
        .collect::<Result<Vec<_>, _>>()
        .unwrap_or_default();
    if parts.len() != 4 || parts[2] <= 0 || parts[3] <= 0 || parts[0] < 0 || parts[1] < 0 {
        return Err(bad(format!(
            "zoom is x,y,width,height in window points, like \"0,0,400,300\", not {z}"
        )));
    }
    Ok((parts[0], parts[1], parts[2], parts[3]))
}

/// Reject clipped crops so the advertised region and annotation mapping agree.
pub fn zoom_in_window(z: &str, width: u32, height: u32) -> HResult<(i32, i32, i32, i32)> {
    let (x, y, w, h) = parse_zoom(z)?;
    if x as u32 + w as u32 > width || y as u32 + h as u32 > height {
        return Err(bad(format!(
            "zoom {z} is outside the window ({width}x{height} points)"
        )));
    }
    Ok((x, y, w, h))
}

/// What an agent gets for `lend` or `return`: the person's verbs, never an agent's.
pub fn asked_for_lend(input: &Map<String, Value>) -> HandsError {
    let app = input
        .get("app")
        .and_then(Value::as_str)
        .unwrap_or("the app");
    HandsError::new(
        Code::NeedsLend,
        format!("agents can't lend apps; {app} is not open to agent work"),
    )
    .suggest(format!(
        "Ask the person to lend it, or start an allowed app with open {{\"app\":\"{app}\"}}."
    ))
}

pub fn supports_wait(name: &str) -> bool {
    let verb = normalize(name);
    all()
        .iter()
        .find(|t| t.name == verb)
        .is_some_and(|t| t.params.iter().any(|p| p.name == "wait"))
}

fn is_safe_out_filename(o: &str) -> bool {
    if o.is_empty()
        || o.starts_with('.')
        || o.contains('/')
        || o.contains('\\')
        || o.contains(':')
        || o.chars()
            .any(|c| c.is_control() || matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    let mut comps = std::path::Path::new(o).components();
    if !matches!(comps.next(), Some(std::path::Component::Normal(_))) || comps.next().is_some() {
        return false;
    }
    let stem = o
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_all_17_core_verbs_plus_close_and_never_lists_reserved() {
        let listed = list();
        let names: Vec<&str> = listed["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        for required in [
            "windows",
            "snapshot",
            "find",
            "get",
            "shot",
            "click",
            "type",
            "set_value",
            "press",
            "click_at",
            "drag",
            "scroll",
            "select",
            "toggle",
            "menu",
            "run_steps",
            "open",
            "close",
        ] {
            assert!(names.contains(&required), "missing {required}");
        }
        for forbidden in ["lend", "return", "status"] {
            assert!(!names.contains(&forbidden), "must not list {forbidden}");
        }
    }

    #[test]
    fn argument_checks_reject_invalid_combinations() {
        let m = |v: Value| v.as_object().unwrap().clone();
        assert!(check("type", &m(json!({"ref": "1"}))).is_err());
        assert!(check("type", &m(json!({"ref": "1", "text": "a", "paste": true}))).is_err());
        assert!(check("click", &m(json!({"ref": "1", "text": "Save"}))).is_err());
        assert!(check("click", &m(json!({"text": "Save"}))).is_err());
        assert!(check("snapshot", &m(json!({}))).is_err());
        assert!(check("snapshot", &m(json!({"root": "1", "since": "latest"}))).is_err());
        assert!(check("toggle", &m(json!({"ref": "1", "wait": 121}))).is_err());
        assert!(check("shot", &m(json!({"window": 1, "out": "..\\a.png"}))).is_err());
        assert!(check("shot", &m(json!({"window": 1, "out": "C:escape.png"}))).is_err());
        assert!(check("shot", &m(json!({"window": 1, "out": "a.png:ads"}))).is_err());
        assert!(check("shot", &m(json!({"window": 1, "out": "CON.png"}))).is_err());
        assert!(check("shot", &m(json!({"window": 1, "out": "shot-1.png"}))).is_ok());
        assert!(!supports_wait("wait_for"));
        assert!(supports_wait("click"));
        assert!(check(
            "run_steps",
            &m(json!({"steps": [{"tool": "open", "args": {"app": "notepad"}}]}))
        )
        .is_err());
        assert!(check(
            "run_steps",
            &m(json!({"steps": [{"tool": "computer_click", "args": {"ref": "1"}}]}))
        )
        .is_ok());
    }

    #[test]
    fn zoom_rejects_clipped_and_overflowing_regions_but_accepts_exact_edges() {
        for region in [
            "750,0,200,100",
            "0,590,10,20",
            "5,0,2147483647,1",
            "0,0,1,1,extra",
        ] {
            assert_eq!(
                zoom_in_window(region, 800, 600).unwrap_err().code,
                Code::BadArguments
            );
        }
        assert_eq!(
            zoom_in_window("750,550,50,50", 800, 600).unwrap(),
            (750, 550, 50, 50)
        );
    }
}
