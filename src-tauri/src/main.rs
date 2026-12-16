#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Rohan Claude Control Center — Tauri desktop shell.
//
// The shell is intentionally thin and embeds the previous local desktop
// functionality (tray, autostart, background setting, local account labels,
// emergency stop) while delegating all Claude/relay logic to the Node "local
// agent" child process:
//  - the shell starts the bundled Node agent (`rcc-agent.exe` on Windows, or
//    `node main.js` from the repository checkout in development) and keeps it
//    running in the background;
//  - the desktop UI is served as the webview's embedded frontend and calls the
//    loopback agent API through the `local_request` command, which injects the
//    local API token (stored in the shell's SQLite settings DB);
//  - the Node agent owns the loopback bridge API (127.0.0.1:47631), the relay
//    WebSocket, Claude Agent SDK sessions and Claude Code hooks.
//
// The Rust side never handles Claude credentials or device tokens.
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, menu::{Menu, MenuItem}, tray::TrayIconBuilder};
use tauri_plugin_autostart::ManagerExt;
use uuid::Uuid;

const LOCAL_API_PORT: u16 = 47631;
const LOCAL_TOKEN_LEN: usize = 48;

struct AgentProcess(Mutex<Option<Child>>);

fn database(app: &tauri::AppHandle) -> Result<Connection, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let db = Connection::open(dir.join("rcc.sqlite3")).map_err(|e| e.to_string())?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS local_accounts (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
           platform TEXT NOT NULL CHECK(platform IN ('code','website','desktop')),
           profile TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
         );"
    ).map_err(|e| e.to_string())?;
    Ok(db)
}

fn get_setting(app: &tauri::AppHandle, key: &str, default: &str) -> String {
    database(app).ok()
        .and_then(|db| db.query_row("SELECT value FROM settings WHERE key=?1", params![key], |r| r.get::<_, String>(0)).ok())
        .unwrap_or_else(|| default.to_string())
}

fn set_setting(app: &tauri::AppHandle, key: &str, value: &str) -> Result<(), String> {
    database(app)?.execute(
        "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value]
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn random_token(len: usize) -> String {
    let mut out = String::with_capacity(len);
    while out.len() < len {
        for c in Uuid::new_v4().simple().to_string().chars() {
            if out.len() >= len { break; }
            out.push(c);
        }
    }
    out
}

/// Finds the Node agent entry point: a bundled `rcc-agent.exe` or a `main.js`
/// (with sibling `node_modules`) shipped as a resource or next to the binary.
fn agent_launch(app: &tauri::AppHandle) -> Option<(String, Vec<String>, PathBuf)> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let mut candidates: Vec<PathBuf> = vec![exe_dir.clone()];
    if let Ok(resources) = app.path().resource_dir() {
        for rel in ["", "agent", "_up_/local-agent", "local-agent", "_up_"] {
            candidates.push(if rel.is_empty() { resources.clone() } else { resources.join(rel) });
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("local-agent"));
        candidates.push(cwd.join("..").join("local-agent"));
        candidates.push(cwd.join("..").join("..").join("local-agent"));
    }
    for dir in &candidates {
        if cfg!(windows) {
            let exe = dir.join("rcc-agent.exe");
            if exe.is_file() { return Some((exe.to_string_lossy().into_owned(), vec![], dir.clone())); }
        }
        let main = dir.join("main.js");
        if main.is_file() { return Some((node_binary(dir), vec![main.to_string_lossy().into_owned()], dir.clone())); }
        let nested = dir.join("agent").join("main.js");
        if nested.is_file() { return Some((node_binary(dir), vec![nested.to_string_lossy().into_owned()], dir.clone())); }
    }
    None
}

fn node_binary(dir: &PathBuf) -> String {
    let local = if cfg!(windows) { dir.join("node.exe") } else { dir.join("node") };
    if local.is_file() { local.to_string_lossy().into_owned() } else { "node".to_string() }
}

fn start_agent(app: &tauri::AppHandle, state: &AgentProcess) -> Result<bool, String> {
    if state.0.lock().map_err(|_| "agent mutex poisoned".to_string())?.is_some() {
        return Ok(true);
    }
    let Some((program, args, dir)) = agent_launch(app) else { return Err("rcc-agent binary not found next to the app".into()); };
    let token = {
        let existing = get_setting(app, "local_token", "");
        if existing.len() >= LOCAL_TOKEN_LEN { existing } else {
            let value = random_token(LOCAL_TOKEN_LEN);
            set_setting(app, "local_token", &value)?;
            value
        }
    };
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    let log = std::fs::OpenOptions::new().create(true).append(true).open(data_dir.join("agent.log")).map_err(|e| e.to_string())?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;
    let mut command = Command::new(&program);
    command
        .args(&args)
        .current_dir(&dir)
        .env("RCC_BRIDGE_PORT", LOCAL_API_PORT.to_string())
        .env("RCC_LOCAL_TOKEN", &token)
        .env("RCC_STATE_DIR", data_dir.join("agent-state"))
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let child = command.spawn().map_err(|e| format!("Could not start rcc-agent: {e}"))?;
    *state.0.lock().map_err(|_| "agent mutex poisoned".to_string())? = Some(child);
    Ok(true)
}

fn stop_agent(state: &AgentProcess) {
    if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() { let _ = child.kill(); let _ = child.wait(); }
    }
}

fn local_token(app: &tauri::AppHandle) -> String { get_setting(app, "local_token", "") }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeResponse { status: u16, body: Value }

/// Minimal HTTP/1.1 client for the loopback agent API (no TLS, no redirects).
/// Keeps the shell dependency-free and works identically on Windows/Linux/macOS.
fn http_loopback(port: u16, method: &str, path: &str, token: &str, body: &str) -> Result<(u16, String), String> {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("Local agent is not reachable on 127.0.0.1:{port} ({e})"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(25)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nx-rcc-local-token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.as_bytes().len()
    );
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, payload) = text.split_once("\r\n\r\n").ok_or_else(|| "Malformed local API response".to_string())?;
    let status: u16 = head.lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse().ok()).unwrap_or(502);
    let payload = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") { dechunk(payload) } else { payload.to_string() };
    Ok((status, payload))
}

fn dechunk(body: &str) -> String {
    let mut out = String::new();
    let mut rest = body;
    loop {
        let Some((size_line, after)) = rest.split_once("\r\n") else { break; };
        let size = usize::from_str_radix(size_line.trim().split(';').next().unwrap_or("0"), 16).unwrap_or(0);
        if size == 0 { break; }
        if after.len() < size { out.push_str(after); break; }
        out.push_str(&after[..size]);
        rest = after[size..].strip_prefix("\r\n").unwrap_or(&after[size..]);
    }
    out
}

/// Proxies a request to the Node agent's loopback API, injecting the local
/// token so the webview never sees it. `body` is a JSON string (None for GET).
#[tauri::command]
async fn local_request(app: tauri::AppHandle, method: String, path: String, body: Option<String>) -> Result<BridgeResponse, String> {
    if !["GET", "POST", "PUT", "DELETE"].contains(&method.as_str()) { return Err("Method not allowed".into()); }
    if !path.starts_with("/api/") && !path.starts_with("/local/") { return Err("Path not allowed".into()); }
    if path.contains("..") || path.contains('\n') || path.contains('\r') { return Err("Path not allowed".into()); }
    let token = local_token(&app);
    let request_body = body.unwrap_or_default();
    let (status, payload) = tauri::async_runtime::spawn_blocking(move || http_loopback(LOCAL_API_PORT, &method, &path, &token, &request_body))
        .await
        .map_err(|e| e.to_string())??;
    let parsed: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
    Ok(BridgeResponse { status, body: parsed })
}

#[tauri::command]
fn agent_status(state: tauri::State<'_, AgentProcess>) -> Result<bool, String> {
    let mut guard = state.0.lock().map_err(|_| "agent mutex poisoned".to_string())?;
    match guard.as_mut() {
        Some(child) => match child.try_wait() {
            Ok(Some(_)) => { *guard = None; Ok(false) }
            Ok(None) => Ok(true),
            Err(_) => Ok(false),
        },
        None => Ok(false),
    }
}

#[tauri::command]
fn start_agent_cmd(app: tauri::AppHandle, state: tauri::State<'_, AgentProcess>) -> Result<bool, String> { start_agent(&app, &state) }

#[tauri::command]
fn stop_agent_cmd(state: tauri::State<'_, AgentProcess>) -> Result<(), String> { stop_agent(&state); Ok(()) }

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
    database(&app)?.execute("INSERT INTO local_accounts(id,name,platform,profile) VALUES (?1,?2,?3,?4)", params![id, name, platform, profile]).map_err(|e| e.to_string())?;
    Ok(id)
}

#[tauri::command]
fn delete_account(app: tauri::AppHandle, id: String) -> Result<bool, String> {
    if Uuid::parse_str(&id).is_err() { return Err("Invalid account ID".into()); }
    let count = database(&app)?.execute("DELETE FROM local_accounts WHERE id=?1", params![id]).map_err(|e| e.to_string())?;
    Ok(count == 1)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Diagnostics { version: String, startup_enabled: bool, background_enabled: bool, agent_running: bool, local_api: String, storage: String, integration: String, remote_relay: String, local_hook_events: usize, latest_hook_event: String }

#[tauri::command]
fn diagnostics(app: tauri::AppHandle, state: tauri::State<'_, AgentProcess>) -> Result<Diagnostics, String> {
    let db = database(&app)?;
    let background = db.query_row("SELECT value FROM settings WHERE key='background'", [], |r| r.get::<_, String>(0)).unwrap_or_else(|_| "true".into()) == "true";
    let events = hook_events(&app)?;
    let latest = events.last().and_then(|event| event.get("receivedAt")).and_then(Value::as_str).unwrap_or("Never").to_string();
    let agent_running = agent_status(state)?;
    let integration = if events.is_empty() { "Claude Code hooks: no local hook events recorded yet".to_string() } else { format!("Claude Code hooks: {} event(s) observed; interactive bridge routes through the local agent", events.len()) };
    Ok(Diagnostics {
        version: app.package_info().version.to_string(),
        startup_enabled: app.autolaunch().is_enabled().map_err(|e| e.to_string())?,
        background_enabled: background,
        agent_running,
        local_api: format!("{} (127.0.0.1:{LOCAL_API_PORT})", if agent_running { "running" } else { "stopped" }),
        storage: "SQLite available".into(),
        integration,
        remote_relay: if agent_running { "Local agent running — connection state shown in the desktop UI".into() } else { "Local agent not running".into() },
        local_hook_events: events.len(),
        latest_hook_event: latest,
    })
}

#[tauri::command]
fn set_background(app: tauri::AppHandle, enabled: bool) -> Result<(), String> { set_setting(&app, "background", if enabled { "true" } else { "false" }) }

#[tauri::command]
fn set_startup(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    if enabled { manager.enable().map_err(|e| e.to_string())?; } else { manager.disable().map_err(|e| e.to_string())?; }
    Ok(())
}

/// Emergency stop: ask the local agent to close Claude sessions and exit
/// (best-effort HTTP call), then stop the child process and disable
/// background mode. Does not touch Claude Code CLI sessions in terminals.
#[tauri::command]
async fn emergency_stop(app: tauri::AppHandle, state: tauri::State<'_, AgentProcess>) -> Result<(), String> {
    let _ = set_setting(&app, "background", "false");
    let _ = app.autolaunch().disable();
    let token = local_token(&app);
    let _ = tauri::async_runtime::spawn_blocking(move || http_loopback(LOCAL_API_PORT, "POST", "/api/emergency-stop", &token, "{}")).await;
    stop_agent(&state);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AgentProcess(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            local_request, agent_status, start_agent_cmd, stop_agent_cmd,
            diagnostics, recent_hook_events, list_accounts, create_account, delete_account,
            set_background, set_startup, emergency_stop
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let _ = start_agent(&handle, &app.state::<AgentProcess>());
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
                    "show" => { if let Some(window) = app.get_webview_window("main") { let _ = window.show(); let _ = window.set_focus(); } }
                    "quit" => { stop_agent(&app.state::<AgentProcess>()); app.exit(0); }
                    _ => ()
                });
            if let Some(icon) = app.default_window_icon() { tray = tray.icon(icon.clone()); }
            tray.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let background = get_setting(window.app_handle(), "background", "true") == "true";
                if background { api.prevent_close(); let _ = window.hide(); }
                else { stop_agent(&window.app_handle().state::<AgentProcess>()); }
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run RCC");
}
