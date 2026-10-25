mod daemon;
mod ghostty;
mod pty;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, RunEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn toggle_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            let _ = w.hide();
        } else {
            show_main(app);
        }
    }
}

/// App menu without the default ⌘W "Close Window" so the webview can use ⌘W / ⌘T for terminal tabs.
/// The Edit submenu is required on macOS for ⌘C / ⌘V to reach the webview.
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let hifz = Submenu::with_items(app, "hifz", true, &[
        &PredefinedMenuItem::about(app, None, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::hide(app, None)?,
        &PredefinedMenuItem::hide_others(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::quit(app, None)?,
    ])?;
    let edit = Submenu::with_items(app, "Edit", true, &[
        &PredefinedMenuItem::undo(app, None)?,
        &PredefinedMenuItem::redo(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::cut(app, None)?,
        &PredefinedMenuItem::copy(app, None)?,
        &PredefinedMenuItem::paste(app, None)?,
        &PredefinedMenuItem::select_all(app, None)?,
    ])?;
    let window = Submenu::with_items(app, "Window", true, &[
        &PredefinedMenuItem::minimize(app, None)?,
        &PredefinedMenuItem::fullscreen(app, None)?,
    ])?;
    Menu::with_items(app, &[&hifz, &edit, &window])
}

pub fn run() {
    let summon = Shortcut::new(Some(Modifiers::ALT), Code::Space);
    let app = tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, sc, ev| {
                    if ev.state() == ShortcutState::Pressed && sc == &summon { toggle_main(app); }
                })
                .build(),
        )
        .menu(app_menu)
        .manage(pty::PtyState::default())
        .setup(move |app| {
            if let Err(e) = app.global_shortcut().register(summon) {
                eprintln!("hifz: could not register ⌥Space: {e}");
            }
            let show = MenuItem::with_id(app, "show", "Show hifz", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit hifz", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            let mut tray = TrayIconBuilder::with_id("hifz")
                .tooltip("hifz")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
            tray.build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon::daemon_info,
            daemon::daemon_http,
            daemon::daemon_ask,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            ghostty::popout_ghostty,
        ])
        .build(tauri::generate_context!())
        .expect("error while building hifz");

    app.run(|app, ev| {
        if let RunEvent::Exit = ev { app.state::<pty::PtyState>().kill_all(); }
    });
}
