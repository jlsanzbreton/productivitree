//! Productivitree para Mac.
//!
//! The web app runs unchanged inside the window. This shell adds what a browser tab
//! cannot do: keep the tree in a file on the Mac, receive `productivitree://` activity
//! links from other apps, and listen to a global keyboard shortcut for quick logging.
//! The only network call is reading a YouTube channel's public feed, on request.
//! It can also read the commits of local git repos (see `git.rs`).

mod git;

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;

const STATE_FILE: &str = "productivitree.json";
const BACKUP_FILE: &str = "productivitree.anterior.json";
const MAIN_WINDOW: &str = "main";
/// Event sent to the page when the quick-log shortcut (⌃⌥R) is pressed.
const QUICK_LOG_EVENT: &str = "riego-rapido";
/// Diagnostic log (errors, hangs, last actions). Stays on the Mac; the user decides whether to share it.
const LOG_FILE: &str = "registro.log";
const LOG_OLD: &str = "registro.anterior.log";
const LOG_MAX_BYTES: u64 = 512 * 1024;
/// Exists while the app runs; if it is still there at start, the last session did not end cleanly.
const SESSION_MARKER: &str = "sesion-abierta";

static PREVIOUS_SESSION_BROKEN: AtomicBool = AtomicBool::new(false);

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| format!("No puedo crear la carpeta de datos: {e}"))?;
    Ok(dir)
}

fn now_text() -> String {
    // Seconds since 1970 (UTC); the page writes readable dates in its own lines.
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("t={secs}")
}

/// Appends text to the log, starting a new file (keeping one old copy) when it gets big.
fn append_to_log(dir: &Path, text: &str) -> Result<(), String> {
    let path = dir.join(LOG_FILE);
    if fs::metadata(&path).map(|m| m.len() > LOG_MAX_BYTES).unwrap_or(false) {
        let _ = fs::rename(&path, dir.join(LOG_OLD));
    }
    let mut file = fs::OpenOptions::new().create(true).append(true).open(&path).map_err(|e| e.to_string())?;
    let mut text = text.to_string();
    if !text.ends_with('\n') {
        text.push('\n');
    }
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())
}

/// Lines from the page: errors, hangs it noticed and the last things the user did.
#[tauri::command]
fn append_log(app: AppHandle, lines: String) -> Result<(), String> {
    let lines: String = lines.chars().take(20_000).collect();
    append_to_log(&data_dir(&app)?, &lines)
}

/// The whole log (previous file first), for Settings → copy and share it.
#[tauri::command]
fn read_log(app: AppHandle) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let old = fs::read_to_string(dir.join(LOG_OLD)).unwrap_or_default();
    let now = fs::read_to_string(dir.join(LOG_FILE)).unwrap_or_default();
    Ok(format!("{old}{now}"))
}

#[tauri::command]
fn log_location(app: AppHandle) -> Result<String, String> {
    Ok(data_dir(&app)?.join(LOG_FILE).display().to_string())
}

/// True when the last session ended without quitting (hang, forced quit, restart).
#[tauri::command]
fn previous_session_broken() -> bool {
    PREVIOUS_SESSION_BROKEN.load(Ordering::Relaxed)
}

fn start_session_log(dir: &Path) {
    let marker = dir.join(SESSION_MARKER);
    if let Ok(started) = fs::read_to_string(&marker) {
        PREVIOUS_SESSION_BROKEN.store(true, Ordering::Relaxed);
        let _ = append_to_log(
            dir,
            &format!("[aviso] La sesión anterior ({}) no se cerró bien: se colgó, se forzó la salida o se apagó el Mac.", started.trim()),
        );
    }
    let _ = fs::write(&marker, now_text());
    let _ = append_to_log(dir, &format!("[arranque] Productivitree {} ({})", env!("CARGO_PKG_VERSION"), now_text()));
    // A crash inside the app's own code also leaves a line.
    let dir = dir.to_path_buf();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = append_to_log(&dir, &format!("[fallo] {info} ({})", now_text()));
        previous(info);
    }));
}

/// Reads the saved tree. `None` the first time the app runs.
#[tauri::command]
fn load_state(app: AppHandle) -> Result<Option<String>, String> {
    let path = data_dir(&app)?.join(STATE_FILE);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("No puedo leer {}: {e}", path.display())),
    }
}

/// Saves the tree atomically: write a temp file, keep the previous copy, then rename.
#[tauri::command]
fn save_state(app: AppHandle, json: String) -> Result<(), String> {
    serde_json::from_str::<serde_json::Value>(&json).map_err(|e| format!("Datos no válidos: {e}"))?;
    let dir = data_dir(&app)?;
    let path = dir.join(STATE_FILE);
    let tmp = dir.join(format!("{STATE_FILE}.tmp"));
    fs::write(&tmp, json.as_bytes()).map_err(|e| format!("No puedo guardar: {e}"))?;
    if path.exists() {
        // Best effort: one previous version survives a bad write.
        let _ = fs::copy(&path, dir.join(BACKUP_FILE));
    }
    fs::rename(&tmp, &path).map_err(|e| format!("No puedo guardar: {e}"))
}

/// Writes a file the user just chose in the save dialog (exports and backups).
/// Only .json files: the page cannot use it to write anything else.
#[tauri::command]
fn write_user_file(path: String, contents: String) -> Result<(), String> {
    if !path.to_ascii_lowercase().ends_with(".json") {
        return Err("Solo se pueden guardar archivos .json.".into());
    }
    fs::write(&path, contents.as_bytes()).map_err(|e| format!("No se pudo guardar: {e}"))
}

/// Where the data file lives, to show it in Settings.
#[tauri::command]
fn data_location(app: AppHandle) -> Result<String, String> {
    Ok(data_dir(&app)?.join(STATE_FILE).display().to_string())
}

/// Opens a link in the browser or in its own app (bear://, etc.). Never local files or scripts.
#[tauri::command]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    if !is_safe_external_url(&url) {
        return Err("Enlace no permitido.".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

fn is_safe_external_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.trim().split_once(':') else {
        return false;
    };
    let scheme = scheme.to_ascii_lowercase();
    let valid = !scheme.is_empty()
        && scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
    valid && !rest.is_empty() && !["javascript", "data", "vbscript", "file", "blob"].contains(&scheme.as_str())
}

fn is_youtube_channel_id(id: &str) -> bool {
    id.len() == 24 && id.starts_with("UC") && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Reads the public feed of a YouTube channel (latest videos). No account or key needed.
/// Done here because the page cannot read youtube.com directly (CORS).
#[tauri::command]
async fn fetch_youtube_feed(channel_id: String) -> Result<String, String> {
    if !is_youtube_channel_id(&channel_id) {
        return Err("El ID del canal no es válido (empieza por UC y tiene 24 caracteres).".into());
    }
    let url = format!("https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}");
    tauri::async_runtime::spawn_blocking(move || {
        let response = ureq::get(&url)
            .timeout(std::time::Duration::from_secs(20))
            .call()
            .map_err(|e| match e {
                ureq::Error::Status(404, _) => "YouTube no encuentra ese canal (¿aún sin vídeos públicos?).".to_string(),
                other => format!("No se pudo leer YouTube: {other}"),
            })?;
        let mut body = String::new();
        let mut limited = std::io::Read::take(response.into_reader(), 2_000_000);
        std::io::Read::read_to_string(&mut limited, &mut body).map_err(|e| e.to_string())?;
        Ok(body)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Git repos inside ~/dev, to suggest one for each branch.
#[tauri::command]
async fn list_git_repos() -> Result<Vec<git::RepoInfo>, String> {
    tauri::async_runtime::spawn_blocking(git::list_repos).await.map_err(|e| e.to_string())?
}

/// Commits made in a local repo since a date (ISO), for watering its branch.
#[tauri::command]
async fn git_recent_commits(path: String, since: String) -> Result<git::RepoLog, String> {
    tauri::async_runtime::spawn_blocking(move || git::recent_commits(&path, &since)).await.map_err(|e| e.to_string())?
}

/// Opens a local repo folder in the code editor (or Finder): «Continuar en…» of its leaf.
#[tauri::command]
async fn open_repo_folder(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::open_repo(&path)).await.map_err(|e| e.to_string())?
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn quick_log_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyR)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed && *shortcut == quick_log_shortcut() {
                        show_main(app);
                        let _ = app.emit(QUICK_LOG_EVENT, ());
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            load_state,
            save_state,
            data_location,
            open_external,
            fetch_youtube_feed,
            list_git_repos,
            git_recent_commits,
            open_repo_folder,
            write_user_file,
            append_log,
            read_log,
            log_location,
            previous_session_broken
        ])
        .setup(|app| {
            if let Ok(dir) = data_dir(app.handle()) {
                start_session_log(&dir);
            }
            let handle = app.handle().clone();
            // The page reads the links itself (plugin JS API); here we only bring the window forward.
            app.deep_link().on_open_url(move |_event| show_main(&handle));
            if let Err(e) = app.global_shortcut().register(quick_log_shortcut()) {
                eprintln!("No se pudo registrar el atajo ⌃⌥R: {e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps Productivitree running, so the shortcut and links keep working.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error al arrancar Productivitree");

    app.run(|handle, event| {
        // Quitting normally: the session ended cleanly.
        if let tauri::RunEvent::Exit = event {
            if let Ok(dir) = data_dir(handle) {
                let _ = append_to_log(&dir, &format!("[salida] Cierre normal ({})", now_text()));
                let _ = fs::remove_file(dir.join(SESSION_MARKER));
            }
        }
        // Clicking the Dock icon brings the hidden window back.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            show_main(handle);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = handle;
    });
}

#[cfg(test)]
mod tests {
    use super::{is_safe_external_url, is_youtube_channel_id};

    #[test]
    fn validates_youtube_channel_ids() {
        assert!(is_youtube_channel_id("UC0YXv_iSslCc19Q-uqb3kBA"));
        assert!(!is_youtube_channel_id("UC0YXv_iSslCc19Q-uqb3kB"));
        assert!(!is_youtube_channel_id("UC0YXv_iSslCc19Q-uqb3k&A"));
        assert!(!is_youtube_channel_id("XX0YXv_iSslCc19Q-uqb3kBA"));
    }

    #[test]
    fn opens_web_and_app_links_only() {
        assert!(is_safe_external_url("https://writerslens.netlify.app/"));
        assert!(is_safe_external_url("bear://x-callback-url/search?tag=storytelling"));
        assert!(!is_safe_external_url("javascript:alert(1)"));
        assert!(!is_safe_external_url("FILE:///etc/passwd"));
        assert!(!is_safe_external_url("data:text/html,hi"));
        assert!(!is_safe_external_url("sin-esquema"));
        assert!(!is_safe_external_url("1abc:foo"));
    }
}
