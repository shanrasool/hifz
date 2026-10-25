//! Daemon discovery + HTTP proxy. The daemon sends no CORS headers, so the webview
//! cannot call it with fetch(); all HTTP goes through these commands instead.
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::time::Duration;
use tauri::ipc::Channel;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DaemonInfo {
    pub port: u16,
    pub token: String,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Serialize)]
pub struct HttpReply {
    pub status: u16,
    pub body: String,
}

fn hifz_home() -> Option<PathBuf> {
    match std::env::var("HIFZ_HOME") {
        Ok(h) if !h.is_empty() => Some(PathBuf::from(h)),
        _ => std::env::var("HOME").ok().map(|h| PathBuf::from(h).join(".hifz")),
    }
}

/// Reads `$HIFZ_HOME/daemon.json`. Read-only: never creates the home dir.
pub fn read_info() -> Option<DaemonInfo> {
    let raw = std::fs::read_to_string(hifz_home()?.join("daemon.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

fn check_path(path: &str) -> Result<(), String> {
    let ok = path.starts_with("/v1/")
        && !path.contains("..")
        && path.chars().all(|c| c.is_ascii_graphic());
    if ok { Ok(()) } else { Err(format!("refused path {path}")) }
}

fn agent(read_timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(2))
        .timeout_read(read_timeout)
        .redirects(0)
        .build()
}

pub fn request(method: &str, path: &str, body: Option<&serde_json::Value>) -> Result<HttpReply, String> {
    check_path(path)?;
    let info = read_info().ok_or("daemon not running")?;
    let url = format!("http://127.0.0.1:{}{}", info.port, path);
    let req = agent(Duration::from_secs(30))
        .request(method, &url)
        .set("x-hifz-token", &info.token);
    let res = match body {
        Some(b) => req.send_json(b.clone()),
        None => req.call(),
    };
    match res {
        Ok(r) => {
            let status = r.status();
            Ok(HttpReply { status, body: r.into_string().map_err(|e| e.to_string())? })
        }
        Err(ureq::Error::Status(status, r)) => Ok(HttpReply { status, body: r.into_string().unwrap_or_default() }),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn daemon_info() -> Option<DaemonInfo> {
    read_info()
}

#[tauri::command]
pub async fn daemon_http(method: String, path: String, body: Option<serde_json::Value>) -> Result<HttpReply, String> {
    let m = method.to_ascii_uppercase();
    if !matches!(m.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
        return Err(format!("refused method {m}"));
    }
    tauri::async_runtime::spawn_blocking(move || request(&m, &path, body.as_ref()))
        .await
        .map_err(|e| e.to_string())?
}

/// POST /v1/ask and forward each SSE `data:` payload (one AskEvent JSON) over the channel.
#[tauri::command]
pub async fn daemon_ask(body: serde_json::Value, on_event: Channel<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let info = read_info().ok_or("daemon not running")?;
        let url = format!("http://127.0.0.1:{}/v1/ask", info.port);
        let res = agent(Duration::from_secs(180))
            .post(&url)
            .set("x-hifz-token", &info.token)
            .set("accept", "text/event-stream")
            .send_json(body);
        let res = match res {
            Ok(r) => r,
            Err(ureq::Error::Status(s, r)) => {
                return Err(format!("ask failed ({s}): {}", r.into_string().unwrap_or_default()))
            }
            Err(e) => return Err(e.to_string()),
        };
        let mut data = String::new();
        for line in BufReader::new(res.into_reader()).lines() {
            let line = line.map_err(|e| e.to_string())?;
            if let Some(d) = line.strip_prefix("data:") {
                if !data.is_empty() { data.push('\n'); }
                data.push_str(d.trim_start());
            } else if line.is_empty() && !data.is_empty() {
                if on_event.send(std::mem::take(&mut data)).is_err() { break; }
            }
        }
        if !data.is_empty() { let _ = on_event.send(data); }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_v1_paths() {
        assert!(super::check_path("/v1/search?q=a+b").is_ok());
        assert!(super::check_path("/v1/../etc").is_err());
        assert!(super::check_path("http://evil/v1/").is_err());
        assert!(super::check_path("/v1/x y").is_err());
    }
}
