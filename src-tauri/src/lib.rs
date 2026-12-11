use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

mod git;

#[derive(Debug, Clone)]
struct ActiveProcess {
    run_id: u64,
    pid: u32,
    stopped: Arc<AtomicBool>,
}

/// Shared Tauri application state: one running child process per terminal tab.
#[derive(Default)]
pub struct AppState {
    active_processes: Mutex<HashMap<String, ActiveProcess>>,
    next_run_id: AtomicU64,
}

#[derive(Debug, Deserialize)]
struct PackageJson {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    scripts: Option<serde_json::Map<String, serde_json::Value>>,
}

/// Metadata returned when reading a local project's `package.json`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageScriptsResponse {
    pub project_name: Option<String>,
    pub scripts: Vec<String>,
    pub script_commands: BTreeMap<String, String>,
    pub package_manager: String,
    pub has_package_json: bool,
    pub is_git_repo: bool,
    pub git_branch: Option<String>,
}

/// Real-time log line payload emitted via the `terminal-log` event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalLogPayload {
    pub tab_id: String,
    pub stream: String,
    pub line: String,
}

/// Process exit summary payload emitted via the `command-finished` event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandFinishedPayload {
    pub tab_id: String,
    pub exit_code: Option<i32>,
    pub success: bool,
    pub stopped: bool,
}

/// Detects the project's package manager from standard lockfiles in priority order.
fn detect_package_manager(project_dir: &Path) -> String {
    let lockfiles = [
        ("pnpm-lock.yaml", "pnpm"),
        ("yarn.lock", "yarn"),
        ("bun.lockb", "bun"),
        ("bun.lock", "bun"),
        ("package-lock.json", "npm"),
    ];

    for (filename, manager) in lockfiles {
        if project_dir.join(filename).is_file() {
            return manager.to_string();
        }
    }

    "npm".to_string()
}

/// Finds the enclosing git repository (walking up parent folders) and returns
/// whether one exists plus the checked-out branch name, if any.
fn detect_git(project_dir: &Path) -> (bool, Option<String>) {
    for dir in project_dir.ancestors() {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            let branch = std::fs::read_to_string(dot_git.join("HEAD"))
                .ok()
                .and_then(|head| parse_git_head(&head));
            return (true, branch);
        }
        if dot_git.is_file() {
            // Worktree or submodule: `.git` is a pointer file; branch lookup is skipped.
            return (true, None);
        }
    }
    (false, None)
}

/// Parses `.git/HEAD`: a branch ref yields its name, a detached HEAD a short hash.
fn parse_git_head(head: &str) -> Option<String> {
    let head = head.trim();
    if let Some(reference) = head.strip_prefix("ref: ") {
        let name = reference.strip_prefix("refs/heads/").unwrap_or(reference);
        return Some(name.to_string());
    }
    if head.len() >= 7 && head.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(format!("detached @ {}", &head[..7]));
    }
    None
}

fn emit_terminal_log(app: &AppHandle, tab_id: &str, stream: &str, line: impl Into<String>) {
    let _ = app.emit(
        "terminal-log",
        TerminalLogPayload {
            tab_id: tab_id.to_string(),
            stream: stream.to_string(),
            line: line.into(),
        },
    );
}

/// Like `read_until(b'\n')`, but can also end a segment at `\r`, which is how
/// git redraws its progress line.
fn read_segment<R: BufRead>(
    reader: &mut R,
    buffer: &mut Vec<u8>,
    split_cr: bool,
) -> std::io::Result<usize> {
    let mut total = 0;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(total);
        }
        let end = available
            .iter()
            .position(|&b| b == b'\n' || (split_cr && b == b'\r'));
        let used = end.map_or(available.len(), |index| index + 1);
        buffer.extend_from_slice(&available[..used]);
        reader.consume(used);
        total += used;
        if end.is_some() {
            return Ok(total);
        }
    }
}

fn spawn_stream_reader<R: Read + Send + 'static>(
    app: AppHandle,
    tab_id: String,
    reader: R,
    stream_name: &'static str,
    split_cr: bool,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf_reader = BufReader::new(reader);
        let mut buffer = Vec::new();

        loop {
            buffer.clear();
            match read_segment(&mut buf_reader, &mut buffer, split_cr) {
                Ok(0) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buffer)
                        .trim_end_matches(&['\r', '\n'][..])
                        .to_string();
                    // The `\n` of a `\r\n` pair would otherwise add a blank line.
                    if !(split_cr && line.is_empty()) {
                        emit_terminal_log(&app, &tab_id, stream_name, line);
                    }
                }
                Err(err) => {
                    emit_terminal_log(
                        &app,
                        &tab_id,
                        "stderr",
                        format!("[{stream_name} read error: {err}]"),
                    );
                    break;
                }
            }
        }
    })
}

#[cfg(unix)]
fn enriched_unix_path() -> Option<std::ffi::OsString> {
    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut paths: Vec<PathBuf> = std::env::split_paths(&current).collect();

    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let candidates = [
            home.join(".local/bin"),
            home.join(".local/share/pnpm"),
            home.join(".bun/bin"),
            home.join(".cargo/bin"),
            home.join(".local/share/mise/shims"),
        ];
        for dir in candidates {
            if dir.is_dir() && !paths.contains(&dir) {
                paths.push(dir);
            }
        }
    }

    std::env::join_paths(paths).ok()
}

#[cfg(unix)]
fn build_shell_command(working_dir: &Path, command: &str) -> Command {
    use std::os::unix::process::CommandExt;

    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(command)
        .current_dir(working_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Put the shell and all spawned descendants in their own process group
        // where pgid == child.id(), enabling atomic process-group termination.
        .process_group(0);

    // GUI app launchers often omit user-local tool paths such as ~/.local/bin.
    if let Some(path) = enriched_unix_path() {
        cmd.env("PATH", path);
    }

    // There is no interactive terminal: make git fail fast instead of waiting
    // forever on a username/password prompt, and never page its output.
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_PAGER", "cat");

    cmd
}

#[cfg(windows)]
fn build_shell_command(working_dir: &Path, command: &str) -> Command {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let mut cmd = Command::new("cmd");
    cmd.args(["/C", command])
        .current_dir(working_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat");
    cmd
}

#[cfg(unix)]
fn kill_process_tree(pid: u32) -> Result<(), String> {
    let pgid = libc::pid_t::try_from(pid)
        .map_err(|_| format!("PID {pid} exceeds platform pid_t range"))?;

    if pgid <= 0 {
        return Err(format!("Invalid PID: {pid}"));
    }

    // Negative PID targets the entire process group created by `.process_group(0)`.
    let result = unsafe { libc::kill(-pgid, libc::SIGKILL) };
    if result == 0 {
        return Ok(());
    }

    let err = std::io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::ESRCH) {
        return Ok(());
    }

    Err(format!("Failed to kill process group {pid}: {err}"))
}

#[cfg(windows)]
fn kill_process_tree(pid: u32) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let output = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Failed to invoke taskkill for PID {pid}: {e}"))?;

    // Exit code 128 means the target process already exited.
    if output.status.success() || output.status.code() == Some(128) {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() { stderr } else { stdout };

    Err(format!(
        "Failed to terminate process tree for PID {pid}: {detail}"
    ))
}

#[cfg(not(any(unix, windows)))]
fn kill_process_tree(_pid: u32) -> Result<(), String> {
    Err("Process tree termination is not supported on this platform".to_string())
}

fn terminate_tab_process(state: &AppState, tab_id: &str) -> Result<(), String> {
    let active = {
        let mut guard = state
            .active_processes
            .lock()
            .map_err(|_| "Failed to lock application state".to_string())?;
        guard.remove(tab_id)
    };

    let Some(proc_info) = active else {
        return Err("No command is currently running in this tab".to_string());
    };

    proc_info.stopped.store(true, Ordering::SeqCst);
    kill_process_tree(proc_info.pid)
}

fn terminate_all_processes(state: &AppState) {
    let drained: Vec<ActiveProcess> = match state.active_processes.lock() {
        Ok(mut guard) => guard.drain().map(|(_, proc_info)| proc_info).collect(),
        Err(_) => return,
    };
    for proc_info in drained {
        proc_info.stopped.store(true, Ordering::SeqCst);
        let _ = kill_process_tree(proc_info.pid);
    }
}

/// Reads `folder_path`: scripts from `package.json` when present (a folder
/// without one is still valid, e.g. for running git), the package manager
/// from lockfiles, and the enclosing git repository's branch.
#[tauri::command]
fn read_package_scripts(folder_path: String) -> Result<PackageScriptsResponse, String> {
    let project_dir = PathBuf::from(&folder_path);
    if !project_dir.is_dir() {
        return Err(format!("Selected path is not a valid folder: {folder_path}"));
    }

    let (is_git_repo, git_branch) = detect_git(&project_dir);
    let package_manager = detect_package_manager(&project_dir);

    let package_json_path = project_dir.join("package.json");
    if !package_json_path.is_file() {
        return Ok(PackageScriptsResponse {
            project_name: None,
            scripts: Vec::new(),
            script_commands: BTreeMap::new(),
            package_manager,
            has_package_json: false,
            is_git_repo,
            git_branch,
        });
    }

    let raw = std::fs::read_to_string(&package_json_path)
        .map_err(|e| format!("Failed to read package.json: {e}"))?;

    let parsed: PackageJson =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid package.json format: {e}"))?;

    let mut scripts = Vec::new();
    let mut script_commands = BTreeMap::new();

    if let Some(map) = parsed.scripts {
        for (key, value) in map {
            let cmd_text = value
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| value.to_string());
            scripts.push(key.clone());
            script_commands.insert(key, cmd_text);
        }
    }

    Ok(PackageScriptsResponse {
        project_name: parsed.name,
        scripts,
        script_commands,
        package_manager,
        has_package_json: true,
        is_git_repo,
        git_branch,
    })
}

/// The commit message arrives on stdin (`-F -`), so no shell ever parses it.
fn commit_command(push: bool) -> &'static str {
    if push {
        "git add -A && git commit -F - && git push --progress"
    } else {
        "git add -A && git commit -F -"
    }
}

/// Runs a command typed or clicked by the user in terminal tab `tab_id`.
#[tauri::command]
async fn run_command(
    app: tauri::AppHandle,
    tab_id: String,
    folder_path: String,
    command: String,
) -> Result<(), String> {
    spawn_tracked(app, tab_id, folder_path, command, None).await
}

/// Stages everything, commits with `message`, and pushes if asked.
#[tauri::command]
async fn git_commit(
    app: tauri::AppHandle,
    tab_id: String,
    folder_path: String,
    message: String,
    push: bool,
) -> Result<(), String> {
    if message.trim().is_empty() {
        return Err("Commit message cannot be empty".to_string());
    }
    let command = commit_command(push).to_string();
    spawn_tracked(app, tab_id, folder_path, command, Some(message)).await
}

#[tauri::command]
async fn git_changes(folder_path: String) -> Result<git::GitChanges, String> {
    tauri::async_runtime::spawn_blocking(move || git::changes(Path::new(&folder_path)))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn git_ignore(folder_path: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::ignore(Path::new(&folder_path), &path))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

/// Spawns `command` inside `folder_path` for terminal tab `tab_id`, streams
/// `stdout`/`stderr` line-by-line over the `terminal-log` event, and tracks the
/// PID per tab in `AppState`, so different tabs can run commands at once.
/// `input`, if any, is written to the process's stdin.
async fn spawn_tracked(
    app: tauri::AppHandle,
    tab_id: String,
    folder_path: String,
    command: String,
    input: Option<String>,
) -> Result<(), String> {
    let working_dir = PathBuf::from(&folder_path);
    if !working_dir.is_dir() {
        return Err(format!("Working folder does not exist: {folder_path}"));
    }

    let trimmed_command = command.trim().to_string();
    if trimmed_command.is_empty() {
        return Err("Command cannot be empty".to_string());
    }

    // Only commits send input, and only their output drives a progress bar.
    let follow_progress = input.is_some();

    let (mut child, run_id, pid, stopped) = {
        let state = app.state::<AppState>();
        let mut guard = state
            .active_processes
            .lock()
            .map_err(|_| "Failed to lock application state".to_string())?;

        if guard.contains_key(&tab_id) {
            return Err(
                "A command is already running in this tab. Stop it or open a new tab."
                    .to_string(),
            );
        }

        let mut cmd = build_shell_command(&working_dir, &trimmed_command);
        if follow_progress {
            cmd.stdin(Stdio::piped());
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to execute '{trimmed_command}': {e}"))?;

        if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
            // A thread, so a process that never reads cannot block us. A write
            // error means it exited early, which its own output explains.
            std::thread::spawn(move || {
                let _ = stdin.write_all(text.as_bytes());
            });
        }

        let pid = child.id();
        let run_id = state.next_run_id.fetch_add(1, Ordering::Relaxed);
        let stopped = Arc::new(AtomicBool::new(false));

        guard.insert(
            tab_id.clone(),
            ActiveProcess {
                run_id,
                pid,
                stopped: Arc::clone(&stopped),
            },
        );

        (child, run_id, pid, stopped)
    };

    emit_terminal_log(
        &app,
        &tab_id,
        "system",
        format!("$ {trimmed_command} (PID: {pid})"),
    );

    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| spawn_stream_reader(app.clone(), tab_id.clone(), stdout, "stdout", follow_progress));

    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| spawn_stream_reader(app.clone(), tab_id.clone(), stderr, "stderr", follow_progress));

    let app_for_wait = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let status = child.wait();

        if let Some(handle) = stdout_handle {
            let _ = handle.join();
        }
        if let Some(handle) = stderr_handle {
            let _ = handle.join();
        }

        let state = app_for_wait.state::<AppState>();
        if let Ok(mut guard) = state.active_processes.lock() {
            // Only clear if this waiter still owns the tab's slot; a rapid stop+restart
            // may have already replaced it with a newer run_id.
            if guard.get(&tab_id).is_some_and(|active| active.run_id == run_id) {
                guard.remove(&tab_id);
            }
        }

        let was_stopped = stopped.load(Ordering::SeqCst);

        match status {
            Ok(exit_status) => {
                let exit_code = exit_status.code();
                let success = exit_status.success() && !was_stopped;

                let message = if was_stopped {
                    "[Process stopped by user]".to_string()
                } else if let Some(code) = exit_code {
                    format!("[Process exited with code {code}]")
                } else {
                    "[Process terminated by signal]".to_string()
                };

                emit_terminal_log(&app_for_wait, &tab_id, "system", message);
                let _ = app_for_wait.emit(
                    "command-finished",
                    CommandFinishedPayload {
                        tab_id: tab_id.clone(),
                        exit_code,
                        success,
                        stopped: was_stopped,
                    },
                );

                Ok(())
            }
            Err(err) => {
                emit_terminal_log(
                    &app_for_wait,
                    &tab_id,
                    "stderr",
                    format!("[Wait failed: {err}]"),
                );
                let _ = app_for_wait.emit(
                    "command-finished",
                    CommandFinishedPayload {
                        tab_id: tab_id.clone(),
                        exit_code: None,
                        success: false,
                        stopped: was_stopped,
                    },
                );

                Err(format!("Failed while waiting for process: {err}"))
            }
        }
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[cfg(not(windows))]
/// Shell script run inside the external terminal. The user's command arrives in
/// `$PTR_COMMAND`, so it never has to be quoted into the script text.
const TERMINAL_SCRIPT: &str = r#"if [ -z "$PTR_COMMAND" ]; then exec "${SHELL:-sh}"; fi
printf '\033[1m$ %s\033[0m\n' "$PTR_COMMAND"
eval "$PTR_COMMAND"
status=$?
printf '\n[exit %s] Press Enter to close… ' "$status"
read -r _"#;

#[cfg(not(windows))]
/// How a terminal emulator is told the working folder and the program to run.
#[derive(Debug, Clone, Copy, PartialEq)]
enum TerminalStyle {
    /// `foot --working-directory=DIR sh -c …`
    Foot,
    /// `ghostty --working-directory=DIR -e sh -c …`
    Ghostty,
    /// `wezterm start --cwd DIR -- sh -c …`
    Wezterm,
    /// `kitty --directory DIR sh -c …`
    Kitty,
    /// `alacritty --working-directory DIR -e sh -c …`
    Alacritty,
    /// `konsole --workdir DIR -e sh -c …`
    Konsole,
    /// `gnome-terminal --working-directory=DIR -- sh -c …`
    GnomeTerminal,
    /// Unknown `$TERMINAL`: `TERM -e sh -c …`, folder set as the process cwd.
    Generic,
}

#[cfg(not(windows))]
const KNOWN_TERMINALS: [(&str, TerminalStyle); 7] = [
    ("foot", TerminalStyle::Foot),
    ("ghostty", TerminalStyle::Ghostty),
    ("wezterm", TerminalStyle::Wezterm),
    ("kitty", TerminalStyle::Kitty),
    ("alacritty", TerminalStyle::Alacritty),
    ("konsole", TerminalStyle::Konsole),
    ("gnome-terminal", TerminalStyle::GnomeTerminal),
];

#[cfg(not(windows))]
fn terminal_style_for(program: &str) -> TerminalStyle {
    let name = Path::new(program)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(program);
    KNOWN_TERMINALS
        .iter()
        .find(|(known, _)| *known == name)
        .map(|(_, style)| *style)
        .unwrap_or(TerminalStyle::Generic)
}

#[cfg(not(windows))]
/// Arguments that make `style` open in `dir` and run `sh -c TERMINAL_SCRIPT`.
fn terminal_args(style: TerminalStyle, dir: &str) -> Vec<String> {
    let mut args: Vec<String> = match style {
        TerminalStyle::Foot => vec![format!("--working-directory={dir}")],
        TerminalStyle::Ghostty => vec![format!("--working-directory={dir}"), "-e".into()],
        TerminalStyle::Wezterm => {
            vec!["start".into(), "--cwd".into(), dir.into(), "--".into()]
        }
        TerminalStyle::Kitty => vec!["--directory".into(), dir.into()],
        TerminalStyle::Alacritty => {
            vec!["--working-directory".into(), dir.into(), "-e".into()]
        }
        TerminalStyle::Konsole => vec!["--workdir".into(), dir.into(), "-e".into()],
        TerminalStyle::GnomeTerminal => vec![format!("--working-directory={dir}"), "--".into()],
        TerminalStyle::Generic => vec!["-e".into()],
    };
    args.extend(["sh".into(), "-c".into(), TERMINAL_SCRIPT.into()]);
    args
}

#[cfg(not(windows))]
fn find_in_path(program: &str, path: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    if program.contains('/') {
        let candidate = PathBuf::from(program);
        return candidate.is_file().then_some(candidate);
    }
    std::env::split_paths(path?)
        .map(|dir| dir.join(program))
        .find(|candidate| candidate.is_file())
}

#[cfg(not(windows))]
/// Picks `$TERMINAL` when set and installed, otherwise the first known emulator found.
fn pick_terminal(path: Option<&std::ffi::OsStr>) -> Option<(PathBuf, TerminalStyle)> {
    if let Ok(preferred) = std::env::var("TERMINAL") {
        let program = preferred.split_whitespace().next().unwrap_or_default();
        if let Some(found) = find_in_path(program, path) {
            return Some((found, terminal_style_for(program)));
        }
    }
    KNOWN_TERMINALS
        .iter()
        .find_map(|(name, style)| find_in_path(name, path).map(|found| (found, *style)))
}

/// Opens a terminal window in `folder_path`. With a `command`, it runs it there
/// (so prompts such as passwords can be answered) and waits for a key before
/// closing; without one it opens an interactive shell. Returns the terminal's name.
#[tauri::command]
fn open_in_terminal(folder_path: String, command: Option<String>) -> Result<String, String> {
    let working_dir = PathBuf::from(&folder_path);
    if !working_dir.is_dir() {
        return Err(format!("Working folder does not exist: {folder_path}"));
    }
    let command = command.unwrap_or_default().trim().to_string();
    launch_terminal(&working_dir, &folder_path, &command)
}

#[cfg(not(windows))]
fn launch_terminal(working_dir: &Path, folder_path: &str, command: &str) -> Result<String, String> {
    #[cfg(unix)]
    let path = enriched_unix_path();
    #[cfg(not(unix))]
    let path = std::env::var_os("PATH");

    let (program, style) = pick_terminal(path.as_deref()).ok_or_else(|| {
        "No terminal emulator found. Set $TERMINAL or install foot, kitty or alacritty."
            .to_string()
    })?;

    let mut cmd = Command::new(&program);
    cmd.args(terminal_args(style, folder_path))
        .current_dir(working_dir)
        .env("PTR_COMMAND", command)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(path) = path {
        cmd.env("PATH", path);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group: the terminal outlives this app and ignores its signals.
        cmd.process_group(0);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to open {}: {e}", program.display()))?;
    // Reap the terminal when it closes so it does not linger as a zombie.
    std::thread::spawn(move || {
        let _ = child.wait();
    });

    Ok(program
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| program.display().to_string()))
}

/// Batch file for Windows: running the command from a file sidesteps cmd's
/// quoting rules for `&&`, quotes and `%`, which break when passed inline.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_batch_script(folder_path: &str, command: &str) -> String {
    // In a batch file a literal percent sign must be doubled.
    let command = command.replace('%', "%%");
    format!(
        "@echo off\r\n\
         cd /d \"{folder_path}\"\r\n\
         {command}\r\n\
         echo.\r\n\
         echo [exit %ERRORLEVEL%]\r\n\
         pause\r\n\
         (goto) 2>nul & del \"%~f0\"\r\n"
    )
}

#[cfg(windows)]
fn launch_terminal(_working_dir: &Path, folder_path: &str, command: &str) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let mut cmd = Command::new("cmd");
    if command.is_empty() {
        // `start "" /D DIR cmd` opens a new console window with a shell in DIR.
        cmd.args(["/C", "start", "", "/D", folder_path, "cmd"]);
    } else {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let script = std::env::temp_dir().join(format!(
            "project-task-runner-{}-{}.cmd",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::write(&script, windows_batch_script(folder_path, command))
            .map_err(|e| format!("Failed to write {}: {e}", script.display()))?;
        cmd.arg("/C").arg("start").arg("").arg(&script);
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Failed to open a terminal: {e}"))?;
    Ok("Command Prompt".to_string())
}

/// Forcefully terminates the tab's running child process and its entire subprocess tree.
#[tauri::command]
fn stop_command(state: tauri::State<'_, AppState>, tab_id: String) -> Result<(), String> {
    terminate_tab_process(state.inner(), &tab_id)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            read_package_scripts,
            run_command,
            stop_command,
            open_in_terminal,
            git_commit,
            git_changes,
            git_ignore
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<AppState>();
                terminate_all_processes(state.inner());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "project_task_runner_test_{prefix}_{}_{}",
                std::process::id(),
                id
            ));
            fs::create_dir_all(&path).expect("create temp test directory");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn detects_lockfiles_with_expected_priority() {
        let dir = TempDirGuard::new("lockfiles");
        assert_eq!(detect_package_manager(&dir.path), "npm");

        fs::write(dir.path.join("package-lock.json"), "{}").unwrap();
        assert_eq!(detect_package_manager(&dir.path), "npm");

        fs::write(dir.path.join("bun.lockb"), "").unwrap();
        assert_eq!(detect_package_manager(&dir.path), "bun");

        fs::write(dir.path.join("yarn.lock"), "").unwrap();
        assert_eq!(detect_package_manager(&dir.path), "yarn");

        fs::write(dir.path.join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(detect_package_manager(&dir.path), "pnpm");
    }

    #[test]
    fn reads_package_scripts_and_handles_missing_scripts() {
        let dir = TempDirGuard::new("scripts");
        fs::write(dir.path.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'").unwrap();
        fs::write(
            dir.path.join("package.json"),
            r#"{"name":"demo-app","scripts":{"dev":"vite","build":"tsc && vite build"}}"#,
        )
        .unwrap();

        let res = read_package_scripts(dir.path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(res.project_name.as_deref(), Some("demo-app"));
        assert_eq!(res.package_manager, "pnpm");
        assert_eq!(res.scripts, vec!["build".to_string(), "dev".to_string()]);
        assert_eq!(res.script_commands.get("dev").map(String::as_str), Some("vite"));

        fs::write(dir.path.join("package.json"), r#"{"name":"empty-scripts"}"#).unwrap();
        let empty_res = read_package_scripts(dir.path.to_string_lossy().into_owned()).unwrap();
        assert!(empty_res.scripts.is_empty());
    }

    #[test]
    fn folder_without_package_json_is_still_usable() {
        let dir = TempDirGuard::new("missing_pkg");
        let res = read_package_scripts(dir.path.to_string_lossy().into_owned()).unwrap();
        assert!(!res.has_package_json);
        assert!(res.scripts.is_empty());
    }

    #[test]
    fn read_package_scripts_errors_on_missing_folder() {
        let dir = TempDirGuard::new("gone");
        let missing = dir.path.join("does-not-exist");
        let err = read_package_scripts(missing.to_string_lossy().into_owned()).unwrap_err();
        assert!(err.contains("not a valid folder"));
    }

    #[test]
    fn detects_git_repo_and_branch_from_parent_folder() {
        let dir = TempDirGuard::new("git");
        fs::create_dir_all(dir.path.join(".git")).unwrap();
        fs::write(dir.path.join(".git/HEAD"), "ref: refs/heads/feature/tabs\n").unwrap();
        let nested = dir.path.join("packages/app");
        fs::create_dir_all(&nested).unwrap();

        let (is_repo, branch) = detect_git(&nested);
        assert!(is_repo);
        assert_eq!(branch.as_deref(), Some("feature/tabs"));
    }

    #[test]
    fn parses_detached_git_head() {
        assert_eq!(
            parse_git_head("0123456789abcdef0123456789abcdef01234567\n").as_deref(),
            Some("detached @ 0123456")
        );
        assert_eq!(parse_git_head("garbage"), None);
    }

    #[cfg(not(windows))]
    #[test]
    fn terminal_args_put_folder_and_script_where_each_emulator_expects() {
        let foot = terminal_args(TerminalStyle::Foot, "/w");
        assert_eq!(&foot[..3], &["--working-directory=/w", "sh", "-c"]);

        let wezterm = terminal_args(TerminalStyle::Wezterm, "/w");
        assert_eq!(&wezterm[..5], &["start", "--cwd", "/w", "--", "sh"]);

        let generic = terminal_args(TerminalStyle::Generic, "/w");
        assert_eq!(&generic[..3], &["-e", "sh", "-c"]);
        assert_eq!(generic.last().map(String::as_str), Some(TERMINAL_SCRIPT));
    }

    #[cfg(not(windows))]
    #[test]
    fn terminal_style_uses_program_basename() {
        assert_eq!(terminal_style_for("/usr/bin/foot"), TerminalStyle::Foot);
        assert_eq!(terminal_style_for("kitty"), TerminalStyle::Kitty);
        assert_eq!(terminal_style_for("xterm"), TerminalStyle::Generic);
    }

    #[test]
    fn windows_batch_script_keeps_command_intact_and_escapes_percent() {
        let script = windows_batch_script(r"C:\Work\app", r#"git commit -m "50% done" && git push"#);
        assert!(script.contains("cd /d \"C:\\Work\\app\"\r\n"));
        assert!(script.contains(r#"git commit -m "50%% done" && git push"#));
        assert!(script.contains("pause"));
    }

    #[cfg(unix)]
    #[test]
    fn terminal_script_runs_command_from_env_without_quoting_issues() {
        // Stand in for the terminal: run the script with sh and feed the Enter key.
        let output = Command::new("sh")
            .args(["-c", TERMINAL_SCRIPT])
            .env("PTR_COMMAND", r#"echo "it's quoted"; exit 3"#)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .output()
            .expect("run terminal script");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("it's quoted"), "{stdout}");
    }

    #[test]
    fn commit_message_reaches_git_verbatim() {
        let dir = TempDirGuard::new("commit");
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&dir.path)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        git(&["init", "-q"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        git(&["config", "commit.gpgsign", "false"]);
        fs::write(dir.path.join("a.txt"), "a").unwrap();

        let message = "fix \"quotes\" & 'single' $(echo no) %PATH% && exit 1\n\nบรรทัดสอง";
        let mut child = build_shell_command(&dir.path, commit_command(false))
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(message.as_bytes())
            .unwrap();
        assert!(child.wait_with_output().unwrap().status.success());

        assert_eq!(git(&["log", "-1", "--format=%B"]).trim_end(), message);
    }

    #[test]
    fn progress_updates_split_on_carriage_return() {
        let output: &[u8] = b"Writing:  50%\rWriting: 100%, done.\r\nTo origin\nlast";
        let mut reader = BufReader::with_capacity(4, output);
        let mut buffer = Vec::new();
        let mut segments = Vec::new();
        loop {
            buffer.clear();
            if read_segment(&mut reader, &mut buffer, true).unwrap() == 0 {
                break;
            }
            segments.push(String::from_utf8_lossy(&buffer).into_owned());
        }
        assert_eq!(
            segments,
            ["Writing:  50%\r", "Writing: 100%, done.\r", "\n", "To origin\n", "last"]
        );
    }

    #[test]
    fn stop_command_errors_when_tab_idle() {
        let state = AppState::default();
        let err = terminate_tab_process(&state, "tab-1").unwrap_err();
        assert!(err.contains("No command is currently running"));
    }

    #[cfg(unix)]
    fn is_process_terminated(pid: libc::pid_t) -> bool {
        if unsafe { libc::kill(pid, 0) } != 0 {
            return true;
        }

        // In containerized PID namespaces where PID 1 does not immediately reap
        // reparented children, a killed grandchild enters zombie state ('Z').
        #[cfg(target_os = "linux")]
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
            return stat
                .rsplit_once(") ")
                .and_then(|(_, rest)| rest.chars().next())
                .is_some_and(|ch| matches!(ch, 'Z' | 'X'));
        }

        false
    }

    #[cfg(unix)]
    #[test]
    fn kill_process_tree_terminates_shell_and_grandchild() {
        let dir = TempDirGuard::new("pgroup");
        let mut cmd = build_shell_command(&dir.path, "sleep 30 & echo $!; wait");
        let mut child = cmd.spawn().expect("spawn test process group");
        let shell_pid = child.id();

        let stdout = child.stdout.take().expect("capture stdout");
        let mut reader = BufReader::new(stdout);
        let mut pid_line = String::new();
        reader.read_line(&mut pid_line).expect("read grandchild pid");
        let grandchild_pid: libc::pid_t = pid_line
            .trim()
            .parse()
            .expect("parse grandchild pid from shell");

        kill_process_tree(shell_pid).expect("kill process group");
        let _ = child.wait();

        let mut gone = false;
        for _ in 0..20 {
            if is_process_terminated(grandchild_pid) {
                gone = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(gone, "grandchild PID {grandchild_pid} should be terminated");
    }
}
