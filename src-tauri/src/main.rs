#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

// A GUI app gets only the system PATH; Homebrew and Docker Desktop install elsewhere.
const PATH_PREFIX: &str = "export PATH=\"/opt/homebrew/bin:/usr/local/bin:$PATH\"; ";

fn expand(path: &str) -> String {
    match path.strip_prefix("~/") {
        Some(rest) => format!("{}/{rest}", std::env::var("HOME").unwrap_or_default()),
        None => path.to_string(),
    }
}

fn shell(script: &str, cwd: &str) -> Command {
    let mut cmd = Command::new("/bin/zsh");
    cmd.arg("-lc").arg(format!("{PATH_PREFIX}{script}")).current_dir(expand(cwd)).stdin(Stdio::null());
    cmd
}

#[derive(Serialize)]
struct Entry {
    name: String,
    is_dir: bool,
}

#[derive(Serialize)]
struct Output {
    out: String,
    code: Option<i32>,
}

#[derive(Serialize, Clone)]
struct ProcData {
    id: u32,
    data: String,
}

#[derive(Serialize, Clone)]
struct ProcExit {
    id: u32,
    code: Option<i32>,
}

#[derive(Serialize, Clone)]
struct Proc {
    id: u32,
    #[serde(skip)]
    pid: u32,
    cmd: String,
    key: Option<String>,
}

// Commands outlive a reload of the page, so the page can ask which still run.
#[derive(Default)]
struct Procs(Mutex<HashMap<u32, Proc>>);

#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    std::fs::read_to_string(expand(&path)).map_err(|e| e.to_string())
}

// Through a temporary file and rename, so a crash never leaves a half-written profile behind.
#[tauri::command]
fn write_text(path: String, content: String) -> Result<(), String> {
    let path = std::path::PathBuf::from(expand(&path));
    let name = path.file_name().ok_or("chybí název souboru")?.to_string_lossy().into_owned();
    // Unique and created exclusively (never an existing file or a symlink), so nothing else gets truncated.
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = path.with_file_name(format!(".{name}.{}.{nanos}.devpanel-tmp", std::process::id()));
    // Private while being written; then the old file's permissions (a new file gets the usual 0644).
    let write = || -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
        file.write_all(content.as_bytes())?;
        let perms = std::fs::metadata(&path).map(|m| m.permissions()).unwrap_or_else(|_| std::fs::Permissions::from_mode(0o644));
        std::fs::set_permissions(&tmp, perms)
    };
    if let Err(e) = write() {
        // AlreadyExists means the file is not ours: leave it alone.
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            let _ = std::fs::remove_file(&tmp);
        }
        return Err(e.to_string());
    }
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

#[tauri::command]
fn list_dir(path: String) -> Result<Vec<Entry>, String> {
    let entries = std::fs::read_dir(expand(&path)).map_err(|e| e.to_string())?;
    Ok(entries
        .filter_map(|e| e.ok())
        .map(|e| Entry { name: e.file_name().to_string_lossy().into_owned(), is_dir: e.path().is_dir() })
        .collect())
}

#[tauri::command]
fn exists(path: String) -> bool {
    std::path::Path::new(&expand(&path)).exists()
}

#[tauri::command]
fn resolve(path: String) -> Result<String, String> {
    std::fs::canonicalize(expand(&path)).map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string())
}

fn read_all(mut stream: impl Read + Send + 'static, idx: usize, tx: mpsc::Sender<(usize, String)>) {
    thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf);
        let _ = tx.send((idx, String::from_utf8_lossy(&buf).into_owned()));
    });
}

// Runs to the end and returns all output; after `timeout` seconds it stops the command (code is then None).
#[tauri::command]
async fn exec(script: String, cwd: String, timeout: Option<u64>) -> Result<Output, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut child = shell(&script, &cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
            .map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel();
        read_all(child.stdout.take().expect("piped stdout"), 0, tx.clone());
        read_all(child.stderr.take().expect("piped stderr"), 1, tx);
        let deadline = timeout.map(|s| Instant::now() + Duration::from_secs(s));
        let code = loop {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                break status.code();
            }
            if deadline.is_some_and(|d| Instant::now() >= d) {
                stop_group(&mut child);
                break None;
            }
            thread::sleep(Duration::from_millis(50));
        };
        // The pipes can outlive the shell (a background descendant keeps them open): drain them within the same deadline.
        let mut parts = [String::new(), String::new()];
        let mut code = code;
        for _ in 0..2 {
            let wait = deadline.map_or(Duration::MAX, |d| d.saturating_duration_since(Instant::now()));
            match rx.recv_timeout(wait) {
                Ok((idx, text)) => parts[idx] = text,
                Err(_) => {
                    let _ = Command::new("/bin/kill").args(["-KILL", &format!("-{}", child.id())]).status();
                    code = None;
                    break;
                }
            }
        }
        Ok(Output { out: parts.concat(), code })
    })
    .await
    .map_err(|e| e.to_string())?
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

#[tauri::command]
fn spawn(app: AppHandle, procs: State<Procs>, script: String, cwd: String, key: Option<String>) -> Result<u32, String> {
    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
    // Own process group, so stopping a command also stops what make started under it.
    let mut child = shell(&script, &cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|e| e.to_string())?;
    procs.0.lock().unwrap().insert(id, Proc { id, pid: child.id(), cmd: script, key });

    let streams: Vec<Box<dyn Read + Send>> = vec![
        Box::new(child.stdout.take().expect("piped stdout")),
        Box::new(child.stderr.take().expect("piped stderr")),
    ];
    let readers: Vec<_> = streams
        .into_iter()
        .map(|mut stream| {
            let app = app.clone();
            thread::spawn(move || {
                let mut buf = [0u8; 4096];
                let mut pending = Vec::new();
                while let Ok(n) = stream.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    pending.extend_from_slice(&buf[..n]);
                    let data = take_utf8(&mut pending);
                    if !data.is_empty() {
                        let _ = app.emit("proc-data", ProcData { id, data });
                    }
                }
                if !pending.is_empty() {
                    let _ = app.emit("proc-data", ProcData { id, data: String::from_utf8_lossy(&pending).into_owned() });
                }
            })
        })
        .collect();

    thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code());
        for reader in readers {
            let _ = reader.join();
        }
        app.state::<Procs>().0.lock().unwrap().remove(&id);
        let _ = app.emit("proc-exit", ProcExit { id, code });
    });
    Ok(id)
}

fn kill_group(pid: u32) {
    let _ = Command::new("/bin/kill").args(["-TERM", &format!("-{pid}")]).status();
}

// SIGTERM, then SIGKILL for the whole group after a grace period, so a stuck probe cannot hang the caller.
fn stop_group(child: &mut std::process::Child) {
    kill_group(child.id());
    let grace = Instant::now() + Duration::from_secs(2);
    while Instant::now() < grace {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    // Also when the direct child is gone: a descendant may still hold the output pipes open.
    let _ = Command::new("/bin/kill").args(["-KILL", &format!("-{}", child.id())]).status();
    let _ = child.wait();
}

// Text of `buf` up to the last complete UTF-8 character; an incomplete tail stays in `buf` for the next read.
fn take_utf8(buf: &mut Vec<u8>) -> String {
    let valid = match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => buf.len(),
    };
    let rest = buf.split_off(valid);
    let text = String::from_utf8_lossy(buf).into_owned();
    *buf = rest;
    text
}

#[cfg(test)]
mod tests {
    use super::take_utf8;

    #[test]
    fn keeps_a_split_character_for_the_next_read() {
        let bytes = "běží".as_bytes();
        let mut buf = bytes[..2].to_vec();
        assert_eq!(take_utf8(&mut buf), "b");
        buf.extend_from_slice(&bytes[2..]);
        assert_eq!(take_utf8(&mut buf), "ěží");
        assert!(buf.is_empty());
    }

    #[test]
    fn replaces_invalid_bytes_instead_of_holding_them() {
        let mut buf = vec![b'a', 0xff, b'b'];
        assert_eq!(take_utf8(&mut buf), "a\u{fffd}b");
        assert!(buf.is_empty());
    }
}

// SIGTERM now; SIGKILL for the group if the command is still registered after a grace period.
#[tauri::command]
fn kill(app: AppHandle, procs: State<Procs>, id: u32) {
    let Some(pid) = procs.0.lock().unwrap().get(&id).map(|p| p.pid) else { return };
    kill_group(pid);
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(3));
        if app.state::<Procs>().0.lock().unwrap().get(&id).map(|p| p.pid) == Some(pid) {
            let _ = Command::new("/bin/kill").args(["-KILL", &format!("-{pid}")]).status();
        }
    });
}

#[tauri::command]
fn list_procs(procs: State<Procs>) -> Vec<Proc> {
    procs.0.lock().unwrap().values().cloned().collect()
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("nepodporovaný odkaz: {url}"));
    }
    Command::new("/usr/bin/open").arg(url).status().map(|_| ()).map_err(|e| e.to_string())
}

fn applescript_string(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

// Off the main thread: the first run waits for the user's Automation permission answer.
#[tauri::command]
async fn open_terminal(cwd: String, command: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let line = format!("cd '{}' && {command}", expand(&cwd).replace('\'', "'\\''"));
        let status = Command::new("/usr/bin/osascript")
            .args(["-e", "tell application \"Terminal\" to activate"])
            .args(["-e", &format!("tell application \"Terminal\" to do script {}", applescript_string(&line))])
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("Terminál nešel otevřít (osascript skončil chybou)".to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

static UPDATE_RUNNING: AtomicBool = AtomicBool::new(false);

async fn check_for_update(app: AppHandle, manual: bool) {
    if UPDATE_RUNNING.swap(true, Ordering::SeqCst) {
        if manual {
            app.dialog().message("Kontrola aktualizací už probíhá.").title("Aktualizace").blocking_show();
        }
        return;
    }
    run_update(&app, manual).await;
    UPDATE_RUNNING.store(false, Ordering::SeqCst);
}

async fn run_update(app: &AppHandle, manual: bool) {
    let found = match app.updater() {
        Ok(updater) => updater.check().await,
        Err(e) => Err(e),
    };
    let update = match found {
        Ok(Some(update)) => update,
        Ok(None) => {
            if manual {
                app.dialog().message("Máš nejnovější verzi.").title("Aktualizace").blocking_show();
            }
            return;
        }
        Err(e) if manual => return show_error(app, format!("Kontrola aktualizací selhala: {e}")),
        Err(e) => return eprintln!("update check failed: {e}"),
    };
    // Restarting stops every running command (see RunEvent::Exit); a build or DB operation must not die halfway.
    if !app.state::<Procs>().0.lock().unwrap().is_empty() {
        if manual {
            app.dialog()
                .message(format!("Je k dispozici verze {}, ale běží příkazy. Zkus aktualizaci, až doběhnou.", update.version))
                .title("Aktualizace")
                .blocking_show();
        }
        return;
    }
    let install = app
        .dialog()
        .message(format!("Je k dispozici verze {}. Nainstalovat a restartovat?", update.version))
        .title("Aktualizace")
        .buttons(MessageDialogButtons::OkCancelCustom("Nainstalovat".into(), "Teď ne".into()))
        .blocking_show();
    if !install {
        return;
    }
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) if !app.state::<Procs>().0.lock().unwrap().is_empty() => {
            app.dialog()
                .message("Aktualizace je nainstalovaná. Mezitím se spustil příkaz, takže se projeví po dalším spuštění panelu.")
                .title("Aktualizace")
                .blocking_show();
        }
        Ok(()) => app.restart(),
        Err(e) => show_error(app, format!("Instalace aktualizace selhala: {e}")),
    }
}

fn show_error(app: &AppHandle, message: String) {
    app.dialog().message(message).title("Aktualizace").kind(MessageDialogKind::Error).blocking_show();
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .menu(|app| {
            let menu = Menu::default(app)?;
            if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next() {
                let settings = MenuItem::with_id(app, "settings", "Nastavení…", true, Some("CmdOrCtrl+,"))?;
                let updates = MenuItem::with_id(app, "updates", "Zkontrolovat aktualizace…", true, None::<&str>)?;
                // After "About" and its separator, where macOS apps keep Settings.
                app_menu.insert_items(&[&settings, &updates, &PredefinedMenuItem::separator(app)?], 2)?;
            }
            Ok(menu)
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "settings" => {
                show_main(app);
                let _ = app.emit("open-settings", ());
            }
            "updates" => {
                tauri::async_runtime::spawn(check_for_update(app.clone(), true));
            }
            _ => {}
        })
        // Closing the window only hides it: running commands and the menu bar item stay.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            tauri::async_runtime::spawn(check_for_update(app.handle().clone(), false));
            Ok(())
        })
        .manage(Procs::default())
        .invoke_handler(tauri::generate_handler![read_text, write_text, list_dir, exists, resolve, exec, spawn, kill, list_procs, open_url, open_terminal])
        .build(tauri::generate_context!())
        .expect("error while building the app");

    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app),
        RunEvent::Exit => {
            for p in app.state::<Procs>().0.lock().unwrap().values() {
                kill_group(p.pid);
            }
        }
        _ => {}
    });
}
