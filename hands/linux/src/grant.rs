//! `local-studio-computer grant [--apply]`: checks Linux accessibility (AT-SPI bus,
//! GNOME `toolkit-accessibility`, Qt hint) and desktop window/screenshot capabilities,
//! prints actionable 1-line setup commands, and with `--apply` enables GNOME
//! `toolkit-accessibility` via `gsettings`.

use crate::engine::Engine;
use serde_json::Value;
use std::process::{Command, Stdio};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GnomeA11y {
    Enabled,
    Disabled,
    Unavailable,
}

pub fn parse_gsettings_bool(out: &str) -> GnomeA11y {
    match out.trim() {
        "true" => GnomeA11y::Enabled,
        "false" => GnomeA11y::Disabled,
        _ => GnomeA11y::Unavailable,
    }
}

fn gsettings_cmd() -> Command {
    let mut cmd = Command::new("gsettings");
    if std::env::var("DBUS_SESSION_BUS_ADDRESS")
        .ok()
        .filter(|v| !v.is_empty())
        .is_none()
    {
        cmd.env("DBUS_SESSION_BUS_ADDRESS", crate::atspi::session_address());
    }
    cmd
}

fn check_gnome_a11y() -> GnomeA11y {
    let Ok(out) = gsettings_cmd()
        .args([
            "get",
            "org.gnome.desktop.interface",
            "toolkit-accessibility",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return GnomeA11y::Unavailable;
    };
    if !out.status.success() {
        return GnomeA11y::Unavailable;
    }
    parse_gsettings_bool(&String::from_utf8_lossy(&out.stdout))
}

fn enable_gnome_a11y() -> Result<(), String> {
    let out = gsettings_cmd()
        .args([
            "set",
            "org.gnome.desktop.interface",
            "toolkit-accessibility",
            "true",
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("could not run gsettings: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "gsettings exited with {}: {}",
            out.status,
            stderr.trim()
        ));
    }
    if check_gnome_a11y() != GnomeA11y::Enabled {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let detail = if stderr.trim().is_empty() {
            "readback remained disabled (session bus or dconf may be unavailable or locked)"
                .to_string()
        } else {
            format!("readback remained disabled ({})", stderr.trim())
        };
        return Err(detail);
    }
    Ok(())
}

pub fn format_report(
    grants_json: &Value,
    gnome: GnomeA11y,
    desktop: &str,
    applied: bool,
) -> String {
    let mut out = String::new();
    out.push_str("Local Studio Computer (Linux) permissions and desktop check\n\n");
    if let Some(rows) = grants_json.get("grants").and_then(Value::as_array) {
        for r in rows {
            let name = r.get("name").and_then(Value::as_str).unwrap_or("Check");
            let ok = r.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let text = r.get("text").and_then(Value::as_str).unwrap_or("");
            let tag = if ok { "OK" } else { "MISSING" };
            out.push_str(&format!("  [{tag}] {name}: {text}\n"));
        }
    }
    match gnome {
        GnomeA11y::Enabled => {
            out.push_str("  [OK] GNOME toolkit-accessibility: enabled\n");
        }
        GnomeA11y::Disabled => {
            out.push_str("  [MISSING] GNOME toolkit-accessibility: disabled\n");
        }
        GnomeA11y::Unavailable => {}
    }
    if applied {
        out.push_str(
            "\nApplied: gsettings set org.gnome.desktop.interface toolkit-accessibility true\n",
        );
    }

    let mut hints = Vec::new();
    let apps_failed = grants_json
        .get("grants")
        .and_then(Value::as_array)
        .is_some_and(|list| {
            list.iter().any(|g| {
                g.get("name").and_then(Value::as_str) == Some("Apps")
                    && g.get("ok").and_then(Value::as_bool) == Some(false)
            })
        })
        || grants_json
            .get("missing")
            .and_then(Value::as_array)
            .is_some_and(|m| {
                m.iter().any(|item| {
                    let s = item
                        .as_str()
                        .or_else(|| item.get("grant").and_then(Value::as_str))
                        .unwrap_or("");
                    s.eq_ignore_ascii_case("accessibility") || s.eq_ignore_ascii_case("apps")
                })
            });
    if apps_failed {
        hints.push(
            "Install and start the AT-SPI bus: sudo apt install at-spi2-core (or your distro's at-spi2-core package)."
                .to_string(),
        );
    }
    if gnome == GnomeA11y::Disabled && !applied {
        hints.push(
            "Enable GTK/GNOME accessibility now: local-studio-computer grant --apply  (or: gsettings set org.gnome.desktop.interface toolkit-accessibility true)"
                .to_string(),
        );
    }
    if std::env::var("QT_LINUX_ACCESSIBILITY_ALWAYS_ON").as_deref() != Ok("1") {
        hints.push(
            "For Qt apps, export in your session profile: export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1"
                .to_string(),
        );
    }
    if desktop.to_lowercase().contains("gnome") || desktop.to_lowercase().contains("kde") {
        hints.push(
            "Wayland note: GNOME/KDE restrict background screenshots to the interactive portal; snapshot/find/actions work over AT-SPI without prompting."
                .to_string(),
        );
    }
    if !hints.is_empty() {
        out.push_str("\nNext steps:\n");
        for h in hints {
            out.push_str(&format!("  - {h}\n"));
        }
    }
    out
}

pub fn run(args: &[String]) -> i32 {
    if args.iter().any(|a| a != "--apply") {
        eprintln!("usage: local-studio-computer grant [--apply]");
        return 2;
    }
    let apply = args.iter().any(|a| a == "--apply");
    let mut gnome = check_gnome_a11y();
    let mut applied = false;
    if apply && gnome == GnomeA11y::Disabled {
        match enable_gnome_a11y() {
            Ok(()) => {
                gnome = GnomeA11y::Enabled;
                applied = true;
            }
            Err(e) => {
                eprintln!("Failed to enable toolkit-accessibility: {e}");
                return 1;
            }
        }
    }
    let grants_json = Engine::new(false).grants();
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_else(|_| "unknown".into());
    print!("{}", format_report(&grants_json, gnome, &desktop, applied));
    let missing_any = grants_json
        .get("missing")
        .and_then(Value::as_array)
        .is_some_and(|m| !m.is_empty());
    if missing_any || gnome == GnomeA11y::Disabled {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_gsettings_boolean_output() {
        assert_eq!(parse_gsettings_bool("true\n"), GnomeA11y::Enabled);
        assert_eq!(parse_gsettings_bool("false\n"), GnomeA11y::Disabled);
        assert_eq!(parse_gsettings_bool(""), GnomeA11y::Unavailable);
    }

    #[test]
    fn report_includes_apply_hint_when_gnome_a11y_is_off() {
        let grants = json!({
            "missing": [],
            "grants": [
                {"name": "Apps", "ok": true, "text": "AT-SPI ready"},
                {"name": "Windows", "ok": true, "text": "Hyprland lists its windows"}
            ]
        });
        let text = format_report(&grants, GnomeA11y::Disabled, "GNOME", false);
        assert!(text.contains("[OK] Apps: AT-SPI ready"));
        assert!(text.contains("[MISSING] GNOME toolkit-accessibility: disabled"));
        assert!(text.contains("local-studio-computer grant --apply"));
        assert!(
            text.contains("gsettings set org.gnome.desktop.interface toolkit-accessibility true")
        );
    }

    #[test]
    fn report_shows_applied_status_after_enable() {
        let grants = json!({"missing": [], "grants": []});
        let text = format_report(&grants, GnomeA11y::Enabled, "Hyprland", true);
        assert!(text.contains("[OK] GNOME toolkit-accessibility: enabled"));
        assert!(text.contains(
            "Applied: gsettings set org.gnome.desktop.interface toolkit-accessibility true"
        ));
    }

    #[test]
    fn report_omits_atspi_install_hint_when_apps_ok_and_only_screenshots_missing() {
        let grants = json!({
            "grants": [
                {"name": "Apps", "ok": true, "text": "AT-SPI ready"},
                {"name": "Screenshots", "ok": false, "text": "portal only"}
            ],
            "missing": ["Screenshots"]
        });
        let report = format_report(&grants, GnomeA11y::Enabled, "GNOME", false);
        assert!(report.contains("[OK] Apps"));
        assert!(!report.contains("at-spi2-core"));
    }
}
