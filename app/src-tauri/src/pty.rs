//! PTY sessions for interactive agent runs. Output streams to the webview as
//! `pty:output` {id, data}; process end as `pty:exit` {id, code}.
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct PtyState {
    next: AtomicU32,
    sessions: Mutex<HashMap<String, Session>>,
}

impl PtyState {
    pub fn kill_all(&self) {
        if let Ok(mut s) = self.sessions.lock() {
            for (_, mut sess) in s.drain() { let _ = sess.child.kill(); }
        }
    }
}

#[derive(Serialize, Clone)]
struct OutputEvent<'a> { id: &'a str, data: String }

#[derive(Serialize, Clone)]
struct ExitEvent { id: String, code: Option<u32> }

/// GUI apps on macOS start with a bare PATH; add the usual places agent CLIs live.
pub fn search_path() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut dirs: Vec<String> = std::env::var("PATH").unwrap_or_default().split(':').filter(|s| !s.is_empty()).map(String::from).collect();
    for extra in [
        format!("{home}/.local/bin"), format!("{home}/.bun/bin"), format!("{home}/.cargo/bin"),
        format!("{home}/.opencode/bin"), format!("{home}/.npm-global/bin"),
        "/opt/homebrew/bin".into(), "/usr/local/bin".into(), "/usr/bin".into(), "/bin".into(),
    ] {
        if !dirs.contains(&extra) { dirs.push(extra); }
    }
    dirs.join(":")
}

pub fn resolve_bin(cmd: &str) -> Option<String> {
    if cmd.contains('/') { return Path::new(cmd).exists().then(|| cmd.to_string()); }
    search_path().split(':').map(|d| PathBuf::from(d).join(cmd)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned())
}

/// Decodes as much valid UTF-8 as possible, keeping a split multibyte tail for the next read.
fn take_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => { out.push_str(s); pending.clear(); return out; }
            Err(e) => {
                let ok = e.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[..ok]).unwrap_or_default());
                match e.error_len() {
                    Some(bad) => { out.push('\u{FFFD}'); pending.drain(..ok + bad); }
                    None => { pending.drain(..ok); return out; }
                }
            }
        }
    }
}

/// Expands a leading `~` (the UI shows home-relative paths).
pub fn expand_home(p: &str) -> String {
    match (p.strip_prefix('~'), std::env::var("HOME")) {
        (Some(rest), Ok(h)) if rest.is_empty() || rest.starts_with('/') => format!("{h}{rest}"),
        _ => p.to_string(),
    }
}

fn valid_run_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_alphanumeric())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyState>,
    cmd: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    cols: Option<u16>,
    rows: Option<u16>,
    run_id: Option<String>,
) -> Result<String, String> {
    let size = PtySize { rows: rows.unwrap_or(30), cols: cols.unwrap_or(100), pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system().openpty(size).map_err(|e| e.to_string())?;

    let program = resolve_bin(&cmd).ok_or_else(|| format!("{cmd}: command not found"))?;
    let mut b = CommandBuilder::new(&program);
    b.args(&args);
    let dir = cwd.filter(|d| !d.is_empty()).map(|d| expand_home(&d)).or_else(|| std::env::var("HOME").ok());
    if let Some(d) = dir { b.cwd(d); }
    b.env("PATH", search_path());
    b.env("TERM", "xterm-256color");
    b.env("COLORTERM", "truecolor");
    for (k, v) in env.unwrap_or_default() { b.env(k, v); }

    let child = pair.slave.spawn_command(b).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let pid = child.process_id();
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let id = format!("t{}", state.next.fetch_add(1, Ordering::Relaxed) + 1);
    state.sessions.lock().map_err(|e| e.to_string())?.insert(id.clone(), Session { master: pair.master, writer, child });

    let (app2, id2) = (app.clone(), id.clone());
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        let mut pending = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let data = take_utf8(&mut pending);
                    if !data.is_empty() { let _ = app2.emit("pty:output", OutputEvent { id: &id2, data }); }
                }
            }
        }
        let state = app2.state::<PtyState>();
        let sess = state.sessions.lock().ok().and_then(|mut s| s.remove(&id2));
        let code = sess.and_then(|mut s| s.child.wait().ok()).map(|st| st.exit_code());
        let _ = app2.emit("pty:exit", ExitEvent { id: id2, code });
    });

    if let Some(run) = run_id.filter(|r| valid_run_id(r)) {
        let body = serde_json::json!({ "terminalId": id, "pid": pid });
        std::thread::spawn(move || {
            if let Err(e) = crate::daemon::request("POST", &format!("/v1/runs/{run}/attach"), Some(&body)) {
                eprintln!("hifz: attach run {run}: {e}");
            }
        });
    }
    Ok(id)
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, id: String, data: String) -> Result<(), String> {
    let mut s = state.sessions.lock().map_err(|e| e.to_string())?;
    let sess = s.get_mut(&id).ok_or("no such terminal")?;
    sess.writer.write_all(data.as_bytes()).and_then(|_| sess.writer.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let s = state.sessions.lock().map_err(|e| e.to_string())?;
    let sess = s.get(&id).ok_or("no such terminal")?;
    sess.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, PtyState>, id: String) -> Result<(), String> {
    let mut s = state.sessions.lock().map_err(|e| e.to_string())?;
    if let Some(sess) = s.get_mut(&id) { sess.child.kill().map_err(|e| e.to_string())?; }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_split_across_reads() {
        let bytes = "a→b".as_bytes(); // → is 3 bytes
        let mut p = bytes[..2].to_vec();
        assert_eq!(take_utf8(&mut p), "a");
        p.extend_from_slice(&bytes[2..]);
        assert_eq!(take_utf8(&mut p), "→b");
        assert!(p.is_empty());
        let mut bad = vec![b'x', 0xff, b'y'];
        assert_eq!(take_utf8(&mut bad), "x\u{FFFD}y");
    }

    #[test]
    fn run_ids_and_home() {
        assert!(valid_run_id("r1a2"));
        assert!(!valid_run_id("../x"));
        let h = std::env::var("HOME").unwrap();
        assert_eq!(expand_home("~/w"), format!("{h}/w"));
        assert_eq!(expand_home("~x"), "~x");
    }
}
