//! local-studio-computer for Windows: the hands protocol (docs/hands-protocol.md) over native
//! Windows UI Automation (cached single-pass COM walks), background Win32 messaging, and
//! PrintWindow background capture.

mod access;
// Both Rust helpers must agree on which queued calls a stop can revoke.
#[path = "../../linux/src/cancel.rs"]
mod cancel;
mod cli;
mod engine;
mod envelope;
mod guard;
mod mcp;
mod model;
mod rows;
mod shot;
#[cfg(any(not(windows), test))]
mod stub;
mod tools;
#[cfg(windows)]
mod win32;

use crate::cli::{parse_args, run_grant, Command, USAGE};
use crate::engine::Engine;

#[cfg(windows)]
fn make_backend() -> win32::Win32Backend {
    win32::Win32Backend::new()
}

#[cfg(not(windows))]
fn make_backend() -> stub::StubBackend {
    stub::StubBackend::new()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = match parse_args(&args) {
        Ok(c) => c,
        Err(()) => {
            eprint!("{USAGE}");
            std::process::exit(2);
        }
    };
    match cmd {
        Command::Mcp { connector } => {
            let engine = Engine::new(connector, make_backend());
            std::process::exit(mcp::serve(engine));
        }
        Command::GrantsJson => {
            let engine = Engine::new(false, make_backend());
            println!("{}", engine.grants());
        }
        Command::Grant { open_settings } => {
            let backend = make_backend();
            std::process::exit(run_grant(&backend, open_settings));
        }
        Command::Version => println!("local-studio-computer {}", mcp::VERSION),
        Command::Help => print!("{USAGE}"),
    }
}
