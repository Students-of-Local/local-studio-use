//! Platform-independent UI element, window, key, and backend abstractions.
//! Keeping these free of Win32 types lets the full engine, MCP wire, row formatter,
//! and guard logic compile and run comprehensive tests on macOS, Linux, and Windows.

use crate::access::Mode;
use crate::envelope::HResult;
use crate::shot::Image;
use serde_json::{json, Value};

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToggleState {
    Off,
    On,
    Indeterminate,
}

/// Bitmask of UI Automation control patterns supported by an element.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PatternFlags(pub u32);

#[allow(dead_code)]
impl PatternFlags {
    pub const INVOKE: u32 = 1 << 0;
    pub const VALUE: u32 = 1 << 1;
    pub const TOGGLE: u32 = 1 << 2;
    pub const SELECTION_ITEM: u32 = 1 << 3;
    pub const SELECTION: u32 = 1 << 4;
    pub const SCROLL: u32 = 1 << 5;
    pub const EXPAND_COLLAPSE: u32 = 1 << 6;
    pub const RANGE_VALUE: u32 = 1 << 7;
    pub const TEXT: u32 = 1 << 8;
    pub const WINDOW: u32 = 1 << 9;

    pub fn has(self, bit: u32) -> bool {
        self.0 & bit != 0
    }

    pub fn with(self, bit: u32) -> Self {
        Self(self.0 | bit)
    }
}

/// Stable identifier for a UI Automation element inside a window.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Default)]
pub struct ElemId {
    pub hwnd: i64,
    pub runtime_id: Vec<i32>,
    pub control_type: i32,
    pub automation_id: String,
    pub tree_path: Vec<usize>,
}

/// Cached properties of one UI Automation element, fetched in a single COM CacheRequest.
#[derive(Clone, Debug, Default)]
pub struct ElemInfo {
    pub id: ElemId,
    /// Canonical lowercase role name (e.g. "button", "edit", "checkbox", "menuitem").
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    /// Window-relative bounding rectangle (x, y, width, height) in pixels/points.
    pub bounds: Option<(i32, i32, i32, i32)>,
    pub enabled: bool,
    pub offscreen: bool,
    pub focused: bool,
    pub selected: bool,
    pub toggle: Option<ToggleState>,
    pub expanded: Option<bool>,
    pub readonly: bool,
    pub editable: bool,
    pub password: bool,
    pub patterns: PatternFlags,
    pub table_size: Option<(i32, i32)>,
    pub cell_pos: Option<(i32, i32)>,
}

impl ElemInfo {
    pub fn is_interactive(&self) -> bool {
        self.patterns.has(PatternFlags::INVOKE)
            || self.patterns.has(PatternFlags::TOGGLE)
            || self.patterns.has(PatternFlags::SELECTION_ITEM)
            || self.patterns.has(PatternFlags::SELECTION)
            || self.patterns.has(PatternFlags::EXPAND_COLLAPSE)
            || self.patterns.has(PatternFlags::RANGE_VALUE)
            || (self.patterns.has(PatternFlags::VALUE) && !self.readonly)
            || self.editable
            || matches!(
                self.role.as_str(),
                "button"
                    | "checkbox"
                    | "radiobutton"
                    | "combobox"
                    | "edit"
                    | "hyperlink"
                    | "menuitem"
                    | "tabitem"
                    | "listitem"
                    | "slider"
                    | "spinner"
                    | "splitbutton"
            )
    }
}

#[derive(Clone, Debug)]
pub struct UiNode {
    pub info: ElemInfo,
    pub kids: Vec<usize>,
}

#[derive(Clone, Debug, Default)]
pub struct UiTree {
    pub nodes: Vec<UiNode>,
}

/// One top-level window discovered via EnumWindows (skipping cloaked UWP background windows).
#[derive(Clone, Debug, Default)]
pub struct WinInfo {
    pub hwnd: i64,
    pub pid: u32,
    pub title: String,
    pub app: String,
    /// Screen bounding box `(x, y, width, height)`.
    pub rect: Option<(i32, i32, i32, i32)>,
    pub visible: bool,
    pub minimized: bool,
    pub focused: bool,
    pub dialog: bool,
    pub elevated: Option<bool>,
}

/// Snapshot of user focus and physical input idle time for the non-interruption guard.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ForegroundState {
    pub hwnd: i64,
    pub pid: u32,
    /// Milliseconds since the last physical mouse/keyboard event (`GetLastInputInfo`).
    pub idle_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeySpec {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub win: bool,
    pub key: String,
    pub raw: String,
}

#[derive(Clone, Debug)]
pub struct PressOutcome {
    pub value: Option<String>,
    pub changed: bool,
    pub actions: Vec<String>,
    pub method: String,
}

#[derive(Clone, Debug)]
pub struct LaunchResult {
    pub pid: u32,
    pub hwnd: Option<i64>,
    pub title: String,
    pub app: String,
    pub focus_changed: bool,
    pub focus_returned: bool,
}

#[derive(Clone, Debug)]
pub struct MissingGrant {
    pub grant: String,
    pub message: String,
    pub suggestion: String,
}

#[derive(Clone, Debug)]
pub struct GrantRow {
    pub name: String,
    pub ok: bool,
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct GrantReport {
    pub missing: Vec<MissingGrant>,
    pub grants: Vec<GrantRow>,
    pub uia_available: bool,
    pub elevated: bool,
    pub integrity_level: String,
}

impl GrantReport {
    pub fn to_json(&self) -> Value {
        let missing: Vec<Value> = self
            .missing
            .iter()
            .map(|m| {
                json!({
                    "grant": m.grant,
                    "message": m.message,
                    "suggestion": m.suggestion,
                })
            })
            .collect();
        let grants: Vec<Value> = self
            .grants
            .iter()
            .map(|g| {
                json!({
                    "name": g.name,
                    "ok": g.ok,
                    "text": g.text,
                })
            })
            .collect();
        json!({
            "missing": missing,
            "grants": grants,
        })
    }
}

/// Narrow OS seam implemented by `win32::Win32Backend` on Windows and `stub::StubBackend` elsewhere.
pub trait Backend {
    fn grants(&self) -> GrantReport;
    fn list_windows(&self) -> HResult<Vec<WinInfo>>;
    fn foreground_state(&self) -> ForegroundState;
    fn process_start_time(&self, pid: u32) -> Option<u64>;
    fn parent_pid(&self, pid: u32) -> Option<u32>;
    fn walk_tree(
        &self,
        hwnd: i64,
        root: Option<&ElemId>,
        max_depth: usize,
        max_nodes: usize,
    ) -> HResult<UiTree>;
    fn probe_element(&self, elem: &ElemId) -> HResult<ElemInfo>;
    fn element_at_point(&self, hwnd: i64, x: i32, y: i32) -> HResult<Option<ElemInfo>>;
    fn invoke_element(&self, elem: &ElemId, count: i64) -> HResult<String>;
    /// Returns true only if this call opened a previously collapsed submenu.
    fn expand_menu(&self, elem: &ElemId) -> HResult<bool>;
    fn collapse_menu(&self, elem: &ElemId) -> HResult<()>;
    fn post_click_at(&self, hwnd: i64, x: i32, y: i32, button: &str, count: i64)
        -> HResult<String>;
    fn set_value(&self, elem: &ElemId, value: &str) -> HResult<(String, String)>;
    fn type_text(&self, elem: &ElemId, text: &str) -> HResult<(String, String)>;
    fn press_keys(&self, elem: &ElemId, keys: &[KeySpec]) -> HResult<PressOutcome>;
    fn toggle_element(&self, elem: &ElemId) -> HResult<(bool, bool, String)>;
    fn select_option(&self, elem: &ElemId, option: &str) -> HResult<(String, bool, String)>;
    fn scroll_element(
        &self,
        elem: &ElemId,
        direction: &str,
        amount: i64,
    ) -> HResult<(String, bool)>;
    fn drag_points(
        &self,
        hwnd: i64,
        x: i32,
        y: i32,
        x2: i32,
        y2: i32,
        steps: i32,
    ) -> HResult<String>;
    fn capture_window(&self, hwnd: i64) -> HResult<Image>;
    fn open_app(
        &self,
        app: &str,
        targets: &[String],
        mode: Mode,
        wait: std::time::Duration,
    ) -> HResult<LaunchResult>;
    fn close_window(&self, hwnd: i64) -> HResult<()>;
    fn open_accessibility_settings(&self) -> Result<(), String>;
}
