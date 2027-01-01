//! Windows and workspaces from the window manager: Hyprland and Sway over their IPC sockets, X11 through EWMH, and on
//! GNOME and KDE under Wayland nothing (they offer no window list to other programs), where AT-SPI's frames stand in.

use async_io::Async;
use serde::Deserialize;
use serde_json::Value;
use std::io::{Read, Write};
use std::io::{self, ErrorKind};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::sync::{Arc, OnceLock};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::time::Instant;

/// The agent workspace on Hyprland: a special workspace, never on screen unless someone toggles it.
pub const HYPR_AGENT: &str = "special:local-studio";
/// On Sway, windows on this workspace count as the agent's (Local Studio moves nothing there itself).
pub const SWAY_AGENT: &str = "local-studio-agent";

#[derive(Clone, Debug)]
pub struct WmWindow {
    pub id: i64,
    pub pid: u32,
    pub title: String,
    pub app: String,
    pub workspace: Option<String>,
    /// On an output and not hidden: what a region capture would see.
    pub visible: bool,
    /// Screen box, in compositor points.
    pub rect: Option<(i32, i32, i32, i32)>,
    pub focused: bool,
    pub dialog: bool,
}

// A probe worker and the main engine share the first connected socket and process identity.
#[derive(Clone, Debug)]
pub struct Hypr(PathBuf, Arc<OnceLock<(u64, u64, (u32, u64))>>);

// All Sway requests, including the hold subprocess, address the same kernel socket
// object. A new listener at the original pathname cannot inherit this selection.
#[derive(Clone, Debug)]
pub struct SwayEndpoint {
    _socket: Arc<std::fs::File>,
    address: PathBuf,
}

impl SwayEndpoint {
    fn open(path: &Path) -> io::Result<Self> {
        let socket = socket_handle(path)?;
        if !socket.metadata()?.file_type().is_socket() { return Err(ErrorKind::InvalidInput.into()); }
        let address = format!("/proc/{}/fd/{}", std::process::id(), socket.as_raw_fd()).into();
        Ok(Self { _socket: Arc::new(socket), address })
    }
}

impl std::ops::Deref for SwayEndpoint {
    type Target = Path;
    fn deref(&self) -> &Path { &self.address }
}

#[derive(Clone, Debug)]
pub enum Backend {
    Hyprland(Hypr),
    Sway(SwayEndpoint),
    X11(String),
    /// No window manager Local Studio can ask: GNOME or KDE on Wayland, or anything else. The name is XDG_CURRENT_DESKTOP.
    AtspiOnly(String),
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

pub fn runtime_dir() -> PathBuf {
    env("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() })))
}

// A blocked directory read or metadata lookup must not keep startup waiting past discovery.
fn discover_until<T: Send + 'static>(deadline: Instant, scan: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || { let _ = tx.send(scan()); });
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok().filter(|_| Instant::now() < deadline)
}

// Read through EOF before probing. Entry 33 only establishes overflow.
fn inventory(mut entries: impl Iterator<Item = io::Result<PathBuf>>, deadline: Instant) -> io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    while Instant::now() < deadline {
        let next = entries.next();
        if Instant::now() >= deadline { break; }
        let Some(path) = next else { return Ok(paths); };
        if paths.len() == 32 { break; }
        paths.push(path?);
    }
    Err(ErrorKind::TimedOut.into())
}

fn discover_sway(rt: &Path, deadline: Instant) -> io::Result<Option<SwayEndpoint>> {
    unique_sway(rt.read_dir()?.map(|e| e.map(|entry| entry.path())), deadline)
}

fn unique_sway(entries: impl Iterator<Item = io::Result<PathBuf>>, deadline: Instant) -> io::Result<Option<SwayEndpoint>> {
    let mut found = None;
    for path in inventory(entries, deadline)? {
        if Instant::now() >= deadline { return Err(ErrorKind::TimedOut.into()); }
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if !name.starts_with("sway-ipc.") || !name.ends_with(".sock") { continue; }
        if found.is_some() { return Err(ErrorKind::InvalidData.into()); }
        found = Some(SwayEndpoint::open(&path)?);
    }
    if Instant::now() >= deadline { return Err(ErrorKind::TimedOut.into()); }
    if let Some(sock) = &found { sway_probe(sock, 7, deadline)?; }
    Ok(found)
}

// An explicit session is a pin even if the compositor is still starting.
fn hypr_pin(root: &Path, sig: &str) -> Backend {
    if Path::new(sig).file_name() != Some(sig.as_ref()) {
        return Backend::AtspiOnly("Hyprland".into());
    }
    Backend::Hyprland(Hypr(root.join(sig).join(".socket.sock"), Arc::default()))
}

fn discover_hypr(root: &Path, deadline: Instant) -> io::Result<Option<Hypr>> {
    match root.symlink_metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_dir() => {}
        _ => return Err(ErrorKind::InvalidInput.into()),
    }
    unique_hypr(root.read_dir()?.map(|e| e.map(|e| e.path())), deadline)
}

// Only a complete scan proves uniqueness. An unresponsive peer could be another session.
fn unique_hypr(entries: impl Iterator<Item = io::Result<PathBuf>>, deadline: Instant) -> io::Result<Option<Hypr>> {
    let mut found = None;
    for dir in inventory(entries, deadline)? {
        if Instant::now() >= deadline { return Err(ErrorKind::TimedOut.into()); }
        let sock = Hypr(dir.join(".socket.sock"), Arc::default());
        let reply = match hypr_request(&sock, "j/version", deadline) {
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => continue,
            other => other?,
        };
        let version: Value = serde_json::from_str(&reply)?;
        if !version["commit"].as_str().is_some_and(|c| !c.trim().is_empty())
            || !(version["version"].is_string() || version["branch"].is_string())
            || found.replace(sock).is_some()
        {
            return Err(ErrorKind::InvalidData.into());
        }
    }
    if Instant::now() >= deadline { return Err(ErrorKind::TimedOut.into()); }
    Ok(found)
}

impl Backend {
    /// The session's window manager. The environment names it; without it (a connector started with little of the
    /// session's environment) the runtime folder is searched, and only an unambiguous find counts.
    pub fn detect() -> Backend {
        let rt = runtime_dir();
        if let Some(sig) = std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").filter(|s| !s.is_empty()) {
            return hypr_pin(&rt.join("hypr"), sig.to_str().unwrap_or_default());
        }
        let sway_path = env("SWAYSOCK");
        let desktop = env("XDG_CURRENT_DESKTOP");
        let named = |wm| desktop.as_ref().is_some_and(|d| d.split(':').any(|s| s.eq_ignore_ascii_case(wm)));
        let (hypr, sway) = (named("Hyprland"), named("sway"));
        let deadline = Instant::now() + Duration::from_millis(250);
        let unavailable = move || Backend::AtspiOnly(if hypr { "Hyprland" } else { "IPC unavailable" }.into());
        discover_until(deadline, move || {
            if let Some(path) = &sway_path {
                match SwayEndpoint::open(Path::new(path)) {
                    Ok(endpoint) => return Backend::Sway(endpoint),
                    Err(e) if e.kind() == ErrorKind::NotFound => {}
                    Err(_) => return unavailable(),
                }
            }
            if !hypr && !sway {
                if env("WAYLAND_DISPLAY").is_none() {
                    if let Some(d) = env("DISPLAY") { return Backend::X11(d); }
                }
                if let Some(name) = desktop { return Backend::AtspiOnly(name); }
            }
            if Instant::now() >= deadline { return unavailable(); }
            let other = if hypr { Ok(None) } else { discover_sway(&rt, deadline) };
            if other.is_err() || Instant::now() >= deadline { return unavailable(); }
            let candidate = if sway { Ok(None) } else { discover_hypr(&rt.join("hypr"), deadline) };
            match (candidate, other) {
                (Ok(Some(sock)), Ok(None)) => Backend::Hyprland(sock),
                (Ok(None), Ok(Some(sock))) => Backend::Sway(sock),
                (Ok(None), Ok(None)) if !sway && !hypr && sway_path.is_none() => Backend::AtspiOnly("unknown".into()),
                (Err(_), Ok(None)) => Backend::AtspiOnly("Hyprland".into()),
                _ => unavailable(),
            }
        }).unwrap_or_else(unavailable)
    }

    pub fn name(&self) -> String {
        match self {
            Backend::Hyprland(_) => "hyprland".into(),
            Backend::Sway(_) => "sway".into(),
            Backend::X11(_) => "x11".into(),
            Backend::AtspiOnly(d) => format!("atspi-only ({d})"),
        }
    }

    pub fn has_wm(&self) -> bool {
        !matches!(self, Backend::AtspiOnly(_))
    }

    pub fn windows(&self) -> Result<Vec<WmWindow>, String> {
        match self {
            Backend::Hyprland(s) => hypr_windows(s),
            Backend::Sway(s) => sway_windows(s),
            Backend::X11(d) => x11::windows(d),
            Backend::AtspiOnly(_) => Ok(vec![]),
        }
    }

    // Grants only need a valid list. Focus and monitor queries can each take several seconds.
    pub fn check_windows(&self) -> Result<(), String> {
        if let Backend::Hyprland(s) = self {
            let clients = hypr_request(s, "j/clients", Instant::now() + Duration::from_millis(300))
                .map_err(|e| e.to_string())?;
            parse_hypr_clients(&clients, None).map(drop)
        } else if let Backend::Sway(s) = self {
            sway_probe(s, 4, Instant::now() + Duration::from_millis(300)).map_err(|e| e.to_string())
        } else {
            self.windows().map(drop)
        }
    }

    /// The agent workspace's number, when the window manager has one now.
    pub fn agent_workspace(&self) -> Option<i64> {
        match self {
            Backend::Hyprland(s) => {
                let v: Value = serde_json::from_str(&hypr(s, "j/workspaces").ok()?).ok()?;
                v.as_array()?
                    .iter()
                    .find(|w| w["name"] == HYPR_AGENT)
                    .and_then(|w| w["id"].as_i64())
            }
            Backend::Sway(s) => {
                let v: Value = serde_json::from_slice(&sway(s, 1, "").ok()?).ok()?;
                v.as_array()?
                    .iter()
                    .find(|w| w["name"] == SWAY_AGENT)
                    .and_then(|w| w["id"].as_i64())
            }
            _ => None,
        }
    }

    pub fn is_agent_workspace(&self, ws: &str) -> bool {
        match self {
            Backend::Hyprland(_) => ws == HYPR_AGENT,
            Backend::Sway(_) => ws == SWAY_AGENT,
            _ => false,
        }
    }

    /// Gives focus back to `id`. True when the window manager took the request.
    pub fn focus(&self, id: i64) -> bool {
        match self {
            Backend::Hyprland(s) => hypr(s, &format!("dispatch focuswindow address:0x{id:x}"))
                .is_ok_and(|r| r.trim() == "ok"),
            Backend::Sway(s) => sway_ok(s, &format!("[con_id={id}] focus")),
            Backend::X11(d) => x11::activate(d, id as u32).is_ok(),
            Backend::AtspiOnly(_) => false,
        }
    }

    pub fn close(&self, id: i64) -> Result<(), String> {
        match self {
            Backend::Hyprland(s) => hypr(s, &format!("dispatch closewindow address:0x{id:x}"))
                .and_then(|r| if r.trim() == "ok" { Ok(()) } else { Err(r) }),
            Backend::Sway(s) => {
                if sway_ok(s, &format!("[con_id={id}] kill")) {
                    Ok(())
                } else {
                    Err("sway refused".into())
                }
            }
            Backend::X11(d) => x11::close(d, id as u32),
            Backend::AtspiOnly(d) => Err(format!(
                "{d} offers no way for another program to close a window"
            )),
        }
    }

    /// A second, direct request after `close` went unanswered. Only X11 has one: there the app takes WM_DELETE_WINDOW
    /// from anyone, while the compositors offer nothing beyond their own close.
    pub fn close_again(&self, id: i64) -> Result<(), String> {
        match self {
            Backend::X11(d) => x11::delete(d, id as u32),
            _ => Err("no second way to close".into()),
        }
    }

    /// Sends every window a client of the security context `instance` maps, now and later (its dialogs too), to the
    /// agent workspace, and keeps sway from focusing them. Called before the app starts. Sway keeps the rules for its
    /// whole session and has no way to drop one, so they name a random id made for this launch (`wl::instance_id`),
    /// never a process id another process could reuse.
    pub fn sway_claim(&self, instance: &str) -> Result<(), String> {
        let Backend::Sway(s) = self else {
            return Err("not sway".into());
        };
        for cmd in sway_claim_rules(instance) {
            if !sway_ok(s, &cmd) {
                return Err(format!("sway refused: {cmd}"));
            }
        }
        Ok(())
    }

    /// Starts `argv` through Hyprland on the hidden agent workspace, without focusing it. Answers the process id.
    pub fn hypr_exec(&self, argv: &[String]) -> Result<u32, String> {
        let Backend::Hyprland(s) = self else {
            return Err("not hyprland".into());
        };
        let pidfile = std::env::temp_dir().join(format!(
            "local-studio-computer-{}-{}.pid",
            std::process::id(),
            now_nanos()
        ));
        let quoted: Vec<String> = argv.iter().map(|a| shell_quote(a)).collect();
        // `exec` keeps the pid Hyprland's rule is bound to all the way to the app.
        let inner = format!(
            "echo $$ > {}; exec {}",
            shell_quote(&pidfile.to_string_lossy()),
            quoted.join(" ")
        );
        let cmd = format!(
            "dispatch exec [workspace {HYPR_AGENT} silent] sh -c {}",
            shell_quote(&inner)
        );
        let r = hypr(s, &cmd)?;
        if r.trim() != "ok" {
            return Err(format!("hyprland refused exec: {r}"));
        }
        for _ in 0..40 {
            if let Some(pid) = std::fs::read_to_string(&pidfile)
                .ok()
                .and_then(|t| t.trim().parse().ok())
            {
                let _ = std::fs::remove_file(&pidfile);
                return Ok(pid);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Err("hyprland started nothing within 2 s".into())
    }
}

fn now_nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn hypr(sock: &Hypr, cmd: &str) -> Result<String, String> {
    hypr_request(sock, cmd, Instant::now() + Duration::from_secs(3))
        .map_err(|e| format!("hyprland socket: {e}"))
}

// Retain each directory until its child is open. Linux resolves the socket through
// the final O_PATH descriptor, so a pathname replacement cannot receive the request.
fn socket_handle(sock: &Path) -> io::Result<std::fs::File> {
    let mut parent = None;
    for component in sock.components() {
        let mut path = parent.as_ref().map(fd_path).unwrap_or_default();
        path.push(component);
        let handle = std::fs::File::options().read(true).custom_flags(libc::O_PATH | libc::O_NOFOLLOW).open(path)?;
        if handle.metadata()?.is_symlink() { return Err(ErrorKind::InvalidInput.into()); }
        parent = Some(handle);
    }
    parent.ok_or(ErrorKind::InvalidInput.into())
}

fn fd_path(file: &std::fs::File) -> PathBuf {
    format!("/proc/self/fd/{}", file.as_raw_fd()).into()
}

fn hypr_request(target: &Hypr, cmd: &str, deadline: Instant) -> io::Result<String> {
    hypr_checked(target, socket_handle(&target.0)?, cmd, deadline)
}

fn hypr_checked(Hypr(sock, pin): &Hypr, handle: std::fs::File, cmd: &str, deadline: Instant) -> io::Result<String> {
    let meta = handle.metadata()?;
    if !meta.file_type().is_socket() || pin.get().is_some_and(|p| (p.0, p.1) != (meta.dev(), meta.ino())) {
        return Err(ErrorKind::InvalidInput.into());
    }
    let exchange = async move {
        let s = Async::<UnixStream>::connect(fd_path(&handle)).await?;
        let now = socket_handle(sock).and_then(|f| f.metadata()).map_err(|_| ErrorKind::InvalidData)?;
        if (now.dev(), now.ino()) != (meta.dev(), meta.ino()) { return Err(ErrorKind::InvalidData.into()); }
        if Instant::now() >= deadline { return Err(ErrorKind::TimedOut.into()); }
        let peer = peer_process(s.get_ref()).ok_or(ErrorKind::InvalidData)?;
        let identity = (meta.dev(), meta.ino(), peer);
        if pin.get_or_init(|| identity) != &identity {
            return Err(ErrorKind::InvalidData.into());
        }
        let mut bytes = cmd.as_bytes();
        while !bytes.is_empty() {
            let n = s.write_with(|mut stream| stream.write(bytes)).await?;
            if n == 0 { return Err(ErrorKind::WriteZero.into()); }
            bytes = &bytes[n..];
        }
        let (mut reply, mut buf) = (Vec::new(), [0; 8192]);
        loop {
            if Instant::now() >= deadline { return Err(ErrorKind::TimedOut.into()); }
            let n = s.read_with(|mut stream| stream.read(&mut buf)).await?;
            if n == 0 { break; }
            // Version replies fit in 16 KiB. Bound client lists and all other JSON before allocation.
            let limit = if cmd == "j/version" { 16 * 1024 } else { 4 * 1024 * 1024 };
            if reply.len() + n > limit { return Err(ErrorKind::InvalidData.into()); }
            reply.extend_from_slice(&buf[..n]);
        }
        String::from_utf8(reply).map_err(|_| ErrorKind::InvalidData.into())
    };
    timed(deadline, exchange)
}

fn timed<T>(deadline: Instant, exchange: impl std::future::Future<Output = io::Result<T>>) -> io::Result<T> {
    use futures_util::future::{select, Either};
    match async_io::block_on(select(async_io::Timer::at(deadline), std::pin::pin!(exchange))) {
        Either::Left(_) => Err(ErrorKind::TimedOut.into()),
        Either::Right((result, _)) => result,
    }
}

/// Hyprland's clients, as `j/clients` lists them (also what the unit tests feed in).
fn parse_hypr_clients(json: &str, active: Option<&str>) -> Result<Vec<WmWindow>, String> {
    let v: Value = serde_json::from_str(json).unwrap_or(Value::Null);
    v.as_array()
        .and_then(|a| {
            a.iter()
                .filter(|c| c["mapped"].as_bool() != Some(false))
                .map(|c| {
                    let addr = c["address"].as_str()?;
                    let id = i64::from_str_radix(addr.strip_prefix("0x")?, 16).ok().filter(|id| *id > 0)?;
                    let ws = c["workspace"]["name"].as_str().map(str::to_string);
                    let hidden = c["hidden"].as_bool() == Some(true)
                        || ws.as_deref().is_some_and(|w| w.starts_with("special:"));
                    let [x, y] = <[i32; 2]>::deserialize(&c["at"]).ok()?;
                    let [w, h] = <[i32; 2]>::deserialize(&c["size"]).ok()?;
                    Some(WmWindow {
                        id,
                        pid: u32::try_from(c["pid"].as_i64()?.max(0)).ok()?,
                        title: c["title"].as_str().unwrap_or("").to_string(),
                        app: c["class"]
                            .as_str()
                            .or(c["initialClass"].as_str())
                            .unwrap_or("")
                            .to_string(),
                        workspace: ws,
                        visible: !hidden,
                        rect: Some((x, y, w, h)),
                        focused: active == Some(addr),
                        dialog: false,
                    })
                })
                .collect()
        })
        .ok_or_else(|| "invalid Hyprland client list".to_string())
}

fn hypr_windows(sock: &Hypr) -> Result<Vec<WmWindow>, String> {
    let clients = hypr(sock, "j/clients")?;
    let active: Value = serde_json::from_str(&hypr(sock, "j/activewindow").unwrap_or_default())
        .unwrap_or(Value::Null);
    // Workspaces shown on a monitor right now, so a window on another one isn't taken for visible.
    let monitors: Value =
        serde_json::from_str(&hypr(sock, "j/monitors").unwrap_or_default()).unwrap_or(Value::Null);
    let shown: Vec<String> = monitors
        .as_array()
        .map(|m| {
            m.iter()
                .flat_map(|x| {
                    [
                        x["activeWorkspace"]["name"].as_str(),
                        x["specialWorkspace"]["name"].as_str(),
                    ]
                })
                .flatten()
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let mut list = parse_hypr_clients(&clients, active["address"].as_str())?;
    for w in list.iter_mut() {
        w.visible = w.workspace.as_ref().is_some_and(|ws| shown.contains(ws));
    }
    Ok(list)
}

// Single framed GET_VERSION or GET_TREE. The deadline covers connect, write and every fragment.
fn sway_probe(sock: &Path, kind: u32, deadline: Instant) -> io::Result<()> {
    timed(deadline, async {
        let s = Async::<UnixStream>::connect(sock).await?;
        let mut header = *b"i3-ipc\0\0\0\0\0\0\0\0";
        header[10..].copy_from_slice(&kind.to_ne_bytes());
        if s.write_with(|mut stream| stream.write(&header)).await? != 14 { return Err(ErrorKind::WriteZero.into()); }
        let mut body = Vec::new();
        for part in 0..2 {
            let mut bytes = if part == 0 { &mut header[..] } else { &mut body[..] };
            while !bytes.is_empty() {
                if Instant::now() >= deadline { return Err(ErrorKind::TimedOut.into()); }
                let n = s.read_with(|mut stream| stream.read(bytes)).await?;
                if n == 0 { return Err(ErrorKind::UnexpectedEof.into()); }
                bytes = &mut bytes[n..];
            }
            if part == 0 {
                let len = u32::from_ne_bytes(header[6..10].try_into().unwrap()) as usize;
                if &header[..6] != b"i3-ipc" || header[10..] != kind.to_ne_bytes() || len > 4 * 1024 * 1024 {
                    return Err(ErrorKind::InvalidData.into());
                }
                body.resize(len, 0);
            }
        }
        let v: Value = serde_json::from_slice(&body)?;
        if (kind == 7 && sway_version_of(&v).is_some()) || (kind == 4 && valid_sway_tree(&v)) {
            Ok(())
        } else { Err(ErrorKind::InvalidData.into()) }
    })
}

fn sway(sock: &Path, kind: u32, payload: &str) -> Result<Vec<u8>, String> {
    let mut s = UnixStream::connect(sock).map_err(|e| format!("sway socket: {e}"))?;
    s.set_read_timeout(Some(Duration::from_secs(3))).ok();
    let mut msg = b"i3-ipc".to_vec();
    msg.extend_from_slice(&(payload.len() as u32).to_ne_bytes());
    msg.extend_from_slice(&kind.to_ne_bytes());
    msg.extend_from_slice(payload.as_bytes());
    s.write_all(&msg).map_err(|e| e.to_string())?;
    let mut head = [0u8; 14];
    s.read_exact(&mut head).map_err(|e| e.to_string())?;
    let len = u32::from_ne_bytes([head[6], head[7], head[8], head[9]]) as usize;
    let mut body = vec![0u8; len];
    s.read_exact(&mut body).map_err(|e| e.to_string())?;
    Ok(body)
}

/// Sway before 1.10 has no sandbox criteria: there the rules name process `pid`, which `hold` keeps from reuse for
/// as long as Sway (and so the rules) lives.
pub fn sway_claim_pid(sock: &Path, pid: u32) -> Result<(), String> {
    for cmd in [
        format!("for_window [pid={pid}] move container to workspace {SWAY_AGENT}"),
        format!("no_focus [pid={pid}]"),
    ] {
        if !sway_ok(sock, &cmd) {
            return Err(format!("sway refused: {cmd}"));
        }
    }
    Ok(())
}

/// The process behind Sway's IPC socket (the kernel's peer credentials, not anything Sway says), with its start time
/// so a later process given the same pid isn't taken for it.
pub fn sway_process(sock: &Path) -> Option<(u32, u64)> {
    peer_process(&UnixStream::connect(sock).ok()?)
}

fn peer_process(s: &UnixStream) -> Option<(u32, u64)> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let r = unsafe {
        libc::getsockopt(
            s.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            &mut cred as *mut libc::ucred as *mut libc::c_void,
            &mut len,
        )
    };
    if r != 0 || cred.pid <= 0 {
        return None;
    }
    let pid = cred.pid as u32;
    Some((pid, crate::access::start_time(pid)?))
}

/// Sway's (major, minor) version, from GET_VERSION. None when it doesn't answer.
pub fn sway_version(sock: &Path) -> Option<(u64, u64)> {
    let reply = sway(sock, 7, "").ok()?;
    sway_version_of(&serde_json::from_slice(&reply).ok()?)
}

pub fn sway_version_of(v: &Value) -> Option<(u64, u64)> {
    Some((v["major"].as_u64()?, v["minor"].as_u64()?))
}

/// The rules `sway_claim` adds. They match only clients of the one security context, never a process id.
pub fn sway_claim_rules(instance: &str) -> [String; 2] {
    [
        format!("for_window [sandbox_instance_id=\"{instance}\"] move container to workspace {SWAY_AGENT}"),
        format!("no_focus [sandbox_instance_id=\"{instance}\"]"),
    ]
}

fn sway_ok(sock: &Path, cmd: &str) -> bool {
    sway(sock, 0, cmd)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.as_array().map(|a| a.iter().all(|r| r["success"] == true)))
        .unwrap_or(false)
}

fn valid_sway_tree(tree: &Value) -> bool {
    fn children(node: &Value) -> bool {
        let valid = |n: &Value| matches!(n["type"].as_str(), Some("output" | "workspace" | "con" | "floating_con" | "dockarea"))
            && children(n);
        node["nodes"].as_array().is_some_and(|a| a.iter().all(valid))
            && node.get("floating_nodes").is_none_or(|v| v.as_array().is_some_and(|a| a.iter().all(valid)))
    }
    tree["type"] == "root" && children(tree)
}

/// Sway's windows from a GET_TREE reply and the visible workspaces' names (also what the unit tests feed in).
pub fn parse_sway_tree(tree: &Value, visible: &[String]) -> Vec<WmWindow> {
    fn walk(n: &Value, ws: Option<&str>, visible: &[String], out: &mut Vec<WmWindow>) {
        let ws = if n["type"] == "workspace" {
            n["name"].as_str()
        } else {
            ws
        };
        let is_view =
            (n["type"] == "con" || n["type"] == "floating_con") && n["pid"].as_i64().is_some();
        if is_view {
            let r = &n["rect"];
            out.push(WmWindow {
                id: n["id"].as_i64().unwrap_or(0),
                pid: n["pid"].as_i64().unwrap_or(0).max(0) as u32,
                title: n["name"].as_str().unwrap_or("").to_string(),
                app: n["app_id"]
                    .as_str()
                    .or(n["window_properties"]["class"].as_str())
                    .unwrap_or("")
                    .to_string(),
                workspace: ws.map(str::to_string),
                visible: ws.is_some_and(|w| visible.iter().any(|v| v == w))
                    && n["visible"].as_bool() != Some(false),
                rect: Some((
                    r["x"].as_i64().unwrap_or(0) as i32,
                    r["y"].as_i64().unwrap_or(0) as i32,
                    r["width"].as_i64().unwrap_or(0) as i32,
                    r["height"].as_i64().unwrap_or(0) as i32,
                )),
                focused: n["focused"] == true,
                dialog: n["type"] == "floating_con"
                    && n["window_properties"]["window_role"] == "dialog",
            });
        }
        for key in ["nodes", "floating_nodes"] {
            if let Some(kids) = n[key].as_array() {
                for k in kids {
                    walk(k, ws, visible, out);
                }
            }
        }
    }
    let mut out = vec![];
    walk(tree, None, visible, &mut out);
    out
}

fn sway_windows(sock: &Path) -> Result<Vec<WmWindow>, String> {
    let tree: Value = serde_json::from_slice(&sway(sock, 4, "")?).map_err(|e| e.to_string())?;
    if !valid_sway_tree(&tree) { return Err("invalid Sway window tree".into()); }
    let wss: Value = serde_json::from_slice(&sway(sock, 1, "")?).map_err(|e| e.to_string())?;
    let visible: Vec<String> = wss
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|w| w["visible"] == true)
                .filter_map(|w| w["name"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    Ok(parse_sway_tree(&tree, &visible))
}

/// X11 through EWMH, with x11rb's pure-Rust connection (no libxcb).
pub mod x11 {
    use super::WmWindow;
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{
        AtomEnum, ClientMessageEvent, ConnectionExt, EventMask, ImageFormat, MapState, Window,
        WindowClass,
    };
    use x11rb::rust_connection::RustConnection;

    fn connect(display: &str) -> Result<(RustConnection, Window), String> {
        let (conn, screen) = x11rb::connect(Some(display))
            .map_err(|e| format!("can't open X display {display}: {e}"))?;
        let root = conn.setup().roots[screen].root;
        Ok((conn, root))
    }

    fn atom(conn: &RustConnection, name: &str) -> Result<u32, String> {
        Ok(conn
            .intern_atom(false, name.as_bytes())
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?
            .atom)
    }

    fn prop32(conn: &RustConnection, win: Window, prop: u32, ty: u32) -> Vec<u32> {
        conn.get_property(false, win, prop, ty, 0, 4096)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|r| r.value32().map(|v| v.collect()))
            .unwrap_or_default()
    }

    fn prop_str(conn: &RustConnection, win: Window, prop: u32, ty: u32) -> Option<String> {
        let r = conn
            .get_property(false, win, prop, ty, 0, 4096)
            .ok()?
            .reply()
            .ok()?;
        (!r.value.is_empty()).then(|| String::from_utf8_lossy(&r.value).to_string())
    }

    pub fn windows(display: &str) -> Result<Vec<WmWindow>, String> {
        let (conn, root) = connect(display)?;
        let list_atom = atom(&conn, "_NET_CLIENT_LIST")?;
        let pid_atom = atom(&conn, "_NET_WM_PID")?;
        let name_atom = atom(&conn, "_NET_WM_NAME")?;
        let utf8 = atom(&conn, "UTF8_STRING")?;
        let desk_atom = atom(&conn, "_NET_WM_DESKTOP")?;
        let cur_atom = atom(&conn, "_NET_CURRENT_DESKTOP")?;
        let active_atom = atom(&conn, "_NET_ACTIVE_WINDOW")?;
        let type_atom = atom(&conn, "_NET_WM_WINDOW_TYPE")?;
        let dialog_atom = atom(&conn, "_NET_WM_WINDOW_TYPE_DIALOG")?;
        let ids = prop32(&conn, root, list_atom, AtomEnum::WINDOW.into());
        let current = prop32(&conn, root, cur_atom, AtomEnum::CARDINAL.into())
            .first()
            .copied();
        let active = prop32(&conn, root, active_atom, AtomEnum::WINDOW.into())
            .first()
            .copied();
        let mut out = vec![];
        for id in ids {
            let pid = prop32(&conn, id, pid_atom, AtomEnum::CARDINAL.into())
                .first()
                .copied()
                .unwrap_or(0);
            let title = prop_str(&conn, id, name_atom, utf8)
                .or_else(|| prop_str(&conn, id, AtomEnum::WM_NAME.into(), AtomEnum::STRING.into()))
                .unwrap_or_default();
            let class = prop_str(
                &conn,
                id,
                AtomEnum::WM_CLASS.into(),
                AtomEnum::STRING.into(),
            )
            .unwrap_or_default();
            let app = class.split('\0').nth(1).unwrap_or("").to_string();
            let desk = prop32(&conn, id, desk_atom, AtomEnum::CARDINAL.into())
                .first()
                .copied();
            let dialog = prop32(&conn, id, type_atom, AtomEnum::ATOM.into()).contains(&dialog_atom);
            let mapped = conn
                .get_window_attributes(id)
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some_and(|a| a.map_state == MapState::VIEWABLE);
            let rect = conn
                .get_geometry(id)
                .ok()
                .and_then(|c| c.reply().ok())
                .and_then(|g| {
                    let t = conn
                        .translate_coordinates(id, root, 0, 0)
                        .ok()?
                        .reply()
                        .ok()?;
                    Some((
                        t.dst_x as i32,
                        t.dst_y as i32,
                        g.width as i32,
                        g.height as i32,
                    ))
                });
            out.push(WmWindow {
                id: id as i64,
                pid,
                title,
                app,
                workspace: desk.map(|d| {
                    if d == 0xFFFF_FFFF {
                        "all".to_string()
                    } else {
                        d.to_string()
                    }
                }),
                visible: mapped && (desk.is_none() || desk == current || desk == Some(0xFFFF_FFFF)),
                rect,
                focused: active == Some(id),
                dialog,
            });
        }
        Ok(out)
    }

    fn client_message(
        display: &str,
        win: Window,
        kind: &str,
        data: [u32; 5],
    ) -> Result<(), String> {
        let (conn, root) = connect(display)?;
        let ty = atom(&conn, kind)?;
        let ev = ClientMessageEvent::new(32, win, ty, data);
        // Checked, so the request has reached the server (and was accepted) before the connection closes.
        conn.send_event(
            false,
            root,
            EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
            ev,
        )
        .map_err(|e| e.to_string())?
        .check()
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Asks the window manager to activate `win`, as a pager would (source 2).
    pub fn activate(display: &str, win: Window) -> Result<(), String> {
        client_message(display, win, "_NET_ACTIVE_WINDOW", [2, 0, 0, 0, 0])
    }

    pub fn close(display: &str, win: Window) -> Result<(), String> {
        client_message(display, win, "_NET_CLOSE_WINDOW", [0, 2, 0, 0, 0])
    }

    /// Asks the app itself to close `win` with the ICCCM WM_DELETE_WINDOW message, the one its window manager sends.
    /// Used when the window manager let a _NET_CLOSE_WINDOW go by. An app that doesn't offer WM_DELETE_WINDOW is left
    /// alone: closing it would mean killing its connection.
    pub fn delete(display: &str, win: Window) -> Result<(), String> {
        let (conn, _) = connect(display)?;
        let protocols = atom(&conn, "WM_PROTOCOLS")?;
        let delete = atom(&conn, "WM_DELETE_WINDOW")?;
        if !prop32(&conn, win, protocols, AtomEnum::ATOM.into()).contains(&delete) {
            return Err("the app doesn't take WM_DELETE_WINDOW".into());
        }
        let ev = ClientMessageEvent::new(32, win, protocols, [delete, 0, 0, 0, 0]);
        conn.send_event(false, win, EventMask::NO_EVENT, ev)
            .map_err(|e| e.to_string())?
            .check()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// A mapped window stacked over `win`'s top-level (its window manager frame) that overlaps `win` on screen, named
    /// by its id. X11 pictures a window from the screen, so whatever is over it would show in the picture.
    pub fn covered_by(display: &str, win: Window) -> Result<Option<String>, String> {
        let (conn, root) = connect(display)?;
        let tree = |w: Window| -> Result<(Window, Vec<Window>), String> {
            let t = conn
                .query_tree(w)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?;
            Ok((t.parent, t.children))
        };
        let mut top = win;
        for _ in 0..16 {
            let (parent, _) = tree(top)?;
            if parent == root || parent == 0 {
                break;
            }
            top = parent;
        }
        let rect = |w: Window| -> Option<(i32, i32, i32, i32)> {
            let g = conn.get_geometry(w).ok()?.reply().ok()?;
            let at = conn
                .translate_coordinates(w, root, 0, 0)
                .ok()?
                .reply()
                .ok()?;
            let b = g.border_width as i32;
            Some((
                at.dst_x as i32 - b,
                at.dst_y as i32 - b,
                g.width as i32 + 2 * b,
                g.height as i32 + 2 * b,
            ))
        };
        let mine = rect(win).ok_or("the window has no geometry")?;
        let (_, stack) = tree(root)?;
        let Some(at) = stack.iter().position(|&k| k == top) else {
            return Err("can't find the window in the stacking order".into());
        };
        for &k in &stack[at + 1..] {
            let Some(attrs) = conn
                .get_window_attributes(k)
                .ok()
                .and_then(|c| c.reply().ok())
            else {
                continue;
            };
            if attrs.map_state != MapState::VIEWABLE || attrs.class == WindowClass::INPUT_ONLY {
                continue;
            }
            if let Some(r) = rect(k) {
                let apart = r.0 >= mine.0 + mine.2
                    || mine.0 >= r.0 + r.2
                    || r.1 >= mine.1 + mine.3
                    || mine.1 >= r.1 + r.3;
                if !apart && r.2 > 0 && r.3 > 0 {
                    return Ok(Some(format!("X11 window 0x{k:x}")));
                }
            }
        }
        Ok(None)
    }

    /// The window's pixels as RGBA, when it is mapped and on screen.
    pub fn capture(display: &str, win: Window) -> Result<(u32, u32, Vec<u8>), String> {
        let (conn, _) = connect(display)?;
        let g = conn
            .get_geometry(win)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        // X11 gives pixels only for the part of a window that is on screen, so the picture is clipped to it.
        let at = conn
            .translate_coordinates(win, g.root, 0, 0)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        let screen = conn
            .get_geometry(g.root)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        let (ax, ay) = (at.dst_x as i32, at.dst_y as i32);
        let x0 = (-ax).max(0);
        let y0 = (-ay).max(0);
        let x1 = (g.width as i32).min(screen.width as i32 - ax);
        let y1 = (g.height as i32).min(screen.height as i32 - ay);
        if x1 <= x0 || y1 <= y0 {
            return Err("the window is entirely off screen".into());
        }
        let (w, h) = ((x1 - x0) as u32, (y1 - y0) as u32);
        let img = conn
            .get_image(ImageFormat::Z_PIXMAP, win, x0 as i16, y0 as i16, w as u16, h as u16, !0)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| format!("the X server gave no pixels for the window ({e}); it may be unmapped or on another desktop"))?;
        if img.depth != 24 && img.depth != 32 {
            return Err(format!("unsupported window depth {}", img.depth));
        }
        let mut rgba = Vec::with_capacity((w * h * 4) as usize);
        for px in img.data.chunks_exact(4).take((w * h) as usize) {
            rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
        }
        Ok((w, h, rgba))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::net::UnixListener};

    struct Sessions(PathBuf, Vec<(PathBuf, std::thread::JoinHandle<()>)>);

    impl Sessions {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("hypr-{}-{}", std::process::id(), now_nanos()));
            fs::create_dir(&dir).unwrap();
            Self(dir, vec![])
        }

        fn endpoint(&self, name: &str) -> PathBuf {
            let dir = self.0.join(name);
            fs::create_dir_all(&dir).unwrap();
            dir.join(".socket.sock")
        }

        fn serve(&mut self, name: &str, reply: &'static str, clients: &'static str) -> PathBuf {
            let sock = self.endpoint(name);
            let listener = UnixListener::bind(&sock).unwrap();
            self.1.push((sock.clone(), std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let mut s = stream.unwrap();
                    let mut buf = [0; 64];
                    let n = s.read(&mut buf).unwrap();
                    if n == 0 { break; }
                    let response = if &buf[..n] == b"j/version" { reply } else { clients };
                    let _ = s.write_all(response.as_bytes());
                }
            })));
            sock
        }
    }

    impl Drop for Sessions {
        fn drop(&mut self) {
            for (path, worker) in self.1.drain(..) {
                drop(UnixStream::connect(path).unwrap());
                worker.join().unwrap();
            }
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    const VERSION: &str = r#"{"version":"0.55.0","commit":"123abc"}"#;

    #[test]
    fn hyprland_requires_one_live_socket_and_complete_enumeration() {
        let mut sessions = Sessions::new();
        let root = sessions.0.clone();
        drop(UnixListener::bind(sessions.endpoint("dead")).unwrap());
        assert!(discover_hypr(&root, Instant::now() + Duration::from_millis(250)).unwrap().is_none());
        let live = sessions.serve("live", VERSION, "[]");
        for n in 0..30 { sessions.endpoint(&n.to_string()); }
        assert_eq!(discover_hypr(&root, Instant::now() + Duration::from_millis(250)).unwrap().unwrap().0, live);
        sessions.endpoint("extra");
        assert!(discover_hypr(&root, Instant::now() + Duration::from_millis(250)).is_err());
        let late = UnixListener::bind(sessions.endpoint("beyond")).unwrap();
        sessions.serve("late", VERSION, "[]");
        late.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_millis(250);
        let entries = (0..31).map(|i| Ok(root.join(i.to_string())));
        let overflow = entries.chain([Ok(root.join("live")), Ok(root.join("beyond"))]);
        assert_eq!(unique_hypr(overflow, deadline).unwrap_err().kind(), ErrorKind::TimedOut);
        assert_eq!(late.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        for next in [Ok(root.join("late")), Err(ErrorKind::PermissionDenied.into())] {
            assert!(unique_hypr([Ok(root.join("live")), next].into_iter(), deadline).is_err());
        }
    }

    #[test]
    fn hyprland_rejects_indeterminate_peers_in_either_order() {
        use std::os::fd::AsRawFd;
        let mut sessions = Sessions::new();
        sessions.serve("live", VERSION, "[]");
        sessions.serve("bad", "{}", "[]");
        let silent = UnixListener::bind(sessions.endpoint("silent")).unwrap();
        let busy = UnixListener::bind(sessions.endpoint("busy")).unwrap();
        assert_eq!(unsafe { libc::listen(busy.as_raw_fd(), 0) }, 0);
        let _queued = UnixStream::connect(sessions.endpoint("busy")).unwrap();
        fs::write(sessions.endpoint("file"), "").unwrap();
        std::os::unix::fs::symlink(sessions.endpoint("live"), sessions.endpoint("link")).unwrap();
        for bad in ["bad", "busy", "silent", "file", "link"] {
            for pair in [["live", bad], [bad, "live"]] {
                let entries = pair.into_iter().map(|name| Ok(sessions.0.join(name)));
                let start = Instant::now();
                assert!(unique_hypr(entries, start + Duration::from_millis(100)).is_err());
                assert!(start.elapsed() < Duration::from_millis(250));
            }
        }
        silent.set_nonblocking(true).unwrap();
        for _ in 0..2 { silent.accept().unwrap(); }
        let delayed = std::iter::once_with(|| {
            std::thread::sleep(Duration::from_millis(55));
            Ok(sessions.0.join("silent"))
        });
        let entries = [Ok(sessions.0.join("live"))].into_iter().chain(delayed);
        assert!(unique_hypr(entries, Instant::now() + Duration::from_millis(50)).is_err());
        assert_eq!(silent.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
    }

    #[test]
    fn discovery_bounds_slow_entries_and_eof() {
        for eof in [true, false] {
            let start = Instant::now();
            let deadline = start + Duration::from_millis(40);
            let result = discover_until(deadline, move || unique_hypr(std::iter::from_fn(move || {
                std::thread::sleep(Duration::from_millis(350));
                (!eof).then(|| Ok(PathBuf::new()))
            }), deadline));
            assert!(result.is_none() && start.elapsed() < Duration::from_millis(250));
        }
    }

    #[test]
    fn disappearing_connected_socket_is_not_a_dead_discovery_candidate() {
        let sessions = Sessions::new();
        let path = sessions.endpoint("vanished");
        let listener = UnixListener::bind(&path).unwrap();
        let handle = socket_handle(&path).unwrap();
        // /proc/self/fd still reaches the original peer after the pathname moves.
        fs::rename(&path, path.with_extension("old")).unwrap();
        let target = Hypr(path, Arc::default());
        let err = hypr_checked(&target, handle, "j/version", Instant::now() + Duration::from_secs(1)).unwrap_err();
        listener.set_nonblocking(true).unwrap();
        assert_eq!(listener.accept().unwrap().0.read(&mut [0; 1]).unwrap(), 0);
        assert!(target.1.get().is_none());
        assert_eq!(err.kind(), ErrorKind::InvalidData);
    }

    #[test]
    fn replaced_socket_receives_nothing_and_streaming_clients_are_bounded() {
        let sessions = Sessions::new();
        let path = sessions.endpoint("live");
        let original = UnixListener::bind(&path).unwrap();
        let checked = socket_handle(&path).unwrap();
        fs::rename(&path, path.with_extension("old")).unwrap();
        let new = UnixListener::bind(&path).unwrap();
        let target = Hypr(path, Arc::default());
        assert!(hypr_checked(&target, checked, "j/version", Instant::now() + Duration::from_secs(1)).is_err());
        assert!(target.1.get().is_none());
        new.set_nonblocking(true).unwrap();
        assert_eq!(new.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        drop(original);
        new.set_nonblocking(false).unwrap();
        let writer = std::thread::spawn(move || {
            let mut s = new.accept().unwrap().0;
            s.read_exact(&mut [0; 9]).unwrap();
            s.write_all(&vec![b' '; 12 * 1024 * 1024]).is_err()
        });
        let err = hypr_request(&target, "j/clients", Instant::now() + Duration::from_secs(2)).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidData);
        assert!(writer.join().unwrap());
    }

    #[test]
    fn hyprland_pin_waits_for_its_own_session_and_never_retargets() {
        let mut sessions = Sessions::new();
        let other = UnixListener::bind(sessions.endpoint("other")).unwrap();
        other.set_nonblocking(true).unwrap();
        let backend = hypr_pin(&sessions.0, "original");
        assert!(backend.windows().is_err());
        let endpoint = sessions.endpoint("original");
        drop(UnixListener::bind(&endpoint).unwrap());
        assert!(backend.windows().is_err());
        fs::remove_file(&endpoint).unwrap();
        sessions.serve("original", VERSION, "[]");
        assert!(backend.windows().unwrap().is_empty());
        fs::rename(&endpoint, endpoint.with_extension("old")).unwrap();
        sessions.1[0].0.set_extension("old");
        assert!(backend.windows().is_err());
        assert_eq!(other.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        assert!(!hypr_pin(&sessions.0, "../other").has_wm());
        let replacement = UnixListener::bind(&endpoint).unwrap();
        replacement.set_nonblocking(true).unwrap();
        assert!(backend.windows().is_err());
        assert_eq!(replacement.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
    }

    #[test]
    fn both_scans_stop_at_lookahead_or_expiry_before_contacting_a_candidate() {
        let sessions = Sessions::new();
        let path = sessions.0.join("sway-ipc.test.sock");
        let sway = UnixListener::bind(&path).unwrap();
        let hypr = UnixListener::bind(sessions.endpoint("live")).unwrap();
        for pos in [0, 32] {
            let deadline = Instant::now() + Duration::from_secs(1);
            let mut seen = 0;
            let paths = (0..100).map(|i| {
                seen += 1;
                Ok(if i == pos { path.clone() } else { sessions.0.join(i.to_string()) })
            });
            assert!(unique_sway(paths, deadline).is_err());
            assert_eq!(seen, 33);
            let dirs = (0..33).map(|i| Ok(sessions.0.join(if i == pos { "live".into() } else { i.to_string() })));
            assert_eq!(unique_hypr(dirs, deadline).unwrap_err().kind(), ErrorKind::TimedOut);
        }
        let start = Instant::now();
        let mut seen = 0;
        let delayed = (0..100).map(|_| {
            seen += 1;
            if seen == 1 { std::thread::sleep(Duration::from_millis(60)); }
            Ok(path.clone())
        });
        assert!(unique_sway(delayed, start + Duration::from_millis(30)).is_err());
        assert_eq!(seen, 1);
        for socket in [sway, hypr] {
            socket.set_nonblocking(true).unwrap();
            assert_eq!(socket.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        }
    }

    fn reply_once(listener: UnixListener, body: &'static str) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut header = [0; 14];
            s.read_exact(&mut header).unwrap();
            header[6..10].copy_from_slice(&(body.len() as u32).to_ne_bytes());
            s.write_all(&header).unwrap();
            s.write_all(body.as_bytes()).unwrap();
        })
    }

    #[test]
    fn sway_replacement_never_receives_probes_or_window_operations() {
        let dir = Sessions::new();
        let sock = dir.0.join("sway-ipc.test.sock");
        let server = reply_once(UnixListener::bind(&sock).unwrap(), r#"{"major":1,"minor":11}"#);
        let target = discover_sway(&dir.0, Instant::now() + Duration::from_secs(1)).unwrap().unwrap();
        server.join().unwrap();
        let backend = Backend::Sway(target);
        fs::remove_file(&sock).unwrap();
        let replacement = UnixListener::bind(&sock).unwrap();
        replacement.set_nonblocking(true).unwrap();
        assert!(backend.clone().check_windows().is_err());
        assert_eq!(replacement.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        assert!(backend.windows().is_err());
        assert!(!backend.focus(7));
        assert_eq!(replacement.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
    }

    #[test]
    fn sway_tree_rejects_invalid_children_and_floating_collections() {
        let dir = Sessions::new();
        for body in [r#"{"type":"root","nodes":[null]}"#, r#"{"type":"root","nodes":[42]}"#,
            r#"{"type":"root","nodes":[{"type":"output","nodes":[],"floating_nodes":[{}]}]}"#,
            r#"{"type":"root","nodes":[],"floating_nodes":{}}"#] {
            let path = dir.0.join("tree");
            let server = reply_once(UnixListener::bind(&path).unwrap(), body);
            let result = sway_probe(&path, 4, Instant::now() + Duration::from_secs(1));
            server.join().unwrap();
            fs::remove_file(path).unwrap();
            assert!(result.is_err(), "{body}");
        }
    }

    #[test]
    fn sway_detection_and_repeated_grants() {
        if let Ok(case) = std::env::var("LSU_SWAY_TEST") {
            match case.as_str() {
                "stale-x11" => return assert_eq!(Backend::detect().name(), "x11"),
                "stale-gnome" => return assert_eq!(Backend::detect().name(), "atspi-only (GNOME)"),
                "stale-hypr" => return assert_eq!(Backend::detect().name(), "hyprland"),
                _ => {}
            }
            struct Bus;
            #[zbus::interface(name = "org.a11y.Bus")]
            impl Bus {
                fn get_address(&self) -> String { std::env::var("DBUS_SESSION_BUS_ADDRESS").unwrap() }
            }
            let _bus = zbus::blocking::connection::Builder::session().unwrap()
                .name("org.a11y.Bus").unwrap().serve_at("/org/a11y/bus", Bus).unwrap().build().unwrap();
            let mut engine = crate::engine::Engine::new(false);
            for _ in 0..2 {
                let report = engine.grants();
                let rows = &report["grants"];
                assert_eq!(rows[0]["ok"], true, "{report}");
                if matches!(case.as_str(), "named" | "stripped" | "pinned") {
                    assert_eq!(rows[1]["text"], "sway lists its windows");
                } else {
                    assert_eq!(rows[1]["reason"], "ipc_unavailable", "{report}");
                }
            }
            return;
        }
        let mut sessions = Sessions::new();
        let sock = sessions.0.join("sway-ipc.test.sock");
        let root = sessions.0.clone();
        let mut failures = Vec::new();
        let mut run = |case: &'static str| {
            let mut cmd = std::process::Command::new("dbus-run-session");
            cmd.env_clear().env("PATH", "/usr/bin:/bin").env("HOME", &root).env("GIO_USE_VFS","local").env("GSETTINGS_BACKEND","memory")
                .env("XDG_RUNTIME_DIR", &root).env("WAYLAND_DISPLAY", "wayland-test")
                .env("LSU_SWAY_TEST", case).arg(std::env::current_exe().unwrap())
                .args(["--exact", "desktop::tests::sway_detection_and_repeated_grants"]);
            if case.starts_with("stale-") { cmd.env("SWAYSOCK", root.join("absent")); }
            match case {
                "stale-x11" => { cmd.env_remove("WAYLAND_DISPLAY").env("DISPLAY", ":123"); }
                "stale-gnome" => { cmd.env("XDG_CURRENT_DESKTOP", "GNOME"); }
                "stale-hypr" => { cmd.env("XDG_CURRENT_DESKTOP", "Hyprland"); }
                "silent" | "pinned" => { cmd.env("SWAYSOCK", &sock); }
                "missing" | "refused" | "ambiguous" | "named" | "named-overflow" => { cmd.env("XDG_CURRENT_DESKTOP", "sway"); }
                _ => {}
            }
            if !cmd.status().unwrap().success() { failures.push(case); }
        };
        run("missing");
        drop(UnixListener::bind(&sock).unwrap());
        run("refused");
        run("stripped-refused");
        fs::remove_file(&sock).unwrap();
        let listener = UnixListener::bind(&sock).unwrap();
        run("silent");
        let other = sessions.0.join("sway-ipc.second.sock");
        let _second = UnixListener::bind(&other).unwrap();
        run("ambiguous");
        fs::remove_file(other).unwrap();
        drop(listener);
        fs::remove_file(&sock).unwrap();
        let listener = UnixListener::bind(&sock).unwrap();
        sessions.1.push((sock.clone(), std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut s = stream.unwrap();
                let mut header = [0; 14];
                if s.read_exact(&mut header).is_err() { break; }
                let body = match u32::from_ne_bytes(header[10..].try_into().unwrap()) {
                    7 => r#"{"major":1,"minor":11}"#, 4 => r#"{"type":"root","nodes":[]}"#, _ => panic!("unexpected query"),
                };
                header[6..10].copy_from_slice(&(body.len() as u32).to_ne_bytes());
                s.write_all(&header).unwrap();
                s.write_all(body.as_bytes()).unwrap();
            }
        })));
        run("stripped");
        for i in 0..33 { sessions.endpoint(&format!("hypr/{i}")); }
        run("named");
        run("hypr-overflow");
        fs::rename(sessions.0.join("hypr"), sessions.0.join("old")).unwrap();
        sessions.endpoint("hypr/stale");
        sessions.serve("hypr/live", VERSION, "[]");
        run("both");
        for case in ["stale-x11", "stale-gnome", "stale-hypr"] { run(case); }
        for i in 0..33 { fs::create_dir(root.join(i.to_string())).unwrap(); }
        run("named-overflow");
        run("stripped-overflow");
        run("pinned");
        assert!(failures.is_empty(), "{failures:?}");
    }

    #[test]
    fn desktop_detection_and_grants() {
        if let Ok(case) = std::env::var("LSU_HYPR_TEST") {
            let mut engine = crate::engine::Engine::new(false);
            match case.as_str() {
                "GNOME" => assert_eq!(Backend::detect().name(), "atspi-only (GNOME)"),
                "" => assert_eq!(engine.grants()["grants"][1]["text"], "hyprland lists its windows"),
                "Hyprland" => {
                    assert_eq!(Backend::detect().name(), "hyprland");
                    let path = runtime_dir().join("hypr/live/.socket.sock");
                    let old = path.with_extension("old");
                    fs::rename(&path, &old).unwrap();
                    let other = UnixListener::bind(runtime_dir().join("hypr/stale/.socket.sock")).unwrap();
                    other.set_nonblocking(true).unwrap();
                    let row = &engine.grants()["grants"][1]; // starts the probe worker after disconnect
                    fs::rename(old, path).unwrap();
                    assert_eq!(row["reason"], "hyprland_unavailable");
                    assert_eq!(other.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
                }
                _ => {
                    let start = Instant::now();
                    let row = &engine.grants()["grants"][1];
                    assert_eq!(row["ok"], case == "live");
                    if case != "live" { assert_eq!(row["reason"], "hyprland_unavailable"); }
                    assert!(start.elapsed() < Duration::from_millis(1700));
                }
            }
            return;
        }
        let mut sessions = Sessions::new();
        let run = |root: &Path, desktop: &str, pin: &str| {
            assert!(std::process::Command::new(std::env::current_exe().unwrap()).env_clear()
                .args(["--exact", "desktop::tests::desktop_detection_and_grants"])
                .env("XDG_RUNTIME_DIR", root).env("WAYLAND_DISPLAY", "wayland-test")
                .env("XDG_CURRENT_DESKTOP", desktop).env("HYPRLAND_INSTANCE_SIGNATURE", pin)
                .env("LSU_HYPR_TEST", if pin.is_empty() { desktop } else { pin }).status().unwrap().success());
        };
        sessions.endpoint("hypr/stale");
        sessions.serve("hypr/live", VERSION, "[]");
        run(&sessions.0, "", "");
        run(&sessions.0, "Hyprland", "missing");
        run(&sessions.0, "Hyprland", "");
        let silent = UnixListener::bind(sessions.endpoint("hypr/silent")).unwrap();
        silent.set_nonblocking(true).unwrap();
        run(&sessions.0, "GNOME", "");
        for i in 0..33 { sessions.endpoint(&format!("hypr/{i}")); }

        assert_eq!(silent.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        sessions.serve("hypr/malformed", VERSION, "[{}]");
        run(&sessions.0, "Hyprland", "malformed");
        run(&sessions.0, "Hyprland", "live");
        run(&sessions.0, "Hyprland", "silent");
        let mut cmd = String::new();
        silent.accept().unwrap().0.read_to_string(&mut cmd).unwrap();
        assert_eq!(cmd, "j/clients");
        assert_eq!(silent.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
    }

    #[test]
    fn sway_versions_read_from_get_version() {
        let v: Value =
            serde_json::from_str(r#"{"major":1,"minor":9,"patch":0,"human_readable":"1.9"}"#)
                .unwrap();
        assert_eq!(sway_version_of(&v), Some((1, 9)));
        assert!(sway_version_of(&v).is_some_and(|v| v < (1, 10)));
        let v: Value = serde_json::from_str(r#"{"major":1,"minor":12}"#).unwrap();
        assert!(!sway_version_of(&v).is_some_and(|v| v < (1, 10)));
        assert_eq!(
            sway_version_of(&serde_json::json!({"human_readable":"1.9"})),
            None
        );
    }

    #[test]
    fn hyprland_clients_parse_with_the_agent_workspace_hidden() {
        let json = r#"[
          {"address":"0x55d4c0a1b2c0","mapped":true,"hidden":false,"at":[10,20],"size":[800,600],
           "workspace":{"id":1,"name":"1"},"class":"org.gnome.TextEditor","title":"Untitled","pid":4242},
          {"address":"0x55d4c0a1f000","mapped":true,"hidden":false,"at":[0,0],"size":[400,300],
           "workspace":{"id":-98,"name":"special:local-studio"},"class":"gnome-calculator","title":"Calculator","pid":4300},
          {"address":"0x1","mapped":false,"workspace":{"id":1,"name":"1"},"class":"x","title":"y","pid":1}
        ]"#;
        for invalid in ["not a list", "[{}]", r#"[{"address":"invalid"}]"#] {
            assert!(parse_hypr_clients(invalid, None).is_err());
        }
        for field in ["[10,20]", "[800,600]"] {
            for short in ["[]", "[10]"] {
                assert!(parse_hypr_clients(&json.replace(field, short), None).is_err());
            }
        }
        assert!(parse_hypr_clients("[]", None).unwrap().is_empty());
        let w = parse_hypr_clients(json, Some("0x55d4c0a1b2c0")).unwrap();
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].id, 0x55d4c0a1b2c0);
        assert!(w[0].focused && w[0].visible);
        assert_eq!(w[0].rect, Some((10, 20, 800, 600)));
        assert_eq!(w[1].workspace.as_deref(), Some(HYPR_AGENT));
        assert!(
            !w[1].visible,
            "a window on a special workspace isn't taken for visible"
        );
        assert_eq!(w[1].pid, 4300);
    }

    #[test]
    fn sway_tree_parses_views_with_their_workspace() {
        let tree: Value = serde_json::from_str(
            r#"{"type":"root","nodes":[{"type":"output","nodes":[
              {"type":"workspace","name":"1","nodes":[{"type":"con","id":7,"pid":10,"name":"Fixture","app_id":"python3","focused":true,
                 "rect":{"x":0,"y":0,"width":640,"height":480},"nodes":[],"floating_nodes":[]}],"floating_nodes":[]},
              {"type":"workspace","name":"local-studio-agent","nodes":[],"floating_nodes":[{"type":"floating_con","id":9,"pid":11,"name":"Dialog",
                 "window_properties":{"class":"Xapp","window_role":"dialog"},"rect":{"x":5,"y":6,"width":7,"height":8},"nodes":[],"floating_nodes":[]}]}
            ]}]}"#,
        )
        .unwrap();
        assert!(valid_sway_tree(&tree));
        let w = parse_sway_tree(&tree, &["1".to_string()]);
        assert_eq!(w.len(), 2);
        assert_eq!(
            (w[0].id, w[0].pid, w[0].focused, w[0].visible),
            (7, 10, true, true)
        );
        assert_eq!(w[1].workspace.as_deref(), Some(SWAY_AGENT));
        assert!(w[1].dialog && !w[1].visible);
        assert_eq!(w[1].app, "Xapp");
    }

    #[test]
    fn shell_quote_survives_quotes() {
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
    }
}
