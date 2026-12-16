#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;
use tauri::{Manager, menu::{Menu, MenuItem}, tray::TrayIconBuilder};
use tauri_plugin_autostart::ManagerExt;

fn database(app: &tauri::AppHandle) -> Result<Connection, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let db = Connection::open(dir.join("rcc.sqlite3")).map_err(|e| e.to_string())?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS local_accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100), platform TEXT NOT NULL CHECK(platform IN ('code','website','desktop')), profile TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);").map_err(|e| e.to_string())?;
    Ok(db)
}
#[derive(Serialize)]
struct Diagnostics { version: String, startup_enabled: bool, background_enabled: bool, storage: String, integration: String, remote_relay: String, local_hook_events: usize, latest_hook_event: String }
fn hook_events(app: &tauri::AppHandle) -> Result<Vec<Value>, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let contents = match std::fs::read_to_string(home.join(".rcc").join("claude-code-events.jsonl")) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string())
    };
    let mut events: Vec<Value> = contents.lines().rev().filter_map(|line| {
        let value: Value = serde_json::from_str(line).ok()?;
        let mut safe = serde_json::Map::new();
        for key in ["eventId", "accountId", "sessionId", "event", "receivedAt", "projectName", "notificationType", "state", "action", "startSource"] {
            if let Some(field) = value.get(key) { safe.insert(key.to_string(), field.clone()); }
        }
        if !safe.contains_key("accountId") || !safe.contains_key("sessionId") || !safe.contains_key("event") { return None; }
        Some(Value::Object(safe))
    }).take(100).collect();
    events.reverse();
    Ok(events)
}
#[tauri::command]
fn recent_hook_events(app: tauri::AppHandle) -> Result<Vec<Value>, String> { hook_events(&app) }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalAccount { id: String, name: String, platform: String, profile: String }
#[tauri::command]
fn list_accounts(app: tauri::AppHandle) -> Result<Vec<LocalAccount>, String> {
    let db = database(&app)?;
    let mut statement = db.prepare("SELECT id,name,platform,profile FROM local_accounts ORDER BY created_at").map_err(|e| e.to_string())?;
    let rows = statement.query_map([], |row| Ok(LocalAccount { id: row.get(0)?, name: row.get(1)?, platform: row.get(2)?, profile: row.get(3)? })).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}
#[tauri::command]
fn create_account(app: tauri::AppHandle, name: String, platform: String, profile: Option<String>) -> Result<String, String> {
    let name = name.trim(); let profile = profile.unwrap_or_default(); let profile = profile.trim();
    if name.is_empty() || name.chars().count() > 100 || name.chars().any(char::is_control) { return Err("Account name must be 1–100 printable characters".into()); }
    if !["code", "website", "desktop"].contains(&platform.as_str()) { return Err("Unsupported platform".into()); }
    if profile.chars().count() > 150 || profile.chars().any(char::is_control) { return Err("Profile label must be at most 150 printable characters".into()); }
    let id = Uuid::new_v4().to_string();
    database(&app)?.execute("INSERT INTO local_accounts(id,name,platform,profile) VALUES (?1,?2,?3,?4)", params![id,name,platform,profile]).map_err(|e| e.to_string())?;
    Ok(id)
}
#[tauri::command]
fn delete_account(app: tauri::AppHandle, id: String) -> Result<bool, String> {
    if Uuid::parse_str(&id).is_err() { return Err("Invalid account ID".into()); }
    let count = database(&app)?.execute("DELETE FROM local_accounts WHERE id=?1", params![id]).map_err(|e| e.to_string())?;
    Ok(count == 1)
}
#[tauri::command]
fn diagnostics(app: tauri::AppHandle) -> Result<Diagnostics, String> {
    let db = database(&app)?;
    let value: String = db.query_row("SELECT value FROM settings WHERE key='background'", [], |r| r.get(0)).unwrap_or_else(|_| "true".into());
    let events = hook_events(&app)?;
    let latest = events.last().and_then(|event| event.get("receivedAt")).and_then(Value::as_str).unwrap_or("Never").to_string();
    let integration = if events.is_empty() { "Claude Adapter: Disconnected — no local hook events have been observed".to_string() } else { "Claude Adapter: Monitoring only — local hook events observed; live session control is not available".to_string() };
    Ok(Diagnostics { version: app.package_info().version.to_string(), startup_enabled: app.autolaunch().is_enabled().map_err(|e| e.to_string())?, background_enabled: value == "true", storage: "SQLite available".into(), integration, remote_relay: "Remote Relay: Disconnected — no relay client is configured".into(), local_hook_events: events.len(), latest_hook_event: latest })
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
#[tauri::command]
fn emergency_stop(app: tauri::AppHandle) -> Result<(), String> {
    database(&app)?.execute("INSERT INTO settings(key,value) VALUES('background','false') ON CONFLICT(key) DO UPDATE SET value='false'", []).map_err(|e| e.to_string())?;
    app.autolaunch().disable().map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![diagnostics, recent_hook_events, list_accounts, create_account, delete_account, set_background, set_startup, emergency_stop])
        .setup(|app| {
            let show = MenuItem::with_id(app, "show", "Open RCC", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Exit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            let mut tray = TrayIconBuilder::new().menu(&menu)
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click { button: tauri::tray::MouseButton::Left, .. } = event {
                        if let Some(window) = tray.app_handle().get_webview_window("main") { let _ = window.show(); let _ = window.set_focus(); }
                    }
                })
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => { if let Some(window) = app.get_webview_window("main") { let _ = window.show(); let _ = window.set_focus(); } },
                    "quit" => app.exit(0),
                    _ => ()
                });
            if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
            tray.build(app)?;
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
