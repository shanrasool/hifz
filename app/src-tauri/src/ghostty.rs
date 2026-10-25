//! Pop a command out into Ghostty. On macOS the `ghostty` CLI cannot open windows
//! ("launching the terminal emulator from the CLI is not supported"), so we go through
//! `open -na Ghostty.app --args --working-directory=<cwd> -e <cmd> <args…>`.
use std::path::PathBuf;
use std::process::Command;

fn ghostty_app() -> Option<PathBuf> {
    let mut c = vec![PathBuf::from("/Applications/Ghostty.app")];
    if let Ok(h) = std::env::var("HOME") { c.push(PathBuf::from(h).join("Applications/Ghostty.app")); }
    c.into_iter().find(|p| p.exists())
}

#[tauri::command]
pub fn popout_ghostty(cmd: String, args: Vec<String>, cwd: Option<String>) -> Result<(), String> {
    if cmd.is_empty() { return Err("empty command".into()); }
    let program = crate::pty::resolve_bin(&cmd).unwrap_or(cmd);
    let mut ghostty_args: Vec<String> = Vec::new();
    if let Some(dir) = cwd.filter(|d| !d.is_empty()) { ghostty_args.push(format!("--working-directory={}", crate::pty::expand_home(&dir))); }
    ghostty_args.push("-e".into());
    ghostty_args.push(program);
    ghostty_args.extend(args);

    let mut c = if cfg!(target_os = "macos") {
        let app = ghostty_app().ok_or("Ghostty.app not found in /Applications or ~/Applications")?;
        let mut c = Command::new("/usr/bin/open");
        c.arg("-na").arg(app).arg("--args");
        c
    } else {
        Command::new(crate::pty::resolve_bin("ghostty").ok_or("ghostty not found on PATH")?)
    };
    c.args(&ghostty_args).spawn().map_err(|e| format!("ghostty: {e}"))?;
    Ok(())
}
