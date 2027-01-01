//! Native Windows backend: single-pass cached COM UI Automation (`IUIAutomationCacheRequest`),
//! background Win32 messaging (`PostMessageW`), background `PrintWindow(PW_RENDERFULLCONTENT)`
//! capture, DWM cloaked-window filtering, `GetLastInputInfo` user-activity probing, and UIPI
//! token elevation inspection.

use crate::access::Mode;
use crate::envelope::{Code, HResult, HandsError, Retry};
use crate::guard;
use crate::model::{
    Backend, ElemId, ElemInfo, ForegroundState, GrantReport, GrantRow, KeySpec, LaunchResult,
    MissingGrant, PatternFlags, PressOutcome, ToggleState, UiNode, UiTree, WinInfo,
};
use crate::shot::Image;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use windows::core::{w, Interface, BSTR, PCWSTR, PWSTR, VARIANT};
use windows::Win32::Foundation::{
    CloseHandle, BOOL, FALSE, FILETIME, HANDLE, HWND, LPARAM, POINT, RECT, TRUE, WPARAM,
};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
    ScreenToClient, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
    HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, SAFEARRAY,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Ole::{
    SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound,
};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, GetProcessTimes, OpenProcess, OpenProcessToken,
    QueryFullProcessImageNameW, CREATE_NEW_PROCESS_GROUP, PROCESS_CREATION_FLAGS,
    PROCESS_INFORMATION, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTF_USESHOWWINDOW, STARTUPINFOW,
};
use windows::Win32::UI::Accessibility::{
    AutomationElementMode_Full, CUIAutomation, ExpandCollapseState_Collapsed,
    ExpandCollapseState_Expanded, ExpandCollapseState_PartiallyExpanded, IUIAutomation,
    IUIAutomationCacheRequest, IUIAutomationElement, IUIAutomationExpandCollapsePattern,
    IUIAutomationInvokePattern, IUIAutomationRangeValuePattern, IUIAutomationScrollPattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTextPattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, ScrollAmount_LargeDecrement, ScrollAmount_LargeIncrement,
    ScrollAmount_NoAmount, ScrollAmount_SmallDecrement, ScrollAmount_SmallIncrement,
    ToggleState_Indeterminate, ToggleState_Off, ToggleState_On, TreeScope_Element,
    TreeScope_Subtree, UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId,
    UIA_ButtonControlTypeId, UIA_CalendarControlTypeId, UIA_CheckBoxControlTypeId,
    UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId, UIA_CustomControlTypeId,
    UIA_DataGridControlTypeId, UIA_DataItemControlTypeId, UIA_DocumentControlTypeId,
    UIA_EditControlTypeId, UIA_ExpandCollapseExpandCollapseStatePropertyId,
    UIA_ExpandCollapsePatternId, UIA_GridColumnCountPropertyId, UIA_GridItemColumnPropertyId,
    UIA_GridItemRowPropertyId, UIA_GridRowCountPropertyId, UIA_GroupControlTypeId,
    UIA_HasKeyboardFocusPropertyId, UIA_HeaderControlTypeId, UIA_HeaderItemControlTypeId,
    UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId, UIA_InvokePatternId,
    UIA_IsEnabledPropertyId, UIA_IsExpandCollapsePatternAvailablePropertyId,
    UIA_IsInvokePatternAvailablePropertyId, UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId,
    UIA_IsRangeValuePatternAvailablePropertyId, UIA_IsScrollPatternAvailablePropertyId,
    UIA_IsSelectionItemPatternAvailablePropertyId, UIA_IsSelectionPatternAvailablePropertyId,
    UIA_IsTextPatternAvailablePropertyId, UIA_IsTogglePatternAvailablePropertyId,
    UIA_IsValuePatternAvailablePropertyId, UIA_IsWindowPatternAvailablePropertyId,
    UIA_ListControlTypeId, UIA_ListItemControlTypeId, UIA_MenuBarControlTypeId,
    UIA_MenuControlTypeId, UIA_MenuItemControlTypeId, UIA_NamePropertyId, UIA_PaneControlTypeId,
    UIA_ProgressBarControlTypeId, UIA_RadioButtonControlTypeId, UIA_RangeValuePatternId,
    UIA_RangeValueValuePropertyId, UIA_RuntimeIdPropertyId, UIA_ScrollBarControlTypeId,
    UIA_ScrollPatternId, UIA_SelectionItemIsSelectedPropertyId, UIA_SelectionItemPatternId,
    UIA_SeparatorControlTypeId, UIA_SliderControlTypeId, UIA_SpinnerControlTypeId,
    UIA_SplitButtonControlTypeId, UIA_StatusBarControlTypeId, UIA_TabControlTypeId,
    UIA_TabItemControlTypeId, UIA_TableControlTypeId, UIA_TextControlTypeId, UIA_TextPatternId,
    UIA_ThumbControlTypeId, UIA_TitleBarControlTypeId, UIA_TogglePatternId,
    UIA_ToggleToggleStatePropertyId, UIA_ToolBarControlTypeId, UIA_ToolTipControlTypeId,
    UIA_TreeControlTypeId, UIA_TreeItemControlTypeId, UIA_ValueIsReadOnlyPropertyId,
    UIA_ValuePatternId, UIA_ValueValuePropertyId, UIA_WindowControlTypeId, UIA_CONTROLTYPE_ID,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    ChildWindowFromPointEx, EnumWindows, GetClassNameW, GetForegroundWindow, GetWindow,
    GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindow, IsWindowVisible, PostMessageW, SetForegroundWindow, SetProcessDPIAware,
    CWP_SKIPDISABLED, CWP_SKIPINVISIBLE, CWP_SKIPTRANSPARENT, GWL_EXSTYLE, GW_OWNER,
    SW_SHOWNOACTIVATE, SW_SHOWNORMAL, WHEEL_DELTA, WM_CHAR, WM_CLOSE, WM_KEYDOWN, WM_KEYUP,
    WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL,
    WM_RBUTTONDOWN, WM_RBUTTONUP, WS_EX_TOOLWINDOW,
};

const PW_RENDERFULLCONTENT_FLAG: u32 = 0x0000_0002;
const MK_LBUTTON_FLAG: usize = 0x0001;
const MK_RBUTTON_FLAG: usize = 0x0002;
const VT_ARRAY_MASK: u16 = 0x2000;
const VT_I4_CODE: u16 = 3;
const VT_BSTR_CODE: u16 = 8;

struct UiaState {
    uia: IUIAutomation,
    subtree_cache: IUIAutomationCacheRequest,
    element_cache: IUIAutomationCacheRequest,
}

pub struct Win32Backend {
    uia: Result<UiaState, String>,
}

impl Win32Backend {
    pub fn new() -> Self {
        let uia = init_uia();
        Win32Backend { uia }
    }

    // Capture the owner before any slow UIA work, then check again at every
    // mutation boundary. A paired button/key release must still be delivered.
    fn action_guard(&self, hwnd: i64) -> impl Fn() -> HResult<()> + '_ {
        let owner = move || {
            let mut pid = 0;
            unsafe {
                GetWindowThreadProcessId(to_hwnd(hwnd), Some(&mut pid));
            }
            pid
        };
        let pid = owner();
        let initial = crate::access::settings();
        move || {
            check_access(&initial)?;
            check_target(hwnd, pid, owner(), self.foreground_state())
        }
    }

    fn uia(&self) -> HResult<&UiaState> {
        self.uia.as_ref().map_err(|e| {
            HandsError::new(
                Code::NotRunning,
                format!("Windows UI Automation is not available: {e}"),
            )
            .suggest("Run inside an interactive Windows desktop session.")
        })
    }
}

fn check_access(initial: &crate::access::Settings) -> HResult<()> {
    let current = crate::access::settings();
    if crate::cancel::is_current_cancelled() {
        return Err(HandsError::new(Code::Timeout, "request cancelled").retry(Retry::Never));
    }
    if current.mode == Mode::ReadOnly
        || current.mode != initial.mode
        || current.apps != initial.apps
    {
        return Err(
            HandsError::new(Code::PermissionDenied, "access changed or is read-only")
                .retry(Retry::Never),
        );
    }
    Ok(())
}

fn check_target(hwnd: i64, pid: u32, live_pid: u32, fg: ForegroundState) -> HResult<()> {
    if pid == 0 || live_pid != pid {
        return Err(
            HandsError::new(Code::WindowNotFound, "target window changed or closed")
                .retry(Retry::Never),
        );
    }
    if fg.hwnd == 0 || fg.pid == 0 || guard::is_window_in_use(hwnd, pid, fg) {
        return Err(HandsError::new(
            Code::InUse,
            "cannot confirm the target is in the background",
        )
        .retry(Retry::Never));
    }
    Ok(())
}

fn action_failed(operation: &str, error: windows::core::Error) -> HandsError {
    HandsError::new(Code::ActionFailed, format!("{operation} failed: {error}")).retry(Retry::Never)
}

fn unverified(message: &str) -> HandsError {
    HandsError::new(Code::Unverified, message).retry(Retry::Never)
}

/// A failed pre-read must never reach the writer. After dispatch, an unknown
/// result must never allow automatic retry or a second delivery mechanism.
fn observe_change<T>(
    mut read: impl FnMut() -> Option<T>,
    write: impl FnOnce(&T) -> HResult<()>,
) -> HResult<(T, T)> {
    let before =
        read().ok_or_else(|| unverified("could not read the control before the action"))?;
    write(&before)?;
    let after =
        read().ok_or_else(|| unverified("could not verify the control after the action"))?;
    Ok((before, after))
}

fn expanded(pat: &IUIAutomationExpandCollapsePattern) -> Option<bool> {
    let state = unsafe { pat.CurrentExpandCollapseState() }.ok()?;
    if state == ExpandCollapseState_Expanded {
        Some(true)
    } else if state == ExpandCollapseState_Collapsed {
        Some(false)
    } else {
        None
    }
}

fn set_expanded(
    pat: &IUIAutomationExpandCollapsePattern,
    want: bool,
    check: &impl Fn() -> HResult<()>,
) -> HResult<bool> {
    let before = expanded(pat)
        .ok_or_else(|| unverified("not a submenu or its expansion state is unknown"))?;
    if before == want {
        return Ok(false);
    }
    check()?;
    unsafe {
        if want {
            pat.Expand()
        } else {
            pat.Collapse()
        }
    }
    .map_err(|e| action_failed("ExpandCollapse", e))?;
    if expanded(pat) != Some(want) {
        return Err(unverified("could not verify the requested expansion state"));
    }
    Ok(true)
}

fn option_value_matches(item: &ElemInfo, value: &str) -> bool {
    let shown = value.trim().to_lowercase();
    !shown.is_empty()
        && (item.name.trim().to_lowercase() == shown
            || item
                .value
                .as_deref()
                .is_some_and(|v| v.trim().to_lowercase() == shown))
}

fn verified_selection(
    item: &ElemInfo,
    selected: Option<bool>,
    parent_value: impl FnOnce() -> Option<String>,
) -> HResult<String> {
    match selected {
        Some(true) => Ok(item.name.clone()),
        Some(false) => Err(unverified("the requested item is not selected")),
        None => parent_value()
            .filter(|value| option_value_matches(item, value))
            .ok_or_else(|| {
                unverified("could not confirm the requested option in the selected value")
            }),
    }
}

fn choose_option<'a>(tree: &'a UiTree, option: &str) -> HResult<&'a ElemInfo> {
    let needle = option.trim().to_lowercase();
    if needle.is_empty() {
        return Err(HandsError::new(
            Code::BadArguments,
            "option cannot be empty",
        ));
    }
    let mut has_exact = false;
    let mut exact = Vec::new();
    let mut partial = Vec::new();
    for node in tree.nodes.iter().skip(1) {
        let item = &node.info;
        let name = item.name.trim().to_lowercase();
        let value = item.value.as_deref().unwrap_or("").trim().to_lowercase();
        let is_exact = name == needle || value == needle;
        // A disabled or unsupported exact match must not redirect the action
        // to a different, selectable substring match.
        has_exact |= is_exact;
        if !item.enabled
            || !(item.patterns.has(PatternFlags::SELECTION_ITEM)
                || item.patterns.has(PatternFlags::INVOKE))
        {
            continue;
        }
        if is_exact {
            exact.push(item);
        } else if name.contains(&needle) || value.contains(&needle) {
            partial.push(item);
        }
    }
    let matches = if has_exact { exact } else { partial };
    match matches.as_slice() {
        [item] => Ok(*item),
        [] => Err(HandsError::new(
            Code::NotSupported,
            "no matching option under element",
        )),
        _ => Err(HandsError::new(
            Code::AmbiguousTarget,
            "multiple options match the request",
        )),
    }
}

fn init_uia() -> Result<UiaState, String> {
    unsafe {
        // Opt into DPI awareness once so GetWindowRect, ScreenToClient, PrintWindow, and UIA bounds share physical pixels.
        let _ = SetProcessDPIAware();
        // Ignore RPC_E_CHANGED_MODE if COM is already initialized on this thread.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("CoCreateInstance(CUIAutomation) failed: {e}"))?;
        let subtree_cache = build_cache_request(&uia, TreeScope_Subtree)?;
        let element_cache = build_cache_request(&uia, TreeScope_Element)?;
        Ok(UiaState {
            uia,
            subtree_cache,
            element_cache,
        })
    }
}

fn build_cache_request(
    uia: &IUIAutomation,
    scope: windows::Win32::UI::Accessibility::TreeScope,
) -> Result<IUIAutomationCacheRequest, String> {
    unsafe {
        let req = uia
            .CreateCacheRequest()
            .map_err(|e| format!("CreateCacheRequest failed: {e}"))?;
        req.SetTreeScope(scope)
            .map_err(|e| format!("SetTreeScope failed: {e}"))?;
        let filter = uia
            .ControlViewCondition()
            .map_err(|e| format!("ControlViewCondition failed: {e}"))?;
        req.SetTreeFilter(&filter)
            .map_err(|e| format!("SetTreeFilter failed: {e}"))?;
        req.SetAutomationElementMode(AutomationElementMode_Full)
            .map_err(|e| format!("SetAutomationElementMode failed: {e}"))?;
        for prop in [
            UIA_NamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_HasKeyboardFocusPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_RuntimeIdPropertyId,
            UIA_ValueValuePropertyId,
            UIA_ValueIsReadOnlyPropertyId,
            UIA_ToggleToggleStatePropertyId,
            UIA_ExpandCollapseExpandCollapseStatePropertyId,
            UIA_SelectionItemIsSelectedPropertyId,
            UIA_RangeValueValuePropertyId,
            UIA_GridRowCountPropertyId,
            UIA_GridColumnCountPropertyId,
            UIA_GridItemRowPropertyId,
            UIA_GridItemColumnPropertyId,
            UIA_IsInvokePatternAvailablePropertyId,
            UIA_IsValuePatternAvailablePropertyId,
            UIA_IsTogglePatternAvailablePropertyId,
            UIA_IsSelectionItemPatternAvailablePropertyId,
            UIA_IsSelectionPatternAvailablePropertyId,
            UIA_IsScrollPatternAvailablePropertyId,
            UIA_IsExpandCollapsePatternAvailablePropertyId,
            UIA_IsRangeValuePatternAvailablePropertyId,
            UIA_IsTextPatternAvailablePropertyId,
            UIA_IsWindowPatternAvailablePropertyId,
        ] {
            let _ = req.AddProperty(prop);
        }
        Ok(req)
    }
}

fn to_hwnd(id: i64) -> HWND {
    HWND(id as isize as *mut core::ffi::c_void)
}

fn from_hwnd(hwnd: HWND) -> i64 {
    hwnd.0 as isize as i64
}

fn wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain([0]).collect()
}

fn is_current_process_elevated() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut core::ffi::c_void),
            core::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elevation.TokenIsElevated != 0
    }
}

fn is_pid_elevated(pid: u32) -> Option<bool> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut token = HANDLE::default();
        let opened = OpenProcessToken(proc, TOKEN_QUERY, &mut token);
        let _ = CloseHandle(proc);
        if opened.is_err() {
            // Opening an elevated process token from a standard process fails with ACCESS_DENIED.
            return Some(true);
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut core::ffi::c_void),
            core::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok.then_some(elevation.TokenIsElevated != 0)
    }
}

fn process_image_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok =
            QueryFullProcessImageNameW(proc, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
                .is_ok();
        let _ = CloseHandle(proc);
        if !ok || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let base = full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string();
        Some(base)
    }
}

fn window_text(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let read = GetWindowTextW(hwnd, &mut buf);
        if read <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..read as usize])
    }
}

fn window_class(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 256];
        let read = GetClassNameW(hwnd, &mut buf);
        if read <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..read as usize])
    }
}

fn is_cloaked(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut core::ffi::c_void,
            core::mem::size_of::<u32>() as u32,
        );
        hr.is_ok() && cloaked != 0
    }
}

fn window_rect(hwnd: HWND) -> Option<(i32, i32, i32, i32)> {
    unsafe {
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return None;
        }
        let w = r.right - r.left;
        let h = r.bottom - r.top;
        if w <= 0 || h <= 0 {
            return None;
        }
        Some((r.left, r.top, w, h))
    }
}

#[allow(non_upper_case_globals)]
fn control_type_name(ct: UIA_CONTROLTYPE_ID) -> &'static str {
    match ct {
        UIA_ButtonControlTypeId => "button",
        UIA_CalendarControlTypeId => "calendar",
        UIA_CheckBoxControlTypeId => "checkbox",
        UIA_ComboBoxControlTypeId => "combobox",
        UIA_EditControlTypeId => "edit",
        UIA_HyperlinkControlTypeId => "hyperlink",
        UIA_ImageControlTypeId => "image",
        UIA_ListItemControlTypeId => "listitem",
        UIA_ListControlTypeId => "list",
        UIA_MenuControlTypeId => "menu",
        UIA_MenuBarControlTypeId => "menubar",
        UIA_MenuItemControlTypeId => "menuitem",
        UIA_ProgressBarControlTypeId => "progressbar",
        UIA_RadioButtonControlTypeId => "radiobutton",
        UIA_ScrollBarControlTypeId => "scrollbar",
        UIA_SliderControlTypeId => "slider",
        UIA_SpinnerControlTypeId => "spinner",
        UIA_StatusBarControlTypeId => "statusbar",
        UIA_TabControlTypeId => "tab",
        UIA_TabItemControlTypeId => "tabitem",
        UIA_TextControlTypeId => "text",
        UIA_ToolBarControlTypeId => "toolbar",
        UIA_ToolTipControlTypeId => "tooltip",
        UIA_TreeControlTypeId => "tree",
        UIA_TreeItemControlTypeId => "treeitem",
        UIA_CustomControlTypeId => "custom",
        UIA_GroupControlTypeId => "group",
        UIA_ThumbControlTypeId => "thumb",
        UIA_DataGridControlTypeId => "datagrid",
        UIA_DataItemControlTypeId => "dataitem",
        UIA_DocumentControlTypeId => "document",
        UIA_SplitButtonControlTypeId => "splitbutton",
        UIA_WindowControlTypeId => "window",
        UIA_PaneControlTypeId => "pane",
        UIA_HeaderControlTypeId => "header",
        UIA_HeaderItemControlTypeId => "headeritem",
        UIA_TableControlTypeId => "table",
        UIA_TitleBarControlTypeId => "titlebar",
        UIA_SeparatorControlTypeId => "separator",
        _ => "custom",
    }
}

fn variant_bool(v: &VARIANT) -> Option<bool> {
    bool::try_from(v).ok()
}

fn variant_i32(v: &VARIANT) -> Option<i32> {
    i32::try_from(v).ok()
}

fn variant_f64(v: &VARIANT) -> Option<f64> {
    f64::try_from(v).ok()
}

fn variant_string(v: &VARIANT) -> Option<String> {
    // UIA returns its reserved NotSupported object for unavailable properties.
    // Only a real BSTR, including an empty one, represents a readable text value.
    if unsafe { v.as_raw().Anonymous.Anonymous.vt } != VT_BSTR_CODE {
        return None;
    }
    BSTR::try_from(v).ok().map(|b| b.to_string())
}

fn safearray_to_i32_vec(psa: *mut SAFEARRAY) -> Vec<i32> {
    if psa.is_null() {
        return vec![];
    }
    unsafe {
        let Ok(lb) = SafeArrayGetLBound(psa, 1) else {
            return vec![];
        };
        let Ok(ub) = SafeArrayGetUBound(psa, 1) else {
            return vec![];
        };
        if ub < lb {
            return vec![];
        }
        let mut out = Vec::with_capacity((ub - lb + 1) as usize);
        for idx in lb..=ub {
            let mut val: i32 = 0;
            if SafeArrayGetElement(psa, &idx, &mut val as *mut i32 as *mut core::ffi::c_void)
                .is_ok()
            {
                out.push(val);
            }
        }
        out
    }
}

fn cached_runtime_id(el: &IUIAutomationElement) -> Vec<i32> {
    unsafe {
        if let Ok(v) = el.GetCachedPropertyValue(UIA_RuntimeIdPropertyId) {
            let raw = v.as_raw();
            if raw.Anonymous.Anonymous.vt == (VT_ARRAY_MASK | VT_I4_CODE) {
                let psa = raw.Anonymous.Anonymous.Anonymous.parray as *mut SAFEARRAY;
                let ids = safearray_to_i32_vec(psa);
                if !ids.is_empty() {
                    return ids;
                }
            }
        }
        if let Ok(psa) = el.GetRuntimeId() {
            let ids = safearray_to_i32_vec(psa);
            let _ = SafeArrayDestroy(psa);
            return ids;
        }
        vec![]
    }
}

fn extract_cached_info(
    el: &IUIAutomationElement,
    hwnd: i64,
    win_origin: (i32, i32),
    tree_path: Vec<usize>,
) -> ElemInfo {
    unsafe {
        let ct = el.CachedControlType().unwrap_or(UIA_CustomControlTypeId);
        let role = control_type_name(ct).to_string();
        let name = el.CachedName().map(|b| b.to_string()).unwrap_or_default();
        let automation_id = el
            .CachedAutomationId()
            .map(|b| b.to_string())
            .unwrap_or_default();
        let enabled = el.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(true);
        let offscreen = el.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false);
        let focused = el
            .CachedHasKeyboardFocus()
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let password = el.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(false);

        let bounds = el.CachedBoundingRectangle().ok().and_then(|r| {
            let w = r.right - r.left;
            let h = r.bottom - r.top;
            if w > 0 && h > 0 {
                Some((r.left - win_origin.0, r.top - win_origin.1, w, h))
            } else {
                None
            }
        });

        let prop_bool = |id| {
            el.GetCachedPropertyValue(id)
                .ok()
                .and_then(|v| variant_bool(&v))
                .unwrap_or(false)
        };
        let mut patterns = PatternFlags::default();
        if prop_bool(UIA_IsInvokePatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::INVOKE);
        }
        if prop_bool(UIA_IsValuePatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::VALUE);
        }
        if prop_bool(UIA_IsTogglePatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::TOGGLE);
        }
        if prop_bool(UIA_IsSelectionItemPatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::SELECTION_ITEM);
        }
        if prop_bool(UIA_IsSelectionPatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::SELECTION);
        }
        if prop_bool(UIA_IsScrollPatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::SCROLL);
        }
        if prop_bool(UIA_IsExpandCollapsePatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::EXPAND_COLLAPSE);
        }
        if prop_bool(UIA_IsRangeValuePatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::RANGE_VALUE);
        }
        if prop_bool(UIA_IsTextPatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::TEXT);
        }
        if prop_bool(UIA_IsWindowPatternAvailablePropertyId) {
            patterns = patterns.with(PatternFlags::WINDOW);
        }

        let readonly = prop_bool(UIA_ValueIsReadOnlyPropertyId);
        let editable = (patterns.has(PatternFlags::VALUE)
            || matches!(role.as_str(), "edit" | "document"))
            && !readonly;

        let mut value = el
            .GetCachedPropertyValueEx(UIA_ValueValuePropertyId, TRUE)
            .ok()
            .and_then(|v| variant_string(&v));
        if value.is_none() && patterns.has(PatternFlags::RANGE_VALUE) {
            value = el
                .GetCachedPropertyValue(UIA_RangeValueValuePropertyId)
                .ok()
                .and_then(|v| variant_f64(&v))
                .map(format_number);
        }

        let toggle = if patterns.has(PatternFlags::TOGGLE) {
            el.GetCachedPropertyValue(UIA_ToggleToggleStatePropertyId)
                .ok()
                .and_then(|v| variant_i32(&v))
                .map(|s| {
                    if s == ToggleState_On.0 {
                        ToggleState::On
                    } else if s == ToggleState_Indeterminate.0 {
                        ToggleState::Indeterminate
                    } else {
                        ToggleState::Off
                    }
                })
        } else {
            None
        };

        let expanded = if patterns.has(PatternFlags::EXPAND_COLLAPSE) {
            el.GetCachedPropertyValue(UIA_ExpandCollapseExpandCollapseStatePropertyId)
                .ok()
                .and_then(|v| variant_i32(&v))
                .and_then(|s| {
                    if s == ExpandCollapseState_Expanded.0
                        || s == ExpandCollapseState_PartiallyExpanded.0
                    {
                        Some(true)
                    } else if s == ExpandCollapseState_Collapsed.0 {
                        Some(false)
                    } else {
                        None
                    }
                })
        } else {
            None
        };

        let selected = prop_bool(UIA_SelectionItemIsSelectedPropertyId);

        let table_size = el
            .GetCachedPropertyValue(UIA_GridRowCountPropertyId)
            .ok()
            .and_then(|v| variant_i32(&v))
            .zip(
                el.GetCachedPropertyValue(UIA_GridColumnCountPropertyId)
                    .ok()
                    .and_then(|v| variant_i32(&v)),
            )
            .filter(|&(r, c)| r > 0 && c > 0);

        let cell_pos = el
            .GetCachedPropertyValue(UIA_GridItemRowPropertyId)
            .ok()
            .and_then(|v| variant_i32(&v))
            .zip(
                el.GetCachedPropertyValue(UIA_GridItemColumnPropertyId)
                    .ok()
                    .and_then(|v| variant_i32(&v)),
            );

        let runtime_id = cached_runtime_id(el);
        ElemInfo {
            id: ElemId {
                hwnd,
                runtime_id,
                control_type: ct.0,
                automation_id,
                tree_path,
            },
            role,
            name,
            value,
            bounds,
            enabled,
            offscreen,
            focused,
            selected,
            toggle,
            expanded,
            readonly,
            editable,
            password,
            patterns,
            table_size,
            cell_pos,
        }
    }
}

fn format_number(n: f64) -> String {
    if (n - n.round()).abs() < 1e-9 && n.abs() < 1e15 {
        format!("{}", n.round() as i64)
    } else {
        format!("{n:.4}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_string()
    }
}

fn matches_identity(elem: &ElemId, runtime_id: &[i32], control_type: Option<i32>) -> bool {
    !elem.runtime_id.is_empty()
        && elem.runtime_id == runtime_id
        && Some(elem.control_type) == control_type
}

fn resolve_uia_element(state: &UiaState, elem: &ElemId) -> HResult<IUIAutomationElement> {
    let hwnd = to_hwnd(elem.hwnd);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return Err(HandsError::new(
                Code::WindowNotFound,
                format!("window {} no longer exists", elem.hwnd),
            ));
        }
        let root = state.uia.ElementFromHandle(hwnd).map_err(|e| {
            HandsError::new(Code::StaleRef, format!("window element unavailable: {e}"))
        })?;
        if elem.runtime_id.is_empty() {
            return Err(HandsError::new(
                Code::StaleRef,
                "cannot verify an element without a UIA runtime ID",
            ));
        }

        // Fast path: walk exact cached tree_path using ControlViewWalker and verify RuntimeId.
        if let Ok(walker) = state.uia.ControlViewWalker() {
            let mut cur = root.clone();
            let mut ok = true;
            for &child_idx in &elem.tree_path {
                let mut child = walker.GetFirstChildElement(&cur).ok();
                for _ in 0..child_idx {
                    child = match child {
                        Some(c) => walker.GetNextSiblingElement(&c).ok(),
                        None => None,
                    };
                }
                match child {
                    Some(c) => cur = c,
                    None => {
                        ok = false;
                        break;
                    }
                }
            }
            if ok {
                let rid = cached_runtime_id(&cur);
                if matches_identity(elem, &rid, cur.CurrentControlType().ok().map(|ct| ct.0)) {
                    return Ok(cur);
                }
            }
        }

        // Fallback: single-pass cached subtree scan matching RuntimeId (handles small tree shifts).
        if let Ok(cached_root) = root.BuildUpdatedCache(&state.subtree_cache) {
            if let Some(found) = find_cached_by_runtime_id(&cached_root, &elem.runtime_id) {
                if matches_identity(
                    elem,
                    &cached_runtime_id(&found),
                    found.CurrentControlType().ok().map(|ct| ct.0),
                ) {
                    return Ok(found);
                }
            }
        }

        Err(HandsError::new(
            Code::StaleRef,
            "the element is no longer in the window",
        ))
    }
}

fn find_cached_by_runtime_id(
    el: &IUIAutomationElement,
    target: &[i32],
) -> Option<IUIAutomationElement> {
    if cached_runtime_id(el) == target {
        return Some(el.clone());
    }
    unsafe {
        let kids = el.GetCachedChildren().ok()?;
        let len = kids.Length().ok()?;
        for i in 0..len {
            if let Ok(child) = kids.GetElement(i) {
                if let Some(found) = find_cached_by_runtime_id(&child, target) {
                    return Some(found);
                }
            }
        }
    }
    None
}

fn make_lparam(x: i32, y: i32) -> LPARAM {
    let lo = (x as i16 as u16) as usize;
    let hi = ((y as i16 as u16) as usize) << 16;
    LPARAM((lo | hi) as isize)
}

/// Walks child HWNDs recursively via `ChildWindowFromPointEx` to find the deepest visible enabled child
/// at window-relative `(wx, wy)` and returns `(target_hwnd, client_x, client_y)`.
fn resolve_child_target(top: HWND, wx: i32, wy: i32) -> (HWND, i32, i32) {
    let origin = window_rect(top).map(|r| (r.0, r.1)).unwrap_or((0, 0));
    let screen_pt = POINT {
        x: origin.0 + wx,
        y: origin.1 + wy,
    };
    let mut cur = top;
    let flags = CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT;
    unsafe {
        for _ in 0..16 {
            let mut client_pt = screen_pt;
            if !ScreenToClient(cur, &mut client_pt).as_bool() {
                break;
            }
            let next = ChildWindowFromPointEx(cur, client_pt, flags);
            if next.0.is_null() || next == cur {
                return (cur, client_pt.x, client_pt.y);
            }
            cur = next;
        }
        let mut client_pt = screen_pt;
        if ScreenToClient(cur, &mut client_pt).as_bool() {
            (cur, client_pt.x, client_pt.y)
        } else {
            (cur, wx, wy)
        }
    }
}

fn read_text_pattern(el: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let pat = el
            .GetCurrentPattern(UIA_TextPatternId)
            .and_then(|u| u.cast::<IUIAutomationTextPattern>())
            .ok()?;
        let range = pat.DocumentRange().ok()?;
        range.GetText(-1).ok().map(|b| b.to_string())
    }
}

fn resolve_exe_path(app: &str, system_only: bool) -> Option<PathBuf> {
    let p = PathBuf::from(app);
    if p.is_absolute() && p.is_file() {
        return Some(p);
    }
    if p.is_absolute() || app.contains('\\') || app.contains('/') || app.contains(':') {
        return None;
    }
    let exts: Vec<String> = if p.extension().is_some() {
        vec![String::new()]
    } else {
        vec![".exe".into(), ".com".into(), String::new()]
    };
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(sys) = std::env::var_os("SYSTEMROOT").or_else(|| std::env::var_os("WINDIR")) {
        let root = PathBuf::from(sys);
        dirs.push(root.join("System32"));
        dirs.push(root);
    }
    if !system_only {
        if let Some(path_env) = std::env::var_os("PATH") {
            dirs.extend(std::env::split_paths(&path_env));
        }
    }
    for dir in dirs {
        for ext in &exts {
            let cand = dir.join(format!("{app}{ext}"));
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn quote_win_arg(s: &str) -> String {
    if !s.is_empty() && !s.contains([' ', '\t', '"']) {
        return s.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in s.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            c => {
                if backslashes > 0 {
                    out.push_str(&"\\".repeat(backslashes));
                    backslashes = 0;
                }
                out.push(c);
            }
        }
    }
    if backslashes > 0 {
        out.push_str(&"\\".repeat(backslashes * 2));
    }
    out.push('"');
    out
}

struct GdiCleanup {
    hwnd: HWND,
    screen_dc: HDC,
    mem_dc: HDC,
    bitmap: HBITMAP,
    old_obj: HGDIOBJ,
}

impl Drop for GdiCleanup {
    fn drop(&mut self) {
        unsafe {
            if !self.old_obj.0.is_null() && !self.mem_dc.0.is_null() {
                let _ = SelectObject(self.mem_dc, self.old_obj);
            }
            if !self.bitmap.0.is_null() {
                let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            }
            if !self.mem_dc.0.is_null() {
                let _ = DeleteDC(self.mem_dc);
            }
            if !self.screen_dc.0.is_null() {
                let _ = ReleaseDC(self.hwnd, self.screen_dc);
            }
        }
    }
}

impl Backend for Win32Backend {
    fn grants(&self) -> GrantReport {
        let elevated = is_current_process_elevated();
        let integrity = if elevated { "High" } else { "Medium" }.to_string();
        let mut missing = Vec::new();
        let mut grants = Vec::new();

        match &self.uia {
            Ok(_) => {
                grants.push(GrantRow {
                    name: "UI Automation".into(),
                    ok: true,
                    text: "Windows UI Automation (IUIAutomation) is available".into(),
                });
            }
            Err(e) => {
                let msg = format!("Windows UI Automation could not start: {e}");
                let sug = "Run inside an interactive Windows desktop session.".to_string();
                missing.push(MissingGrant {
                    grant: "ui_automation".into(),
                    message: msg.clone(),
                    suggestion: sug,
                });
                grants.push(GrantRow {
                    name: "UI Automation".into(),
                    ok: false,
                    text: msg,
                });
            }
        }

        let enum_ok = self.list_windows().is_ok();
        if !enum_ok {
            missing.push(MissingGrant {
                grant: "windows".into(),
                message: "EnumWindows failed".into(),
                suggestion: "Check that the helper is running in an interactive desktop session."
                    .into(),
            });
        }
        grants.push(GrantRow {
            name: "Windows".into(),
            ok: enum_ok,
            text: if enum_ok {
                "Win32 EnumWindows lists visible top-level windows (skipping cloaked UWP surfaces)"
                    .into()
            } else {
                "EnumWindows failed".into()
            },
        });

        grants.push(GrantRow {
            name: "Screenshots".into(),
            ok: true,
            text: "PrintWindow (PW_RENDERFULLCONTENT) captures windows in the background without raising them".into(),
        });

        grants.push(GrantRow {
            name: "UIPI / Elevation".into(),
            ok: true,
            text: if elevated {
                "Running elevated (High integrity): can automate standard and elevated windows".into()
            } else {
                "Running as standard user (Medium integrity): can automate standard windows; elevated Administrator windows are isolated by Windows UIPI".into()
            },
        });

        GrantReport {
            missing,
            grants,
            uia_available: self.uia.is_ok(),
            elevated,
            integrity_level: integrity,
        }
    }

    fn list_windows(&self) -> HResult<Vec<WinInfo>> {
        struct Collect {
            fg_hwnd: HWND,
            fg_pid: u32,
            out: Vec<WinInfo>,
        }

        unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let state = &mut *(lparam.0 as *mut Collect);
            if !IsWindowVisible(hwnd).as_bool() {
                return TRUE;
            }
            if is_cloaked(hwnd) {
                return TRUE;
            }
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let title = window_text(hwnd);
            if (ex_style & WS_EX_TOOLWINDOW.0) != 0 && title.is_empty() {
                return TRUE;
            }
            let minimized = IsIconic(hwnd).as_bool();
            let rect = window_rect(hwnd);
            if !minimized && rect.is_none() {
                return TRUE;
            }
            if title.is_empty() && rect.is_none() {
                return TRUE;
            }
            let mut pid = 0u32;
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == std::process::id() {
                return TRUE;
            }
            let app = process_image_name(pid).unwrap_or_else(|| format!("pid-{pid}"));
            let owner = GetWindow(hwnd, GW_OWNER).unwrap_or_default();
            let class = window_class(hwnd);
            let dialog = !owner.0.is_null() || class == "#32770";
            let focused = hwnd == state.fg_hwnd || (state.fg_pid != 0 && pid == state.fg_pid);
            state.out.push(WinInfo {
                hwnd: from_hwnd(hwnd),
                pid,
                title,
                app,
                rect,
                visible: !minimized,
                minimized,
                focused,
                dialog,
                elevated: is_pid_elevated(pid),
            });
            TRUE
        }

        unsafe {
            let fg_hwnd = GetForegroundWindow();
            let mut fg_pid = 0u32;
            if !fg_hwnd.0.is_null() {
                let _ = GetWindowThreadProcessId(fg_hwnd, Some(&mut fg_pid));
            }
            let mut ctx = Collect {
                fg_hwnd,
                fg_pid,
                out: Vec::new(),
            };
            EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut Collect as isize))
                .map_err(|e| action_failed("EnumWindows", e))?;
            Ok(ctx.out)
        }
    }

    fn foreground_state(&self) -> ForegroundState {
        unsafe {
            let fg_hwnd = GetForegroundWindow();
            let mut fg_pid = 0u32;
            if !fg_hwnd.0.is_null() {
                let _ = GetWindowThreadProcessId(fg_hwnd, Some(&mut fg_pid));
            }
            let mut lii = LASTINPUTINFO {
                cbSize: core::mem::size_of::<LASTINPUTINFO>() as u32,
                dwTime: 0,
            };
            let idle_ms = if GetLastInputInfo(&mut lii).as_bool() {
                let now = GetTickCount();
                now.wrapping_sub(lii.dwTime) as u64
            } else {
                0
            };
            ForegroundState {
                hwnd: from_hwnd(fg_hwnd),
                pid: fg_pid,
                idle_ms,
            }
        }
    }

    fn process_start_time(&self, pid: u32) -> Option<u64> {
        if pid == 0 {
            return None;
        }
        unsafe {
            let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut create = FILETIME::default();
            let mut exit = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            let ok = GetProcessTimes(proc, &mut create, &mut exit, &mut kernel, &mut user).is_ok();
            let _ = CloseHandle(proc);
            if !ok {
                return None;
            }
            Some(((create.dwHighDateTime as u64) << 32) | (create.dwLowDateTime as u64))
        }
    }

    fn parent_pid(&self, pid: u32) -> Option<u32> {
        if pid == 0 {
            return None;
        }
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
            let mut entry = PROCESSENTRY32W {
                dwSize: core::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut found = None;
            if Process32FirstW(snap, &mut entry).is_ok() {
                loop {
                    if entry.th32ProcessID == pid {
                        found = Some(entry.th32ParentProcessID);
                        break;
                    }
                    if Process32NextW(snap, &mut entry).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
            found
        }
    }

    fn walk_tree(
        &self,
        hwnd: i64,
        root: Option<&ElemId>,
        max_depth: usize,
        max_nodes: usize,
    ) -> HResult<UiTree> {
        let state = self.uia()?;
        let win_hwnd = to_hwnd(hwnd);
        let win_origin = window_rect(win_hwnd).map(|r| (r.0, r.1)).unwrap_or((0, 0));

        let cached_root = unsafe {
            if let Some(root_id) = root {
                let el = resolve_uia_element(state, root_id)?;
                el.BuildUpdatedCache(&state.subtree_cache).map_err(|e| {
                    HandsError::new(
                        Code::StaleRef,
                        format!("could not read cached UIA subtree: {e}"),
                    )
                })?
            } else {
                state
                    .uia
                    .ElementFromHandleBuildCache(win_hwnd, &state.subtree_cache)
                    .map_err(|e| {
                        HandsError::new(
                            Code::NotSupported,
                            format!(
                                "window {hwnd} exposed no UI Automation tree (if it is elevated, Windows UIPI blocks standard-user access): {e}"
                            ),
                        )
                    })?
            }
        };

        let base_path = root.map(|r| r.tree_path.clone()).unwrap_or_default();
        let mut tree = UiTree::default();

        #[allow(clippy::too_many_arguments)]
        fn walk_cached(
            el: &IUIAutomationElement,
            hwnd: i64,
            win_origin: (i32, i32),
            path: Vec<usize>,
            depth: usize,
            max_depth: usize,
            max_nodes: usize,
            tree: &mut UiTree,
        ) -> usize {
            let idx = tree.nodes.len();
            let info = extract_cached_info(el, hwnd, win_origin, path.clone());
            tree.nodes.push(UiNode { info, kids: vec![] });
            if depth >= max_depth || tree.nodes.len() >= max_nodes {
                return idx;
            }
            unsafe {
                if let Ok(kids) = el.GetCachedChildren() {
                    let len = kids.Length().unwrap_or(0);
                    let mut child_indices = Vec::with_capacity(len.max(0) as usize);
                    for i in 0..len {
                        if tree.nodes.len() >= max_nodes {
                            break;
                        }
                        if let Ok(child) = kids.GetElement(i) {
                            let mut cpath = path.clone();
                            cpath.push(i as usize);
                            let cidx = walk_cached(
                                &child,
                                hwnd,
                                win_origin,
                                cpath,
                                depth + 1,
                                max_depth,
                                max_nodes,
                                tree,
                            );
                            child_indices.push(cidx);
                        }
                    }
                    tree.nodes[idx].kids = child_indices;
                }
            }
            idx
        }

        walk_cached(
            &cached_root,
            hwnd,
            win_origin,
            base_path.clone(),
            0,
            max_depth,
            max_nodes,
            &mut tree,
        );

        // Fallback for custom providers that do not populate GetCachedChildren on TreeScope_Subtree:
        // walk with ControlViewWalker + element_cache (still 1 COM call per node instead of ~15).
        if tree.nodes.len() == 1 && max_depth > 0 {
            if let Ok(walker) = unsafe { state.uia.ControlViewWalker() } {
                #[allow(clippy::too_many_arguments)]
                fn walk_with_walker(
                    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
                    cache: &IUIAutomationCacheRequest,
                    el: &IUIAutomationElement,
                    parent_idx: usize,
                    hwnd: i64,
                    win_origin: (i32, i32),
                    path: &[usize],
                    depth: usize,
                    max_depth: usize,
                    max_nodes: usize,
                    tree: &mut UiTree,
                ) {
                    if depth >= max_depth || tree.nodes.len() >= max_nodes {
                        return;
                    }
                    let mut child =
                        unsafe { walker.GetFirstChildElementBuildCache(el, cache).ok() };
                    let mut ord = 0usize;
                    let mut kids = Vec::new();
                    while let Some(c) = child {
                        if tree.nodes.len() >= max_nodes {
                            break;
                        }
                        let mut cpath = path.to_vec();
                        cpath.push(ord);
                        let cidx = tree.nodes.len();
                        let info = extract_cached_info(&c, hwnd, win_origin, cpath.clone());
                        tree.nodes.push(UiNode { info, kids: vec![] });
                        kids.push(cidx);
                        walk_with_walker(
                            walker,
                            cache,
                            &c,
                            cidx,
                            hwnd,
                            win_origin,
                            &cpath,
                            depth + 1,
                            max_depth,
                            max_nodes,
                            tree,
                        );
                        child = unsafe { walker.GetNextSiblingElementBuildCache(&c, cache).ok() };
                        ord += 1;
                    }
                    tree.nodes[parent_idx].kids = kids;
                }
                walk_with_walker(
                    &walker,
                    &state.element_cache,
                    &cached_root,
                    0,
                    hwnd,
                    win_origin,
                    &base_path,
                    0,
                    max_depth,
                    max_nodes,
                    &mut tree,
                );
            }
        }
        Ok(tree)
    }

    fn probe_element(&self, elem: &ElemId) -> HResult<ElemInfo> {
        let state = self.uia()?;
        let live = resolve_uia_element(state, elem)?;
        let cached = unsafe {
            live.BuildUpdatedCache(&state.element_cache)
                .map_err(|e| HandsError::new(Code::StaleRef, format!("element gone: {e}")))?
        };
        let win_origin = window_rect(to_hwnd(elem.hwnd))
            .map(|r| (r.0, r.1))
            .unwrap_or((0, 0));
        Ok(extract_cached_info(
            &cached,
            elem.hwnd,
            win_origin,
            elem.tree_path.clone(),
        ))
    }

    fn element_at_point(&self, hwnd: i64, x: i32, y: i32) -> HResult<Option<ElemInfo>> {
        let state = self.uia()?;
        let target_hwnd = to_hwnd(hwnd);
        let origin = window_rect(target_hwnd)
            .map(|r| (r.0, r.1))
            .unwrap_or((0, 0));
        let pt = POINT {
            x: origin.0 + x,
            y: origin.1 + y,
        };
        let mut target_pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(target_hwnd, Some(&mut target_pid));
            let Ok(el) = state
                .uia
                .ElementFromPointBuildCache(pt, &state.element_cache)
            else {
                return Ok(None);
            };
            // Reject elements from an occluding foreground window (different PID or top-level HWND).
            if target_pid != 0 {
                if let Ok(el_pid) = el.CurrentProcessId() {
                    if el_pid as u32 != target_pid {
                        return Ok(None);
                    }
                }
            }
            let mut belongs = el
                .CurrentNativeWindowHandle()
                .map(|h| h == target_hwnd)
                .unwrap_or(false);
            if !belongs {
                if let Ok(walker) = state.uia.RawViewWalker() {
                    let mut cur = el.clone();
                    for _ in 0..32 {
                        let Ok(parent) = walker.GetParentElement(&cur) else {
                            break;
                        };
                        if parent
                            .CurrentNativeWindowHandle()
                            .map(|h| h == target_hwnd)
                            .unwrap_or(false)
                        {
                            belongs = true;
                            break;
                        }
                        cur = parent;
                    }
                }
            }
            if !belongs {
                return Ok(None);
            }
            Ok(Some(extract_cached_info(&el, hwnd, origin, vec![])))
        }
    }

    fn invoke_element(&self, elem: &ElemId, count: i64) -> HResult<String> {
        let check = self.action_guard(elem.hwnd);
        let state = self.uia()?;
        let el = resolve_uia_element(state, elem)?;
        let times = count.max(1);
        unsafe {
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_InvokePatternId)
                .and_then(|u| u.cast::<IUIAutomationInvokePattern>())
            {
                for _ in 0..times {
                    check()?;
                    pat.Invoke().map_err(|e| {
                        HandsError::new(Code::ActionFailed, format!("Invoke failed: {e}"))
                            .retry(Retry::Never)
                    })?;
                }
                return Ok("uia_invoke".into());
            }
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_TogglePatternId)
                .and_then(|u| u.cast::<IUIAutomationTogglePattern>())
            {
                for _ in 0..times {
                    check()?;
                    pat.Toggle().map_err(|e| {
                        HandsError::new(Code::ActionFailed, format!("Toggle failed: {e}"))
                            .retry(Retry::Never)
                    })?;
                }
                return Ok("uia_toggle".into());
            }
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_SelectionItemPatternId)
                .and_then(|u| u.cast::<IUIAutomationSelectionItemPattern>())
            {
                for _ in 0..times {
                    check()?;
                    pat.Select().map_err(|e| {
                        HandsError::new(Code::ActionFailed, format!("Select failed: {e}"))
                            .retry(Retry::Never)
                    })?;
                }
                return Ok("uia_selection_item".into());
            }
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_ExpandCollapsePatternId)
                .and_then(|u| u.cast::<IUIAutomationExpandCollapsePattern>())
            {
                for _ in 0..times {
                    let before = expanded(&pat)
                        .ok_or_else(|| unverified("cannot determine expansion state"))?;
                    set_expanded(&pat, !before, &check)?;
                }
                return Ok("uia_expand_collapse".into());
            }
        }
        // Fallback: background PostMessageW click at element center without SetForegroundWindow.
        let info = self.probe_element(elem)?;
        let Some((x, y, bw, bh)) = info.bounds else {
            return Err(HandsError::new(
                Code::NotSupported,
                "element has no UIA invoke pattern and reports no bounds",
            )
            .retry(Retry::Never));
        };
        check()?;
        self.post_click_at(elem.hwnd, x + bw / 2, y + bh / 2, "left", times)
    }

    fn post_click_at(
        &self,
        hwnd: i64,
        x: i32,
        y: i32,
        button: &str,
        count: i64,
    ) -> HResult<String> {
        let check = self.action_guard(hwnd);
        let top = to_hwnd(hwnd);
        let times = count.clamp(1, 3);
        unsafe {
            if !IsWindow(top).as_bool() {
                return Err(HandsError::new(
                    Code::WindowNotFound,
                    format!("window {hwnd} no longer exists"),
                ));
            }
            let (h, cx, cy) = resolve_child_target(top, x, y);
            let lp = make_lparam(cx, cy);
            let (down, up, mask) = if button == "right" {
                (WM_RBUTTONDOWN, WM_RBUTTONUP, WPARAM(MK_RBUTTON_FLAG))
            } else {
                (WM_LBUTTONDOWN, WM_LBUTTONUP, WPARAM(MK_LBUTTON_FLAG))
            };
            for i in 0..times {
                let msg_down = if i == 1 && button == "left" {
                    WM_LBUTTONDBLCLK
                } else {
                    down
                };
                check()?;
                PostMessageW(h, msg_down, mask, lp).map_err(|e| {
                    HandsError::new(
                        Code::PermissionDenied,
                        format!("PostMessageW click blocked (possibly by UIPI): {e}"),
                    )
                    .retry(Retry::Never)
                })?;
                PostMessageW(h, up, WPARAM(0), lp).map_err(|e| {
                    HandsError::new(Code::ActionFailed, format!("PostMessageW up failed: {e}"))
                        .retry(Retry::Never)
                })?;
                if i + 1 < times {
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
        }
        Ok(format!("post_message_{button}"))
    }

    fn set_value(&self, elem: &ElemId, value: &str) -> HResult<(String, String)> {
        let check = self.action_guard(elem.hwnd);
        let state = self.uia()?;
        let el = resolve_uia_element(state, elem)?;
        unsafe {
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_RangeValuePatternId)
                .and_then(|u| u.cast::<IUIAutomationRangeValuePattern>())
            {
                if let Ok(num) = value.trim().parse::<f64>() {
                    return observe_change(
                        || pat.CurrentValue().ok().map(format_number),
                        |_| {
                            check()?;
                            pat.SetValue(num)
                                .map_err(|e| action_failed("RangeValuePattern::SetValue", e))
                        },
                    );
                }
            }
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_ValuePatternId)
                .and_then(|u| u.cast::<IUIAutomationValuePattern>())
            {
                return observe_change(
                    || pat.CurrentValue().ok().map(|b| b.to_string()),
                    |_| {
                        let bstr = BSTR::from(value);
                        check()?;
                        pat.SetValue(&bstr)
                            .map_err(|e| action_failed("ValuePattern::SetValue", e))
                    },
                );
            }
        }
        Err(HandsError::new(
            Code::NotSupported,
            "element supports neither UIA ValuePattern nor RangeValuePattern",
        )
        .retry(Retry::Never))
    }

    fn type_text(&self, elem: &ElemId, text: &str) -> HResult<(String, String)> {
        let check = self.action_guard(elem.hwnd);
        let state = self.uia()?;
        let el = resolve_uia_element(state, elem)?;
        unsafe {
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_ValuePatternId)
                .and_then(|u| u.cast::<IUIAutomationValuePattern>())
            {
                return observe_change(
                    || pat.CurrentValue().ok().map(|b| b.to_string()),
                    |before| {
                        let combined = format!("{before}{text}");
                        let bstr = BSTR::from(combined.as_str());
                        check()?;
                        pat.SetValue(&bstr)
                            .map_err(|e| action_failed("ValuePattern::SetValue", e))
                    },
                );
            }
            // Fallback: background WM_CHAR targeting the control's own HWND when available.
            // Verify readable value or TextPattern BEFORE mutating the control so we never blind-type.
            let before = self
                .probe_element(elem)
                .ok()
                .and_then(|i| i.value)
                .or_else(|| read_text_pattern(&el))
                .ok_or_else(|| {
                    HandsError::new(
                        Code::NotSupported,
                        "control supports neither UIA ValuePattern nor TextPattern for readback; refusing blind WM_CHAR",
                    )
                    .retry(Retry::Never)
                })?;
            let h = el
                .CurrentNativeWindowHandle()
                .ok()
                .filter(|nh| !nh.0.is_null())
                .unwrap_or_else(|| to_hwnd(elem.hwnd));
            for unit in text.encode_utf16() {
                check()?;
                PostMessageW(h, WM_CHAR, WPARAM(unit as usize), LPARAM(1)).map_err(|e| {
                    HandsError::new(
                        Code::PermissionDenied,
                        format!("PostMessageW WM_CHAR failed: {e}"),
                    )
                    .retry(Retry::Never)
                })?;
            }
            std::thread::sleep(Duration::from_millis(30));
            let after = self
                .probe_element(elem)
                .ok()
                .and_then(|i| i.value)
                .or_else(|| read_text_pattern(&el))
                .ok_or_else(|| {
                    HandsError::new(
                        Code::ActionFailed,
                        "posted WM_CHAR in background, but the control did not expose a readable value for readback",
                    )
                    .retry(Retry::Never)
                })?;
            Ok((before, after))
        }
    }

    fn press_keys(&self, elem: &ElemId, keys: &[KeySpec]) -> HResult<PressOutcome> {
        let check = self.action_guard(elem.hwnd);
        let state = self.uia()?;
        let el = resolve_uia_element(state, elem)?;
        let before_val = unsafe {
            el.GetCurrentPattern(UIA_ValuePatternId)
                .and_then(|u| u.cast::<IUIAutomationValuePattern>())
                .ok()
                .and_then(|p| p.CurrentValue().ok().map(|b| b.to_string()))
        };
        let mut actions = Vec::new();
        let mut method = "uia_pattern";
        let h = unsafe {
            el.CurrentNativeWindowHandle()
                .ok()
                .filter(|nh| !nh.0.is_null())
                .unwrap_or_else(|| to_hwnd(elem.hwnd))
        };

        for k in keys {
            let no_mods = !k.ctrl && !k.alt && !k.win;
            if no_mods && matches!(k.key.as_str(), "return" | "enter" | "kp_enter") {
                if let Ok(pat) = unsafe {
                    el.GetCurrentPattern(UIA_InvokePatternId)
                        .and_then(|u| u.cast::<IUIAutomationInvokePattern>())
                } {
                    check()?;
                    unsafe { pat.Invoke() }.map_err(|e| action_failed("Invoke", e))?;
                    actions.push("invoke".into());
                    continue;
                }
            }
            if no_mods && k.key == "space" {
                if let Ok(pat) = unsafe {
                    el.GetCurrentPattern(UIA_TogglePatternId)
                        .and_then(|u| u.cast::<IUIAutomationTogglePattern>())
                } {
                    check()?;
                    unsafe { pat.Toggle() }.map_err(|e| action_failed("Toggle", e))?;
                    actions.push("toggle".into());
                    continue;
                }
            }
            if no_mods && k.key == "backspace" {
                if let Ok(pat) = unsafe {
                    el.GetCurrentPattern(UIA_ValuePatternId)
                        .and_then(|u| u.cast::<IUIAutomationValuePattern>())
                } {
                    let mut s = unsafe { pat.CurrentValue() }
                        .map_err(|_| unverified("could not read the control before backspace"))?
                        .to_string();
                    s.pop();
                    let bstr = BSTR::from(s.as_str());
                    check()?;
                    unsafe { pat.SetValue(&bstr) }
                        .map_err(|e| action_failed("ValuePattern::SetValue", e))?;
                    actions.push("backspace".into());
                    continue;
                }
            }
            // Background PostMessageW cannot synthesize global modifier chords reliably.
            if !no_mods || (k.shift && k.key.chars().count() != 1) {
                return Err(HandsError::new(
                    Code::NotSupported,
                    format!(
                        "modifier chord {} is not supported in background PostMessageW",
                        k.raw
                    ),
                )
                .retry(Retry::Never));
            }
            // Background PostMessageW WM_KEYDOWN/WM_CHAR/WM_KEYUP without SetForegroundWindow.
            method = "post_message_key";
            unsafe {
                if no_mods && k.key.chars().count() == 1 {
                    let ch = k.raw.chars().last().unwrap_or(' ');
                    let ch = if k.shift {
                        ch.to_uppercase().next().unwrap_or(ch)
                    } else {
                        ch
                    };
                    for unit in ch.to_string().encode_utf16() {
                        check()?;
                        PostMessageW(h, WM_CHAR, WPARAM(unit as usize), LPARAM(1)).map_err(
                            |e| {
                                HandsError::new(
                                    Code::PermissionDenied,
                                    format!("PostMessageW WM_CHAR failed: {e}"),
                                )
                                .retry(Retry::Never)
                            },
                        )?;
                    }
                    actions.push(k.raw.clone());
                } else if let Some(vk) = guard::key_to_vk(&k.key) {
                    check()?;
                    PostMessageW(h, WM_KEYDOWN, WPARAM(vk as usize), LPARAM(1)).map_err(|e| {
                        HandsError::new(
                            Code::PermissionDenied,
                            format!("PostMessageW WM_KEYDOWN failed: {e}"),
                        )
                        .retry(Retry::Never)
                    })?;
                    PostMessageW(
                        h,
                        WM_KEYUP,
                        WPARAM(vk as usize),
                        LPARAM(0xC000_0001_u32 as isize),
                    )
                    .map_err(|e| {
                        HandsError::new(
                            Code::ActionFailed,
                            format!("PostMessageW WM_KEYUP failed: {e}"),
                        )
                        .retry(Retry::Never)
                    })?;
                    actions.push(k.raw.clone());
                } else {
                    return Err(HandsError::new(
                        Code::NotSupported,
                        format!("unsupported key {}", k.raw),
                    )
                    .retry(Retry::Never));
                }
            }
        }

        let after_val = unsafe {
            el.GetCurrentPattern(UIA_ValuePatternId)
                .and_then(|u| u.cast::<IUIAutomationValuePattern>())
                .ok()
                .and_then(|p| p.CurrentValue().ok().map(|b| b.to_string()))
        };
        let changed =
            matches!((&before_val, &after_val), (Some(before), Some(after)) if before != after);
        Ok(PressOutcome {
            value: after_val,
            changed,
            actions,
            method: method.into(),
        })
    }

    fn toggle_element(&self, elem: &ElemId) -> HResult<(bool, bool, String)> {
        let check = self.action_guard(elem.hwnd);
        let state = self.uia()?;
        let el = resolve_uia_element(state, elem)?;
        unsafe {
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_TogglePatternId)
                .and_then(|u| u.cast::<IUIAutomationTogglePattern>())
            {
                let (before, after) = observe_change(
                    || {
                        let state = pat.CurrentToggleState().ok()?;
                        if state == ToggleState_On {
                            Some(true)
                        } else if state == ToggleState_Off {
                            Some(false)
                        } else {
                            None
                        }
                    },
                    |_| {
                        check()?;
                        pat.Toggle().map_err(|e| action_failed("Toggle", e))
                    },
                )?;
                return Ok((before, after, "uia_toggle".into()));
            }
            if let Ok(pat) = el
                .GetCurrentPattern(UIA_ExpandCollapsePatternId)
                .and_then(|u| u.cast::<IUIAutomationExpandCollapsePattern>())
            {
                let (before, after) = observe_change(
                    || expanded(&pat),
                    |before| {
                        check()?;
                        if *before {
                            pat.Collapse()
                        } else {
                            pat.Expand()
                        }
                        .map_err(|e| action_failed("ExpandCollapse", e))
                    },
                )?;
                return Ok((before, after, "uia_expand_collapse".into()));
            }
        }
        Err(HandsError::new(
            Code::NotSupported,
            "element supports neither TogglePattern nor ExpandCollapsePattern",
        )
        .retry(Retry::Never))
    }

    fn expand_menu(&self, elem: &ElemId) -> HResult<bool> {
        let check = self.action_guard(elem.hwnd);
        let el = resolve_uia_element(self.uia()?, elem)?;
        let pat = unsafe { el.GetCurrentPattern(UIA_ExpandCollapsePatternId) }
            .and_then(|u| u.cast::<IUIAutomationExpandCollapsePattern>())
            .map_err(|_| HandsError::new(Code::NotSupported, "menu item has no submenu"))?;
        set_expanded(&pat, true, &check)
    }

    fn collapse_menu(&self, elem: &ElemId) -> HResult<()> {
        let check = self.action_guard(elem.hwnd);
        let el = resolve_uia_element(self.uia()?, elem)?;
        let pat = unsafe { el.GetCurrentPattern(UIA_ExpandCollapsePatternId) }
            .and_then(|u| u.cast::<IUIAutomationExpandCollapsePattern>())
            .map_err(|_| HandsError::new(Code::NotSupported, "menu item has no submenu"))?;
        set_expanded(&pat, false, &check).map(|_| ())
    }

    fn select_option(&self, elem: &ElemId, option: &str) -> HResult<(String, bool, String)> {
        let check = self.action_guard(elem.hwnd);
        let state = self.uia()?;
        let el = resolve_uia_element(state, elem)?;
        let expander = unsafe { el.GetCurrentPattern(UIA_ExpandCollapsePatternId) }
            .and_then(|u| u.cast::<IUIAutomationExpandCollapsePattern>())
            .ok();
        let expanded_here = if let Some(exp) = &expander {
            set_expanded(exp, true, &check)?
        } else {
            false
        };
        let select = || {
            if expanded_here {
                crate::cancel::pause(Duration::from_millis(60));
                check()?;
            }
            const DEPTH: usize = 30;
            const LIMIT: usize = 6000;
            let sub = self.walk_tree(elem.hwnd, Some(elem), DEPTH, LIMIT)?;
            if sub.nodes.len() >= LIMIT
                || sub
                    .nodes
                    .iter()
                    .any(|n| n.info.id.tree_path.len() >= elem.tree_path.len() + DEPTH)
            {
                return Err(HandsError::new(
                    Code::AmbiguousTarget,
                    "cannot verify a unique option in a truncated list",
                )
                .retry(Retry::Never));
            }
            let item = choose_option(&sub, option)?;
            let item_el = resolve_uia_element(state, &item.id)?;
            let (how, selected) = unsafe {
                if let Ok(sel) = item_el
                    .GetCurrentPattern(UIA_SelectionItemPatternId)
                    .and_then(|u| u.cast::<IUIAutomationSelectionItemPattern>())
                {
                    check()?;
                    sel.Select()
                        .map_err(|e| action_failed("SelectionItemPattern::Select", e))?;
                    (
                        "uia_selection_item",
                        sel.CurrentIsSelected().ok().map(|v| v.as_bool()),
                    )
                } else if let Ok(inv) = item_el
                    .GetCurrentPattern(UIA_InvokePatternId)
                    .and_then(|u| u.cast::<IUIAutomationInvokePattern>())
                {
                    check()?;
                    inv.Invoke().map_err(|e| action_failed("Invoke", e))?;
                    ("uia_invoke", None)
                } else {
                    return Err(HandsError::new(
                        Code::NotSupported,
                        "matching option supports neither SelectionItemPattern nor InvokePattern",
                    )
                    .retry(Retry::Never));
                }
            };
            let shown = verified_selection(item, selected, || {
                self.probe_element(elem).ok().and_then(|i| i.value)
            })?;
            Ok((shown, true, how.into()))
        };
        let result = select();
        if let Some(exp) = expander.filter(|_| expanded_here) {
            // Clean up our own expansion on both success and error, unless
            // the user or cancellation has taken back control.
            let cleanup = set_expanded(&exp, false, &check);
            if result.is_ok() {
                cleanup?;
            }
        }
        result
    }

    fn scroll_element(
        &self,
        elem: &ElemId,
        direction: &str,
        amount: i64,
    ) -> HResult<(String, bool)> {
        let check = self.action_guard(elem.hwnd);
        let state = self.uia()?;
        // Keep the original control for the wheel fallback when no ancestor supports ScrollPattern.
        let el = resolve_uia_element(state, elem)?;
        let mut cur = el.clone();
        let walker = unsafe { state.uia.ControlViewWalker().ok() };
        let mut scroll_pat: Option<IUIAutomationScrollPattern> = None;
        for _ in 0..10 {
            if let Ok(pat) = unsafe {
                cur.GetCurrentPattern(UIA_ScrollPatternId)
                    .and_then(|u| u.cast::<IUIAutomationScrollPattern>())
            } {
                scroll_pat = Some(pat);
                break;
            }
            let Some(w) = &walker else { break };
            match unsafe { w.GetParentElement(&cur) } {
                Ok(parent) => cur = parent,
                Err(_) => break,
            }
        }
        if let Some(pat) = scroll_pat {
            let notches = amount.clamp(1, 50);
            let (h_amt, v_amt) = match direction {
                "up" => (ScrollAmount_NoAmount, ScrollAmount_SmallDecrement),
                "down" => (ScrollAmount_NoAmount, ScrollAmount_SmallIncrement),
                "left" => (ScrollAmount_SmallDecrement, ScrollAmount_NoAmount),
                "right" => (ScrollAmount_SmallIncrement, ScrollAmount_NoAmount),
                _ => (ScrollAmount_NoAmount, ScrollAmount_NoAmount),
            };
            let vertical = direction == "up" || direction == "down";
            let (large_h, large_v) = match direction {
                "up" => (ScrollAmount_NoAmount, ScrollAmount_LargeDecrement),
                "down" => (ScrollAmount_NoAmount, ScrollAmount_LargeIncrement),
                "left" => (ScrollAmount_LargeDecrement, ScrollAmount_NoAmount),
                "right" => (ScrollAmount_LargeIncrement, ScrollAmount_NoAmount),
                _ => (ScrollAmount_NoAmount, ScrollAmount_NoAmount),
            };
            let steps = if notches >= 5 { notches / 3 } else { notches };
            let (sh, sv) = if notches >= 5 {
                (large_h, large_v)
            } else {
                (h_amt, v_amt)
            };
            let (before, after) = observe_change(
                || unsafe {
                    let percent = if vertical {
                        pat.CurrentVerticalScrollPercent()
                    } else {
                        pat.CurrentHorizontalScrollPercent()
                    }
                    .ok()?;
                    (0.0..=100.0).contains(&percent).then_some(percent)
                },
                |_| {
                    for _ in 0..steps.max(1) {
                        check()?;
                        unsafe { pat.Scroll(sh, sv) }.map_err(|e| action_failed("Scroll", e))?;
                    }
                    Ok(())
                },
            )?;
            let changed = (after - before).abs() > 1e-4;
            return Ok((format!("{}%", format_number(after)), changed));
        }

        // Fallback: background WM_MOUSEWHEEL / WM_MOUSEHWHEEL targeting the control's own HWND.
        let top = to_hwnd(elem.hwnd);
        let h = unsafe {
            el.CurrentNativeWindowHandle()
                .ok()
                .filter(|nh| !nh.0.is_null())
                .unwrap_or(top)
        };
        let delta: i16 = match direction {
            "up" | "right" => (WHEEL_DELTA as i32 * amount.clamp(1, 20) as i32) as i16,
            _ => (-(WHEEL_DELTA as i32) * amount.clamp(1, 20) as i32) as i16,
        };
        let msg = if direction == "left" || direction == "right" {
            WM_MOUSEHWHEEL
        } else {
            WM_MOUSEWHEEL
        };
        let wparam = WPARAM(((delta as u16) as usize) << 16);
        let rect = window_rect(h).unwrap_or((0, 0, 200, 200));
        let lp = make_lparam(rect.0 + rect.2 / 2, rect.1 + rect.3 / 2);
        unsafe {
            check()?;
            PostMessageW(h, msg, wparam, lp).map_err(|e| {
                HandsError::new(
                    Code::PermissionDenied,
                    format!("PostMessageW wheel failed: {e}"),
                )
                .retry(Retry::Never)
            })?;
        }
        Err(unverified(
            "wheel message posted without a readable scroll position",
        ))
    }

    fn drag_points(
        &self,
        hwnd: i64,
        x: i32,
        y: i32,
        x2: i32,
        y2: i32,
        steps: i32,
    ) -> HResult<String> {
        let check = self.action_guard(hwnd);
        let top = to_hwnd(hwnd);
        let steps = steps.clamp(1, 100);
        unsafe {
            if !IsWindow(top).as_bool() {
                return Err(HandsError::new(
                    Code::WindowNotFound,
                    format!("window {hwnd} no longer exists"),
                ));
            }
            let (h, sx, sy) = resolve_child_target(top, x, y);
            let origin = window_rect(top).map(|r| (r.0, r.1)).unwrap_or((0, 0));
            let mut end_pt = POINT {
                x: origin.0 + x2,
                y: origin.1 + y2,
            };
            let (ex, ey) = if ScreenToClient(h, &mut end_pt).as_bool() {
                (end_pt.x, end_pt.y)
            } else {
                (sx + (x2 - x), sy + (y2 - y))
            };
            check()?;
            PostMessageW(
                h,
                WM_LBUTTONDOWN,
                WPARAM(MK_LBUTTON_FLAG),
                make_lparam(sx, sy),
            )
            .map_err(|e| {
                HandsError::new(
                    Code::PermissionDenied,
                    format!("PostMessageW drag start blocked: {e}"),
                )
                .retry(Retry::Never)
            })?;
            let mut last = make_lparam(sx, sy);
            let movement = (1..=steps).try_for_each(|i| {
                check()?;
                let t = i as f64 / steps as f64;
                let mx = sx + ((ex - sx) as f64 * t).round() as i32;
                let my = sy + ((ey - sy) as f64 * t).round() as i32;
                let pos = make_lparam(mx, my);
                PostMessageW(h, WM_MOUSEMOVE, WPARAM(MK_LBUTTON_FLAG), pos)
                    .map_err(|e| action_failed("PostMessageW drag move", e))?;
                last = pos;
                std::thread::sleep(Duration::from_millis(8));
                Ok(())
            });
            // Release at the last delivered point even when the loop stopped early.
            PostMessageW(h, WM_LBUTTONUP, WPARAM(0), last)
                .map_err(|e| action_failed("PostMessageW drag end", e))?;
            movement?;
        }
        Ok("post_message_drag".into())
    }

    fn capture_window(&self, hwnd: i64) -> HResult<Image> {
        let h = to_hwnd(hwnd);
        unsafe {
            if !IsWindow(h).as_bool() {
                return Err(HandsError::new(
                    Code::WindowNotFound,
                    format!("window {hwnd} no longer exists"),
                ));
            }
            let mut rect = RECT::default();
            if GetWindowRect(h, &mut rect).is_err() {
                return Err(HandsError::new(
                    Code::NotSupported,
                    format!("cannot read bounds of window {hwnd}"),
                ));
            }
            let w = (rect.right - rect.left).max(0) as u32;
            let h_px = (rect.bottom - rect.top).max(0) as u32;
            if w == 0 || h_px == 0 {
                return Err(HandsError::new(
                    Code::NotSupported,
                    format!("window {hwnd} has zero size (it may be minimized)"),
                ));
            }

            let screen_dc = GetDC(HWND::default());
            if screen_dc.0.is_null() {
                return Err(HandsError::new(Code::EngineError, "GetDC failed"));
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.0.is_null() {
                let _ = ReleaseDC(HWND::default(), screen_dc);
                return Err(HandsError::new(
                    Code::EngineError,
                    "CreateCompatibleDC failed",
                ));
            }

            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: core::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w as i32,
                    biHeight: -(h_px as i32), // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };

            let mut bits: *mut core::ffi::c_void = core::ptr::null_mut();
            let bitmap = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
                .map_err(|e| {
                    let _ = DeleteDC(mem_dc);
                    let _ = ReleaseDC(HWND::default(), screen_dc);
                    HandsError::new(Code::EngineError, format!("CreateDIBSection failed: {e}"))
                })?;
            let old_obj = SelectObject(mem_dc, HGDIOBJ(bitmap.0));
            let _guard = GdiCleanup {
                hwnd: HWND::default(),
                screen_dc,
                mem_dc,
                bitmap,
                old_obj,
            };

            // PrintWindow with PW_RENDERFULLCONTENT captures occluded/background windows cleanly.
            let mut ok =
                PrintWindow(h, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT_FLAG)).as_bool();
            if !ok {
                ok = PrintWindow(h, mem_dc, PRINT_WINDOW_FLAGS(0)).as_bool();
            }
            if !ok {
                let win_dc = GetDC(h);
                if !win_dc.0.is_null() {
                    ok = BitBlt(mem_dc, 0, 0, w as i32, h_px as i32, win_dc, 0, 0, SRCCOPY).is_ok();
                    let _ = ReleaseDC(h, win_dc);
                }
            }
            if !ok || bits.is_null() {
                return Err(HandsError::new(
                    Code::NotSupported,
                    format!("PrintWindow could not capture window {hwnd}"),
                ));
            }

            let byte_len = (w as usize) * (h_px as usize) * 4;
            let src = core::slice::from_raw_parts(bits as *const u8, byte_len);
            let mut rgba = vec![0u8; byte_len];
            // PrintWindow(PW_RENDERFULLCONTENT) into a 32-bit BI_RGB DIB writes alpha=255 for DWM
            // titlebar pixels while GDI client controls leave alpha=0; always force opaque alpha=255.
            for (dst_px, src_px) in rgba
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(src.as_chunks::<4>().0.iter())
            {
                dst_px[0] = src_px[2];
                dst_px[1] = src_px[1];
                dst_px[2] = src_px[0];
                dst_px[3] = 255;
            }
            Ok(Image { w, h: h_px, rgba })
        }
    }

    fn open_app(
        &self,
        app: &str,
        targets: &[String],
        mode: Mode,
        wait: std::time::Duration,
    ) -> HResult<LaunchResult> {
        let settings = crate::access::settings();
        let explicitly_listed = settings
            .apps
            .iter()
            .any(|x| x.eq_ignore_ascii_case(app.trim()));
        let system_only = mode != Mode::Full && !explicitly_listed;
        let raw_exe = resolve_exe_path(app, system_only).ok_or_else(|| {
            HandsError::new(
                Code::AppNotFound,
                format!("no executable found for {app} in allowed locations"),
            )
            .suggest(
                "Name a built-in utility (like notepad or calc) or an allowlisted full path in hands.json.",
            )
        })?;
        // Canonicalize to expand 8.3 short names (e.g. POWERS~1.EXE), symlinks, and drive-relative paths before checks.
        let canon = std::fs::canonicalize(&raw_exe).unwrap_or(raw_exe);
        let exe_lossy = canon.to_string_lossy();
        let exe_str = exe_lossy
            .strip_prefix(r"\\?\")
            .unwrap_or(&exe_lossy)
            .to_string();
        if guard::is_sandbox_app(&exe_str) || guard::is_opaque_launcher(&exe_str) {
            return Err(HandsError::new(
                Code::NeedsSandbox,
                format!("{app} resolved to {exe_str}, which agents may not open"),
            ));
        }
        if mode != Mode::Full && !guard::is_startable_default(app, &exe_str, &settings.apps) {
            return Err(HandsError::new(
                Code::NeedsLend,
                format!(
                    "{app} resolved to {exe_str}, which is not startable under {} access",
                    mode.as_str()
                ),
            ));
        }

        let prev_fg = unsafe { GetForegroundWindow() };
        let existing = self.list_windows()?;
        let had: HashSet<i64> = existing.iter().map(|w| w.hwnd).collect();
        let had_pids: HashSet<u32> = existing.iter().map(|w| w.pid).collect();

        let mut cmdline = quote_win_arg(&exe_str);
        for t in targets {
            cmdline.push(' ');
            cmdline.push_str(&quote_win_arg(t));
        }
        let app_wide = wide_null(&exe_str);
        let mut cmd_wide = wide_null(&cmdline);
        let si = STARTUPINFOW {
            cb: core::mem::size_of::<STARTUPINFOW>() as u32,
            dwFlags: STARTF_USESHOWWINDOW,
            wShowWindow: SW_SHOWNOACTIVATE.0 as u16,
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        check_access(&settings)?;
        let pid = unsafe {
            CreateProcessW(
                PCWSTR(app_wide.as_ptr()),
                PWSTR(cmd_wide.as_mut_ptr()),
                None,
                None,
                FALSE,
                PROCESS_CREATION_FLAGS(CREATE_NEW_PROCESS_GROUP.0),
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
            .map_err(|e| {
                HandsError::new(Code::AppNotFound, format!("could not start {app}: {e}"))
            })?;
            let pid = pi.dwProcessId;
            let _ = CloseHandle(pi.hThread);
            let _ = CloseHandle(pi.hProcess);
            pid
        };
        let launched_start = self.process_start_time(pid);

        let is_launched_pid = |p: u32| -> bool {
            if p == pid {
                return true;
            }
            if had_pids.contains(&p) || self.parent_pid(p) != Some(pid) {
                return false;
            }
            match (self.process_start_time(p), launched_start) {
                (Some(cs), Some(ps)) => cs >= ps,
                _ => true,
            }
        };

        let deadline = Instant::now() + wait;
        let mut found: Option<WinInfo> = None;
        let mut focus_changed = false;
        let mut focus_returned = false;

        while Instant::now() < deadline {
            check_access(&settings)?;
            unsafe {
                let cur_fg = GetForegroundWindow();
                let cur_fg_id = cur_fg.0 as i64;
                if !prev_fg.0.is_null()
                    && cur_fg != prev_fg
                    && !had.contains(&cur_fg_id)
                    && IsWindow(prev_fg).as_bool()
                {
                    let mut fg_pid: u32 = 0;
                    GetWindowThreadProcessId(cur_fg, Some(&mut fg_pid));
                    if is_launched_pid(fg_pid) {
                        focus_changed = true;
                        if SetForegroundWindow(prev_fg).as_bool() {
                            focus_returned = true;
                        }
                    }
                }
            }
            if let Ok(wins) = self.list_windows() {
                if let Some(w) = wins
                    .into_iter()
                    .find(|w| !had.contains(&w.hwnd) && is_launched_pid(w.pid))
                {
                    found = Some(w);
                    break;
                }
            }
            crate::cancel::pause(
                Duration::from_millis(80).min(deadline.saturating_duration_since(Instant::now())),
            );
        }

        check_access(&settings)?;
        // One final focus restore check only if the newly launched app took foreground focus.
        unsafe {
            let cur_fg = GetForegroundWindow();
            let cur_fg_id = cur_fg.0 as i64;
            if !prev_fg.0.is_null()
                && cur_fg != prev_fg
                && !had.contains(&cur_fg_id)
                && IsWindow(prev_fg).as_bool()
            {
                let mut fg_pid: u32 = 0;
                GetWindowThreadProcessId(cur_fg, Some(&mut fg_pid));
                if is_launched_pid(fg_pid) {
                    focus_changed = true;
                    if SetForegroundWindow(prev_fg).as_bool() {
                        focus_returned = true;
                    }
                }
            }
        }

        let app_name = found
            .as_ref()
            .map(|w| w.app.clone())
            .or_else(|| process_image_name(pid))
            .unwrap_or_else(|| app.to_string());
        Ok(LaunchResult {
            pid: found.as_ref().map(|w| w.pid).unwrap_or(pid),
            hwnd: found.as_ref().map(|w| w.hwnd),
            title: found.map(|w| w.title).unwrap_or_default(),
            app: app_name,
            focus_changed,
            focus_returned,
        })
    }

    fn close_window(&self, hwnd: i64) -> HResult<()> {
        let check = self.action_guard(hwnd);
        let h = to_hwnd(hwnd);
        unsafe {
            if !IsWindow(h).as_bool() {
                return Ok(());
            }
            check()?;
            PostMessageW(h, WM_CLOSE, WPARAM(0), LPARAM(0)).map_err(|e| {
                HandsError::new(
                    Code::PermissionDenied,
                    format!("PostMessageW(WM_CLOSE) failed: {e}"),
                )
                .retry(Retry::Never)
            })?;
        }
        Ok(())
    }

    fn open_accessibility_settings(&self) -> Result<(), String> {
        unsafe {
            let hinst = ShellExecuteW(
                HWND::default(),
                w!("open"),
                w!("ms-settings:easeofaccess"),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            );
            if (hinst.0 as isize) <= 32 {
                return Err(format!(
                    "ShellExecuteW returned error code {}",
                    hinst.0 as isize
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_initial_value_read_never_calls_the_writer() {
        let mut value = String::from("existing");
        let error = observe_change(
            || None::<String>,
            |before| {
                value = format!("{before}suffix");
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(error.code, Code::Unverified);
        assert_eq!(value, "existing");
    }

    #[test]
    fn missing_state_before_or_after_mutation_cannot_verify_a_toggle() {
        for initial in [None, Some(false), Some(true)] {
            let mut readings = [initial, None].into_iter();
            let mut calls = 0;
            let error = observe_change(
                || readings.next().flatten(),
                |_| {
                    calls += 1;
                    Ok(())
                },
            )
            .unwrap_err();
            assert_eq!(calls, usize::from(initial.is_some()));
            assert_eq!((error.code, error.retry), (Code::Unverified, Retry::Never));
        }
    }

    #[test]
    fn stable_identity_is_required_even_if_position_and_role_are_unchanged() {
        let mut id = ElemId {
            control_type: 42,
            tree_path: vec![0, 2],
            ..Default::default()
        };
        assert!(!matches_identity(&id, &[], Some(42)));
        id.runtime_id = vec![1, 2];
        assert!(!matches_identity(&id, &[1, 3], Some(42)));
        assert!(!matches_identity(&id, &[1, 2], Some(43)));
        assert!(matches_identity(&id, &[1, 2], Some(42)));
    }

    #[test]
    fn selection_requires_a_unique_best_match_and_live_confirmation() {
        let mut tree = UiTree::default();
        for name in ["List", "Production Backup", "Production"] {
            tree.nodes.push(UiNode {
                info: ElemInfo {
                    name: name.into(),
                    enabled: true,
                    patterns: PatternFlags(PatternFlags::SELECTION_ITEM),
                    ..Default::default()
                },
                kids: Vec::new(),
            });
        }
        let item = choose_option(&tree, "production").unwrap();
        assert_eq!(item.name, "Production");
        assert_eq!(
            choose_option(&tree, "prod").unwrap_err().code,
            Code::AmbiguousTarget
        );
        assert!(verified_selection(item, None, || None).is_err());
        assert!(verified_selection(item, None, || Some("Production Backup".into())).is_err());
        assert!(verified_selection(item, Some(false), || Some("Production".into())).is_err());
        assert!(verified_selection(item, None, || Some("Production".into())).is_ok());
        assert!(verified_selection(item, Some(true), || None).is_ok());
        tree.nodes[2].info.enabled = false;
        assert!(choose_option(&tree, "Production").is_err());
        tree.nodes[2].info.enabled = true;
        tree.nodes.push(tree.nodes[2].clone());
        assert_eq!(
            choose_option(&tree, "Production").unwrap_err().code,
            Code::AmbiguousTarget
        );
    }

    #[test]
    fn repeated_actions_stop_on_owner_or_foreground_change() {
        let mut fg = ForegroundState {
            hwnd: 8,
            pid: 2,
            idle_ms: 0,
        };
        assert!(check_target(7, 1, 1, fg).is_ok());
        assert_eq!(
            check_target(7, 1, 9, fg).unwrap_err().code,
            Code::WindowNotFound
        );
        fg.pid = 1;
        assert_eq!(check_target(7, 1, 1, fg).unwrap_err().code, Code::InUse);
        assert!(check_target(7, 1, 1, ForegroundState::default()).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn empty_bstr_is_readable_but_a_missing_property_is_not() {
        assert_eq!(variant_string(&VARIANT::from("")), Some(String::new()));
        assert_eq!(variant_string(&VARIANT::default()), None);
    }
}
