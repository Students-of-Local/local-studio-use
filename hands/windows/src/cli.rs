//! CLI subcommand parsing and interactive `grant` helper for Windows.

use crate::model::{Backend, GrantReport};

pub const USAGE: &str = "usage: local-studio-computer mcp [--connector]\n       local-studio-computer grants --json\n       local-studio-computer grant [--open]\n       local-studio-computer --version\n";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Mcp { connector: bool },
    GrantsJson,
    Grant { open_settings: bool },
    Version,
    Help,
}

pub fn parse_args(args: &[String]) -> Result<Command, ()> {
    match args.first().map(String::as_str) {
        Some("mcp") => {
            let rest = &args[1..];
            if rest.iter().any(|a| a != "--connector") {
                return Err(());
            }
            Ok(Command::Mcp {
                connector: rest.iter().any(|a| a == "--connector"),
            })
        }
        Some("grants") if args.len() == 2 && args[1] == "--json" => Ok(Command::GrantsJson),
        Some("grant") => {
            let rest = &args[1..];
            if rest.iter().any(|a| a != "--open") {
                return Err(());
            }
            Ok(Command::Grant {
                open_settings: rest.iter().any(|a| a == "--open"),
            })
        }
        Some("--version") | Some("version") if args.len() == 1 => Ok(Command::Version),
        Some("--help") | Some("-h") | Some("help") if args.len() == 1 => Ok(Command::Help),
        _ => Err(()),
    }
}

pub fn format_grant_report(report: &GrantReport) -> String {
    let mut out = String::new();
    out.push_str("Local Studio Computer (Windows) permissions and elevation check\n\n");
    for g in &report.grants {
        let status = if g.ok { "OK" } else { "MISSING" };
        out.push_str(&format!("  [{status}] {}: {}\n", g.name, g.text));
    }
    out.push('\n');
    out.push_str(&format!(
        "Current token: {} ({})\n",
        if report.elevated {
            "Elevated (Administrator)"
        } else {
            "Standard user"
        },
        report.integrity_level
    ));
    if !report.elevated {
        out.push_str(
            "UIPI note: Standard-user helpers can read and act on all standard desktop apps.\n\
             Windows blocks UI Automation and background messages to elevated (Run as Administrator) apps.\n\
             To control an elevated app, either run that app without elevation or launch Local Studio elevated.\n",
        );
    } else {
        out.push_str(
            "UIPI note: Running elevated allows UI Automation and background capture across elevated and standard windows.\n",
        );
    }
    if !report.uia_available {
        out.push_str(
            "\nAction needed: UI Automation could not be initialized. Run inside an interactive Windows desktop session.\n",
        );
    }
    out.push_str(
        "\nRun `local-studio-computer grant --open` to open Windows Accessibility settings (ms-settings:easeofaccess).\n",
    );
    out
}

pub fn run_grant<B: Backend>(backend: &B, open_settings: bool) -> i32 {
    let report = backend.grants();
    print!("{}", format_grant_report(&report));
    if open_settings {
        match backend.open_accessibility_settings() {
            Ok(()) => println!("Opened Windows Accessibility settings (ms-settings:easeofaccess)."),
            Err(e) => {
                eprintln!("Could not open Windows Accessibility settings: {e}");
                return 1;
            }
        }
    }
    if report.missing.is_empty() {
        0
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::GrantRow;

    fn sv(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_all_supported_cli_subcommands() {
        assert_eq!(
            parse_args(&sv(&["mcp"])),
            Ok(Command::Mcp { connector: false })
        );
        assert_eq!(
            parse_args(&sv(&["mcp", "--connector"])),
            Ok(Command::Mcp { connector: true })
        );
        assert_eq!(
            parse_args(&sv(&["grants", "--json"])),
            Ok(Command::GrantsJson)
        );
        assert_eq!(
            parse_args(&sv(&["grant"])),
            Ok(Command::Grant {
                open_settings: false
            })
        );
        assert_eq!(
            parse_args(&sv(&["grant", "--open"])),
            Ok(Command::Grant {
                open_settings: true
            })
        );
        assert_eq!(parse_args(&sv(&["--version"])), Ok(Command::Version));
        assert_eq!(parse_args(&sv(&["--help"])), Ok(Command::Help));
        assert!(parse_args(&sv(&["mcp", "--bogus"])).is_err());
        assert!(parse_args(&sv(&["grants"])).is_err());
        assert!(parse_args(&sv(&[])).is_err());
    }

    #[test]
    fn grant_report_explains_uipi_for_standard_tokens() {
        let rep = GrantReport {
            missing: vec![],
            grants: vec![GrantRow {
                name: "UI Automation".into(),
                ok: true,
                text: "Windows UI Automation (IUIAutomation) is available".into(),
            }],
            uia_available: true,
            elevated: false,
            integrity_level: "Medium".into(),
        };
        let text = format_grant_report(&rep);
        assert!(text.contains("[OK] UI Automation"));
        assert!(text.contains("Standard user"));
        assert!(text.contains("UIPI note"));
        assert!(text.contains("ms-settings:easeofaccess"));
    }
}
