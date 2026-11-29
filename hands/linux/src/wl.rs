//! Direct Wayland wire-protocol calls the helper makes, written by hand with zero external Wayland crates so the binary
//! stays static:
//! - `wp_security_context_manager_v1`: gives each agent-launched app on Sway its own sandbox instance id.
//! - `hyprland_toplevel_export_manager_v1` and `ext_image_copy_capture_manager_v1` (+ `ext_foreign_toplevel_list_v1` +
//!   `ext_foreign_toplevel_image_capture_source_manager_v1`): per-window buffer capture directly from the compositor,
//!   without leaking overlapping windows, panels, or notifications, and working even on hidden agent workspaces.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

const MANAGER: &str = "wp_security_context_manager_v1";
const WL_SHM: &str = "wl_shm";
const HYPR_EXPORT_MGR: &str = "hyprland_toplevel_export_manager_v1";
const EXT_TOPLEVEL_LIST: &str = "ext_foreign_toplevel_list_v1";
const EXT_TOPLEVEL_SOURCE_MGR: &str = "ext_foreign_toplevel_image_capture_source_manager_v1";
const EXT_COPY_CAPTURE_MGR: &str = "ext_image_copy_capture_manager_v1";

// wl_shm / DRM fourcc pixel formats supported for direct RGBA conversion.
const WL_SHM_ARGB8888: u32 = 0;
const WL_SHM_XRGB8888: u32 = 1;
const DRM_ABGR8888: u32 = 0x3432_4241; // "AB24" -> RGBA in memory on LE
const DRM_XBGR8888: u32 = 0x3432_4258; // "XB24" -> RGBX in memory on LE
const DRM_BGRA8888: u32 = 0x3432_4142; // "BA24" -> ARGB in memory on LE
const DRM_BGRX8888: u32 = 0x3432_5842; // "BX24" -> XRGB in memory on LE
const DRM_RGBA8888: u32 = 0x3432_4152; // "RA24" -> ABGR in memory on LE
const DRM_RGBX8888: u32 = 0x3432_5852; // "RX24" -> XBGR in memory on LE

/// Raw RGBA pixels returned by per-window Wayland buffer capture.
pub struct CapturedFrame {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

/// Outcome of attempting per-window Wayland buffer capture.
pub enum CaptureAttempt {
    /// The compositor captured the window's own buffer.
    Captured(CapturedFrame),
    /// The compositor does not advertise any per-window capture protocol we speak.
    Unsupported,
    /// A per-window capture protocol is present, but capturing this specific window failed.
    Failed(String),
}

/// A listener the compositor accepts on while `keep` (the write end of a pipe whose read end it holds) stays open.
/// Pass `keep` to the app so the listener lives exactly as long as the app does; `dir` holds the socket and is the
/// app's to remove when it exits.
pub struct AgentDisplay {
    pub socket: PathBuf,
    pub dir: PathBuf,
    /// Held, never read: the app inherits it at start, and dropping this copy leaves the app's as the last.
    #[allow(dead_code)]
    keep: OwnedFd,
}

/// The compositor's socket, from `WAYLAND_DISPLAY` (a name in `XDG_RUNTIME_DIR`, or an absolute path).
pub fn display_socket() -> Option<PathBuf> {
    let d = std::env::var("WAYLAND_DISPLAY")
        .ok()
        .filter(|d| !d.is_empty())?;
    if d.starts_with('/') {
        return Some(PathBuf::from(d));
    }
    let rt = std::env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|d| !d.is_empty())?;
    Some(Path::new(&rt).join(d))
}

/// A random id that names one launch: 128 bits from the kernel.
pub fn instance_id() -> Result<String, String> {
    let mut b = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut b))
        .map_err(|e| format!("random id: {e}"))?;
    Ok(format!(
        "local-studio-{}",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    ))
}

/// Makes a socket folder in `runtime`, asks the compositor at `display` to accept clients there under a security
/// context named `instance`, and answers once the compositor has taken the request without an error.
pub fn agent_display(
    display: &Path,
    runtime: &Path,
    instance: &str,
) -> Result<AgentDisplay, String> {
    let dir = runtime.join(format!(
        "local-studio-wl.{}",
        &instance["local-studio-".len()..]
    ));
    std::fs::create_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let socket = dir.join("wayland-0");
    let made = (|| {
        let listener =
            UnixListener::bind(&socket).map_err(|e| format!("{}: {e}", socket.display()))?;
        let (read, keep) = pipe()?;
        create_listener(display, listener.as_raw_fd(), read.as_raw_fd(), instance)?;
        // The compositor holds its own copies of the listening socket and the pipe's read end now.
        Ok::<OwnedFd, String>(keep)
    })();
    match made {
        Ok(keep) => Ok(AgentDisplay { socket, dir, keep }),
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            Err(e)
        }
    }
}

/// A pipe whose read end closes on exec and whose write end doesn't, so a child started next inherits the write end.
fn pipe() -> Result<(OwnedFd, OwnedFd), String> {
    let mut fds = [0 as RawFd; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(format!("pipe: {}", std::io::Error::last_os_error()));
    }
    let (r, w) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    unsafe { libc::fcntl(r.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    Ok((r, w))
}

enum Arg<'a> {
    U(u32),
    I(i32),
    S(&'a str),
}

fn encode(obj: u32, op: u16, args: &[Arg]) -> Vec<u8> {
    let mut body = Vec::new();
    for a in args {
        match a {
            Arg::U(v) => body.extend_from_slice(&v.to_ne_bytes()),
            Arg::I(v) => body.extend_from_slice(&v.to_ne_bytes()),
            Arg::S(s) => {
                body.extend_from_slice(&((s.len() + 1) as u32).to_ne_bytes());
                body.extend_from_slice(s.as_bytes());
                body.push(0);
                while body.len() % 4 != 0 {
                    body.push(0);
                }
            }
        }
    }
    let mut m = obj.to_ne_bytes().to_vec();
    m.extend_from_slice(&((((8 + body.len()) as u32) << 16) | op as u32).to_ne_bytes());
    m.extend_from_slice(&body);
    m
}

/// Sends `bytes` with `fds` attached (SCM_RIGHTS), as the Wayland wire protocol passes file descriptors.
fn send_fds(sock: &UnixStream, bytes: &[u8], fds: &[RawFd]) -> Result<(), String> {
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of_val(fds) as u32) } as usize;
    let mut control = vec![0u8; space];
    let mut iov = libc::iovec {
        iov_base: bytes.as_ptr() as *mut libc::c_void,
        iov_len: bytes.len(),
    };
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control.as_mut_ptr() as *mut libc::c_void;
    msg.msg_controllen = space as _;
    unsafe {
        let c = libc::CMSG_FIRSTHDR(&msg);
        (*c).cmsg_level = libc::SOL_SOCKET;
        (*c).cmsg_type = libc::SCM_RIGHTS;
        (*c).cmsg_len = libc::CMSG_LEN(std::mem::size_of_val(fds) as u32) as _;
        std::ptr::copy_nonoverlapping(fds.as_ptr(), libc::CMSG_DATA(c) as *mut RawFd, fds.len());
    }
    let n = unsafe { libc::sendmsg(sock.as_raw_fd(), &msg, libc::MSG_NOSIGNAL) };
    if n < 0 || n as usize != bytes.len() {
        return Err(format!("wayland send: {}", std::io::Error::last_os_error()));
    }
    Ok(())
}

struct Event {
    obj: u32,
    op: u16,
    body: Vec<u8>,
}

fn read_event(sock: &mut UnixStream) -> Result<Event, String> {
    let mut head = [0u8; 8];
    sock.read_exact(&mut head)
        .map_err(|e| format!("wayland read: {e}"))?;
    let obj = u32::from_ne_bytes([head[0], head[1], head[2], head[3]]);
    let word = u32::from_ne_bytes([head[4], head[5], head[6], head[7]]);
    let size = (word >> 16) as usize;
    if size < 8 {
        return Err("wayland: a malformed event".into());
    }
    let mut body = vec![0u8; size - 8];
    sock.read_exact(&mut body)
        .map_err(|e| format!("wayland read: {e}"))?;
    Ok(Event {
        obj,
        op: (word & 0xffff) as u16,
        body,
    })
}

fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    b.get(at..at + 4)
        .map(|x| u32::from_ne_bytes([x[0], x[1], x[2], x[3]]))
}

/// A string argument at `at`, and the offset after it.
fn str_at(b: &[u8], at: usize) -> Option<(String, usize)> {
    let len = u32_at(b, at)? as usize;
    let s = b.get(at + 4..at + 4 + len.saturating_sub(1))?;
    Some((
        String::from_utf8_lossy(s).into_owned(),
        at + 4 + len.div_ceil(4) * 4,
    ))
}

/// Reads events until the callback `done` fires. Collects registry globals (object 2) into `globals` and turns
/// `wl_display.error` into an error.
fn roundtrip(
    sock: &mut UnixStream,
    done: u32,
    globals: &mut Vec<(u32, String, u32)>,
) -> Result<(), String> {
    loop {
        let e = read_event(sock)?;
        match (e.obj, e.op) {
            (1, 0) => {
                let code = u32_at(&e.body, 4).unwrap_or(0);
                let text = str_at(&e.body, 8).map(|(s, _)| s).unwrap_or_default();
                return Err(format!("the compositor refused (error {code}): {text}"));
            }
            (2, 0) => {
                if let (Some(name), Some((iface, next))) = (u32_at(&e.body, 0), str_at(&e.body, 4))
                {
                    let ver = u32_at(&e.body, next).unwrap_or(1);
                    globals.push((name, iface, ver));
                }
            }
            (o, 0) if o == done => return Ok(()),
            _ => {}
        }
    }
}

fn connect_and_list(display: &Path) -> Result<(UnixStream, Vec<(u32, String, u32)>), String> {
    let mut sock =
        UnixStream::connect(display).map_err(|e| format!("{}: {e}", display.display()))?;
    sock.set_read_timeout(Some(Duration::from_secs(3))).ok();
    // wl_display.get_registry (new id 2), then wl_display.sync (callback 3) to learn every global.
    let mut out = encode(1, 1, &[Arg::U(2)]);
    out.extend(encode(1, 0, &[Arg::U(3)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;
    let mut globals = Vec::new();
    roundtrip(&mut sock, 3, &mut globals)?;
    Ok((sock, globals))
}

fn find_global(globals: &[(u32, String, u32)], iface: &str) -> Option<(u32, u32)> {
    globals
        .iter()
        .find(|(_, i, _)| i == iface)
        .map(|(n, _, v)| (*n, *v))
}

fn create_listener(
    display: &Path,
    listen: RawFd,
    close: RawFd,
    instance: &str,
) -> Result<(), String> {
    let (mut sock, mut globals) = connect_and_list(display)?;
    let Some((name, _)) = find_global(&globals, MANAGER) else {
        return Err(format!("the compositor offers no {MANAGER}"));
    };
    // wl_registry.bind the manager as object 4.
    sock.write_all(&encode(
        2,
        0,
        &[Arg::U(name), Arg::S(MANAGER), Arg::U(1), Arg::U(4)],
    ))
    .map_err(|e| format!("wayland send: {e}"))?;
    // create_listener (new id 5) carries the listening socket and the pipe's read end.
    send_fds(&sock, &encode(4, 1, &[Arg::U(5)]), &[listen, close])?;
    let mut out = encode(5, 1, &[Arg::S("local-studio")]);
    out.extend(encode(5, 2, &[Arg::S("local-studio-agent")]));
    out.extend(encode(5, 3, &[Arg::S(instance)]));
    out.extend(encode(5, 4, &[]));
    out.extend(encode(5, 0, &[]));
    out.extend(encode(4, 0, &[]));
    out.extend(encode(1, 0, &[Arg::U(6)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;
    roundtrip(&mut sock, 6, &mut globals)
}

/// Shared memory buffer backed by an anonymous memfd and mmap, unmapped on Drop.
struct ShmBuf {
    fd: OwnedFd,
    ptr: *mut u8,
    len: usize,
}

impl ShmBuf {
    fn new(len: usize) -> Result<Self, String> {
        if len == 0 {
            return Err("wayland: empty capture buffer".into());
        }
        let name = b"local-studio-cap\0";
        let raw =
            unsafe { libc::memfd_create(name.as_ptr() as *const libc::c_char, libc::MFD_CLOEXEC) };
        if raw < 0 {
            return Err(format!("memfd_create: {}", std::io::Error::last_os_error()));
        }
        let fd = unsafe { OwnedFd::from_raw_fd(raw) };
        if unsafe { libc::ftruncate(fd.as_raw_fd(), len as libc::off_t) } != 0 {
            return Err(format!("ftruncate: {}", std::io::Error::last_os_error()));
        }
        let ptr = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                len,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                0,
            )
        };
        if ptr == libc::MAP_FAILED {
            return Err(format!("mmap: {}", std::io::Error::last_os_error()));
        }
        Ok(ShmBuf {
            fd,
            ptr: ptr as *mut u8,
            len,
        })
    }

    fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

impl Drop for ShmBuf {
    fn drop(&mut self) {
        unsafe {
            libc::munmap(self.ptr as *mut libc::c_void, self.len);
        }
    }
}

pub fn is_supported_shm_format(fmt: u32) -> bool {
    matches!(
        fmt,
        WL_SHM_ARGB8888
            | WL_SHM_XRGB8888
            | DRM_ABGR8888
            | DRM_XBGR8888
            | DRM_BGRA8888
            | DRM_BGRX8888
            | DRM_RGBA8888
            | DRM_RGBX8888
    )
}

fn pick_shm_format(formats: &[u32]) -> Option<u32> {
    for preferred in [
        WL_SHM_ARGB8888,
        WL_SHM_XRGB8888,
        DRM_ABGR8888,
        DRM_XBGR8888,
        DRM_BGRA8888,
        DRM_BGRX8888,
        DRM_RGBA8888,
        DRM_RGBX8888,
    ] {
        if formats.contains(&preferred) {
            return Some(preferred);
        }
    }
    None
}

/// Converts a wl_shm buffer into tightly packed RGBA8 pixels, flipping vertically when `y_invert` is set.
pub fn shm_to_rgba(
    src: &[u8],
    width: u32,
    height: u32,
    stride: u32,
    format: u32,
    y_invert: bool,
) -> Result<Vec<u8>, String> {
    let w = width as usize;
    let h = height as usize;
    let st = stride as usize;
    if w == 0 || h == 0 || st < w.saturating_mul(4) {
        return Err(format!(
            "invalid capture dimensions {width}x{height} stride {stride}"
        ));
    }
    let needed = st
        .checked_mul(h)
        .ok_or_else(|| "capture buffer size overflow".to_string())?;
    if src.len() < needed {
        return Err(format!(
            "capture buffer too small ({} < {needed})",
            src.len()
        ));
    }
    if !is_supported_shm_format(format) {
        return Err(format!("unsupported Wayland shm format 0x{format:08x}"));
    }
    let mut out = vec![0u8; w * h * 4];
    for y in 0..h {
        let sy = if y_invert { h - 1 - y } else { y };
        let row = &src[sy * st..sy * st + w * 4];
        let dst = &mut out[y * w * 4..(y + 1) * w * 4];
        match format {
            WL_SHM_ARGB8888 => {
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    d[0] = s[2];
                    d[1] = s[1];
                    d[2] = s[0];
                    d[3] = s[3];
                }
            }
            WL_SHM_XRGB8888 => {
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    d[0] = s[2];
                    d[1] = s[1];
                    d[2] = s[0];
                    d[3] = 255;
                }
            }
            DRM_ABGR8888 => {
                dst.copy_from_slice(row);
            }
            DRM_XBGR8888 => {
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    d[0] = s[0];
                    d[1] = s[1];
                    d[2] = s[2];
                    d[3] = 255;
                }
            }
            DRM_BGRA8888 => {
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    d[0] = s[1];
                    d[1] = s[2];
                    d[2] = s[3];
                    d[3] = s[0];
                }
            }
            DRM_BGRX8888 => {
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    d[0] = s[1];
                    d[1] = s[2];
                    d[2] = s[3];
                    d[3] = 255;
                }
            }
            DRM_RGBA8888 => {
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    d[0] = s[3];
                    d[1] = s[2];
                    d[2] = s[1];
                    d[3] = s[0];
                }
            }
            DRM_RGBX8888 => {
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    d[0] = s[3];
                    d[1] = s[2];
                    d[2] = s[1];
                    d[3] = 255;
                }
            }
            _ => unreachable!(),
        }
    }
    Ok(out)
}

#[derive(Clone, Debug, Default)]
struct ForeignToplevel {
    id: u32,
    app_id: String,
    title: String,
    closed: bool,
}

/// Finds the unique Wayland foreign toplevel matching `app` and `title`. Refuses when ambiguous so Default access
/// never captures another window by mistake.
fn match_toplevel(handles: &[ForeignToplevel], app: &str, title: &str) -> Result<u32, String> {
    let live: Vec<&ForeignToplevel> = handles.iter().filter(|h| !h.closed).collect();
    if live.is_empty() {
        return Err("compositor reported no mapped Wayland toplevels".into());
    }
    let app_l = app.to_lowercase();
    let mut exact: Vec<&ForeignToplevel> = live
        .iter()
        .copied()
        .filter(|h| !app_l.is_empty() && h.app_id.to_lowercase() == app_l && h.title == title)
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].id);
    }
    if exact.len() > 1 {
        return Err(format!(
            "more than one Wayland toplevel matches {app} ({title}); cannot identify the window uniquely"
        ));
    }
    // Fallback when one side's app_id differs (e.g., Flatpak or desktop class): exact title match if unique.
    if !title.is_empty() {
        exact = live.iter().copied().filter(|h| h.title == title).collect();
        if exact.len() == 1 {
            return Ok(exact[0].id);
        }
        if exact.len() > 1 {
            return Err(format!(
                "more than one Wayland toplevel has title {title}; cannot identify the window uniquely"
            ));
        }
    }
    Err(format!(
        "window ({app} / {title}) was not found in the compositor's toplevel list"
    ))
}

/// Checks whether the running Wayland compositor exposes a per-window buffer capture protocol.
pub fn window_capture_protocol() -> Option<&'static str> {
    let display = display_socket()?;
    let (_, globals) = connect_and_list(&display).ok()?;
    find_global(&globals, WL_SHM)?;
    if find_global(&globals, HYPR_EXPORT_MGR).is_some() {
        return Some(HYPR_EXPORT_MGR);
    }
    if find_global(&globals, EXT_COPY_CAPTURE_MGR).is_some()
        && find_global(&globals, EXT_TOPLEVEL_SOURCE_MGR).is_some()
        && find_global(&globals, EXT_TOPLEVEL_LIST).is_some()
    {
        return Some(EXT_COPY_CAPTURE_MGR);
    }
    None
}

/// Captures a single window's buffer directly from the Wayland compositor.
/// Pass `hypr_handle = Some(w.id as u32)` on Hyprland so capture targets the exact window handle.
pub fn capture_window(hypr_handle: Option<u32>, app: &str, title: &str) -> CaptureAttempt {
    let Some(display) = display_socket() else {
        return CaptureAttempt::Unsupported;
    };
    capture_window_on(&display, hypr_handle, app, title)
}

fn capture_window_on(
    display: &Path,
    hypr_handle: Option<u32>,
    app: &str,
    title: &str,
) -> CaptureAttempt {
    let (mut sock, globals) = match connect_and_list(display) {
        Ok(v) => v,
        Err(_) => return CaptureAttempt::Unsupported,
    };
    let Some((shm_name, _)) = find_global(&globals, WL_SHM) else {
        return CaptureAttempt::Unsupported;
    };

    // 1. Prefer Hyprland's exact window handle export when on Hyprland: unambiguous even with duplicate titles.
    let mut hypr_err: Option<String> = None;
    if let (Some(handle), Some((mgr_name, mgr_ver))) =
        (hypr_handle, find_global(&globals, HYPR_EXPORT_MGR))
    {
        match capture_hyprland(&mut sock, shm_name, mgr_name, mgr_ver, handle) {
            Ok(frame) => return CaptureAttempt::Captured(frame),
            Err(e) => hypr_err = Some(e),
        }
    }

    // 2. Standard ext-image-copy-capture-v1 + ext-foreign-toplevel-list-v1 (Sway 1.11+, Hyprland, KDE 6.2+, GNOME 47+).
    if let (Some((list_name, _)), Some((src_name, _)), Some((cap_name, _))) = (
        find_global(&globals, EXT_TOPLEVEL_LIST),
        find_global(&globals, EXT_TOPLEVEL_SOURCE_MGR),
        find_global(&globals, EXT_COPY_CAPTURE_MGR),
    ) {
        let mut sock = if hypr_err.is_some() {
            match connect_and_list(display) {
                Ok((s, _)) => s,
                Err(e) => return CaptureAttempt::Failed(e),
            }
        } else {
            sock
        };
        return match capture_ext(
            &mut sock, shm_name, list_name, src_name, cap_name, app, title,
        ) {
            Ok(frame) => CaptureAttempt::Captured(frame),
            Err(e) => CaptureAttempt::Failed(e),
        };
    }

    if let Some(e) = hypr_err {
        return CaptureAttempt::Failed(e);
    }

    CaptureAttempt::Unsupported
}

fn capture_hyprland(
    sock: &mut UnixStream,
    shm_name: u32,
    mgr_name: u32,
    mgr_ver: u32,
    handle: u32,
) -> Result<CapturedFrame, String> {
    let bind_ver = mgr_ver.clamp(1, 2);
    let mut out = encode(
        2,
        0,
        &[Arg::U(shm_name), Arg::S(WL_SHM), Arg::U(1), Arg::U(4)],
    );
    out.extend(encode(
        2,
        0,
        &[
            Arg::U(mgr_name),
            Arg::S(HYPR_EXPORT_MGR),
            Arg::U(bind_ver),
            Arg::U(5),
        ],
    ));
    // hyprland_toplevel_export_manager_v1.capture_toplevel(frame=6, overlay_cursor=0, handle)
    out.extend(encode(5, 0, &[Arg::U(6), Arg::I(0), Arg::U(handle)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;

    let mut chosen: Option<(u32, u32, u32, u32)> = None;
    let mut y_invert = false;
    loop {
        let e = read_event(sock)?;
        match (e.obj, e.op) {
            (1, 0) => {
                let code = u32_at(&e.body, 4).unwrap_or(0);
                let text = str_at(&e.body, 8).map(|(s, _)| s).unwrap_or_default();
                return Err(format!("compositor error {code}: {text}"));
            }
            (6, 0) => {
                // buffer(format, width, height, stride)
                if let (Some(fmt), Some(w), Some(h), Some(st)) = (
                    u32_at(&e.body, 0),
                    u32_at(&e.body, 4),
                    u32_at(&e.body, 8),
                    u32_at(&e.body, 12),
                ) {
                    if is_supported_shm_format(fmt) && chosen.is_none() {
                        chosen = Some((fmt, w, h, st));
                    }
                    if bind_ver < 2 {
                        break;
                    }
                }
            }
            (6, 2) => {
                // flags(flags)
                if let Some(f) = u32_at(&e.body, 0) {
                    y_invert = (f & 1) != 0;
                }
            }
            (6, 4) => return Err("hyprland_toplevel_export_frame failed".into()),
            (6, 6) => break, // buffer_done
            _ => {}
        }
    }

    let (fmt, w, h, stride) = chosen
        .ok_or_else(|| "hyprland_toplevel_export offered no supported shm format".to_string())?;
    let size = (stride as usize)
        .checked_mul(h as usize)
        .ok_or_else(|| "capture buffer overflow".to_string())?;
    let shm = ShmBuf::new(size)?;
    // wl_shm.create_pool(id=7, fd, size)
    send_fds(
        sock,
        &encode(4, 0, &[Arg::U(7), Arg::I(size as i32)]),
        &[shm.fd.as_raw_fd()],
    )?;
    // wl_shm_pool.create_buffer(id=8, offset=0, w, h, stride, format)
    let mut out = encode(
        7,
        0,
        &[
            Arg::U(8),
            Arg::I(0),
            Arg::I(w as i32),
            Arg::I(h as i32),
            Arg::I(stride as i32),
            Arg::U(fmt),
        ],
    );
    // frame.copy(buffer=8, ignore_damage=1)
    out.extend(encode(6, 0, &[Arg::U(8), Arg::I(1)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;

    loop {
        let e = read_event(sock)?;
        match (e.obj, e.op) {
            (1, 0) => {
                let code = u32_at(&e.body, 4).unwrap_or(0);
                let text = str_at(&e.body, 8).map(|(s, _)| s).unwrap_or_default();
                return Err(format!("compositor error {code}: {text}"));
            }
            (6, 2) => {
                if let Some(f) = u32_at(&e.body, 0) {
                    y_invert = (f & 1) != 0;
                }
            }
            (6, 3) => break, // ready
            (6, 4) => return Err("hyprland_toplevel_export copy failed".into()),
            _ => {}
        }
    }

    let rgba = shm_to_rgba(shm.as_slice(), w, h, stride, fmt, y_invert)?;
    let mut bye = encode(6, 1, &[]);
    bye.extend(encode(8, 0, &[]));
    bye.extend(encode(7, 1, &[]));
    bye.extend(encode(5, 1, &[]));
    let _ = sock.write_all(&bye);
    Ok(CapturedFrame { w, h, rgba })
}

fn capture_ext(
    sock: &mut UnixStream,
    shm_name: u32,
    list_name: u32,
    src_name: u32,
    cap_name: u32,
    app: &str,
    title: &str,
) -> Result<CapturedFrame, String> {
    let mut out = encode(
        2,
        0,
        &[Arg::U(shm_name), Arg::S(WL_SHM), Arg::U(1), Arg::U(4)],
    );
    out.extend(encode(
        2,
        0,
        &[
            Arg::U(list_name),
            Arg::S(EXT_TOPLEVEL_LIST),
            Arg::U(1),
            Arg::U(5),
        ],
    ));
    out.extend(encode(
        2,
        0,
        &[
            Arg::U(src_name),
            Arg::S(EXT_TOPLEVEL_SOURCE_MGR),
            Arg::U(1),
            Arg::U(6),
        ],
    ));
    out.extend(encode(
        2,
        0,
        &[
            Arg::U(cap_name),
            Arg::S(EXT_COPY_CAPTURE_MGR),
            Arg::U(1),
            Arg::U(7),
        ],
    ));
    // wl_display.sync(callback=8) to receive all initial toplevels and their title/app_id events.
    out.extend(encode(1, 0, &[Arg::U(8)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;

    let mut handles: HashMap<u32, ForeignToplevel> = HashMap::new();
    loop {
        let e = read_event(sock)?;
        match (e.obj, e.op) {
            (1, 0) => {
                let code = u32_at(&e.body, 4).unwrap_or(0);
                let text = str_at(&e.body, 8).map(|(s, _)| s).unwrap_or_default();
                return Err(format!("compositor error {code}: {text}"));
            }
            (5, 0) => {
                if let Some(id) = u32_at(&e.body, 0) {
                    handles.insert(
                        id,
                        ForeignToplevel {
                            id,
                            ..Default::default()
                        },
                    );
                }
            }
            (8, 0) => break,
            (obj, op) => {
                if let Some(h) = handles.get_mut(&obj) {
                    match op {
                        0 => h.closed = true,
                        2 => {
                            if let Some((t, _)) = str_at(&e.body, 0) {
                                h.title = t;
                            }
                        }
                        3 => {
                            if let Some((a, _)) = str_at(&e.body, 0) {
                                h.app_id = a;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    let list: Vec<ForeignToplevel> = handles.into_values().collect();
    let handle_id = match_toplevel(&list, app, title)?;

    // create_source(id=9, handle_id), then create_session(id=10, source=9, options=0)
    let mut out = encode(6, 0, &[Arg::U(9), Arg::U(handle_id)]);
    out.extend(encode(7, 0, &[Arg::U(10), Arg::U(9), Arg::U(0)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;

    let mut dims: Option<(u32, u32)> = None;
    let mut formats: Vec<u32> = Vec::new();
    loop {
        let e = read_event(sock)?;
        match (e.obj, e.op) {
            (1, 0) => {
                let code = u32_at(&e.body, 4).unwrap_or(0);
                let text = str_at(&e.body, 8).map(|(s, _)| s).unwrap_or_default();
                return Err(format!("compositor error {code}: {text}"));
            }
            (10, 0) => {
                if let (Some(w), Some(h)) = (u32_at(&e.body, 0), u32_at(&e.body, 4)) {
                    dims = Some((w, h));
                }
            }
            (10, 1) => {
                if let Some(fmt) = u32_at(&e.body, 0) {
                    formats.push(fmt);
                }
            }
            (10, 4) => break, // done
            (10, 5) => return Err("ext_image_copy_capture session stopped".into()),
            _ => {}
        }
    }

    let (w, h) = dims.ok_or_else(|| "capture session sent no buffer_size".to_string())?;
    let fmt = pick_shm_format(&formats)
        .ok_or_else(|| "capture session offered no supported shm format".to_string())?;
    let stride = w
        .checked_mul(4)
        .ok_or_else(|| "capture stride overflow".to_string())?;
    let size = (stride as usize)
        .checked_mul(h as usize)
        .ok_or_else(|| "capture buffer overflow".to_string())?;
    let shm = ShmBuf::new(size)?;

    // wl_shm.create_pool(id=11, fd, size)
    send_fds(
        sock,
        &encode(4, 0, &[Arg::U(11), Arg::I(size as i32)]),
        &[shm.fd.as_raw_fd()],
    )?;
    // create_buffer(12), create_frame(13), attach_buffer(12), damage_buffer(0,0,w,h), capture()
    let mut out = encode(
        11,
        0,
        &[
            Arg::U(12),
            Arg::I(0),
            Arg::I(w as i32),
            Arg::I(h as i32),
            Arg::I(stride as i32),
            Arg::U(fmt),
        ],
    );
    out.extend(encode(10, 0, &[Arg::U(13)]));
    out.extend(encode(13, 1, &[Arg::U(12)]));
    out.extend(encode(
        13,
        2,
        &[Arg::I(0), Arg::I(0), Arg::I(w as i32), Arg::I(h as i32)],
    ));
    out.extend(encode(13, 3, &[]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;

    loop {
        let e = read_event(sock)?;
        match (e.obj, e.op) {
            (1, 0) => {
                let code = u32_at(&e.body, 4).unwrap_or(0);
                let text = str_at(&e.body, 8).map(|(s, _)| s).unwrap_or_default();
                return Err(format!("compositor error {code}: {text}"));
            }
            (13, 3) => break, // ready
            (13, 4) => {
                let reason = u32_at(&e.body, 0).unwrap_or(0);
                return Err(format!(
                    "ext_image_copy_capture frame failed (reason {reason})"
                ));
            }
            (10, 5) => return Err("ext_image_copy_capture session stopped".into()),
            _ => {}
        }
    }

    let rgba = shm_to_rgba(shm.as_slice(), w, h, stride, fmt, false)?;
    let mut bye = encode(13, 0, &[]);
    bye.extend(encode(12, 0, &[]));
    bye.extend(encode(11, 1, &[]));
    bye.extend(encode(10, 1, &[]));
    bye.extend(encode(9, 0, &[]));
    bye.extend(encode(7, 2, &[]));
    bye.extend(encode(6, 1, &[]));
    bye.extend(encode(5, 1, &[]));
    let _ = sock.write_all(&bye);
    Ok(CapturedFrame { w, h, rgba })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_follow_the_wire_format() {
        let m = encode(2, 0, &[Arg::U(7), Arg::S("abc"), Arg::U(1), Arg::U(4)]);
        // header 8, name 4, string 4 + "abc\0" 4, version 4, id 4
        assert_eq!(m.len(), 28);
        assert_eq!(u32_at(&m, 0), Some(2));
        assert_eq!(u32_at(&m, 4), Some((28 << 16) | 0));
        assert_eq!(str_at(&m, 12), Some(("abc".to_string(), 20)));
        let m = encode(5, 1, &[Arg::S("local-studio")]);
        // "local-studio\0" is 13 bytes, padded to 16
        assert_eq!(m.len(), 8 + 4 + 16);
    }

    #[test]
    fn instance_ids_name_one_launch() {
        let a = instance_id().unwrap();
        let b = instance_id().unwrap();
        assert!(a.starts_with("local-studio-") && a.len() == "local-studio-".len() + 32);
        assert_ne!(a, b);
    }

    #[test]
    fn shm_to_rgba_converts_formats_stride_and_y_invert() {
        // 2x2 image with stride 12 (4 padding bytes per row).
        // Row 0: pixel(0,0) B=10 G=20 R=30 A=40, pixel(1,0) B=1 G=2 R=3 A=4
        // Row 1: pixel(0,1) B=50 G=60 R=70 A=80, pixel(1,1) B=5 G=6 R=7 A=8
        let src = vec![
            10, 20, 30, 40, 1, 2, 3, 4, 99, 99, 99, 99, // row 0 + pad
            50, 60, 70, 80, 5, 6, 7, 8, 88, 88, 88, 88, // row 1 + pad
        ];
        let argb = shm_to_rgba(&src, 2, 2, 12, WL_SHM_ARGB8888, false).unwrap();
        assert_eq!(
            argb,
            vec![30, 20, 10, 40, 3, 2, 1, 4, 70, 60, 50, 80, 7, 6, 5, 8]
        );
        let xrgb_flip = shm_to_rgba(&src, 2, 2, 12, WL_SHM_XRGB8888, true).unwrap();
        assert_eq!(
            xrgb_flip,
            vec![70, 60, 50, 255, 7, 6, 5, 255, 30, 20, 10, 255, 3, 2, 1, 255]
        );
        let abgr = shm_to_rgba(&src, 2, 2, 12, DRM_ABGR8888, false).unwrap();
        assert_eq!(
            abgr,
            vec![10, 20, 30, 40, 1, 2, 3, 4, 50, 60, 70, 80, 5, 6, 7, 8]
        );
        assert!(shm_to_rgba(&src, 2, 2, 12, 0xdead_beef, false).is_err());
    }

    #[test]
    fn match_toplevel_requires_unique_match_and_skips_closed() {
        let handles = vec![
            ForeignToplevel {
                id: 100,
                app_id: "hands-fixture".into(),
                title: "Hands Fixture".into(),
                closed: true,
            },
            ForeignToplevel {
                id: 101,
                app_id: "Hands-Fixture".into(),
                title: "Hands Fixture".into(),
                closed: false,
            },
            ForeignToplevel {
                id: 102,
                app_id: "other".into(),
                title: "Person Window".into(),
                closed: false,
            },
        ];
        assert_eq!(
            match_toplevel(&handles, "hands-fixture", "Hands Fixture").unwrap(),
            101
        );
        // Duplicate live windows with identical app_id and title must be refused, never guessed.
        let dup = vec![
            ForeignToplevel {
                id: 201,
                app_id: "calc".into(),
                title: "Calculator".into(),
                closed: false,
            },
            ForeignToplevel {
                id: 202,
                app_id: "calc".into(),
                title: "Calculator".into(),
                closed: false,
            },
        ];
        assert!(match_toplevel(&dup, "calc", "Calculator").is_err());
    }

    /// Reads one Wayland message from `sock`, returning any SCM_RIGHTS file descriptors received alongside it.
    fn recv_with_fds(sock: &UnixStream) -> (Event, Vec<OwnedFd>) {
        let mut head = [0u8; 8];
        let mut cbuf = vec![0u8; unsafe { libc::CMSG_SPACE(16) } as usize];
        let mut fds = Vec::new();
        let mut got = 0usize;
        while got < 8 {
            let mut iov = libc::iovec {
                iov_base: unsafe { head.as_mut_ptr().add(got) } as *mut libc::c_void,
                iov_len: 8 - got,
            };
            let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = cbuf.as_mut_ptr() as *mut libc::c_void;
            msg.msg_controllen = cbuf.len() as _;
            let n = unsafe { libc::recvmsg(sock.as_raw_fd(), &mut msg, 0) };
            assert!(n > 0, "unexpected EOF reading wire header");
            got += n as usize;
            unsafe {
                let mut c = libc::CMSG_FIRSTHDR(&msg);
                while !c.is_null() {
                    if (*c).cmsg_level == libc::SOL_SOCKET && (*c).cmsg_type == libc::SCM_RIGHTS {
                        let count = ((*c).cmsg_len as usize - libc::CMSG_LEN(0) as usize)
                            / std::mem::size_of::<RawFd>();
                        let ptr = libc::CMSG_DATA(c) as *const RawFd;
                        for i in 0..count {
                            fds.push(OwnedFd::from_raw_fd(*ptr.add(i)));
                        }
                    }
                    c = libc::CMSG_NXTHDR(&msg, c);
                }
            }
        }
        let obj = u32::from_ne_bytes([head[0], head[1], head[2], head[3]]);
        let word = u32::from_ne_bytes([head[4], head[5], head[6], head[7]]);
        let size = (word >> 16) as usize;
        let mut body = vec![0u8; size - 8];
        if !body.is_empty() {
            let mut clone = sock.try_clone().unwrap();
            clone.read_exact(&mut body).unwrap();
        }
        (
            Event {
                obj,
                op: (word & 0xffff) as u16,
                body,
            },
            fds,
        )
    }

    fn temp_sock(tag: &str) -> (PathBuf, UnixListener) {
        let p = PathBuf::from(format!(
            "/tmp/ls-wl-{tag}-{}-{}.sock",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_file(&p);
        let l = UnixListener::bind(&p).unwrap();
        (p, l)
    }

    #[test]
    fn hyprland_toplevel_export_round_trips_pixels_over_memfd() {
        let (path, listener) = temp_sock("hypr");
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            // get_registry(2) + sync(3)
            let (e1, _) = recv_with_fds(&s);
            assert_eq!((e1.obj, e1.op), (1, 1));
            let (e2, _) = recv_with_fds(&s);
            assert_eq!((e2.obj, e2.op), (1, 0));
            let mut reply = encode(2, 0, &[Arg::U(1), Arg::S(WL_SHM), Arg::U(1)]);
            reply.extend(encode(
                2,
                0,
                &[Arg::U(2), Arg::S(HYPR_EXPORT_MGR), Arg::U(2)],
            ));
            reply.extend(encode(3, 0, &[Arg::U(0)]));
            s.write_all(&reply).unwrap();

            // bind shm(4), bind mgr(5), capture_toplevel(frame=6, cursor=0, handle=0x1234)
            let _ = recv_with_fds(&s);
            let _ = recv_with_fds(&s);
            let (cap, _) = recv_with_fds(&s);
            assert_eq!((cap.obj, cap.op), (5, 0));
            assert_eq!(u32_at(&cap.body, 8), Some(0x1234));
            // Send buffer(ARGB8888, 2x1, stride 8), flags(y_invert=0), buffer_done
            let mut reply = encode(
                6,
                0,
                &[Arg::U(WL_SHM_ARGB8888), Arg::U(2), Arg::U(1), Arg::U(8)],
            );
            reply.extend(encode(6, 2, &[Arg::U(0)]));
            reply.extend(encode(6, 6, &[]));
            s.write_all(&reply).unwrap();

            // wl_shm.create_pool(7, size=8) with memfd
            let (pool, fds) = recv_with_fds(&s);
            assert_eq!((pool.obj, pool.op), (4, 0));
            assert_eq!(fds.len(), 1);
            // create_buffer(8) + frame.copy(8, ignore_damage=1)
            let _ = recv_with_fds(&s);
            let (copy, _) = recv_with_fds(&s);
            assert_eq!((copy.obj, copy.op), (6, 0));
            // Write BGRA pixels into the client's memfd: pixel0=(B=10,G=20,R=30,A=255), pixel1=(B=40,G=50,R=60,A=255)
            let mut f = std::fs::File::from(fds.into_iter().next().unwrap());
            f.write_all(&[10, 20, 30, 255, 40, 50, 60, 255]).unwrap();
            // frame.ready
            s.write_all(&encode(6, 3, &[Arg::U(0), Arg::U(0), Arg::U(0)]))
                .unwrap();
        });

        let res = capture_window_on(&path, Some(0x1234), "app", "title");
        server.join().unwrap();
        let _ = std::fs::remove_file(&path);
        match res {
            CaptureAttempt::Captured(f) => {
                assert_eq!((f.w, f.h), (2, 1));
                assert_eq!(f.rgba, vec![30, 20, 10, 255, 60, 50, 40, 255]);
            }
            _ => panic!("expected Captured"),
        }
    }

    #[test]
    fn ext_image_copy_capture_round_trips_pixels_over_memfd() {
        let (path, listener) = temp_sock("ext");
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let _ = recv_with_fds(&s); // get_registry
            let _ = recv_with_fds(&s); // sync(3)
            let mut reply = encode(2, 0, &[Arg::U(1), Arg::S(WL_SHM), Arg::U(1)]);
            reply.extend(encode(
                2,
                0,
                &[Arg::U(2), Arg::S(EXT_TOPLEVEL_LIST), Arg::U(1)],
            ));
            reply.extend(encode(
                2,
                0,
                &[Arg::U(3), Arg::S(EXT_TOPLEVEL_SOURCE_MGR), Arg::U(1)],
            ));
            reply.extend(encode(
                2,
                0,
                &[Arg::U(4), Arg::S(EXT_COPY_CAPTURE_MGR), Arg::U(1)],
            ));
            reply.extend(encode(3, 0, &[Arg::U(0)]));
            s.write_all(&reply).unwrap();

            // 4 binds + sync(8)
            for _ in 0..5 {
                let _ = recv_with_fds(&s);
            }
            // Announce toplevel handle 0xff000001 with title and app_id, then callback 8 done.
            let hid = 0xff00_0001u32;
            let mut reply = encode(5, 0, &[Arg::U(hid)]);
            reply.extend(encode(hid, 2, &[Arg::S("Hands Fixture")]));
            reply.extend(encode(hid, 3, &[Arg::S("hands-fixture")]));
            reply.extend(encode(hid, 1, &[]));
            reply.extend(encode(8, 0, &[Arg::U(0)]));
            s.write_all(&reply).unwrap();

            // create_source(9, hid) + create_session(10, 9, 0)
            let (src, _) = recv_with_fds(&s);
            assert_eq!((src.obj, src.op), (6, 0));
            assert_eq!(u32_at(&src.body, 4), Some(hid));
            let (sess, _) = recv_with_fds(&s);
            assert_eq!((sess.obj, sess.op), (7, 0));

            // buffer_size(1, 2) + shm_format(XRGB8888) + done
            let mut reply = encode(10, 0, &[Arg::U(1), Arg::U(2)]);
            reply.extend(encode(10, 1, &[Arg::U(WL_SHM_XRGB8888)]));
            reply.extend(encode(10, 4, &[]));
            s.write_all(&reply).unwrap();

            // wl_shm.create_pool(11, 8) with memfd
            let (_, fds) = recv_with_fds(&s);
            assert_eq!(fds.len(), 1);
            // create_buffer(12), create_frame(13), attach_buffer(12), damage_buffer, capture
            for _ in 0..5 {
                let _ = recv_with_fds(&s);
            }
            let mut f = std::fs::File::from(fds.into_iter().next().unwrap());
            f.write_all(&[1, 2, 3, 0, 4, 5, 6, 0]).unwrap();
            // frame.ready
            s.write_all(&encode(13, 3, &[])).unwrap();
        });

        let res = capture_window_on(&path, None, "hands-fixture", "Hands Fixture");
        server.join().unwrap();
        let _ = std::fs::remove_file(&path);
        match res {
            CaptureAttempt::Captured(f) => {
                assert_eq!((f.w, f.h), (1, 2));
                assert_eq!(f.rgba, vec![3, 2, 1, 255, 6, 5, 4, 255]);
            }
            _ => panic!("expected Captured"),
        }
    }
}
