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
use std::time::{Duration, Instant};

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_CAPTURE_BYTES: usize = 128 * 1024 * 1024;
// ext_image_copy_capture_frame_v1::failure_reason (unknown = 0, buffer_constraints = 1, stopped = 2)
const EXT_FAIL_BUFFER_CONSTRAINTS: u32 = 1;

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

/// The compositor's socket, from `WAYLAND_DISPLAY` (a name in `XDG_RUNTIME_DIR`, or an absolute path),
/// falling back to probing `XDG_RUNTIME_DIR` (or `/run/user/$UID`) for a live `wayland-*` socket when
/// started from SSH or a service without `WAYLAND_DISPLAY`.
pub fn display_socket() -> Option<PathBuf> {
    let rt = std::env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() })));
    if let Some(d) = std::env::var("WAYLAND_DISPLAY")
        .ok()
        .filter(|d| !d.is_empty())
    {
        let p = if d.starts_with('/') {
            PathBuf::from(d)
        } else {
            rt.join(d)
        };
        if p.exists() {
            return Some(p);
        }
    }
    let mut found: Vec<PathBuf> = std::fs::read_dir(&rt)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                return false;
            };
            name.starts_with("wayland-")
                && !name.ends_with(".lock")
                && UnixStream::connect(p).is_ok()
        })
        .collect();
    found.sort();
    // Prefer wayland-1 / wayland-0 when unambiguous, or first live compositor socket.
    if let Some(p) = found
        .iter()
        .find(|p| p.file_name().and_then(|n| n.to_str()) == Some("wayland-1"))
    {
        return Some(p.clone());
    }
    if let Some(p) = found
        .iter()
        .find(|p| p.file_name().and_then(|n| n.to_str()) == Some("wayland-0"))
    {
        return Some(p.clone());
    }
    found.into_iter().next()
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

fn read_event_by(sock: &mut UnixStream, deadline: Instant) -> Result<Event, String> {
    read_event(sock, deadline, false)
}

fn read_event(sock: &mut UnixStream, deadline: Instant, cancellable: bool) -> Result<Event, String> {
    // A slow partial header or body must not restart the capture budget.
    let mut read = |mut bytes: &mut [u8]| -> std::io::Result<()> {
        while !bytes.is_empty() {
            let left = deadline.checked_duration_since(Instant::now()).ok_or(std::io::ErrorKind::TimedOut)?;
            if cancellable && crate::cancel::is_current_cancelled() {
                return Err(std::io::ErrorKind::Interrupted.into());
            }
            sock.set_read_timeout(Some(if cancellable { left.min(IO_SLICE) } else { left }))?;
            let n = match sock.read(bytes) {
                Err(e) if cancellable && matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
                result => result?,
            };
            if n == 0 { return Err(std::io::ErrorKind::UnexpectedEof.into()); }
            bytes = &mut bytes[n..];
        }
        Ok(())
    };
    let mut head = [0u8; 8];
    read(&mut head).map_err(|e| format!("wayland read: {e}"))?;
    let obj = u32::from_ne_bytes([head[0], head[1], head[2], head[3]]);
    let word = u32::from_ne_bytes([head[4], head[5], head[6], head[7]]);
    let size = (word >> 16) as usize;
    if size < 8 {
        return Err("wayland: a malformed event".into());
    }
    let mut body = vec![0u8; size - 8];
    read(&mut body).map_err(|e| format!("wayland read: {e}"))?;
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
    deadline: Instant,
) -> Result<(), String> {
    loop {
        let e = read_event_by(sock, deadline)?;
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

fn connect_and_list(
    display: &Path,
    deadline: Instant,
) -> Result<(UnixStream, Vec<(u32, String, u32)>), String> {
    let sock = UnixStream::connect(display).map_err(|e| format!("{}: {e}", display.display()))?;
    registry(sock, deadline)
}

fn registry(mut sock: UnixStream, deadline: Instant) -> Result<(UnixStream, Vec<(u32, String, u32)>), String> {
    // wl_display.get_registry (new id 2), then wl_display.sync (callback 3) to learn every global.
    let mut out = encode(1, 1, &[Arg::U(2)]);
    out.extend(encode(1, 0, &[Arg::U(3)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;
    let mut globals = Vec::new();
    roundtrip(&mut sock, 3, &mut globals, deadline)?;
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
    let deadline = Instant::now() + CAPTURE_TIMEOUT;
    let (mut sock, mut globals) = connect_and_list(display, deadline)?;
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
    roundtrip(&mut sock, 6, &mut globals, deadline)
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

fn is_supported_shm_format(fmt: u32) -> bool {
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
    // Prefer opaque formats over premultiplied alpha formats for screenshots.
    for preferred in [
        WL_SHM_XRGB8888,
        DRM_XBGR8888,
        DRM_BGRX8888,
        DRM_RGBX8888,
        WL_SHM_ARGB8888,
        DRM_ABGR8888,
        DRM_BGRA8888,
        DRM_RGBA8888,
    ] {
        if formats.contains(&preferred) {
            return Some(preferred);
        }
    }
    None
}

#[inline]
fn unpremul(c: u8, a: u8) -> u8 {
    if a == 0 || a == 255 {
        c
    } else {
        (((c as u32) * 255 + (a as u32 / 2)) / (a as u32)).min(255) as u8
    }
}

/// Converts a wl_shm buffer into tightly packed straight-alpha RGBA8 pixels, flipping vertically when `y_invert` is set.
fn shm_to_rgba(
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
                    let a = s[3];
                    d[0] = unpremul(s[2], a);
                    d[1] = unpremul(s[1], a);
                    d[2] = unpremul(s[0], a);
                    d[3] = a;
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
                for (s, d) in row.chunks_exact(4).zip(dst.chunks_exact_mut(4)) {
                    let a = s[3];
                    d[0] = unpremul(s[0], a);
                    d[1] = unpremul(s[1], a);
                    d[2] = unpremul(s[2], a);
                    d[3] = a;
                }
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
                    let a = s[0];
                    d[0] = unpremul(s[1], a);
                    d[1] = unpremul(s[2], a);
                    d[2] = unpremul(s[3], a);
                    d[3] = a;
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
                    let a = s[0];
                    d[0] = unpremul(s[3], a);
                    d[1] = unpremul(s[2], a);
                    d[2] = unpremul(s[1], a);
                    d[3] = a;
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

fn upright(sx: usize, sy: usize, sw: usize, sh: usize, transform: u32) -> (usize, usize) {
    // Buffer coordinates -> upright image coordinates (+y down; inverse of wl_output::transform).
    match transform {
        1 => (sh - 1 - sy, sx),          // 90 CCW buffer -> rotate 90 CW
        2 => (sw - 1 - sx, sh - 1 - sy), // 180
        3 => (sy, sw - 1 - sx),          // 270 CCW buffer -> rotate 90 CCW
        4 => (sw - 1 - sx, sy),          // flipped horizontally
        5 => (sy, sx),                   // flipped + 90
        6 => (sx, sh - 1 - sy),          // flipped + 180 (vertical flip / Y-inverted GL)
        7 => (sh - 1 - sy, sw - 1 - sx), // flipped + 270
        _ => (sx, sy),
    }
}

/// Applies `wl_output::transform` (0..=7) to normalize captured RGBA pixels into upright top-to-bottom order.
fn apply_transform(
    rgba: Vec<u8>,
    w: u32,
    h: u32,
    transform: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    let (sw, sh) = (w as usize, h as usize);
    let expected = sw
        .checked_mul(sh)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "transform buffer size overflow".to_string())?;
    if rgba.len() != expected {
        return Err(format!(
            "transform buffer size mismatch ({} != {expected})",
            rgba.len()
        ));
    }
    if transform == 0 {
        return Ok((w, h, rgba));
    }
    if transform > 7 {
        return Err(format!("unsupported wl_output transform {transform}"));
    }
    let (dw, dh) = match transform {
        1 | 3 | 5 | 7 => (sh, sw),
        _ => (sw, sh),
    };
    let mut out = vec![0u8; expected];
    for sy in 0..sh {
        for sx in 0..sw {
            let (dx, dy) = upright(sx, sy, sw, sh, transform);
            let si = (sy * sw + sx) * 4;
            let di = (dy * dw + dx) * 4;
            out[di..di + 4].copy_from_slice(&rgba[si..si + 4]);
        }
    }
    Ok((dw as u32, dh as u32, out))
}

/// Validates dimensions/bounds, allocates a memfd `ShmBuf`, and creates the `wl_shm_pool` + `wl_buffer`.
#[allow(clippy::too_many_arguments)]
fn alloc_capture_shm(
    sock: &mut UnixStream,
    pool_id: u32,
    buf_id: u32,
    w: u32,
    h: u32,
    stride: u32,
    fmt: u32,
    deadline: Option<Instant>,
) -> Result<ShmBuf, String> {
    let min_stride = w
        .checked_mul(4)
        .ok_or_else(|| "capture stride overflow".to_string())?;
    if w == 0 || h == 0 || stride < min_stride {
        return Err(format!(
            "invalid capture dimensions {w}x{h} stride {stride}"
        ));
    }
    let iw = i32::try_from(w).map_err(|_| "capture width exceeds i32".to_string())?;
    let ih = i32::try_from(h).map_err(|_| "capture height exceeds i32".to_string())?;
    let ist = i32::try_from(stride).map_err(|_| "capture stride exceeds i32".to_string())?;
    let size = (stride as usize)
        .checked_mul(h as usize)
        .ok_or_else(|| "capture buffer overflow".to_string())?;
    if size > MAX_CAPTURE_BYTES {
        return Err(format!(
            "capture buffer too large ({size} > {MAX_CAPTURE_BYTES} bytes)"
        ));
    }
    let isize = i32::try_from(size).map_err(|_| "capture buffer size exceeds i32".to_string())?;
    let shm = ShmBuf::new(size)?;
    // wl_shm.create_pool(id=pool_id, fd, size)
    if let Some(end) = deadline { before_send(sock, end)?; }
    send_fds(
        sock,
        &encode(4, 0, &[Arg::U(pool_id), Arg::I(isize)]),
        &[shm.fd.as_raw_fd()],
    )?;
    // wl_shm_pool.create_buffer(id=buf_id, offset=0, w, h, stride, format)
    let create = encode(
        pool_id,
        0,
        &[
            Arg::U(buf_id),
            Arg::I(0),
            Arg::I(iw),
            Arg::I(ih),
            Arg::I(ist),
            Arg::U(fmt),
        ],
    );
    match deadline {
        Some(end) => send_by(sock, &create, end)?,
        None => sock.write_all(&create).map_err(|e| format!("wayland send: {e}"))?,
    }
    Ok(shm)
}

#[derive(Clone, Debug, Default)]
struct ForeignToplevel {
    id: u32,
    app_id: String,
    title: String,
    closed: bool,
}

/// Finds the unique Wayland foreign toplevel matching both `app` (case-insensitive) and exact `title`.
/// Never falls back to title-only matching across different apps, and refuses ambiguous matches.
fn match_toplevel(handles: &[ForeignToplevel], app: &str, title: &str) -> Result<u32, String> {
    let live: Vec<&ForeignToplevel> = handles.iter().filter(|h| !h.closed).collect();
    if live.is_empty() {
        return Err("compositor reported no mapped Wayland toplevels".into());
    }
    let app_l = app.to_lowercase();
    if app_l.is_empty() {
        return Err("window has no app_id for Wayland toplevel matching".into());
    }
    let exact: Vec<&ForeignToplevel> = live
        .iter()
        .copied()
        .filter(|h| h.app_id.to_lowercase() == app_l && h.title == title)
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].id);
    }
    if exact.len() > 1 {
        return Err(format!(
            "more than one Wayland toplevel matches {app} ({title}); cannot identify the window uniquely"
        ));
    }
    Err(format!(
        "window ({app} / {title}) was not found in the compositor's toplevel list"
    ))
}

/// Checks whether the running Wayland compositor exposes a per-window buffer capture protocol permitted for this
/// backend and access mode.
pub fn window_capture_protocol(allow_hyprland: bool, allow_ext: bool) -> Option<&'static str> {
    if !allow_hyprland && !allow_ext {
        return None;
    }
    let display = display_socket()?;
    let deadline = Instant::now() + CAPTURE_TIMEOUT;
    let (_, globals) = connect_and_list(&display, deadline).ok()?;
    find_global(&globals, WL_SHM)?;
    if allow_hyprland && find_global(&globals, HYPR_EXPORT_MGR).is_some() {
        return Some(HYPR_EXPORT_MGR);
    }
    if allow_ext
        && find_global(&globals, EXT_COPY_CAPTURE_MGR).is_some()
        && find_global(&globals, EXT_TOPLEVEL_SOURCE_MGR).is_some()
        && find_global(&globals, EXT_TOPLEVEL_LIST).is_some()
    {
        return Some(EXT_COPY_CAPTURE_MGR);
    }
    None
}

/// Captures a single window's buffer directly from the Wayland compositor.
/// - `hypr_handle = Some(w.id as u32)` enables exact-handle `hyprland_toplevel_export_manager_v1` (safe in Default).
/// - `allow_ext = true` enables `ext_image_copy_capture_manager_v1` (Full Access only).
pub fn capture_window(
    hypr_handle: Option<u32>,
    allow_ext: bool,
    app: &str,
    title: &str,
) -> CaptureAttempt {
    if hypr_handle.is_none() && !allow_ext {
        return CaptureAttempt::Unsupported;
    }
    let Some(display) = display_socket() else {
        return CaptureAttempt::Unsupported;
    };
    capture_window_on(&display, hypr_handle, allow_ext, app, title)
}

fn capture_window_on(
    display: &Path,
    hypr_handle: Option<u32>,
    allow_ext: bool,
    app: &str,
    title: &str,
) -> CaptureAttempt {
    if hypr_handle.is_none() && !allow_ext {
        return CaptureAttempt::Unsupported;
    }
    let deadline = Instant::now() + CAPTURE_TIMEOUT;
    let (mut sock, globals) = match connect_and_list(display, deadline) {
        Ok(v) => v,
        Err(e) => return CaptureAttempt::Failed(e),
    };
    let Some((shm_name, _)) = find_global(&globals, WL_SHM) else {
        return CaptureAttempt::Unsupported;
    };

    // 1. Hyprland exact window handle export: unambiguous and Default-safe. Never falls through to capture_ext.
    if let (Some(handle), Some((mgr_name, mgr_ver))) =
        (hypr_handle, find_global(&globals, HYPR_EXPORT_MGR))
    {
        return match capture_hyprland(&mut sock, shm_name, mgr_name, mgr_ver, handle, deadline) {
            Ok(frame) => CaptureAttempt::Captured(frame),
            Err(e) => CaptureAttempt::Failed(e),
        };
    }

    // 2. Standard ext-image-copy-capture-v1 + ext-foreign-toplevel-list-v1 (Full Access only; Sway 1.11+, etc.).
    if allow_ext {
        if let (Some((list_name, _)), Some((src_name, _)), Some((cap_name, _))) = (
            find_global(&globals, EXT_TOPLEVEL_LIST),
            find_global(&globals, EXT_TOPLEVEL_SOURCE_MGR),
            find_global(&globals, EXT_COPY_CAPTURE_MGR),
        ) {
            return match capture_ext(
                &mut sock, shm_name, list_name, src_name, cap_name, app, title, deadline,
            ) {
                Ok(frame) => CaptureAttempt::Captured(frame),
                Err(e) => CaptureAttempt::Failed(e),
            };
        }
    }

    CaptureAttempt::Unsupported
}

pub fn peer(sock: &UnixStream) -> Result<(i32, u32), String> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&cred) as libc::socklen_t;
    let mut len = size;
    let rc = unsafe { libc::getsockopt(sock.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED,
                                      std::ptr::addr_of_mut!(cred).cast(), &mut len) };
    if rc != 0 || len != size || cred.pid <= 0 { return Err("Unknown compositor peer".into()); }
    Ok((cred.pid, cred.uid))
}

// A sheet keeps the foreign-toplevel list alive on the same connection as all
// capture sources. A rejected event invalidates the entire operation.
const IO_SLICE: Duration = Duration::from_millis(25);

fn remaining(end: Instant) -> Result<Duration, String> {
    if crate::cancel::is_current_cancelled() { return Err("Capture cancelled".into()); }
    end.checked_duration_since(Instant::now()).ok_or_else(|| "Capture deadline exceeded".into())
}

fn before_send(sock: &UnixStream, end: Instant) -> Result<(), String> {
    sock.set_write_timeout(Some(remaining(end)?.min(IO_SLICE))).map_err(|e| e.to_string())
}

fn send_by(sock: &mut UnixStream, mut bytes: &[u8], end: Instant) -> Result<(), String> {
    while !bytes.is_empty() {
        before_send(sock, end)?;
        match sock.write(bytes) {
            Ok(0) => return Err("Wayland connection closed".into()),
            Ok(n) => bytes = &bytes[n..],
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

fn authorized(allowed: &dyn Fn() -> bool) -> Result<(), String> {
    if allowed() { Ok(()) } else { Err("Window capture authorization changed".into()) }
}

/// Average each source box directly from the single mapping. Rotate the destination
/// index, keeping source reads contiguous even for a 90-degree transform.
fn preview(shm: &ShmBuf, width: u32, height: u32, fmt: u32, transform: u32,
           end: Instant, allowed: &dyn Fn() -> bool) -> Result<CapturedFrame, String> {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || transform > 7 || shm.len > MAX_CAPTURE_BYTES ||
        w.checked_mul(h).and_then(|n| n.checked_mul(4)) != Some(shm.len) {
        return Err("Invalid preview buffer".into());
    }
    let (r, g, b, alpha) = match fmt {
        WL_SHM_ARGB8888 | WL_SHM_XRGB8888 => (2, 1, 0, (fmt == WL_SHM_ARGB8888).then_some(3)),
        DRM_ABGR8888 | DRM_XBGR8888 => (0, 1, 2, (fmt == DRM_ABGR8888).then_some(3)),
        DRM_BGRA8888 | DRM_BGRX8888 => (1, 2, 3, (fmt == DRM_BGRA8888).then_some(0)),
        DRM_RGBA8888 | DRM_RGBX8888 => (3, 2, 1, (fmt == DRM_RGBA8888).then_some(0)),
        _ => return Err("Unsupported capture format".into()),
    };
    let rotated = transform % 2 == 1;
    let (max_w, max_h) = if rotated { (540, 776) } else { (776, 540) };
    let long = w.max(h) as u64;
    let limit = long.min(max_w * long / w as u64).min(max_h * long / h as u64);
    let fit = |n| ((n as u64 * limit + long / 2) / long).max(1) as usize;
    let (nw, nh) = (fit(w), fit(h));
    let (dw, dh) = if rotated { (nh, nw) } else { (nw, nh) };
    let mut rgba = vec![0; dw * dh * 4];
    let src = shm.as_slice();
    let edge = |i: usize, size: usize, count: usize| (i as u64 * size as u64 / count as u64) as usize;
    let (mut pixels, mut poll, mut recheck) = (0, 0, 0);
    for y in 0..nh {
        let (y0, y1) = (edge(y, h, nh), edge(y+1, h, nh));
        for x in 0..nw {
            // Bound work between cancellation checks even for very thin sources.
            if pixels >= poll {
                remaining(end)?;
                poll = pixels + 65536;
                if pixels >= recheck {
                    authorized(allowed)?;
                    recheck = pixels + (w * h / 12).max(262144);
                }
            }
            let (x0, x1) = (edge(x, w, nw), edge(x+1, w, nw));
            let mut sum = [0u64; 4];
            for sy in y0..y1 {
                let row = &src[(sy*w+x0)*4..(sy*w+x1)*4];
                for p in row.chunks_exact(4) {
                    let a = alpha.map_or(255, |index| p[index]);
                    sum[0] += u64::from(unpremul(p[r], a));
                    sum[1] += u64::from(unpremul(p[g], a));
                    sum[2] += u64::from(unpremul(p[b], a));
                    sum[3] += u64::from(a);
                }
            }
            let count = (x1-x0) * (y1-y0);
            pixels += count;
            let (dx, dy) = upright(x, y, nw, nh, transform);
            let i = (dy*dw+dx)*4;
            rgba[i..i+4].copy_from_slice(&sum.map(|v| (v / count as u64) as u8));
        }
    }
    authorized(allowed)?;
    remaining(end)?;
    Ok(CapturedFrame { w: dw as u32, h: dh as u32, rgba })
}

#[derive(Default)]
struct LiveHandle {
    identified: bool,
    done: bool,
    closed: bool,
}

pub struct SheetCapture {
    sock: UnixStream,
    globals: [u32; 4],
    handles: HashMap<u32, LiveHandle>,
    identities: HashMap<String, u32>,
    selected: Vec<u32>,
    next: u32,
}

impl SheetCapture {
    pub fn open(expected: (i32, u32)) -> Result<Self, String> {
        use std::os::unix::fs::FileTypeExt;
        let deadline = Instant::now() + CAPTURE_TIMEOUT;
        let rt = crate::desktop::runtime_dir();
        let display = if let Some(pin) = std::env::var_os("WAYLAND_DISPLAY").filter(|s| !s.is_empty()) {
            rt.join(pin)
        } else {
            // Do not probe an arbitrary compositor or fall through a stale explicit pin.
            let mut found = None;
            for item in std::fs::read_dir(rt).map_err(|e| e.to_string())? {
                let entry = item.map_err(|e| e.to_string())?;
                if entry.file_name().as_encoded_bytes().starts_with(b"wayland-")
                    && entry.file_type().map_err(|e| e.to_string())?.is_socket()
                    && found.replace(entry.path()).is_some() { return Err("Ambiguous Wayland display".into()); }
            }
            found.ok_or("No Wayland display")?
        };
        Self::open_on(&display, expected, deadline)
    }

    fn open_on(path: &Path, expected: (i32, u32), end: Instant) -> Result<Self, String> {
        use futures_util::future::{select, Either};
        let mut connect = std::pin::pin!(async_io::Async::<UnixStream>::connect(path));
        let mut sock = loop {
            let timer = async_io::Timer::after(remaining(end)?.min(IO_SLICE));
            if let Either::Right((result, _)) = async_io::block_on(select(timer, connect.as_mut())) {
                break result.and_then(|s| s.into_inner()).map_err(|e| e.to_string())?;
            }
        };
        if peer(&sock)? != expected { return Err("Wrong compositor".into()); }
        sock.set_nonblocking(false).map_err(|e| e.to_string())?;
        let required = [WL_SHM, EXT_TOPLEVEL_LIST, EXT_TOPLEVEL_SOURCE_MGR, EXT_COPY_CAPTURE_MGR];
        let mut globals = [0; 4];
        let mut get = encode(1, 1, &[Arg::U(2)]);
        get.extend(encode(1, 0, &[Arg::U(3)]));
        send_by(&mut sock, &get, end)?;
        loop {
            let e = read_event(&mut sock, end, true)?;
            match (e.obj, e.op) {
                (1, 0) | (2, 1) => return Err("Wayland registry changed".into()),
                (3, 0) => break,
                (2, 0) => {
                    let name = u32_at(&e.body, 0).ok_or("Missing global name")?;
                    let (iface, off) = str_at(&e.body, 4).ok_or("Missing global interface")?;
                    if let Some(i) = required.iter().position(|s| *s == iface) {
                        if globals[i] != 0 || globals.contains(&name) || u32_at(&e.body, off).unwrap_or(0) == 0 {
                            return Err("Invalid Wayland capture global".into());
                        }
                        globals[i] = name;
                    }
                }
                _ => {}
            }
        }
        if globals.contains(&0) { return Err("Missing per-window capture protocol".into()); }
        let mut bind = Vec::new();
        for (i, iface) in required.iter().enumerate() {
            bind.extend(encode(2, 0, &[Arg::U(globals[i]), Arg::S(iface), Arg::U(1), Arg::U(4 + i as u32)]));
        }
        send_by(&mut sock, &bind, end)?;
        let mut session = Self {
            sock, globals, handles: HashMap::new(), identities: HashMap::new(), selected: vec![], next: 8,
        };
        session.sync(end)?;
        Ok(session)
    }

    // Handle all list traffic even while negotiating a frame for another window.
    fn event(&mut self, end: Instant) -> Result<Event, String> {
        let e = read_event(&mut self.sock, end, true)?;
        match (e.obj, e.op) {
            (1, 0) | (5, 1) => return Err("Wayland capture inventory unavailable".into()),
            (2, 1) if self.globals.contains(&u32_at(&e.body, 0).ok_or("Invalid global removal")?) =>
                return Err("Capture protocol removed".into()),
            (5, 0) => {
                let id = u32_at(&e.body, 0).ok_or("Missing toplevel object")?;
                if id < 0xff00_0000 || self.handles.len() >= 16384 || self.handles.insert(id, LiveHandle::default()).is_some() {
                    return Err("Invalid or duplicate toplevel object".into());
                }
            }
            (obj, op) if obj >= 0xff00_0000 => {
                let h = self.handles.get_mut(&obj).ok_or("Unknown toplevel")?;
                if h.closed { return Err("Event for closed toplevel".into()); }
                match op {
                    0 if self.selected.contains(&obj) => return Err("Selected window closed".into()),
                    0 => h.closed = true,
                    1 if h.identified => h.done = true,
                    2 | 3 => h.done = false,
                    4 if !h.identified => {
                        let (id, off) = str_at(&e.body, 0).ok_or("Missing identifier")?;
                        if id.is_empty() || id.len() > 32 || !id.is_ascii() || off != e.body.len()
                            || e.body.get(4 + id.len()) != Some(&0) || self.identities.insert(id, obj).is_some() {
                            return Err("Malformed or duplicate window identifier".into());
                        }
                        h.identified = true;
                    }
                    _ => return Err("Incomplete or changed window identity".into()),
                }
            }
            _ => {}
        }
        Ok(e)
    }

    fn complete(&self) -> bool {
        self.handles.values().all(|h| h.closed || h.done)
    }

    fn sync(&mut self, end: Instant) -> Result<(), String> {
        let callback = self.next;
        self.next += 1;
        send_by(&mut self.sock, &encode(1, 0, &[Arg::U(callback)]), end)?;
        let mut synced = false;
        while !synced || !self.complete() {
            let e = self.event(end)?;
            synced |= (e.obj, e.op) == (callback, 0);
        }
        remaining(end)?;
        Ok(())
    }

    pub fn supports(&self, stable: &str) -> bool {
        self.identities.get(stable).is_some_and(|obj| {
            let h = &self.handles[obj];
            !h.closed && h.done
        })
    }

    pub fn prepare(&mut self, stable: &[&str]) -> Result<(), String> {
        if !self.selected.is_empty() || !(2..=4).contains(&stable.len()) { return Err("Invalid selection".into()); }
        let mut selected = Vec::new();
        for id in stable {
            if !self.supports(id) || selected.contains(&self.identities[*id]) {
                return Err("Missing or duplicate selected window".into());
            }
            selected.push(self.identities[*id]);
        }
        self.selected = selected;
        self.verify()
    }

    pub fn verify(&mut self) -> Result<(), String> {
        self.sync(Instant::now() + CAPTURE_TIMEOUT)
    }

    pub fn capture(&mut self, stable: &str, allowed: &dyn Fn() -> bool) -> Result<CapturedFrame, String> {
        self.capture_by(stable, Instant::now() + CAPTURE_TIMEOUT, allowed)
    }

    fn capture_by(&mut self, stable: &str, end: Instant, allowed: &dyn Fn() -> bool) -> Result<CapturedFrame, String> {
        self.sync(end)?;
        let handle = *self.identities.get(stable).ok_or("Missing selected window")?;
        if !self.selected.contains(&handle) || !self.supports(stable) { return Err("Unverified window".into()); }
        let src = self.next;
        self.next += 5;
        let (session, pool, buf, frame) = (src + 1, src + 2, src + 3, src + 4);
        let mut request = encode(6, 0, &[Arg::U(src), Arg::U(handle)]);
        request.extend(encode(7, 0, &[Arg::U(session), Arg::U(src), Arg::U(0)]));
        authorized(allowed)?;
        send_by(&mut self.sock, &request, end)?;
        let mut dims = None;
        let mut formats = Vec::new();
        loop {
            let e = self.event(end)?;
            if e.obj != session { continue; }
            match e.op {
                0 => dims = u32_at(&e.body, 0).zip(u32_at(&e.body, 4)),
                1 => formats.push(u32_at(&e.body, 0).ok_or("Missing format")?),
                4 => break,
                5 => return Err("Capture session stopped".into()),
                _ => {}
            }
        }
        if !self.complete() { return Err("Unresolved window during capture".into()); }
        let (w, h) = dims.ok_or("Missing capture dimensions")?;
        let fmt = pick_shm_format(&formats).ok_or("Unsupported pixel format")?;
        let stride = w.checked_mul(4).ok_or("Capture stride overflow")?;
        authorized(allowed)?;
        let shm = alloc_capture_shm(&mut self.sock, pool, buf, w, h, stride, fmt, Some(end))?;
        let mut out = encode(session, 0, &[Arg::U(frame)]);
        out.extend(encode(frame, 1, &[Arg::U(buf)]));
        out.extend(encode(frame, 2, &[Arg::I(0), Arg::I(0), Arg::U(w), Arg::U(h)]));
        out.extend(encode(frame, 3, &[]));
        authorized(allowed)?;
        send_by(&mut self.sock, &out, end)?;
        let mut transform = 0;
        loop {
            let e = self.event(end)?;
            match (e.obj, e.op) {
                (o, 0) if o == frame => transform = u32_at(&e.body, 0).ok_or("Invalid transform")?,
                (o, 3) if o == frame => break,
                (o, 4) if o == frame => return Err("Window capture failed".into()),
                (o, 5) if o == session => return Err("Capture session stopped".into()),
                _ => {}
            }
        }
        if !self.complete() { return Err("Unresolved window during capture".into()); }
        authorized(allowed)?;
        let mut bye = encode(frame, 0, &[]);
        bye.extend(encode(buf, 0, &[]));
        bye.extend(encode(pool, 1, &[]));
        bye.extend(encode(session, 1, &[]));
        bye.extend(encode(src, 0, &[]));
        send_by(&mut self.sock, &bye, end)?;
        preview(&shm, w, h, fmt, transform, end, allowed)
    }
}

fn capture_hyprland(
    sock: &mut UnixStream,
    shm_name: u32,
    mgr_name: u32,
    mgr_ver: u32,
    handle: u32,
    deadline: Instant,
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

    let mut offered: Vec<(u32, u32, u32, u32)> = Vec::new();
    let mut y_invert = false;
    loop {
        let e = read_event_by(sock, deadline)?;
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
                    if is_supported_shm_format(fmt) {
                        offered.push((fmt, w, h, st));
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

    let fmts: Vec<u32> = offered.iter().map(|&(f, _, _, _)| f).collect();
    let best_fmt = pick_shm_format(&fmts)
        .ok_or_else(|| "hyprland_toplevel_export offered no supported shm format".to_string())?;
    let (fmt, w, h, stride) = offered
        .into_iter()
        .find(|&(f, _, _, _)| f == best_fmt)
        .unwrap();

    let shm = alloc_capture_shm(sock, 7, 8, w, h, stride, fmt, None)?;
    // frame.copy(buffer=8, ignore_damage=1)
    sock.write_all(&encode(6, 0, &[Arg::U(8), Arg::I(1)]))
        .map_err(|e| format!("wayland send: {e}"))?;

    loop {
        let e = read_event_by(sock, deadline)?;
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

#[allow(clippy::too_many_arguments)]
fn capture_ext(
    sock: &mut UnixStream,
    shm_name: u32,
    list_name: u32,
    src_name: u32,
    cap_name: u32,
    app: &str,
    title: &str,
    deadline: Instant,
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
        let e = read_event_by(sock, deadline)?;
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

    // Stop further toplevel list events (opcode 0), then create_source(9, handle_id) and create_session(10, 9, 0).
    let mut out = encode(5, 0, &[]);
    out.extend(encode(6, 0, &[Arg::U(9), Arg::U(handle_id)]));
    out.extend(encode(7, 0, &[Arg::U(10), Arg::U(9), Arg::U(0)]));
    sock.write_all(&out)
        .map_err(|e| format!("wayland send: {e}"))?;

    let mut dims: Option<(u32, u32)> = None;
    let mut formats: Vec<u32> = Vec::new();
    loop {
        let e = read_event_by(sock, deadline)?;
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

    // Attempt capture; retry once with updated constraints if frame.failed reports buffer_constraints (reason == 1).
    let mut next_id = 11u32;
    let mut pending_dims: Option<(u32, u32)> = None;
    let mut pending_formats: Vec<u32> = Vec::new();
    for attempt in 0..2 {
        let (w, h) = dims.ok_or_else(|| "capture session sent no buffer_size".to_string())?;
        let fmt = pick_shm_format(&formats)
            .ok_or_else(|| "capture session offered no supported shm format".to_string())?;
        let stride = w
            .checked_mul(4)
            .ok_or_else(|| "capture stride overflow".to_string())?;
        let pool_id = next_id;
        let buf_id = next_id + 1;
        let frame_id = next_id + 2;
        next_id += 3;

        let shm = alloc_capture_shm(sock, pool_id, buf_id, w, h, stride, fmt, None)?;
        let iw = i32::try_from(w).map_err(|_| "capture width exceeds i32".to_string())?;
        let ih = i32::try_from(h).map_err(|_| "capture height exceeds i32".to_string())?;
        // create_frame(frame_id), attach_buffer(buf_id), damage_buffer(0,0,w,h), capture()
        let mut out = encode(10, 0, &[Arg::U(frame_id)]);
        out.extend(encode(frame_id, 1, &[Arg::U(buf_id)]));
        out.extend(encode(
            frame_id,
            2,
            &[Arg::I(0), Arg::I(0), Arg::I(iw), Arg::I(ih)],
        ));
        out.extend(encode(frame_id, 3, &[]));
        sock.write_all(&out)
            .map_err(|e| format!("wayland send: {e}"))?;

        let mut transform = 0u32;
        let mut constraints_updated = false;
        let mut retry_constraints = false;
        loop {
            let e = read_event_by(sock, deadline)?;
            match (e.obj, e.op) {
                (1, 0) => {
                    let code = u32_at(&e.body, 4).unwrap_or(0);
                    let text = str_at(&e.body, 8).map(|(s, _)| s).unwrap_or_default();
                    return Err(format!("compositor error {code}: {text}"));
                }
                (10, 0) => {
                    if let (Some(nw), Some(nh)) = (u32_at(&e.body, 0), u32_at(&e.body, 4)) {
                        pending_dims = Some((nw, nh));
                    }
                }
                (10, 1) => {
                    if let Some(nf) = u32_at(&e.body, 0) {
                        pending_formats.push(nf);
                    }
                }
                (10, 4) => {
                    if let Some(d) = pending_dims.take() {
                        dims = Some(d);
                    }
                    if !pending_formats.is_empty() {
                        formats = std::mem::take(&mut pending_formats);
                    }
                    constraints_updated = true;
                }
                (o, 0) if o == frame_id => {
                    // ext_image_copy_capture_frame_v1::transform(transform)
                    if let Some(t) = u32_at(&e.body, 0) {
                        transform = t;
                    }
                }
                (o, 3) if o == frame_id => break, // ready
                (o, 4) if o == frame_id => {
                    let reason = u32_at(&e.body, 0).unwrap_or(0);
                    if reason == EXT_FAIL_BUFFER_CONSTRAINTS && attempt == 0 {
                        // buffer_constraints: destroy old frame/buffer/pool, wait for session.done if not yet
                        // committed, then retry with the updated session constraints.
                        let mut cleanup = encode(frame_id, 0, &[]);
                        cleanup.extend(encode(buf_id, 0, &[]));
                        cleanup.extend(encode(pool_id, 1, &[]));
                        let _ = sock.write_all(&cleanup);
                        while !constraints_updated {
                            let se = read_event_by(sock, deadline)?;
                            match (se.obj, se.op) {
                                (1, 0) => {
                                    let code = u32_at(&se.body, 4).unwrap_or(0);
                                    let text =
                                        str_at(&se.body, 8).map(|(s, _)| s).unwrap_or_default();
                                    return Err(format!("compositor error {code}: {text}"));
                                }
                                (10, 0) => {
                                    if let (Some(nw), Some(nh)) =
                                        (u32_at(&se.body, 0), u32_at(&se.body, 4))
                                    {
                                        pending_dims = Some((nw, nh));
                                    }
                                }
                                (10, 1) => {
                                    if let Some(nf) = u32_at(&se.body, 0) {
                                        pending_formats.push(nf);
                                    }
                                }
                                (10, 4) => {
                                    if let Some(d) = pending_dims.take() {
                                        dims = Some(d);
                                    }
                                    if !pending_formats.is_empty() {
                                        formats = std::mem::take(&mut pending_formats);
                                    }
                                    constraints_updated = true;
                                }
                                (10, 5) => {
                                    return Err("ext_image_copy_capture session stopped".into())
                                }
                                _ => {}
                            }
                        }
                        retry_constraints = true;
                        break;
                    }
                    return Err(format!(
                        "ext_image_copy_capture frame failed (reason {reason})"
                    ));
                }
                (10, 5) => return Err("ext_image_copy_capture session stopped".into()),
                _ => {}
            }
        }
        if retry_constraints {
            continue;
        }

        let rgba = shm_to_rgba(shm.as_slice(), w, h, stride, fmt, false)?;
        let (out_w, out_h, out_rgba) = apply_transform(rgba, w, h, transform)?;
        let mut bye = encode(frame_id, 0, &[]);
        bye.extend(encode(buf_id, 0, &[]));
        bye.extend(encode(pool_id, 1, &[]));
        bye.extend(encode(10, 1, &[]));
        bye.extend(encode(9, 0, &[]));
        bye.extend(encode(7, 2, &[]));
        bye.extend(encode(6, 1, &[]));
        bye.extend(encode(5, 1, &[]));
        let _ = sock.write_all(&bye);
        return Ok(CapturedFrame {
            w: out_w,
            h: out_h,
            rgba: out_rgba,
        });
    }

    Err("ext_image_copy_capture exceeded retry limit".into())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    struct TempSock {
        path: PathBuf,
    }

    impl TempSock {
        fn bind(tag: &str) -> (Self, UnixListener) {
            let path = PathBuf::from(format!(
                "/tmp/ls-wl-{tag}-{}-{}.sock",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            let _ = std::fs::remove_file(&path);
            let listener = UnixListener::bind(&path).unwrap();
            (Self { path }, listener)
        }
    }

    impl Drop for TempSock {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }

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
    fn shm_to_rgba_converts_formats_stride_unpremul_and_y_invert() {
        // 2x2 image with stride 12 (4 padding bytes per row).
        // Row 0: pixel(0,0) opaque B=10 G=20 R=30 A=255, pixel(1,0) 50% premul B=50 G=64 R=100 A=128
        // Row 1: pixel(0,1) B=50 G=60 R=70 A=255, pixel(1,1) B=0 G=0 R=0 A=0
        let src = vec![
            10, 20, 30, 255, 50, 64, 100, 128, 99, 99, 99, 99, // row 0 + pad
            50, 60, 70, 255, 0, 0, 0, 0, 88, 88, 88, 88, // row 1 + pad
        ];
        let argb = shm_to_rgba(&src, 2, 2, 12, WL_SHM_ARGB8888, false).unwrap();
        assert_eq!(
            argb,
            vec![30, 20, 10, 255, 199, 128, 100, 128, 70, 60, 50, 255, 0, 0, 0, 0]
        );
        let xrgb_flip = shm_to_rgba(&src, 2, 2, 12, WL_SHM_XRGB8888, true).unwrap();
        assert_eq!(
            xrgb_flip,
            vec![70, 60, 50, 255, 0, 0, 0, 255, 30, 20, 10, 255, 100, 64, 50, 255]
        );
        assert_eq!(
            pick_shm_format(&[WL_SHM_ARGB8888, WL_SHM_XRGB8888]),
            Some(WL_SHM_XRGB8888),
            "prefers opaque format over alpha format"
        );
        assert!(shm_to_rgba(&src, 2, 2, 12, 0xdead_beef, false).is_err());
    }

    #[test]
    fn apply_transform_handles_flipped_180_and_rotations() {
        // 2x1: left=red, right=blue
        let row = vec![255, 0, 0, 255, 0, 0, 255, 255];
        // transform 1 (90 CCW buffer -> rotate 90 CW -> 1x2 upright: top=red, bottom=blue)
        let (w, h, r90) = apply_transform(row.clone(), 2, 1, 1).unwrap();
        assert_eq!((w, h), (1, 2));
        assert_eq!(r90, vec![255, 0, 0, 255, 0, 0, 255, 255]);
        // transform 3 (270 CCW buffer -> rotate 90 CCW -> 1x2 upright: top=blue, bottom=red)
        let (w, h, r270) = apply_transform(row.clone(), 2, 1, 3).unwrap();
        assert_eq!((w, h), (1, 2));
        assert_eq!(r270, vec![0, 0, 255, 255, 255, 0, 0, 255]);
        // 1x2: top=red, bottom=blue; transform 6 (flipped_180 = vertical flip) -> top=blue, bottom=red
        let col = vec![255, 0, 0, 255, 0, 0, 255, 255];
        let (w, h, flip) = apply_transform(col, 1, 2, 6).unwrap();
        assert_eq!((w, h), (1, 2));
        assert_eq!(flip, vec![0, 0, 255, 255, 255, 0, 0, 255]);
        assert!(apply_transform(row, 2, 1, 99).is_err());
        assert!(apply_transform(vec![0; 4], 2, 2, 1).is_err());
    }

    #[test]
    fn match_toplevel_requires_app_and_title_and_refuses_cross_app_fallback() {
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
                app_id: "org.gnome.Settings".into(),
                title: "Settings".into(),
                closed: false,
            },
        ];
        assert_eq!(
            match_toplevel(&handles, "hands-fixture", "Hands Fixture").unwrap(),
            101
        );
        // Never match another app's window by title alone even when the title is unique.
        assert!(match_toplevel(&handles, "foo", "Settings").is_err());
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

    #[test]
    fn hyprland_toplevel_export_round_trips_pixels_over_memfd() {
        let (sock_guard, listener) = TempSock::bind("hypr");
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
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

            let _ = recv_with_fds(&s);
            let _ = recv_with_fds(&s);
            let (cap, _) = recv_with_fds(&s);
            assert_eq!((cap.obj, cap.op), (5, 0));
            assert_eq!(u32_at(&cap.body, 8), Some(0x1234));
            let mut reply = encode(
                6,
                0,
                &[Arg::U(WL_SHM_ARGB8888), Arg::U(2), Arg::U(1), Arg::U(8)],
            );
            reply.extend(encode(6, 2, &[Arg::U(0)]));
            reply.extend(encode(6, 6, &[]));
            s.write_all(&reply).unwrap();

            let (pool, fds) = recv_with_fds(&s);
            assert_eq!((pool.obj, pool.op), (4, 0));
            assert_eq!(fds.len(), 1);
            let _ = recv_with_fds(&s);
            let (copy, _) = recv_with_fds(&s);
            assert_eq!((copy.obj, copy.op), (6, 0));
            let mut f = std::fs::File::from(fds.into_iter().next().unwrap());
            f.write_all(&[10, 20, 30, 255, 40, 50, 60, 255]).unwrap();
            s.write_all(&encode(6, 3, &[Arg::U(0), Arg::U(0), Arg::U(0)]))
                .unwrap();
        });

        let res = capture_window_on(&sock_guard.path, Some(0x1234), false, "app", "title");
        server.join().unwrap();
        match res {
            CaptureAttempt::Captured(f) => {
                assert_eq!((f.w, f.h), (2, 1));
                assert_eq!(f.rgba, vec![30, 20, 10, 255, 60, 50, 40, 255]);
            }
            _ => panic!("expected Captured"),
        }
    }

    #[test]
    fn hyprland_failure_never_falls_back_to_ext_and_default_disallows_ext() {
        let (sock_guard, listener) = TempSock::bind("hypr-nofallback");
        let server = std::thread::spawn(move || {
            // Connection 1: Hyprland + ext both advertised, Hyprland fails -> must NOT fall back to ext.
            let (mut s, _) = listener.accept().unwrap();
            let _ = recv_with_fds(&s);
            let _ = recv_with_fds(&s);
            let mut reply = encode(2, 0, &[Arg::U(1), Arg::S(WL_SHM), Arg::U(1)]);
            reply.extend(encode(
                2,
                0,
                &[Arg::U(2), Arg::S(HYPR_EXPORT_MGR), Arg::U(2)],
            ));
            reply.extend(encode(
                2,
                0,
                &[Arg::U(3), Arg::S(EXT_TOPLEVEL_LIST), Arg::U(1)],
            ));
            reply.extend(encode(
                2,
                0,
                &[Arg::U(4), Arg::S(EXT_TOPLEVEL_SOURCE_MGR), Arg::U(1)],
            ));
            reply.extend(encode(
                2,
                0,
                &[Arg::U(5), Arg::S(EXT_COPY_CAPTURE_MGR), Arg::U(1)],
            ));
            reply.extend(encode(3, 0, &[Arg::U(0)]));
            s.write_all(&reply).unwrap();
            for _ in 0..3 {
                let _ = recv_with_fds(&s);
            }
            // Hyprland frame failed (opcode 4).
            s.write_all(&encode(6, 4, &[])).unwrap();

            // Connection 2 is NOT opened when allow_ext = false && hypr_handle = None (short-circuits before connect).
        });

        let r1 = capture_window_on(&sock_guard.path, Some(0x9999), true, "firefox", "New Tab");
        assert!(matches!(r1, CaptureAttempt::Failed(_)));
        // Even with a nonexistent socket path, Default mode without a Hyprland handle short-circuits to Unsupported.
        let r2 = capture_window_on(
            Path::new("/tmp/ls-wl-nonexistent-socket.sock"),
            None,
            false,
            "firefox",
            "New Tab",
        );
        assert!(matches!(r2, CaptureAttempt::Unsupported));
        server.join().unwrap();
    }

    const FIRST: u32 = 0xff000001;
    const SECOND: u32 = 0xff000002;

    fn expect_sync(s: &mut UnixStream, mut pending: Vec<u8>) {
        let request = recv_with_fds(s).0;
        assert_eq!((request.obj, request.op), (1, 0));
        pending.extend(encode(u32_at(&request.body, 0).unwrap(), 0, &[Arg::U(1)]));
        s.write_all(&pending).unwrap();
    }

    use std::sync::atomic::{AtomicBool, Ordering};

    pub(crate) fn serve_sheet(s: UnixStream, case: &str) {
        serve_controlled(s, case, &AtomicBool::new(true))
    }

    fn serve_controlled(mut s: UnixStream, case: &str, access: &AtomicBool) {
        s.set_read_timeout(Some(CAPTURE_TIMEOUT)).unwrap();
        let eof = |mut s: &UnixStream| assert!(matches!(s.read(&mut [0]).map_err(|e| e.kind()),
            Ok(0) | Err(std::io::ErrorKind::ConnectionReset)), "unexpected request for {case}");
        if case == "peer" { return eof(&s); }
        recv_with_fds(&s);
        let mut registry = Vec::new();
        let globals = [WL_SHM, EXT_TOPLEVEL_LIST, EXT_TOPLEVEL_SOURCE_MGR, EXT_COPY_CAPTURE_MGR, HYPR_EXPORT_MGR];
        for (i, iface) in globals.iter().enumerate() {
            if case == "unsupported" && *iface == EXT_TOPLEVEL_SOURCE_MGR { continue; }
            registry.extend(encode(2, 0, &[Arg::U(i as u32 + 1), Arg::S(iface), Arg::U(1)]));
        }
        expect_sync(&mut s, registry);
        if case == "unsupported" { return eof(&s); }
        for _ in 0..4 { recv_with_fds(&s); }
        let mut list = encode(5, 0, &[Arg::U(FIRST)]);
        list.extend(encode(FIRST, 4, &[Arg::S("a")]));
        list.extend(encode(FIRST, 1, &[]));
        if case != "missing" { list.extend(encode(5, 0, &[Arg::U(SECOND)])); }
        if case == "collision" {
            list.extend(encode(5, 0, &[Arg::U(SECOND + 1)]));
            list.extend(encode(SECOND + 1, 4, &[Arg::S("c")]));
            list.extend(encode(SECOND + 1, 1, &[]));
        }
        expect_sync(&mut s, list); // The second identifier and done arrive after sync.
        if case == "missing" { return eof(&s); }
        let mut late = encode(SECOND, 4, &[Arg::S(if case == "duplicate" { "a" } else { "b" })]);
        if case == "closed" { late.extend(encode(SECOND, 0, &[])); }
        if !matches!(case, "stall" | "cancel" | "closed") { late.extend(encode(SECOND, 1, &[])); }
        s.write_all(&late).unwrap();
        if case == "cancel" {
            crate::cancel::cancel(None);
            let _ = s.write_all(&encode(SECOND, 1, &[]));
        }
        if matches!(case, "list" | "stall" | "cancel" | "duplicate" | "closed") { return eof(&s); }
        expect_sync(&mut s, vec![]); // preflight both objects before the first export
        for (i, handle) in [FIRST, SECOND].into_iter().enumerate() {
            if case == "revoke_sync" {
                let request = recv_with_fds(&s).0;
                assert_eq!((request.obj, request.op), (1, 0));
                access.store(false, Ordering::SeqCst);
                s.write_all(&encode(u32_at(&request.body, 0).unwrap(), 0, &[Arg::U(1)])).unwrap();
                return eof(&s); // No create_source after revocation.
            }
            expect_sync(&mut s, vec![]);
            let source = recv_with_fds(&s).0;
            assert_eq!((source.obj, source.op, u32_at(&source.body, 4)), (6, 0, Some(handle)));
            let session = u32_at(&recv_with_fds(&s).0.body, 0).unwrap();
            let (width, height) = match case {
                "large" if i == 0 => (8192, 4096),
                "oversize" => (33554433, 1),
                "overflow" => (u32::MAX, 1),
                _ => (1, 1),
            };
            let mut dims = encode(session, 0, &[Arg::U(width), Arg::U(height)]);
            dims.extend(encode(session, 1, &[Arg::U(WL_SHM_XRGB8888)]));
            dims.extend(encode(session, 4, &[]));
            if case == "revoke_session" { access.store(false, Ordering::SeqCst); }
            s.write_all(&dims).unwrap();
            if matches!(case, "oversize" | "overflow" | "revoke_session") { return eof(&s); }
            let (_, fds) = recv_with_fds(&s);
            recv_with_fds(&s);
            if case == "revoke_alloc" { return eof(&s); } // No frame request after allocation.
            let frame = u32_at(&recv_with_fds(&s).0.body, 0).unwrap();
            for _ in 0..3 { recv_with_fds(&s); }
            let mut f = std::fs::File::from(fds.into_iter().next().unwrap());
            f.write_all(&[1, 2, i as u8 + 3, 0]).unwrap();
            if case == "frame_stall" { return eof(&s); }
            if case == "cancel_frame" { crate::cancel::cancel(None); return eof(&s); }
            if case == "retry" { s.write_all(&encode(frame, 4, &[Arg::U(1)])).unwrap(); return eof(&s); }
            let mut ready = Vec::new();
            if i == 1 {
                match case {
                    "lost" => ready.extend(encode(FIRST, 0, &[])),
                    "changed" => ready.extend(encode(FIRST, 4, &[Arg::S("new")])),
                    "reannounced" => ready.extend(encode(5, 0, &[Arg::U(FIRST)])),
                    "unresolved" | "transient" => {
                        ready.extend(encode(5, 0, &[Arg::U(SECOND + 1)]));
                        if case == "transient" {
                            ready.extend(encode(SECOND + 1, 4, &[Arg::S("a")]));
                            ready.extend(encode(SECOND + 1, 0, &[]));
                        }
                    }
                    _ => {}
                }
            }
            let reject = !ready.is_empty();
            ready.extend(encode(frame, 3, &[]));
            if case == "revoke_frame" { access.store(false, Ordering::SeqCst); }
            s.write_all(&ready).unwrap();
            if reject || case == "revoke_frame" { return eof(&s); }
            for _ in 0..5 { recv_with_fds(&s); } // release frame, buffer, pool, session and source
        }
        if case == "revoke" { return eof(&s); }
        let pending = match case {
            "release" => encode(FIRST, 0, &[]),
            "collision" => encode(SECOND + 1, 0, &[]),
            _ => vec![],
        };
        expect_sync(&mut s, pending);
    }

    fn run_sheet_case(case: &'static str) {
        let (guard, listener) = TempSock::bind("stable");
        let access = std::sync::Arc::new(AtomicBool::new(true));
        let peer_access = access.clone();
        let server = std::thread::spawn(move || serve_controlled(listener.accept().unwrap().0, case, &peer_access));
        let expected = (std::process::id() as i32 + i32::from(case == "peer"), unsafe { libc::getuid() });
        let start = Instant::now();
        let budget = if case.ends_with("stall") { Duration::from_millis(200) } else { CAPTURE_TIMEOUT };
        let result = (|| {
            let mut session = SheetCapture::open_on(&guard.path, expected, start + budget)?;
            session.prepare(&["a", "b"])?;
            for (i, stable) in ["a", "b"].into_iter().enumerate() {
                let checks = std::cell::Cell::new(0);
                let frame = session.capture_by(stable, Instant::now() + budget, &|| {
                    checks.set(checks.get() + 1);
                    access.load(Ordering::SeqCst) && !(case == "revoke_alloc" && checks.get() == 3)
                })?;
                if case == "large" && i == 0 {
                    assert_eq!((frame.w, frame.h, frame.rgba.len()), (776, 388, 776 * 388 * 4));
                    assert!(checks.get() > 6);
                } else {
                    assert_eq!(frame.rgba, [i as u8 + 3, 2, 1, 255]);
                }
            }
            session.verify()
        })();
        assert_eq!(result.is_ok(), matches!(case, "ok" | "large"), "{case}: {result:?}");
        if budget < CAPTURE_TIMEOUT || case.starts_with("cancel") { assert!(start.elapsed() < Duration::from_secs(2)); }
        server.join().unwrap();
    }

    #[test]
    fn sheet_keeps_exact_objects_live_until_final_sync() {
        for case in ["peer", "unsupported", "missing", "duplicate", "closed", "stall", "frame_stall",
                     "revoke_sync", "revoke_session", "revoke_alloc", "revoke_frame",
                     "transient", "unresolved", "changed", "reannounced", "oversize", "overflow", "retry", "lost", "release", "ok"] {
            run_sheet_case(case);
        }
    }

    #[test]
    fn preview_matches_all_formats_and_upright_transforms() {
        let raw = ShmBuf::new(24).unwrap();
        let mut f = std::fs::File::from(raw.fd.try_clone().unwrap());
        for i in 1..=6 { f.write_all(&[10 + i, 20, 30, 128]).unwrap(); }
        let order = [[0,1,2,3,4,5], [3,0,4,1,5,2], [5,4,3,2,1,0], [2,5,1,4,0,3],
                     [2,1,0,5,4,3], [0,3,1,4,2,5], [3,4,5,0,1,2], [5,2,4,1,3,0]];
        let end = Instant::now() + CAPTURE_TIMEOUT;
        for fmt in [WL_SHM_XRGB8888, WL_SHM_ARGB8888, DRM_ABGR8888, DRM_XBGR8888,
                    DRM_BGRA8888, DRM_BGRX8888, DRM_RGBA8888, DRM_RGBX8888] {
            let reference = shm_to_rgba(raw.as_slice(), 3, 2, 12, fmt, false).unwrap();
            for (t, indices) in order.iter().enumerate() {
                let p = preview(&raw, 3, 2, fmt, t as u32, end, &|| true).unwrap();
                assert_eq!((p.w, p.h), if t % 2 == 0 { (3, 2) } else { (2, 3) });
                for (dst, &i) in p.rgba.chunks_exact(4).zip(indices) {
                    assert_eq!(dst, &reference[4*i..4*i+4], "format {fmt} transform {t}");
                }
            }
        }
        assert!(preview(&raw, 3, 2, 1, 8, end, &|| true).is_err());
        assert!(preview(&raw, u32::MAX, u32::MAX, 1, 0, end, &|| true).is_err());
    }

    #[test]
    fn sheet_peak_storage_is_one_source_plus_a_preview() {
        // Isolate the Linux resident high-water mark from other tests and allocations.
        if std::env::var_os("LSC_SHEET_PEAK_CHILD").is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "wl::tests::sheet_peak_storage_is_one_source_plus_a_preview", "--nocapture"])
                .env("LSC_SHEET_PEAK_CHILD", "1").status().unwrap();
            assert!(status.success());
            return;
        }
        let peak = || std::fs::read_to_string("/proc/self/status").unwrap().lines()
            .find_map(|line| line.strip_prefix("VmHWM:")).unwrap().split_whitespace().next().unwrap().parse::<usize>().unwrap();
        let before = peak();
        run_sheet_case("large");
        let growth = peak() - before;
        eprintln!("Peak RSS increase for a 128 MiB source: {growth} KiB");
        assert!(growth <= (MAX_CAPTURE_BYTES >> 10) + 16 * 1024);
    }

    #[test]
    fn sheet_cancellation_and_blocked_write_are_bounded() {
        if std::env::var_os("LSC_SHEET_CANCEL_CHILD").is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "wl::tests::sheet_cancellation_and_blocked_write_are_bounded"])
                .env("LSC_SHEET_CANCEL_CHILD", "1").status().unwrap();
            assert!(status.success());
            return;
        }
        for case in ["cancel", "cancel_frame"] {
            let ticket = crate::cancel::register(&serde_json::json!(1));
            ticket.begin();
            run_sheet_case(case);
        }
        for revoke in [true, false] {
            let ticket = crate::cancel::register(&serde_json::json!(2));
            ticket.begin();
            let raw = ShmBuf::new(1024 * 768 * 4).unwrap();
            let checks = std::cell::Cell::new(0);
            let result = preview(&raw, 1024, 768, 1, 0, Instant::now() + CAPTURE_TIMEOUT, &|| {
                checks.set(checks.get() + 1);
                if checks.get() != 2 { return true; }
                if !revoke { crate::cancel::cancel(None); }
                !revoke
            });
            assert!(result.is_err());
            assert_eq!(checks.get(), 2);
        }
        let (mut tx, _rx) = UnixStream::pair().unwrap();
        tx.set_nonblocking(true).unwrap();
        while tx.write(&[0; 8192]).is_ok() {}
        tx.set_nonblocking(false).unwrap();
        let start = Instant::now();
        assert!(send_by(&mut tx, &[1], start + Duration::from_millis(80)).is_err());
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn ext_image_copy_capture_handles_transform_and_buffer_constraints_retry() {
        let (sock_guard, listener) = TempSock::bind("ext");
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

            for _ in 0..5 {
                let _ = recv_with_fds(&s);
            }
            let hid = 0xff00_0001u32;
            let mut reply = encode(5, 0, &[Arg::U(hid)]);
            reply.extend(encode(hid, 2, &[Arg::S("Hands Fixture")]));
            reply.extend(encode(hid, 3, &[Arg::S("hands-fixture")]));
            reply.extend(encode(hid, 1, &[]));
            reply.extend(encode(8, 0, &[Arg::U(0)]));
            s.write_all(&reply).unwrap();

            // list.stop(5, 0), create_source(9, hid), create_session(10, 9, 0)
            let (stop, _) = recv_with_fds(&s);
            assert_eq!((stop.obj, stop.op), (5, 0));
            let (src, _) = recv_with_fds(&s);
            assert_eq!((src.obj, src.op), (6, 0));
            assert_eq!(u32_at(&src.body, 4), Some(hid));
            let (sess, _) = recv_with_fds(&s);
            assert_eq!((sess.obj, sess.op), (7, 0));

            // Initial constraints: 1x1 XRGB8888
            let mut reply = encode(10, 0, &[Arg::U(1), Arg::U(1)]);
            reply.extend(encode(10, 1, &[Arg::U(WL_SHM_XRGB8888)]));
            reply.extend(encode(10, 4, &[]));
            s.write_all(&reply).unwrap();

            // First attempt: pool(11), buf(12), frame(13), attach, damage, capture
            let (_, _fds1) = recv_with_fds(&s);
            for _ in 0..5 {
                let _ = recv_with_fds(&s);
            }
            // Simulate resize: send frame.failed(reason = 1 /* buffer_constraints */) BEFORE sending updated
            // constraints (1x2) + done, proving the client waits for session.done before retrying.
            let mut resize = encode(13, 4, &[Arg::U(EXT_FAIL_BUFFER_CONSTRAINTS)]);
            resize.extend(encode(10, 0, &[Arg::U(1), Arg::U(2)]));
            resize.extend(encode(10, 1, &[Arg::U(WL_SHM_XRGB8888)]));
            resize.extend(encode(10, 4, &[]));
            s.write_all(&resize).unwrap();

            // Client destroys old frame(13), buf(12), pool(11) then allocates pool(14), buf(15), frame(16)
            for _ in 0..3 {
                let _ = recv_with_fds(&s);
            }
            let (pool2, fds2) = recv_with_fds(&s);
            assert_eq!((pool2.obj, pool2.op), (4, 0));
            assert_eq!(fds2.len(), 1);
            for _ in 0..5 {
                let _ = recv_with_fds(&s);
            }
            // Write 2 rows (row 0 = B=1,G=2,R=3; row 1 = B=4,G=5,R=6) and send transform(6 = flipped_180) + ready
            let mut f = std::fs::File::from(fds2.into_iter().next().unwrap());
            f.write_all(&[1, 2, 3, 0, 4, 5, 6, 0]).unwrap();
            let mut ok = encode(16, 0, &[Arg::U(6)]);
            ok.extend(encode(16, 3, &[]));
            s.write_all(&ok).unwrap();
        });

        let res = capture_window_on(
            &sock_guard.path,
            None,
            true,
            "hands-fixture",
            "Hands Fixture",
        );
        server.join().unwrap();
        match res {
            CaptureAttempt::Captured(f) => {
                assert_eq!((f.w, f.h), (1, 2));
                // flipped_180 reverses rows: row 1 becomes top (R=6,G=5,B=4), row 0 becomes bottom (R=3,G=2,B=1)
                assert_eq!(f.rgba, vec![6, 5, 4, 255, 3, 2, 1, 255]);
            }
            CaptureAttempt::Failed(e) => panic!("expected Captured, got Failed({e})"),
            CaptureAttempt::Unsupported => panic!("expected Captured, got Unsupported"),
        }
    }
}
