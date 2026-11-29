//! A window's tree as rows for a model to read: `[5] button "Save" (disabled)`, indented under its parent. Elements with
//! no name, value or action (wrapper panels) print nothing, and their children move up a level.

use crate::atspi::{state, Info, Obj, Tree, EDITABLE, SELECTION, TEXT, VALUE};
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
    /// True when the cell belongs to a multi-column table so rows format shows its `rXcY` coordinate.
    pub multi_col_cell: bool,
    /// Collapsed or hidden meaningful descendants under this row in `skeleton` mode (0 in normal snapshots).
    pub hidden_items: usize,
    pub obj: Obj,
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
        if self.hidden_items > 0 {
            s += &format!(" \u{b7} {} items", self.hidden_items);
        }
        s
    }
    pub fn flat(&self) -> String {
        self.line().trim_start().to_string()
    }
}

/// AT-SPI's role names, shortened to what an agent types: `push button` is `button`, an editable `text` is `textfield`.
pub fn short_role(raw: &str, info: Option<&Info>) -> String {
    let editable = info.is_some_and(|i| i.iface(EDITABLE) || i.has(state::EDITABLE));
    match raw {
        "push button" => "button".into(),
        "toggle button" => "togglebutton".into(),
        "check box" => "checkbox".into(),
        "radio button" => "radiobutton".into(),
        "text" | "entry" => {
            if editable {
                "textfield".into()
            } else {
                "text".into()
            }
        }
        "password text" => "securetextfield".into(),
        "spin button" => "spinbutton".into(),
        "combo box" => "combobox".into(),
        "menu item" => "menuitem".into(),
        "check menu item" => "checkmenuitem".into(),
        "radio menu item" => "radiomenuitem".into(),
        "tearoff menu item" => "menuitem".into(),
        "menu bar" => "menubar".into(),
        "page tab" => "tab".into(),
        "page tab list" => "tablist".into(),
        "list item" => "listitem".into(),
        "table cell" => "cell".into(),
        "scroll bar" => "scrollbar".into(),
        "scroll pane" => "scrollarea".into(),
        "label" | "static" => "statictext".into(),
        other => other.replace(' ', ""),
    }
}

/// Whether `asked` (as an agent types it) names a row's role.
pub fn role_matches(asked: &str, row: &Row) -> bool {
    let a = asked.to_lowercase().replace([' ', '_', '-'], "");
    a == row.role || a == row.raw_role.replace(' ', "") || (a == "textfield" && row.role == "text")
}

pub fn interactive(info: &Info) -> bool {
    info.iface(crate::atspi::ACTION)
        || info.iface(EDITABLE)
        || (info.iface(VALUE) && !info.iface(TEXT))
        || info.iface(SELECTION)
}

fn states_of(info: &Info, interactive: bool) -> Vec<String> {
    let mut s = vec![];
    if interactive && !(info.has(state::ENABLED) || info.has(state::SENSITIVE)) {
        s.push("disabled".into());
    }
    if info.has(state::FOCUSED) {
        s.push("focused".into());
    }
    if info.has(state::INDETERMINATE) {
        s.push("mixed".into());
    } else if state::on(&info.role, info.states) {
        s.push("checked".into());
    } else if matches!(
        info.role.as_str(),
        "check box" | "toggle button" | "radio button" | "check menu item" | "radio menu item"
    ) {
        s.push("unchecked".into());
    }
    if info.has(state::SELECTED) {
        s.push("selected".into());
    }
    if info.has(state::EXPANDABLE) {
        s.push(if info.has(state::EXPANDED) {
            "expanded".into()
        } else {
            "collapsed".into()
        });
    }
    if info.has(state::READ_ONLY) && info.iface(TEXT) {
        s.push("readonly".into());
    }
    s
}

pub fn state_names(info: &Info) -> Vec<String> {
    let mut s = states_of(info, true);
    if info.has(state::EDITABLE) {
        s.push("editable".into());
    }
    if info.has(state::SHOWING) {
        s.push("showing".into());
    }
    s
}

/// The rows of `tree` (its root is the window, which the header names instead). `title` is the window's.
pub fn rows(tree: &Tree, title: &str) -> Vec<Row> {
    let mut out: Vec<Row> = vec![];
    let mut siblings: HashMap<String, usize> = HashMap::new();
    fn walk(
        tree: &Tree,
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
        let act = interactive(info);
        let value = info.value.clone().unwrap_or_default();
        let mut name = info.name.trim().to_string();
        if name.is_empty() && !act {
            name = info.description.trim().to_string();
        }
        // The title bar's label repeats the window title, which the header already prints.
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
                hidden_items: 0,
                obj: n.obj.clone(),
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
            // Subtree rooted inside a table (e.g., snapshot { root: rowRef }): preserve rXcY when cells have col > 0.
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

fn is_landmark_role(role: &str) -> bool {
    matches!(
        role,
        "menubar"
            | "menu"
            | "toolbar"
            | "tablist"
            | "tab"
            | "panel"
            | "scrollarea"
            | "splitpane"
            | "table"
            | "tree"
            | "treetable"
            | "list"
            | "documentframe"
            | "dialog"
            | "alert"
            | "statusbar"
            | "header"
            | "footer"
            | "section"
            | "landmark"
            | "grouping"
            | "form"
            | "region"
            | "navigation"
            | "main"
    )
}

fn is_data_container_role(role: &str) -> bool {
    matches!(role, "table" | "tree" | "treetable" | "list")
}

/// Tree-level structural skeleton for `snapshot { skeleton: true }`: keeps structural landmarks (even when unnamed, as
/// long as they contain controls or data) and uncontained top-level controls, collapses data containers (`table`,
/// `tree`, `treetable`, `list`), and counts hidden meaningful descendants on every container in O(N).
pub fn rows_skeleton(tree: &Tree, title: &str) -> Vec<Row> {
    let n = tree.nodes.len();
    if n == 0 {
        return vec![];
    }
    let mut roles = Vec::with_capacity(n);
    let mut names = Vec::with_capacity(n);
    let mut values = Vec::with_capacity(n);
    let mut acts = Vec::with_capacity(n);
    let mut meaningful = vec![false; n];
    let mut landmark = vec![false; n];
    let mut data_container = vec![false; n];
    for (i, node) in tree.nodes.iter().enumerate() {
        let info = &node.info;
        let act = interactive(info);
        let value = info.value.clone().unwrap_or_default();
        let mut name = info.name.trim().to_string();
        if name.is_empty() && !act {
            name = info.description.trim().to_string();
        }
        let echo = !act
            && value.is_empty()
            && info.table_size.is_none()
            && info.cell_pos.is_none()
            && name == title
            && !title.is_empty();
        let role = short_role(&info.role, Some(info));
        let m = i != 0
            && (act || !name.is_empty() || !value.is_empty() || info.table_size.is_some())
            && !echo;
        let lm = i != 0 && (is_landmark_role(&role) || info.table_size.is_some());
        let dc = i != 0 && is_data_container_role(&role);
        roles.push(role);
        names.push(name);
        values.push(value);
        acts.push(act);
        meaningful[i] = m;
        landmark[i] = lm;
        data_container[i] = dc;
    }

    // Bottom-up: determine which subtrees have content and mark kept structural landmarks.
    let mut has_content = vec![false; n];
    let mut keep = vec![false; n];
    for i in (0..n).rev() {
        let child_content = tree.nodes[i].kids.iter().any(|&k| has_content[k]);
        let collapsed_items = data_container[i]
            && (tree.nodes[i].info.table_size.is_some() || !tree.nodes[i].info.children.is_empty());
        has_content[i] = meaningful[i] || child_content || collapsed_items;
        if landmark[i] && has_content[i] {
            keep[i] = true;
        }
    }

    // Top-down: never drop descendants of a collapsed data container into the skeleton; also keep uncontained
    // top-level meaningful controls (those with no kept landmark ancestor) so flat windows never appear empty.
    fn mark_top_level(
        tree: &Tree,
        i: usize,
        under_kept: bool,
        under_data: bool,
        meaningful: &[bool],
        data_container: &[bool],
        keep: &mut [bool],
    ) {
        if under_data {
            keep[i] = false;
        } else if !under_kept && i != 0 && !keep[i] && meaningful[i] {
            keep[i] = true;
        }
        let next_kept = under_kept || keep[i];
        let next_data = under_data || (keep[i] && data_container[i]);
        for &k in &tree.nodes[i].kids {
            mark_top_level(
                tree,
                k,
                next_kept,
                next_data,
                meaningful,
                data_container,
                keep,
            );
        }
    }
    mark_top_level(
        tree,
        0,
        false,
        false,
        &meaningful,
        &data_container,
        &mut keep,
    );

    // Bottom-up: count hidden meaningful descendants that roll up into each kept container (stopping at kept children).
    let mut unkept_count = vec![0usize; n];
    let mut hidden_for_kept = vec![0usize; n];
    for i in (0..n).rev() {
        let child_hidden: usize = tree.nodes[i]
            .kids
            .iter()
            .map(|&k| if keep[k] { 0 } else { unkept_count[k] })
            .sum();
        if keep[i] {
            if data_container[i] && tree.nodes[i].kids.is_empty() {
                hidden_for_kept[i] = tree.nodes[i]
                    .info
                    .table_size
                    .map(|(r, _)| r.max(0) as usize)
                    .filter(|&r| r > 0)
                    .unwrap_or(tree.nodes[i].info.children.len());
            } else {
                hidden_for_kept[i] = child_hidden;
            }
        } else {
            unkept_count[i] = child_hidden + usize::from(meaningful[i]);
        }
    }

    // Top-down: emit kept rows with accurate nesting, keys, and hidden_items counts.
    let mut out = Vec::new();
    let mut siblings = HashMap::new();
    #[allow(clippy::too_many_arguments)]
    fn emit(
        tree: &Tree,
        i: usize,
        depth: usize,
        parent: Option<usize>,
        path: &str,
        roles: &[String],
        names: &[String],
        values: &[String],
        acts: &[bool],
        keep: &[bool],
        hidden_for_kept: &[usize],
        out: &mut Vec<Row>,
        siblings: &mut HashMap<String, usize>,
    ) {
        let (mut cdepth, mut cparent, mut cpath) = (depth, parent, path.to_string());
        if keep[i] {
            let info = &tree.nodes[i].info;
            let role = roles[i].clone();
            let name = names[i].clone();
            let value = values[i].clone();
            let act = acts[i];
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
                cell_pos: None,
                multi_col_cell: false,
                hidden_items: hidden_for_kept[i],
                obj: tree.nodes[i].obj.clone(),
            });
            cdepth = depth + 1;
            cparent = Some(out.len() - 1);
            cpath = key;
        }
        for &k in &tree.nodes[i].kids {
            emit(
                tree,
                k,
                cdepth,
                cparent,
                &cpath,
                roles,
                names,
                values,
                acts,
                keep,
                hidden_for_kept,
                out,
                siblings,
            );
        }
    }
    emit(
        tree,
        0,
        0,
        None,
        "",
        &roles,
        &names,
        &values,
        &acts,
        &keep,
        &hidden_for_kept,
        &mut out,
        &mut siblings,
    );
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
        "{}…(+{} chars; get value for all)",
        quoted(&cut),
        n - VALUE_LIMIT
    )
}

pub fn header(snapshot: &str, window: i64, title: &str, app: &str, refs: usize) -> String {
    format!("snapshot {snapshot} · window {window} {} ({app}) · {refs} refs\nact by row number {{\"ref\":\"5\"}} or full ref @{snapshot}:e5", quoted(title))
}

/// Indices of rows to print for `query` (any of `|`-separated terms, any case, in role, name or value), with their parents.
pub fn query_filter(rows: &[Row], query: &str) -> Vec<usize> {
    let terms: Vec<String> = query
        .split('|')
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let mut keep = vec![false; rows.len()];
    for (i, r) in rows.iter().enumerate() {
        let hay = format!("{} {} {} {}", r.role, r.raw_role, r.name, r.value).to_lowercase();
        if terms.iter().any(|t| hay.contains(t)) {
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
    let mut lines = vec![];
    let mut printed = vec![];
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
        if r.hidden_items > 0 {
            v["hidden_items"] = json!(r.hidden_items);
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
    use crate::atspi::{Info, Node, Obj, Tree, ACTION};

    fn n(
        role: &str,
        name: &str,
        ifaces: &[&str],
        value: Option<&str>,
        _parent: Option<usize>,
    ) -> Node {
        Node {
            obj: Obj {
                bus: ":1.1".into(),
                path: format!("/{role}/{name}"),
            },
            info: Info {
                role: role.into(),
                name: name.into(),
                ifaces: ifaces.iter().map(|s| s.to_string()).collect(),
                value: value.map(str::to_string),
                states: (1 << state::ENABLED) | (1 << state::SHOWING),
                ..Default::default()
            },
            kids: vec![],
        }
    }

    #[test]
    fn a_toggle_button_that_is_down_reads_checked_and_a_push_button_held_down_does_not() {
        let states = |role: &str, more: u32| {
            let mut node = n(role, "Bold", &[ACTION], None, None);
            node.info.states |= 1 << more;
            states_of(&node.info, true)
        };
        for on in [state::PRESSED, state::CHECKED] {
            assert!(states("toggle button", on).contains(&"checked".to_string()));
        }
        assert!(states("toggle button", state::FOCUSED).contains(&"unchecked".to_string()));
        assert!(states("check box", state::PRESSED).contains(&"unchecked".to_string()));
        assert!(!states("push button", state::PRESSED).contains(&"checked".to_string()));
    }

    fn fixture() -> Tree {
        let mut t = Tree {
            nodes: vec![
                n("frame", "Fixture", &[], None, None),
                n("filler", "", &[], None, Some(0)),
                n("push button", "Save", &[ACTION], None, Some(1)),
                n("text", "", &[TEXT, EDITABLE], Some("hello"), Some(1)),
                n("label", "Fixture", &[], None, Some(1)),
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
    fn query_keeps_parents_and_roles_match_as_typed() {
        let r = rows(&fixture(), "Fixture");
        assert_eq!(query_filter(&r, "SAVE|nothing"), vec![0]);
        assert!(role_matches("textfield", &r[1]));
        assert!(role_matches("push button", &r[0]));
    }

    #[test]
    fn long_values_are_cut() {
        let v = "x".repeat(130);
        assert!(shown_value(&v).ends_with("…(+10 chars; get value for all)"));
        assert_eq!(shown_value("3.5"), "3.5");
    }

    #[test]
    fn table_dimensions_and_2d_cell_coords_render_and_export_to_json() {
        let mut table = n("table", "Budget", &[], None, Some(0));
        table.info.table_size = Some((2, 3));
        let mut cell_a = n("table cell", "Rent", &[], None, Some(1));
        cell_a.info.cell_pos = Some((0, 0));
        let mut cell_b = n("table cell", "1200", &[], None, Some(1));
        cell_b.info.cell_pos = Some((0, 1));
        let mut list = n("table", "Items", &[], None, Some(0));
        list.info.table_size = Some((40, 1));
        let mut item = n("table cell", "Item 1", &[], None, Some(4));
        item.info.cell_pos = Some((0, 0));

        let mut t = Tree {
            nodes: vec![
                n("frame", "App", &[], None, None),
                table,
                cell_a,
                cell_b,
                list,
                item,
            ],
        };
        t.nodes[0].kids = vec![1, 4];
        t.nodes[1].kids = vec![2, 3];
        t.nodes[4].kids = vec![5];

        let r = rows(&t, "App");
        let lines: Vec<String> = r.iter().map(Row::line).collect();
        assert_eq!(
            lines,
            vec![
                "[1] table \"Budget\" (2x3)",
                "  [2] cell \"Rent\" r0c0",
                "  [3] cell \"1200\" r0c1",
                "[4] table \"Items\" (40x1)",
                "  [5] cell \"Item 1\"",
            ]
        );
        let jt = json_tree(&r, "s1");
        assert_eq!(jt[0]["rows"], json!(2));
        assert_eq!(jt[0]["cols"], json!(3));
        assert_eq!(jt[0]["children"][1]["row"], json!(0));
        assert_eq!(jt[0]["children"][1]["col"], json!(1));
        assert_eq!(jt[1]["children"][0]["row"], json!(0));
        assert_eq!(jt[1]["children"][0]["col"], json!(0));

        // Skeleton collapses data containers and reports item counts without keeping leaf cells.
        let skel = rows_skeleton(&t, "App");
        let skel_lines: Vec<String> = skel.iter().map(Row::line).collect();
        assert_eq!(
            skel_lines,
            vec![
                "[1] table \"Budget\" (2x3) \u{b7} 2 items",
                "[2] table \"Items\" (40x1) \u{b7} 1 items",
            ]
        );
        let skel_json = json_tree(&skel, "s2");
        assert_eq!(skel_json[0]["hidden_items"], json!(2));
    }

    #[test]
    fn rows_skeleton_handles_nested_rows_unnamed_containers_mixed_containers_and_flat_windows() {
        // 1. Multi-level table->row->cell and list->listitem->label collapse to containers only;
        //    unnamed panel holding both a table and hidden buttons reports hidden_items on the panel.
        let mut t = Tree {
            nodes: vec![
                n("frame", "Budget", &[], None, None),                // 0
                n("panel", "", &[], None, Some(0)),                   // 1 (unnamed landmark!)
                n("push button", "Save", &[ACTION], None, Some(1)), // 2 (hidden direct child of panel)
                n("push button", "Cancel", &[ACTION], None, Some(1)), // 3 (hidden direct child of panel)
                n("table", "Budget", &[], None, Some(1)), // 4 (matches window title -> must NOT be echo-dropped!)
                n("table row", "Row 0", &[], None, Some(4)), // 5 (intermediate non-landmark)
                n("table cell", "Rent", &[], None, Some(5)), // 6
                n("table cell", "", &[], None, Some(5)), // 7 (blank non-interactive cell -> omitted from rows())
                n("list", "Tags", &[], None, Some(0)),   // 8
                n("list item", "Tag A", &[], None, Some(8)), // 9 (intermediate non-landmark)
                n("label", "Tag A", &[], None, Some(9)), // 10
            ],
        };
        t.nodes[4].info.table_size = Some((1, 2));
        t.nodes[6].info.cell_pos = Some((0, 0));
        t.nodes[7].info.cell_pos = Some((0, 1));
        t.nodes[0].kids = vec![1, 8];
        t.nodes[1].kids = vec![2, 3, 4];
        t.nodes[4].kids = vec![5];
        t.nodes[5].kids = vec![6, 7];
        t.nodes[8].kids = vec![9];
        t.nodes[9].kids = vec![10];

        // Normal rows(): table matching window title is kept; blank non-interactive cell 7 is omitted.
        let r = rows(&t, "Budget");
        assert!(r.iter().any(|x| x.role == "table" && x.name == "Budget"));
        assert!(!r.iter().any(|x| x.role == "cell" && x.name.is_empty()));

        // Skeleton rows: unnamed panel kept with 2 hidden buttons; table->row->cell & list->listitem->label collapsed!
        let skel = rows_skeleton(&t, "Budget");
        let skel_lines: Vec<String> = skel.iter().map(Row::line).collect();
        assert_eq!(
            skel_lines,
            vec![
                "[1] panel \u{b7} 2 items",
                "  [2] table \"Budget\" (1x2) \u{b7} 2 items",
                "[3] list \"Tags\" \u{b7} 2 items",
            ]
        );

        // 2. Flat window with no landmarks still surfaces its uncontained top-level controls.
        let flat = rows_skeleton(&fixture(), "Fixture");
        let flat_lines: Vec<String> = flat.iter().map(Row::line).collect();
        assert_eq!(
            flat_lines,
            vec!["[1] button \"Save\"", "[2] textfield =\"hello\""]
        );

        // 3. Subtree rooted on a table row preserves multi-column rXcY coordinates.
        let mut sub = Tree {
            nodes: vec![
                n("table row", "Row 0", &[], None, None),
                n("table cell", "Rent", &[], None, Some(0)),
                n("table cell", "1200", &[], None, Some(0)),
            ],
        };
        sub.nodes[1].info.cell_pos = Some((0, 0));
        sub.nodes[2].info.cell_pos = Some((0, 1));
        sub.nodes[0].kids = vec![1, 2];
        let sub_rows = rows(&sub, "Budget");
        let sub_lines: Vec<String> = sub_rows.iter().map(Row::line).collect();
        assert_eq!(
            sub_lines,
            vec!["[1] cell \"Rent\" r0c0", "[2] cell \"1200\" r0c1"]
        );
    }
}
