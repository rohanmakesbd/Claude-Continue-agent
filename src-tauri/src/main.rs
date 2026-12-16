#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use rusqlite::{params, Connection};
use serde::Serialize;
use tauri::{Manager, menu::{Menu, MenuItem}, tray::TrayIconBuilder};
use tauri_plugin_autostart::ManagerExt;

fn database(app: &tauri::AppHandle) -> Result<Connection, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let db = Connection::open(dir.join("rcc.sqlite3")).map_err(|e| e.to_string())?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);").map_err(|e| e.to_string())?;
    Ok(db)
}
#[derive(Serialize)]
struct Diagnostics { version: String, startup_enabled: bool, background_enabled: bool, storage: String, integration: String }
#[tauri::command]
fn diagnostics(app: tauri::AppHandle) -> Result<Diagnostics, String> {
    let db = database(&app)?;
    let value: String = db.query_row("SELECT value FROM settings WHERE key='background'", [], |r| r.get(0)).unwrap_or_else(|_| "true".into());
    Ok(Diagnostics { version: app.package_info().version.to_string(), startup_enabled: app.autolaunch().is_enabled().map_err(|e| e.to_string())?, background_enabled: value == "true", storage: "SQLite available".into(), integration: "Not connected: no Claude adapter or relay is running".into() })
}
#[tauri::command]
fn set_background(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    database(&app)?.execute("INSERT INTO settings(key,value) VALUES('background',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![enabled.to_string()]).map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command]
fn set_startup(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    if enabled { manager.enable().map_err(|e| e.to_string())?; } else { manager.disable().map_err(|e| e.to_string())?; }
    Ok(())
}
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![diagnostics, set_background, set_startup])
        .setup(|app| {
            let show = MenuItem::with_id(app, "show", "Open RCC", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Exit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            let mut tray = TrayIconBuilder::new().menu(&menu).on_menu_event(|app, event| match event.id().as_ref() {
                "show" => { if let Some(window) = app.get_webview_window("main") { let _ = window.show(); let _ = window.set_focus(); } },
                "quit" => app.exit(0),
                _ => ()
            });
            if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
            tray.build(app)?;

            // Signed auto-update check (Master Plan §12). Signature verification
            // is always enforced by the plugin; if no updater config/keys are
            // present the check simply reports "unavailable" — it is never
            // disabled or bypassed.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let result: Result<(), Box<dyn std::error::Error>> = async {
                    let builder = handle.updater_builder()?;
                    let updater = builder.build()?;
                    if let Some(update) = updater.check().await? {
                        println!("[rcc] update available: {} — downloading", update.version);
                        update.download_and_install().await?;
                        println!("[rcc] update installed — restarting");
                        handle.restart();
                    } else {
                        println!("[rcc] updater: already up to date");
                    }
                    Ok(())
                }.await;
                if let Err(e) = result {
                    println!("[rcc] updater check unavailable: {e}");
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let background = database(window.app_handle()).ok().and_then(|db| db.query_row("SELECT value FROM settings WHERE key='background'", [], |r| r.get::<_, String>(0)).ok()).map(|v| v == "true").unwrap_or(true);
                if background { api.prevent_close(); let _ = window.hide(); }
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run RCC");
}
