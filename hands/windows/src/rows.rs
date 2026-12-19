//! A window's UI Automation tree as rows for a model to read: `[5] button "Save" (disabled)`,
//! indented under its parent. Elements with no name, value, table size, or action (wrapper panes)
//! print nothing, and their children move up a level.

use crate::model::{ElemId, ElemInfo, PatternFlags, ToggleState, UiTree};
use serde_json::{json, Value};
use std::collections::HashMap;

pub const VALUE_LIMIT: usize = 120;
pub const DEFAULT_MAX: usize = 400;

#[derive(Clone, Debug)]
pub struct Row {
    pub depth: usize,
    pub number: usize,
    pub role: String,
    pub raw_role: String,
    pub name: String,
    pub value: String,
    pub states: Vec<String>,
    pub key: String,
    pub parent: Option<usize>,
    pub interactive: bool,
    pub table_size: Option<(i32, i32)>,
    pub cell_pos: Option<(i32, i32)>,
    pub multi_col_cell: bool,
    pub elem: ElemId,
}

impl Row {
    pub fn line(&self) -> String {
        let mut s = "  ".repeat(self.depth);
        s += &format!("[{}] {}", self.number, self.role);
        if !self.name.is_empty() {
            s += &format!(" {}", quoted(&self.name));
        }
        if !self.value.is_empty() && self.value != self.name {
            s += &format!(" ={}", shown_value(&self.value));
        }
        if let Some((r, c)) = self.table_size {
            s += &format!(" ({r}x{c})");
        }
        if self.multi_col_cell {
            if let Some((r, c)) = self.cell_pos {
                s += &format!(" r{r}c{c}");
            }
        }
        if !self.states.is_empty() {
            s += &format!(" ({})", self.states.join(","));
        }
        s
    }

    pub fn flat(&self) -> String {
        self.line().trim_start().to_string()
    }
}

/// UI Automation control type names normalized to the protocol's short roles.
pub fn short_role(raw: &str, info: Option<&ElemInfo>) -> String {
    let editable =
        info.is_some_and(|i| i.editable || (i.patterns.has(PatternFlags::VALUE) && !i.readonly));
    let password = info.is_some_and(|i| i.password);
    match raw {
        "button" => {
            if info.is_some_and(|i| i.patterns.has(PatternFlags::TOGGLE)) {
                "togglebutton".into()
            } else {
                "button".into()
            }
        }
        "checkbox" => "checkbox".into(),
        "radiobutton" => "radiobutton".into(),
        "edit" | "document" => {
            if password {
                "securetextfield".into()
            } else if editable {
                "textfield".into()
            } else {
                "text".into()
            }
        }
        "text" => "statictext".into(),
        "spinner" => "spinbutton".into(),
        "combobox" => "combobox".into(),
        "menuitem" => "menuitem".into(),
        "menubar" => "menubar".into(),
        "tab" => "tablist".into(),
        "tabitem" => "tab".into(),
        "listitem" => "listitem".into(),
        "dataitem" | "cell" => "cell".into(),
        "datagrid" | "table" => "table".into(),
        "scrollbar" => "scrollbar".into(),
        "hyperlink" => "link".into(),
        "treeitem" => "treeitem".into(),
        other => other.replace(' ', ""),
    }
}

/// Whether `asked` (as an agent types it) names a row's role.
pub fn role_matches(asked: &str, row: &Row) -> bool {
    let a = asked.to_lowercase().replace([' ', '_', '-'], "");
    a == row.role
        || a == row.raw_role.replace(' ', "")
        || (a == "textfield" && matches!(row.role.as_str(), "text" | "edit" | "textfield"))
        || (a == "button" && row.role == "togglebutton")
}

pub fn states_of(info: &ElemInfo, interactive: bool) -> Vec<String> {
    let mut s = Vec::new();
    if interactive && !info.enabled {
        s.push("disabled".into());
    }
    if info.focused {
        s.push("focused".into());
    }
    match info.toggle {
        Some(ToggleState::Indeterminate) => s.push("mixed".into()),
        Some(ToggleState::On) => s.push("checked".into()),
        Some(ToggleState::Off) => s.push("unchecked".into()),
        None => {}
    }
    if info.selected {
        s.push("selected".into());
    }
    match info.expanded {
        Some(true) => s.push("expanded".into()),
        Some(false) => s.push("collapsed".into()),
        None => {}
    }
    if info.readonly && matches!(info.role.as_str(), "edit" | "document") {
        s.push("readonly".into());
    }
    if info.offscreen {
        s.push("offscreen".into());
    }
    s
}

pub fn state_names(info: &ElemInfo) -> Vec<String> {
    let mut s = states_of(info, true);
    if info.editable {
        s.push("editable".into());
    }
    if !info.offscreen {
        s.push("showing".into());
    }
    s
}

/// The rows of `tree` (its root is the window, which the header names instead).
pub fn rows(tree: &UiTree, title: &str) -> Vec<Row> {
    let mut out: Vec<Row> = Vec::new();
    let mut siblings: HashMap<String, usize> = HashMap::new();
    #[allow(clippy::too_many_arguments)]
    fn walk(
        tree: &UiTree,
        i: usize,
        depth: usize,
        parent: Option<usize>,
        path: &str,
        title: &str,
        in_multi_col: bool,
        out: &mut Vec<Row>,
        siblings: &mut HashMap<String, usize>,
    ) {
        let n = &tree.nodes[i];
        let info = &n.info;
        let act = info.is_interactive();
        let value = info.value.clone().unwrap_or_default();
        let name = info.name.trim().to_string();
        // Title bar text echoing the window title already appears in the snapshot header.
        let echo = !act
            && value.is_empty()
            && info.table_size.is_none()
            && info.cell_pos.is_none()
            && name == title
            && !title.is_empty();
        let shown = i != 0
            && (act || !name.is_empty() || !value.is_empty() || info.table_size.is_some())
            && !echo;
        let (mut cdepth, mut cparent, mut cpath) = (depth, parent, path.to_string());
        let child_multi_col = match info.table_size {
            Some((_, cols)) => cols > 1,
            None => in_multi_col,
        };
        if shown {
            let role = short_role(&info.role, Some(info));
            let slot = format!(
                "{path}/{role}:{}",
                if name == value { "" } else { name.as_str() }
            );
            let ord = siblings.entry(slot.clone()).or_insert(0);
            let key = format!("{slot}#{ord}");
            *ord += 1;
            out.push(Row {
                depth,
                number: out.len() + 1,
                role,
                raw_role: info.role.clone(),
                name,
                value,
                states: states_of(info, act),
                key: key.clone(),
                parent,
                interactive: act,
                table_size: info.table_size,
                cell_pos: info.cell_pos,
                multi_col_cell: in_multi_col && info.cell_pos.is_some(),
                elem: info.id.clone(),
            });
            cdepth = depth + 1;
            cparent = Some(out.len() - 1);
            cpath = key;
        }
        for &k in &n.kids {
            walk(
                tree,
                k,
                cdepth,
                cparent,
                &cpath,
                title,
                child_multi_col,
                out,
                siblings,
            );
        }
    }

    if !tree.nodes.is_empty() {
        let root_multi_col = if tree.nodes[0].info.table_size.is_some() {
            tree.nodes[0].info.table_size.is_some_and(|(_, c)| c > 1)
        } else {
            !tree
                .nodes
                .iter()
                .skip(1)
                .any(|n| n.info.table_size.is_some())
                && tree
                    .nodes
                    .iter()
                    .skip(1)
                    .any(|n| n.info.cell_pos.is_some_and(|(_, c)| c > 0))
        };
        walk(
            tree,
            0,
            0,
            None,
            "",
            title,
            root_multi_col,
            &mut out,
            &mut siblings,
        );
    }
    out
}

pub fn quoted(s: &str) -> String {
    let mut o = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => o += "\\\"",
            '\\' => o += "\\\\",
            '\n' => o += "\\n",
            '\t' => o += "\\t",
            '\r' => o += "\\r",
            c => o.push(c),
        }
    }
    o + "\""
}

pub fn shown_value(v: &str) -> String {
    if v.parse::<f64>().is_ok() && v.len() <= 24 {
        return v.to_string();
    }
    let n = v.chars().count();
    if n <= VALUE_LIMIT {
        return quoted(v);
    }
    let cut: String = v.chars().take(VALUE_LIMIT).collect();
    format!(
        "{}...(+{} chars; get value for all)",
        quoted(&cut),
        n - VALUE_LIMIT
    )
}

pub fn header(snapshot: &str, window: i64, title: &str, app: &str, refs: usize) -> String {
    format!(
        "snapshot {snapshot} · window {window} {} ({app}) · {refs} refs\nact by row number {{\"ref\":\"5\"}} or full ref @{snapshot}:e5",
        quoted(title)
    )
}

/// Match the displayed and underlying UIA roles, name, or value. Ancestors are
/// rendering context only and do not count as matches in wait_for.
pub fn query_matcher(query: &str) -> impl Fn(&Row) -> bool {
    let terms: Vec<String> = query
        .split('|')
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    move |r| {
        let hay = format!("{} {} {} {}", r.role, r.raw_role, r.name, r.value).to_lowercase();
        terms.iter().any(|t| hay.contains(t))
    }
}

pub fn query_filter(rows: &[Row], query: &str) -> Vec<usize> {
    let matches = query_matcher(query);
    let mut keep = vec![false; rows.len()];
    for (i, r) in rows.iter().enumerate() {
        if matches(r) {
            let mut up = Some(i);
            while let Some(j) = up {
                keep[j] = true;
                up = rows[j].parent;
            }
        }
    }
    (0..rows.len()).filter(|&i| keep[i]).collect()
}

/// What changed between two reads of a window, as `+`, `~` and `-` lines; also the row numbers printed.
pub fn diff(old: &[Row], new: &[Row]) -> (Vec<String>, Vec<usize>) {
    let before: HashMap<&str, &Row> = old.iter().map(|r| (r.key.as_str(), r)).collect();
    let after: HashMap<&str, &Row> = new.iter().map(|r| (r.key.as_str(), r)).collect();
    let mut lines = Vec::new();
    let mut printed = Vec::new();
    for r in new {
        match before.get(r.key.as_str()) {
            None => {
                lines.push(format!("+ {}", r.flat()));
                printed.push(r.number);
            }
            Some(o)
                if o.flat().split_once(' ').map(|x| x.1)
                    != r.flat().split_once(' ').map(|x| x.1) =>
            {
                lines.push(format!("~ {}", r.flat()));
                printed.push(r.number);
            }
            _ => {}
        }
    }
    for r in old {
        if !after.contains_key(r.key.as_str()) {
            let mut gone = r.role.clone();
            if !r.name.is_empty() {
                gone += &format!(" {}", quoted(&r.name));
            }
            lines.push(format!("- {gone}"));
        }
    }
    (lines, printed)
}

/// The rows as a nested tree, for `format: "json"`.
pub fn json_tree(rows: &[Row], snapshot: &str) -> Value {
    fn node(
        rows: &[Row],
        i: usize,
        snapshot: &str,
        kids: &HashMap<Option<usize>, Vec<usize>>,
    ) -> Value {
        let r = &rows[i];
        let mut v =
            json!({"ref": format!("@{snapshot}:e{}", r.number), "role": r.role, "name": r.name});
        if !r.value.is_empty() {
            v["value"] = json!(r.value);
        }
        if let Some((rows_n, cols_n)) = r.table_size {
            v["rows"] = json!(rows_n);
            v["cols"] = json!(cols_n);
        }
        if let Some((row_i, col_i)) = r.cell_pos {
            v["row"] = json!(row_i);
            v["col"] = json!(col_i);
        }
        if !r.states.is_empty() {
            v["states"] = json!(r.states);
        }
        if let Some(ks) = kids.get(&Some(i)) {
            v["children"] =
                Value::Array(ks.iter().map(|&k| node(rows, k, snapshot, kids)).collect());
        }
        v
    }
    let mut kids: HashMap<Option<usize>, Vec<usize>> = HashMap::new();
    for (i, r) in rows.iter().enumerate() {
        kids.entry(r.parent).or_default().push(i);
    }
    Value::Array(
        kids.get(&None)
            .map(|top| {
                top.iter()
                    .map(|&i| node(rows, i, snapshot, &kids))
                    .collect()
            })
            .unwrap_or_default(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ElemId, ElemInfo, PatternFlags, UiNode, UiTree};

    fn make_node(
        role: &str,
        name: &str,
        value: Option<&str>,
        patterns: u32,
        editable: bool,
    ) -> UiNode {
        UiNode {
            info: ElemInfo {
                id: ElemId {
                    hwnd: 1,
                    runtime_id: vec![1, 2],
                    ..Default::default()
                },
                role: role.into(),
                name: name.into(),
                value: value.map(str::to_string),
                enabled: true,
                editable,
                patterns: PatternFlags(patterns),
                ..Default::default()
            },
            kids: vec![],
        }
    }

    fn fixture() -> UiTree {
        let mut t = UiTree {
            nodes: vec![
                make_node("window", "Fixture", None, 0, false),
                make_node("pane", "", None, 0, false),
                make_node("button", "Save", None, PatternFlags::INVOKE, false),
                make_node("edit", "", Some("hello"), PatternFlags::VALUE, true),
                make_node("text", "Fixture", None, 0, false),
            ],
        };
        t.nodes[0].kids = vec![1];
        t.nodes[1].kids = vec![2, 3, 4];
        t
    }

    #[test]
    fn wrappers_and_title_echoes_print_nothing() {
        let r = rows(&fixture(), "Fixture");
        let lines: Vec<String> = r.iter().map(Row::line).collect();
        assert_eq!(
            lines,
            vec!["[1] button \"Save\"", "[2] textfield =\"hello\""]
        );
    }

    #[test]
    fn diff_names_changed_and_removed_rows() {
        let old = rows(&fixture(), "Fixture");
        let mut t = fixture();
        t.nodes[3].info.value = Some("hello world".into());
        t.nodes[1].kids = vec![3];
        let new = rows(&t, "Fixture");
        let (lines, printed) = diff(&old, &new);
        assert_eq!(
            lines,
            vec!["~ [1] textfield =\"hello world\"", "- button \"Save\""]
        );
        assert_eq!(printed, vec![1]);
    }

    #[test]
    fn query_keeps_parents_and_roles_match() {
        let r = rows(&fixture(), "Fixture");
        assert_eq!(query_filter(&r, "SAVE|nothing"), vec![0]);
        assert!(role_matches("textfield", &r[1]));
        assert!(role_matches("edit", &r[1]));
        assert!(role_matches("button", &r[0]));
    }

    #[test]
    fn table_dimensions_and_2d_coords_render_and_export() {
        let mut table = make_node("table", "Budget", None, 0, false);
        table.info.table_size = Some((2, 3));
        let mut c0 = make_node("cell", "Rent", None, 0, false);
        c0.info.cell_pos = Some((0, 0));
        let mut c1 = make_node("cell", "1200", None, 0, false);
        c1.info.cell_pos = Some((0, 1));
        let mut t = UiTree {
            nodes: vec![make_node("window", "App", None, 0, false), table, c0, c1],
        };
        t.nodes[0].kids = vec![1];
        t.nodes[1].kids = vec![2, 3];
        let r = rows(&t, "App");
        let lines: Vec<String> = r.iter().map(Row::line).collect();
        assert_eq!(
            lines,
            vec![
                "[1] table \"Budget\" (2x3)",
                "  [2] cell \"Rent\" r0c0",
                "  [3] cell \"1200\" r0c1",
            ]
        );
        let jt = json_tree(&r, "s1");
        assert_eq!(jt[0]["rows"], json!(2));
        assert_eq!(jt[0]["cols"], json!(3));
        assert_eq!(jt[0]["children"][1]["col"], json!(1));
    }
}
