//! Non-Windows stub backend so `cargo test` compiles and verifies the entire protocol core,
//! row renderer, guard, MCP wire, and CLI subcommands on macOS and Linux.

use crate::access::Mode;
use crate::envelope::{Code, HResult, HandsError, Retry};
use crate::model::{
    Backend, ElemId, ElemInfo, ForegroundState, GrantReport, GrantRow, KeySpec, LaunchResult,
    MissingGrant, PressOutcome, UiTree, WinInfo,
};
use crate::shot::Image;

pub struct StubBackend;

impl StubBackend {
    pub fn new() -> Self {
        StubBackend
    }

    fn unsupported() -> HandsError {
        HandsError::new(
            Code::NotSupported,
            "the Windows Win32/UI Automation backend runs only on Windows",
        )
        .retry(Retry::Never)
    }
}

impl Backend for StubBackend {
    fn grants(&self) -> GrantReport {
        GrantReport {
            missing: vec![MissingGrant {
                grant: "windows_desktop".into(),
                message: "this binary was built without the Windows backend".into(),
                suggestion: "Build hands/windows on Windows (x86_64-pc-windows-msvc).".into(),
            }],
            grants: vec![GrantRow {
                name: "UI Automation".into(),
                ok: false,
                text: "requires Windows".into(),
            }],
            uia_available: false,
            elevated: false,
            integrity_level: "Unknown".into(),
        }
    }

    fn list_windows(&self) -> HResult<Vec<WinInfo>> {
        Err(Self::unsupported())
    }

    fn foreground_state(&self) -> ForegroundState {
        ForegroundState::default()
    }

    fn process_start_time(&self, _pid: u32) -> Option<u64> {
        None
    }

    fn parent_pid(&self, _pid: u32) -> Option<u32> {
        None
    }

    fn walk_tree(
        &self,
        _hwnd: i64,
        _root: Option<&ElemId>,
        _max_depth: usize,
        _max_nodes: usize,
    ) -> HResult<UiTree> {
        Err(Self::unsupported())
    }

    fn probe_element(&self, _elem: &ElemId) -> HResult<ElemInfo> {
        Err(Self::unsupported())
    }

    fn element_at_point(&self, _hwnd: i64, _x: i32, _y: i32) -> HResult<Option<ElemInfo>> {
        Err(Self::unsupported())
    }

    fn invoke_element(&self, _elem: &ElemId, _count: i64) -> HResult<String> {
        Err(Self::unsupported())
    }

    fn expand_menu(&self, _elem: &ElemId) -> HResult<bool> {
        Err(Self::unsupported())
    }

    fn collapse_menu(&self, _elem: &ElemId) -> HResult<()> {
        Err(Self::unsupported())
    }

    fn post_click_at(
        &self,
        _hwnd: i64,
        _x: i32,
        _y: i32,
        _button: &str,
        _count: i64,
    ) -> HResult<String> {
        Err(Self::unsupported())
    }

    fn set_value(&self, _elem: &ElemId, _value: &str) -> HResult<(String, String)> {
        Err(Self::unsupported())
    }

    fn type_text(&self, _elem: &ElemId, _text: &str) -> HResult<(String, String)> {
        Err(Self::unsupported())
    }

    fn press_keys(&self, _elem: &ElemId, _keys: &[KeySpec]) -> HResult<PressOutcome> {
        Err(Self::unsupported())
    }

    fn toggle_element(&self, _elem: &ElemId) -> HResult<(bool, bool, String)> {
        Err(Self::unsupported())
    }

    fn select_option(&self, _elem: &ElemId, _option: &str) -> HResult<(String, bool, String)> {
        Err(Self::unsupported())
    }

    fn scroll_element(
        &self,
        _elem: &ElemId,
        _direction: &str,
        _amount: i64,
    ) -> HResult<(String, bool)> {
        Err(Self::unsupported())
    }

    fn drag_points(
        &self,
        _hwnd: i64,
        _x: i32,
        _y: i32,
        _x2: i32,
        _y2: i32,
        _steps: i32,
    ) -> HResult<String> {
        Err(Self::unsupported())
    }

    fn capture_window(&self, _hwnd: i64) -> HResult<Image> {
        Err(Self::unsupported())
    }

    fn open_app(
        &self,
        _app: &str,
        _targets: &[String],
        _mode: Mode,
        _wait: std::time::Duration,
    ) -> HResult<LaunchResult> {
        Err(Self::unsupported())
    }

    fn close_window(&self, _hwnd: i64) -> HResult<()> {
        Err(Self::unsupported())
    }

    fn open_accessibility_settings(&self) -> Result<(), String> {
        Err("Windows Accessibility settings are only available on Windows".into())
    }
}
