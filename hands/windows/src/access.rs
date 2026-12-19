//! What agents may do here: the person's access mode, read from Local Studio's config folder on every call so a narrowing
//! applies at once, and the connector cap over it. Also the folders the helper uses and the record of processes agents
//! started on Windows.

use serde_json::Value;
use std::fs;
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    ReadOnly,
    Default,
    Full,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::ReadOnly => "read_only",
            Mode::Default => "default",
            Mode::Full => "full",
        }
    }

    /// A saved value that isn't one of the modes reads as Default, never as more access.
    pub fn parse(s: Option<&str>) -> Mode {
        match s {
            Some("read_only") => Mode::ReadOnly,
            Some("full") => Mode::Full,
            _ => Mode::Default,
        }
    }

    /// What a caller on another machine gets: never more than Default.
    pub fn for_remote(self) -> Mode {
        if self == Mode::Full {
            Mode::Default
        } else {
            self
        }
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

pub fn home() -> PathBuf {
    env("USERPROFILE")
        .or_else(|| env("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if cfg!(windows) {
                PathBuf::from("C:\\")
            } else {
                PathBuf::from("/")
            }
        })
}

/// The same folder `configDir()` in cli/src/files.ts picks: the override, else `browser` in Local Studio's data folder.
pub fn config_dir() -> PathBuf {
    if let Some(d) = env("LOCAL_STUDIO_BROWSER_DIR") {
        return PathBuf::from(d);
    }
    env("LOCAL_STUDIO_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".local-studio"))
        .join("browser")
}

pub fn data_dir() -> PathBuf {
    if let Some(local_app) = env("LOCALAPPDATA") {
        return PathBuf::from(local_app).join("local-studio-browser");
    }
    env("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".local").join("share"))
        .join("local-studio-browser")
}

pub fn state_dir() -> PathBuf {
    if let Some(local_app) = env("LOCALAPPDATA") {
        return PathBuf::from(local_app)
            .join("local-studio-browser")
            .join("state");
    }
    env("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".local").join("state"))
        .join("local-studio-browser")
}

pub fn cache_dir() -> PathBuf {
    if let Some(d) = env("LOCAL_STUDIO_BROWSER_CACHE_DIR") {
        return PathBuf::from(d);
    }
    if let Some(local_app) = env("LOCALAPPDATA") {
        return PathBuf::from(local_app)
            .join("local-studio-browser")
            .join("cache");
    }
    env("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".cache"))
        .join("local-studio-browser")
}

pub fn handoff_dir() -> PathBuf {
    data_dir().join("handoff")
}

pub fn shots_dir() -> PathBuf {
    cache_dir().join("shots")
}

/// `hands.json` in the config folder: `{"access": "read_only" | "default" | "full", "apps": ["notepad", "C:\\Tools\\app.exe"]}`.
/// A missing file means Default and no extra apps. A file that is there but can't be read or parsed, or whose
/// `access` isn't a string, means Read Only: the person may have chosen it, and a typo or a save in progress never
/// widens access. `problem` says why, for `windows`.
#[derive(Clone, Debug)]
pub struct Settings {
    pub mode: Mode,
    pub apps: Vec<String>,
    pub problem: Option<String>,
}

pub fn settings() -> Settings {
    parse_settings(fs::read_to_string(config_dir().join("hands.json")))
}

pub fn parse_settings(read: std::io::Result<String>) -> Settings {
    let unusable = |why: String| Settings {
        mode: Mode::ReadOnly,
        apps: vec![],
        problem: Some(format!(
            "hands.json {why}, so agents get Read Only until it is fixed"
        )),
    };
    let text = match read {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Settings {
                mode: Mode::Default,
                apps: vec![],
                problem: None,
            }
        }
        Err(e) => return unusable(format!("can't be read ({e})")),
    };
    let v: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => return unusable(format!("isn't valid JSON ({e})")),
    };
    let mode = match v.get("access") {
        None => Mode::Default,
        Some(Value::String(s)) => Mode::parse(Some(s)),
        Some(_) => return unusable("has an access that isn't a string".into()),
    };
    let apps = v
        .get("apps")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    Settings {
        mode,
        apps,
        problem: None,
    }
}

/// The mode this session works under: the person's, capped at Default for a connector.
#[allow(dead_code)]
pub fn mode(connector: bool) -> Mode {
    let m = settings().mode;
    if connector {
        m.for_remote()
    } else {
        m
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AgentProcess {
    pub pid: u32,
    pub start: u64,
    pub scoped: bool,
}

/// Processes agents started on this machine, kept in the state folder across helper runs, as `pid start_time [scoped]`
/// lines so a reused PID isn't confused with an earlier agent launch.
pub enum AgentProcesses {
    File(PathBuf),
    Memory(std::cell::RefCell<String>),
}

impl AgentProcesses {
    pub fn new() -> Self {
        if cfg!(test) {
            Self::Memory(Default::default())
        } else {
            Self::File(state_dir().join("hands-agent-processes"))
        }
    }

    pub fn load_with<F>(&self, start_time: F) -> Vec<AgentProcess>
    where
        F: Fn(u32) -> Option<u64>,
    {
        let text = match self {
            Self::File(path) => fs::read_to_string(path).unwrap_or_default(),
            Self::Memory(text) => text.borrow().clone(),
        };
        parse_processes(&text)
            .into_iter()
            .filter(|p| start_time(p.pid) == Some(p.start))
            .collect()
    }

    pub fn add_with<F>(&self, pid: u32, scoped: bool, start_time: F)
    where
        F: Fn(u32) -> Option<u64>,
    {
        let Some(start) = start_time(pid) else {
            return;
        };
        let mut all = self.load_with(&start_time);
        if !all.iter().any(|p| p.pid == pid && p.start == start) {
            all.push(AgentProcess { pid, start, scoped });
        }
        let text = format_processes(&all);
        match self {
            Self::File(path) => {
                if let Some(dir) = path.parent() {
                    let _ = fs::create_dir_all(dir);
                }
                let _ = fs::write(path, text);
            }
            Self::Memory(records) => *records.borrow_mut() = text,
        }
    }

    /// The PIDs an agent under `mode` may use: an app started under Full Access isn't handed to a Default session.
    #[cfg(test)]
    pub fn ids(list: &[AgentProcess], mode: Mode) -> Vec<u32> {
        list.iter()
            .filter(|p| p.scoped || mode == Mode::Full)
            .map(|p| p.pid)
            .collect()
    }

    /// Whether `pid` is in `list` or descends from a PID in `list` with monotonic creation times
    /// (preventing Windows PID reuse from misclassifying an older personal app as a child of a newer agent process).
    pub fn owns_with<F, S>(list: &[AgentProcess], pid: u32, parent_of: F, start_time: S) -> bool
    where
        F: Fn(u32) -> Option<u32>,
        S: Fn(u32) -> Option<u64>,
    {
        if pid == 0 {
            return false;
        }
        let mut cur = pid;
        let mut cur_start = start_time(cur);
        for _ in 0..32 {
            if let Some(owner) = list.iter().find(|p| p.pid == cur) {
                return cur_start.is_none_or(|st| st == owner.start);
            }
            match parent_of(cur) {
                Some(up) if up > 0 && up != cur => {
                    let up_start = start_time(up);
                    // On Windows, a genuine child cannot have started strictly before its parent.
                    if let (Some(cs), Some(ps)) = (cur_start, up_start) {
                        if cs < ps {
                            return false;
                        }
                    }
                    cur = up;
                    cur_start = up_start;
                }
                _ => return false,
            }
        }
        false
    }

    /// Eligible `AgentProcess` records for `mode`.
    pub fn eligible(list: &[AgentProcess], mode: Mode) -> Vec<AgentProcess> {
        list.iter()
            .copied()
            .filter(|p| p.scoped || mode == Mode::Full)
            .collect()
    }
}

pub fn parse_processes(text: &str) -> Vec<AgentProcess> {
    text.lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            Some(AgentProcess {
                pid: it.next()?.parse().ok()?,
                start: it.next()?.parse().ok()?,
                scoped: matches!(it.next(), Some("scoped") | Some("confined")),
            })
        })
        .collect()
}

pub fn format_processes(all: &[AgentProcess]) -> String {
    all.iter()
        .map(|p| {
            let mark = if p.scoped { " scoped" } else { "" };
            format!("{} {}{mark}\n", p.pid, p.start)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(t: &str) -> std::io::Result<String> {
        Ok(t.to_string())
    }

    #[test]
    fn mode_for_remote_caps_full_at_default() {
        assert_eq!(Mode::Full.for_remote(), Mode::Default);
        assert_eq!(Mode::Default.for_remote(), Mode::Default);
        assert_eq!(Mode::ReadOnly.for_remote(), Mode::ReadOnly);
    }

    #[test]
    fn settings_never_widen_on_bad_file() {
        assert_eq!(
            parse_settings(read(r#"{"access":"read_only"}"#)).mode,
            Mode::ReadOnly
        );
        assert_eq!(
            parse_settings(read(r#"{"access":"full"}"#)).mode,
            Mode::Full
        );
        assert_eq!(
            parse_settings(read(r#"{"access":"bogus"}"#)).mode,
            Mode::Default
        );
        assert_eq!(parse_settings(read(r#"{}"#)).mode, Mode::Default);
        let typo = parse_settings(read(r#"{"access":"read_only",}"#));
        assert_eq!(typo.mode, Mode::ReadOnly);
        assert!(typo.problem.is_some());
        assert_eq!(parse_settings(read("")).mode, Mode::ReadOnly);
        assert_eq!(parse_settings(read(r#"{"access":1}"#)).mode, Mode::ReadOnly);
        let missing = parse_settings(Err(std::io::Error::from(std::io::ErrorKind::NotFound)));
        assert_eq!(missing.mode, Mode::Default);
        assert!(missing.problem.is_none());
        let denied = parse_settings(Err(std::io::Error::from(
            std::io::ErrorKind::PermissionDenied,
        )));
        assert_eq!(denied.mode, Mode::ReadOnly);
    }

    #[test]
    fn process_ownership_tracks_descendants_and_scope() {
        let all = parse_processes("10 5\n11 6 scoped\n12 7 confined\nbad\n");
        assert_eq!(AgentProcesses::ids(&all, Mode::Full), vec![10, 11, 12]);
        assert_eq!(AgentProcesses::ids(&all, Mode::Default), vec![11, 12]);

        let eligible = AgentProcesses::eligible(&all, Mode::Default);
        let parent = |pid: u32| match pid {
            300 => Some(200),
            200 => Some(11),
            11 => Some(4),
            400 => Some(11), // older personal process whose exited parent PID 11 was recycled
            _ => None,
        };
        let start = |pid: u32| match pid {
            11 => Some(6),
            200 => Some(8),
            300 => Some(9),
            400 => Some(2), // started BEFORE recycled parent PID 11 (start=6)
            _ => None,
        };
        assert!(AgentProcesses::owns_with(&eligible, 300, parent, start));
        assert!(AgentProcesses::owns_with(&eligible, 11, parent, start));
        assert!(!AgentProcesses::owns_with(&eligible, 400, parent, start));
        assert!(!AgentProcesses::owns_with(&eligible, 999, parent, start));
        assert!(!AgentProcesses::owns_with(&eligible, 0, parent, start));
    }
}
