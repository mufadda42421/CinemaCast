#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! CinemaCast desktop shell.
//!
//! Owns the local Python backend process: starts it, waits for health, exposes its
//! URL and admin token to the frontend, restarts it on request and shuts it down
//! gracefully when the window closes.

use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Manager, State};

const DEFAULT_PORT: u16 = 8730;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Serialize)]
struct BackendInfo {
    base_url: String,
    admin_token: String,
    data_dir: String,
    port: u16,
    startup_error: Option<String>,
}

#[derive(Default)]
struct BackendState {
    child: Mutex<Option<Child>>,
    info: Mutex<Option<BackendInfo>>,
}

fn data_dir() -> PathBuf {
    if let Ok(value) = std::env::var("CINEMACAST_DATA_DIR") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(base) = std::env::var("LOCALAPPDATA") {
            if !base.trim().is_empty() {
                return PathBuf::from(base).join("CinemaCast");
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return PathBuf::from(profile)
                .join("AppData")
                .join("Local")
                .join("CinemaCast");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        #[cfg(target_os = "macos")]
        return PathBuf::from(&home)
            .join("Library")
            .join("Application Support")
            .join("CinemaCast");
        #[cfg(not(target_os = "macos"))]
        return PathBuf::from(&home).join(".local").join("share").join("CinemaCast");
    }
    std::env::temp_dir().join("CinemaCast")
}

fn read_trimmed(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().map(|text| text.trim().to_string()).filter(|text| !text.is_empty())
}

fn current_port() -> u16 {
    let runtime = data_dir().join("runtime.json");
    if let Ok(raw) = fs::read_to_string(runtime) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(port) = value.get("port").and_then(|item| item.as_u64()) {
                if (1..=65535).contains(&port) {
                    return port as u16;
                }
            }
        }
    }
    DEFAULT_PORT
}

/// Minimal HTTP/1.1 request to the local backend. No external HTTP crate is needed.
fn http_request(port: u16, method: &str, path: &str, token: Option<&str>) -> Option<(u16, String)> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(450)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1200)));
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    if let Some(value) = token {
        request.push_str(&format!("X-Admin-Token: {value}\r\n"));
    }
    if method == "POST" {
        request.push_str("Content-Length: 0\r\n");
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).ok()?;
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => {
                buffer.extend_from_slice(&chunk[..count]);
                if buffer.len() > 65536 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&buffer).to_string();
    let status = text.lines().next()?.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    Some((status, text))
}

fn startup_error_from_file() -> Option<String> {
    let path = data_dir().join("startup_error.json");
    let raw = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value.get("message").and_then(|item| item.as_str()).map(|text| text.to_string())
}

fn first_existing(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|candidate| candidate.is_file()).cloned()
}

fn find_bundled_tool(app: &tauri::AppHandle, name: &str) -> Option<PathBuf> {
    let file = format!("{name}.exe");
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let mut candidates = vec![
        exe_dir.join(&file),
        exe_dir.join("resources").join(&file),
        exe_dir.join("binaries").join(&file),
    ];
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join(&file));
        candidates.push(resource_dir.join("resources").join(&file));
    }
    first_existing(&candidates)
}

fn log_line(path: &Path, message: &str) {
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_secs()).unwrap_or(0);
        let _ = writeln!(file, "[{stamp}] [shell] {message}");
    }
}

fn kill_child(state: &BackendState) {
    let mut guard = state.child.lock().unwrap();
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn launch_backend(app: &tauri::AppHandle, state: &BackendState) -> Result<BackendInfo, String> {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let log_path = dir.join("backend.log");
    log_line(&log_path, "Starting CinemaCast backend");
    let port = current_port();
    let base_url = format!("http://127.0.0.1:{port}");

    let mut command: Command;
    #[cfg(debug_assertions)]
    {
        let project_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(|path| path.parent())
            .map(|path| path.to_path_buf())
            .ok_or_else(|| "Cannot locate the project folder for development mode.".to_string())?;
        let script = project_root.join("backend").join("run.py");
        if !script.is_file() {
            return Err(format!("Backend launcher not found at {}", script.display()));
        }
        let python = std::env::var("CINEMACAST_PYTHON").unwrap_or_else(|_| "python".to_string());
        command = Command::new(python);
        command.arg(&script).current_dir(&project_root);
    }
    #[cfg(not(debug_assertions))]
    {
        let exe_dir = std::env::current_exe()
            .map_err(|error| format!("Cannot locate the CinemaCast executable: {error}"))?
            .parent()
            .map(|path| path.to_path_buf())
            .ok_or_else(|| "Cannot locate the CinemaCast executable folder.".to_string())?;
        let mut candidates = vec![
            exe_dir.join("cinemacast-backend.exe"),
            exe_dir.join("cinemacast-backend-x86_64-pc-windows-gnu.exe"),
            exe_dir.join("binaries").join("cinemacast-backend.exe"),
            exe_dir.join("binaries").join("cinemacast-backend-x86_64-pc-windows-gnu.exe"),
        ];
        if let Ok(resource_dir) = app.path().resource_dir() {
            candidates.push(resource_dir.join("cinemacast-backend.exe"));
            candidates.push(resource_dir.join("cinemacast-backend-x86_64-pc-windows-gnu.exe"));
        }
        let sidecar = first_existing(&candidates).ok_or_else(|| {
            format!(
                "The CinemaCast backend component was not found next to {}. Reinstall CinemaCast.",
                exe_dir.display()
            )
        })?;
        command = Command::new(sidecar);
    }

    command.env("CINEMACAST_DATA_DIR", &dir);
    command.env("CINEMACAST_PORT", port.to_string());
    #[cfg(not(debug_assertions))]
    {
        if let Some(ffmpeg) = find_bundled_tool(app, "ffmpeg") {
            command.env("CINEMACAST_FFMPEG", ffmpeg);
        }
        if let Some(ffprobe) = find_bundled_tool(app, "ffprobe") {
            command.env("CINEMACAST_FFPROBE", ffprobe);
        }
    }
    let stdout = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|error| format!("Cannot open the backend log file {}: {error}", log_path.display()))?;
    let stderr = stdout.try_clone().map_err(|error| format!("Cannot open the backend log file: {error}"))?;
    command.stdin(Stdio::null()).stdout(Stdio::from(stdout)).stderr(Stdio::from(stderr));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let child = command
        .spawn()
        .map_err(|error| format!("The CinemaCast backend could not be started: {error}. Check that the backend component exists."))?;
    {
        let mut guard = state.child.lock().unwrap();
        *guard = Some(child);
    }

    let deadline = Instant::now() + Duration::from_secs(35);
    let mut early_exit: Option<String> = None;
    loop {
        {
            let mut guard = state.child.lock().unwrap();
            if let Some(child) = guard.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        guard.take();
                        early_exit = Some(format!("The backend process exited during startup ({status})."));
                    }
                    Ok(None) => {}
                    Err(error) => {
                        early_exit = Some(format!("Cannot read the backend process state: {error}."));
                    }
                }
            } else if state.info.lock().map(|info| info.is_none()).unwrap_or(true) && Instant::now() < deadline {
                // The child was cleared because it exited.
                if early_exit.is_none() {
                    early_exit = Some("The backend process stopped during startup.".to_string());
                }
            }
        }
        if early_exit.is_some() {
            break;
        }
        if let Some((status, _)) = http_request(port, "GET", "/api/health", None) {
            if status == 200 {
                if let Some(token) = read_trimmed(&dir.join("admin_token.txt")) {
                    log_line(&log_path, &format!("Backend healthy at {base_url}"));
                    return Ok(BackendInfo {
                        base_url,
                        admin_token: token,
                        data_dir: dir.to_string_lossy().to_string(),
                        port,
                        startup_error: None,
                    });
                }
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(220));
    }

    let reason = startup_error_from_file()
        .or(early_exit)
        .unwrap_or_else(|| {
            format!(
                "The CinemaCast backend did not become ready on port {port} within 35 seconds. Check {} or port conflicts.",
                log_path.display()
            )
        });
    log_line(&log_path, &format!("Backend failed to start: {reason}"));
    kill_child(state);
    Err(reason)
}

fn shutdown_backend(state: &BackendState) {
    let dir = data_dir();
    let port = current_port();
    let token = read_trimmed(&dir.join("admin_token.txt"));
    let child_running = { state.child.lock().unwrap().is_some() };
    if !child_running {
        return;
    }
    if let Some(value) = token {
        let _ = http_request(port, "POST", "/api/system/shutdown", Some(&value));
    }
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let finished = {
            let mut guard = state.child.lock().unwrap();
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(_)) => {
                        guard.take();
                        true
                    }
                    _ => false,
                },
                None => true,
            }
        };
        if finished {
            break;
        }
        if Instant::now() >= deadline {
            kill_child(state);
            break;
        }
        thread::sleep(Duration::from_millis(150));
    }
    log_line(&dir.join("backend.log"), "Backend stopped by desktop shell");
}

#[tauri::command]
fn get_backend_info(state: State<'_, BackendState>) -> BackendInfo {
    if let Ok(guard) = state.info.lock() {
        if let Some(info) = guard.as_ref() {
            return info.clone();
        }
    }
    let port = current_port();
    let dir = data_dir();
    let token = read_trimmed(&dir.join("admin_token.txt")).unwrap_or_default();
    let startup_error = startup_error_from_file().or_else(|| Some("The CinemaCast backend is not running.".to_string()));
    BackendInfo {
        base_url: format!("http://127.0.0.1:{port}"),
        admin_token: token,
        data_dir: dir.to_string_lossy().to_string(),
        port,
        startup_error,
    }
}

#[tauri::command]
fn restart_backend(app: tauri::AppHandle, state: State<'_, BackendState>) -> Result<BackendInfo, String> {
    shutdown_backend(state.inner());
    thread::sleep(Duration::from_millis(350));
    let info = launch_backend(&app, state.inner())?;
    if let Ok(mut guard) = state.info.lock() {
        *guard = Some(info.clone());
    }
    Ok(info)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let state = BackendState::default();
            match launch_backend(app.handle(), &state) {
                Ok(info) => {
                    *state.info.lock().unwrap() = Some(info);
                }
                Err(error) => {
                    let port = current_port();
                    let dir = data_dir();
                    let token = read_trimmed(&dir.join("admin_token.txt")).unwrap_or_default();
                    *state.info.lock().unwrap() = Some(BackendInfo {
                        base_url: format!("http://127.0.0.1:{port}"),
                        admin_token: token,
                        data_dir: dir.to_string_lossy().to_string(),
                        port,
                        startup_error: Some(error),
                    });
                }
            }
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_backend_info, restart_backend])
        .build(tauri::generate_context!())
        .expect("error while building CinemaCast")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<BackendState>();
                shutdown_backend(state.inner());
            }
        });
}
