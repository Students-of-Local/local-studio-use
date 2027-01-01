//! Non-interruption safety guard, app allowlist / sandbox policy, and key spec parsing.
//! 100% pure Rust so every edge case is unit-tested on all platforms.

use crate::envelope::{bad, Code, HResult, HandsError, Retry};
use crate::model::{ForegroundState, KeySpec};
use std::path::Path;

/// If the person moved the mouse or pressed a key within this window while the target
/// window is in the foreground, treat it as actively in use.
pub const ACTIVE_INPUT_GRACE_MS: u64 = 1_500;

/// Apps an agent may start under Default access on Windows: built-in utilities that hold
/// no browser sessions, mail, chat, passwords, or arbitrary plugin execution.
pub const DEFAULT_APPS: &[&str] = &[
    "notepad",
    "calc",
    "calculator",
    "mspaint",
    "wordpad",
    "charmap",
    "snippingtool",
    "soundrecorder",
];

/// Substrings that identify apps holding the person's own data (browsers, mail, chat,
/// passwords, cloud sync). Refused under every access mode (`needs_sandbox`).
const SANDBOX_PARTS: &[&str] = &[
    "firefox",
    "chrom",
    "msedge",
    "librewolf",
    "waterfox",
    "floorp",
    "vivaldi",
    "thunderbird",
    "betterbird",
    "mailspring",
    "outlook",
    "telegram",
    "discord",
    "whatsapp",
    "keepass",
    "bitwarden",
    "1password",
    "lastpass",
    "dashlane",
];

const SANDBOX_WORDS: &[&str] = &[
    "brave",
    "opera",
    "edge",
    "helium",
    "zen",
    "browser",
    "web",
    "mail",
    "email",
    "signal",
    "slack",
    "teams",
    "element",
    "explorer",
    "contacts",
    "calendar",
    "proton",
    "passwords",
    "keyring",
    "credential",
    "vault",
];

/// Opaque shells, script hosts, and launchers whose target command the helper cannot verify.
const OPAQUE_LAUNCHERS: &[&str] = &[
    "cmd",
    "powershell",
    "pwsh",
    "wt",
    "wscript",
    "cscript",
    "mshta",
    "rundll32",
    "regsvr32",
    "msiexec",
    "conhost",
    "bash",
    "sh",
    "zsh",
    "wsl",
    "python",
    "pythonw",
    "py",
    "node",
    "perl",
    "ruby",
    "start",
];

/// Returns true when the target window or its process currently owns the user's foreground
/// focus (either at all, or with active recent input). Fail-closed: if `fg.hwnd == target_hwnd`
/// or `fg.pid == target_pid` (with non-zero pid), acting would collide with the person.
pub fn is_window_in_use(target_hwnd: i64, target_pid: u32, fg: ForegroundState) -> bool {
    if fg.hwnd != 0 && fg.hwnd == target_hwnd {
        return true;
    }
    if target_pid != 0 && fg.pid != 0 && fg.pid == target_pid {
        return true;
    }
    false
}

/// Returns true if the person has active physical input within `ACTIVE_INPUT_GRACE_MS`
/// while holding focus on the target window or process.
pub fn is_actively_typing_or_clicking(
    target_hwnd: i64,
    target_pid: u32,
    fg: ForegroundState,
) -> bool {
    is_window_in_use(target_hwnd, target_pid, fg) && fg.idle_ms <= ACTIVE_INPUT_GRACE_MS
}

/// Normalizes a Windows executable path or command name to its lowercase stem without `.exe`/`.lnk`.
pub fn normalize_app_stem(raw: &str) -> String {
    let trimmed = raw
        .trim()
        .trim_matches('"')
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let base = trimmed
        .rsplit(['\\', '/', ':'])
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace())
        .to_lowercase();
    for ext in [".exe", ".com", ".bat", ".cmd", ".lnk", ".msc"] {
        if let Some(stem) = base.strip_suffix(ext) {
            return stem.trim_end_matches('.').to_string();
        }
    }
    base
}

/// Returns true when `name` refers to a personal-data app (browser, mail, chat, passwords, Explorer).
pub fn is_sandbox_app(name: &str) -> bool {
    let stem = normalize_app_stem(name);
    if stem.is_empty() {
        return false;
    }
    SANDBOX_PARTS.iter().any(|p| stem.contains(p))
        || stem
            .split(['-', '.', '_', ' '])
            .any(|w| SANDBOX_WORDS.contains(&w))
}

/// Returns true when `name` is an opaque shell or script host whose payload cannot be inspected.
pub fn is_opaque_launcher(name: &str) -> bool {
    let stem = normalize_app_stem(name);
    let plain = stem.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    OPAQUE_LAUNCHERS.contains(&stem.as_str()) || OPAQUE_LAUNCHERS.contains(&plain)
}

/// Returns true when an agent without Full Access may start `app` (whose resolved path is `resolved`).
pub fn is_startable_default(app: &str, resolved: &str, listed: &[String]) -> bool {
    let trimmed = app.trim();
    if listed
        .iter()
        .any(|x| x.eq_ignore_ascii_case(trimmed) || x.eq_ignore_ascii_case(resolved))
    {
        return true;
    }
    // A caller-supplied path or drive-relative prefix (e.g. C:notepad.exe) must be explicitly allowlisted in hands.json.
    if trimmed.contains('\\')
        || trimmed.contains('/')
        || trimmed.contains(':')
        || Path::new(trimmed).is_absolute()
    {
        return false;
    }
    let stem = normalize_app_stem(trimmed);
    let resolved_stem = normalize_app_stem(resolved);
    if listed
        .iter()
        .any(|x| normalize_app_stem(x) == stem && !x.contains('\\') && !x.contains('/'))
    {
        return true;
    }
    DEFAULT_APPS.contains(&stem.as_str()) && DEFAULT_APPS.contains(&resolved_stem.as_str())
}

/// Parses a space-separated list of key specifications like `ctrl+a BackSpace Return`.
pub fn parse_keys(keys: &str) -> HResult<Vec<KeySpec>> {
    let mut out = Vec::new();
    for raw in keys.split_whitespace() {
        let lower = raw.to_lowercase();
        let parts: Vec<&str> = lower.split('+').collect();
        let Some((&key, mods)) = parts.split_last() else {
            continue;
        };
        if key.is_empty() {
            return Err(bad(format!("invalid key specification {raw}")));
        }
        let mut ctrl = false;
        let mut alt = false;
        let mut shift = false;
        let mut win = false;
        for &m in mods {
            match m {
                "ctrl" | "control" => ctrl = true,
                "alt" | "option" => alt = true,
                "shift" => shift = true,
                "win" | "super" | "meta" | "cmd" | "command" => win = true,
                "" => return Err(bad(format!("invalid modifier in key {raw}"))),
                other => return Err(bad(format!("unknown key modifier {other} in {raw}"))),
            }
        }
        out.push(KeySpec {
            ctrl,
            alt,
            shift,
            win,
            key: key.to_string(),
            raw: raw.to_string(),
        });
    }
    if out.is_empty() || out.len() > 64 {
        return Err(bad("key names 1 to 64 keys, separated by spaces"));
    }
    Ok(out)
}

/// Win32 virtual-key codes shared by portable preflight and native delivery.
pub fn key_to_vk(key: &str) -> Option<u16> {
    Some(match key {
        "return" | "enter" | "kp_enter" => 0x0D,
        "tab" => 0x09,
        "space" => 0x20,
        "backspace" => 0x08,
        "delete" | "del" => 0x2E,
        "escape" | "esc" => 0x1B,
        "home" => 0x24,
        "end" => 0x23,
        "left" | "arrowleft" => 0x25,
        "right" | "arrowright" => 0x27,
        "up" | "arrowup" => 0x26,
        "down" | "arrowdown" => 0x28,
        "pageup" | "prior" => 0x21,
        "pagedown" | "next" => 0x22,
        "insert" | "ins" => 0x2D,
        "f1" | "f2" | "f3" | "f4" | "f5" | "f6" | "f7" | "f8" | "f9" | "f10" | "f11" | "f12" => {
            0x6F + key[1..].parse::<u16>().ok()?
        }
        s if s.len() == 1 && s.as_bytes()[0].is_ascii_alphanumeric() => {
            s.as_bytes()[0].to_ascii_uppercase() as u16
        }
        _ => return None,
    })
}

pub fn supported_keys(keys: &str) -> HResult<Vec<KeySpec>> {
    let specs = parse_keys(keys)?;
    for k in &specs {
        let character = k.key.chars().count() == 1;
        if k.ctrl || k.alt || k.win || (!character && (k.shift || key_to_vk(&k.key).is_none())) {
            return Err(HandsError::new(
                Code::NotSupported,
                format!("unsupported background key {}", k.raw),
            )
            .retry(Retry::Never));
        }
    }
    Ok(specs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_use_guard_catches_foreground_hwnd_and_same_pid() {
        let fg = ForegroundState {
            hwnd: 100,
            pid: 42,
            idle_ms: 200,
        };
        assert!(is_window_in_use(100, 99, fg));
        assert!(is_window_in_use(200, 42, fg));
        assert!(!is_window_in_use(200, 99, fg));
        assert!(is_actively_typing_or_clicking(100, 42, fg));

        let idle_fg = ForegroundState {
            hwnd: 100,
            pid: 42,
            idle_ms: 5_000,
        };
        assert!(is_window_in_use(100, 42, idle_fg));
        assert!(!is_actively_typing_or_clicking(100, 42, idle_fg));
    }

    #[test]
    fn sandbox_and_opaque_launchers_are_caught() {
        for app in [
            "chrome.exe",
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "msedge",
            "firefox",
            "outlook.exe",
            "explorer.exe",
            "1password",
            "slack.exe",
            "teams",
        ] {
            assert!(is_sandbox_app(app), "{app}");
        }
        for app in DEFAULT_APPS {
            assert!(!is_sandbox_app(app), "{app}");
            assert!(!is_opaque_launcher(app), "{app}");
        }
        for shell in [
            "cmd.exe",
            "cmd.exe.",
            "C:cmd.exe",
            "C:\\Windows\\System32\\cmd.exe.",
            "powershell",
            "powershell.exe.",
            "pwsh.exe",
            "python3.12.exe",
            "node.exe",
            "C:\\Windows\\System32\\wscript.exe",
        ] {
            assert!(is_opaque_launcher(shell), "{shell}");
        }
    }

    #[test]
    fn default_startable_blocks_unlisted_paths_and_allows_builtin_utilities() {
        let none: &[String] = &[];
        assert!(is_startable_default(
            "notepad",
            "C:\\Windows\\System32\\notepad.exe",
            none
        ));
        assert!(!is_startable_default(
            "C:\\Windows\\System32\\notepad.exe",
            "C:\\Windows\\System32\\notepad.exe",
            none
        ));
        assert!(is_startable_default(
            "C:\\Tools\\fixture.exe",
            "C:\\Tools\\fixture.exe",
            &["C:\\Tools\\fixture.exe".into()]
        ));
        assert!(!is_startable_default(
            "custom",
            "C:\\Tools\\custom.exe",
            none
        ));
    }

    #[test]
    fn key_parser_splits_modifiers_and_rejects_bad_modifiers() {
        let ks = parse_keys("ctrl+shift+a Return BackSpace").unwrap();
        assert_eq!(ks.len(), 3);
        assert!(ks[0].ctrl && ks[0].shift && !ks[0].alt && ks[0].key == "a");
        assert_eq!(ks[1].key, "return");
        assert_eq!(ks[2].key, "backspace");
        assert!(parse_keys("hyper+x").is_err());
        assert!(parse_keys("").is_err());
    }
}
