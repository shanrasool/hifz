fn main() {
    // Declaring app commands makes them deny-by-default: each must be allowed in capabilities/.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "daemon_info",
            "daemon_http",
            "daemon_ask",
            "pty_spawn",
            "pty_write",
            "pty_resize",
            "pty_kill",
            "popout_ghostty",
        ]),
    ))
    .expect("failed to run tauri-build");
}
