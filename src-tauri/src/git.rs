//! What `git add -A` would commit, and adding entries to `.gitignore`.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// One row of the commit popup's file list.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChange {
    /// Relative to the repository root; ends in `/` when a whole folder is one row.
    pub path: String,
    /// Two-letter porcelain status, e.g. `??`, `A `, ` M`.
    pub status: String,
    /// Present in the last commit, so `.gitignore` has no effect on it.
    pub tracked: bool,
    /// Why this probably should not be committed.
    pub warning: Option<String>,
    /// Number of files behind this row.
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChanges {
    pub total: usize,
    /// Warned rows come first.
    pub files: Vec<GitChange>,
}

const LARGE_FILE_BYTES: u64 = 5 * 1024 * 1024;
const GENERATED_FOLDERS: [&str; 5] = ["node_modules", "dist", "target", "__pycache__", ".venv"];

/// Runs git directly (no shell), so paths need no quoting.
fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(dir).stdin(Stdio::null());

    #[cfg(unix)]
    if let Some(path) = crate::enriched_unix_path() {
        cmd.env("PATH", path);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().map_err(|e| format!("Failed to run git: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(output.stdout)
}

fn repo_root(dir: &Path) -> Result<PathBuf, String> {
    let out = git(dir, &["rev-parse", "--show-toplevel"])?;
    Ok(PathBuf::from(
        String::from_utf8_lossy(&out).trim_end_matches(['\r', '\n']),
    ))
}

/// `web/node_modules/a/b.js` → `web/node_modules/`.
fn generated_folder(path: &str) -> Option<&str> {
    let mut end = 0;
    for part in path.split_inclusive('/') {
        end += part.len();
        if part
            .strip_suffix('/')
            .is_some_and(|name| GENERATED_FOLDERS.contains(&name))
        {
            return Some(&path[..end]);
        }
    }
    None
}

fn file_warning(root: &Path, path: &str) -> Option<&'static str> {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();

    let is_env = name.ends_with(".env") || (name.starts_with(".env.") && name != ".env.example");
    let is_key = name.ends_with(".pem")
        || name.ends_with(".key")
        || ((name.starts_with("id_rsa") || name.starts_with("id_ed25519"))
            && !name.ends_with(".pub"));

    if is_env || is_key {
        Some("Looks like a secret")
    } else if name.ends_with(".log") {
        Some("Log file")
    } else if name == ".ds_store" || name == "thumbs.db" {
        Some("System junk file")
    } else if std::fs::metadata(root.join(path)).is_ok_and(|m| m.len() > LARGE_FILE_BYTES) {
        Some("Larger than 5 MB")
    } else {
        None
    }
}

/// Lists what `git add -A` would commit.
pub fn changes(dir: &Path) -> Result<GitChanges, String> {
    let root = repo_root(dir)?;
    let out = git(
        &root,
        &[
            // A background refresh must not take the index lock from a running command.
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
        ],
    )?;
    let text = String::from_utf8_lossy(&out);

    let mut total = 0;
    let mut files: Vec<GitChange> = Vec::new();
    let mut folder_rows: HashMap<(String, bool), usize> = HashMap::new();
    let mut records = text.split('\0');

    while let Some(record) = records.next() {
        let (Some(status), Some(path)) = (record.get(..2), record.get(3..)) else {
            continue;
        };
        // A rename or copy is followed by a record holding the original path.
        if status.contains(['R', 'C']) {
            records.next();
        }
        total += 1;

        let tracked = status != "??" && !status.starts_with('A');
        // Committing a deletion is never the risky part.
        let deleted = status.contains('D');

        if let Some(folder) = generated_folder(path).filter(|_| !deleted) {
            match folder_rows.get(&(folder.to_string(), tracked)) {
                Some(&index) => files[index].count += 1,
                None => {
                    folder_rows.insert((folder.to_string(), tracked), files.len());
                    files.push(GitChange {
                        path: folder.to_string(),
                        status: status.to_string(),
                        tracked,
                        warning: Some("Dependency or build folder".to_string()),
                        count: 1,
                    });
                }
            }
            continue;
        }

        let warning = if deleted {
            None
        } else {
            file_warning(&root, path)
        };
        files.push(GitChange {
            path: path.to_string(),
            status: status.to_string(),
            tracked,
            warning: warning.map(str::to_string),
            count: 1,
        });
    }

    files.sort_by_key(|file| file.warning.is_none());
    Ok(GitChanges { total, files })
}

/// A `.gitignore` line that matches exactly `path`, anchored at the repository root.
fn ignore_pattern(path: &str) -> String {
    let mut pattern = String::from("/");
    for c in path.chars() {
        if matches!(c, '\\' | '*' | '?' | '[') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    // Git drops unescaped trailing spaces.
    let trimmed = pattern.trim_end_matches(' ').len();
    let spaces = pattern.len() - trimmed;
    pattern.truncate(trimmed);
    pattern.push_str(&"\\ ".repeat(spaces));
    pattern
}

/// Adds `path` (relative to the repository root) to the root `.gitignore`, and
/// unstages it so an earlier `git add` does not commit it anyway.
pub fn ignore(dir: &Path, path: &str) -> Result<(), String> {
    if path.is_empty() || path.contains(['\n', '\r', '\0']) {
        return Err("This path cannot be written to .gitignore".to_string());
    }
    let root = repo_root(dir)?;

    if !path.ends_with('/') {
        // Fails in a repository with no commits yet, where nothing is tracked.
        let committed = git(
            &root,
            &["--literal-pathspecs", "ls-tree", "--name-only", "HEAD", "--", path],
        )
        .unwrap_or_default();
        if !committed.is_empty() {
            return Err(format!(
                "{path} is already committed, so .gitignore has no effect on it"
            ));
        }
    }

    let file = root.join(".gitignore");
    let mut body = match std::fs::read_to_string(&file) {
        Ok(body) => body,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(format!("Failed to read .gitignore: {err}")),
    };
    let pattern = ignore_pattern(path);
    if !body.lines().any(|line| line == pattern) {
        if !body.is_empty() && !body.ends_with('\n') {
            body.push('\n');
        }
        body.push_str(&pattern);
        body.push('\n');
        std::fs::write(&file, body).map_err(|e| format!("Failed to write .gitignore: {e}"))?;
    }

    // `reset` needs the index lock, so only run it when something is staged.
    let staged = git(
        &root,
        &["--literal-pathspecs", "diff", "--cached", "--name-only", "--", path],
    )?;
    if !staged.is_empty() {
        git(&root, &["--literal-pathspecs", "reset", "-q", "--", path])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Repo(PathBuf);

    impl Repo {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "ptr_git_test_{}_{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            let repo = Repo(path);
            repo.git(&["init", "-q"]);
            repo.git(&["config", "user.name", "Test"]);
            repo.git(&["config", "user.email", "test@example.invalid"]);
            repo.git(&["config", "commit.gpgsign", "false"]);
            // Keep the developer's global ignore rules out of the results.
            repo.git(&["config", "core.excludesFile", ""]);
            repo
        }

        fn git(&self, args: &[&str]) -> String {
            let out = Command::new("git")
                .args(args)
                .current_dir(&self.0)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).into_owned()
        }

        fn write(&self, path: &str, body: &str) {
            let full = self.0.join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, body).unwrap();
        }

        /// Row paths, sorted so tests do not depend on warning order.
        fn paths(&self) -> Vec<String> {
            let mut paths: Vec<String> = changes(&self.0)
                .unwrap()
                .files
                .into_iter()
                .map(|f| f.path)
                .collect();
            paths.sort();
            paths
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn warns_about_risky_files_and_lists_them_first() {
        let repo = Repo::new();
        for path in [
            "a.txt",
            ".env",
            ".env.local",
            ".env.example",
            "certs/server.pem",
            "id_ed25519",
            "id_ed25519.pub",
            "debug.log",
            "deploy/docker.local.env",
            "deploy/docker.local.env.example",
        ] {
            repo.write(path, "x");
        }
        repo.write("big.bin", &"x".repeat(5 * 1024 * 1024 + 1));

        let result = changes(&repo.0).unwrap();
        assert_eq!(result.total, 11);
        let mut warned: Vec<&str> = result
            .files
            .iter()
            .filter(|f| f.warning.is_some())
            .map(|f| f.path.as_str())
            .collect();
        warned.sort();
        assert_eq!(
            warned,
            [
                ".env",
                ".env.local",
                "big.bin",
                "certs/server.pem",
                "debug.log",
                "deploy/docker.local.env",
                "id_ed25519"
            ]
        );
        assert!(result.files[..7].iter().all(|f| f.warning.is_some()));
    }

    #[test]
    fn collapses_a_dependency_folder_into_one_row_and_ignores_it_whole() {
        let repo = Repo::new();
        for i in 0..40 {
            repo.write(&format!("web/node_modules/pkg/{i}.js"), "x");
        }
        repo.write("web/main.js", "x");

        let result = changes(&repo.0).unwrap();
        assert_eq!(result.total, 41);
        assert_eq!(result.files.len(), 2);
        assert_eq!(result.files[0].path, "web/node_modules/");
        assert_eq!(result.files[0].count, 40);

        ignore(&repo.0, "web/node_modules/").unwrap();
        assert_eq!(repo.paths(), [".gitignore", "web/main.js"]);
    }

    #[test]
    fn ignoring_a_staged_new_file_unstages_it() {
        let repo = Repo::new();
        repo.write(".env", "SECRET=1");
        repo.git(&["add", "-A"]);

        let row = changes(&repo.0).unwrap().files.remove(0);
        assert!(!row.tracked, "staged but never committed");

        ignore(&repo.0, ".env").unwrap();
        assert_eq!(repo.paths(), [".gitignore"]);
        assert!(repo.0.join(".env").is_file(), "the file itself is kept");
    }

    #[test]
    fn committed_files_are_reported_as_tracked_and_refused() {
        let repo = Repo::new();
        repo.write(".env", "SECRET=1");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-qm", "oops"]);
        repo.write(".env", "SECRET=2");

        let row = changes(&repo.0).unwrap().files.remove(0);
        assert!(row.tracked);
        assert!(ignore(&repo.0, ".env").is_err());
    }

    #[test]
    fn ignore_pattern_matches_only_that_file() {
        let repo = Repo::new();
        repo.write("a[1].log", "x");
        repo.write("a1.log", "x");
        repo.write("sub/a[1].log", "x");
        repo.write("my notes ไทย.log", "x");

        ignore(&repo.0, "a[1].log").unwrap();
        ignore(&repo.0, "my notes ไทย.log").unwrap();
        assert_eq!(repo.paths(), [".gitignore", "a1.log", "sub/a[1].log"]);
    }

    #[test]
    fn ignoring_an_unstaged_file_works_despite_a_stale_index_lock() {
        let repo = Repo::new();
        repo.write(".env", "x");
        repo.write(".git/index.lock", "");

        ignore(&repo.0, ".env").unwrap();
        assert_eq!(repo.paths(), [".gitignore"]);
    }

    #[test]
    fn appending_keeps_the_last_rule_intact() {
        let repo = Repo::new();
        repo.write(".gitignore", "dist");
        repo.write(".env", "x");

        ignore(&repo.0, ".env").unwrap();
        assert_eq!(
            fs::read_to_string(repo.0.join(".gitignore")).unwrap(),
            "dist\n/.env\n"
        );
    }

    #[test]
    fn works_from_a_subfolder_using_the_root_gitignore() {
        let repo = Repo::new();
        repo.write("sub/.env", "x");

        ignore(&repo.0.join("sub"), "sub/.env").unwrap();
        assert!(repo.0.join(".gitignore").is_file());
        assert_eq!(repo.paths(), [".gitignore"]);
    }

    #[test]
    fn renamed_files_produce_one_row() {
        let repo = Repo::new();
        repo.write("old.txt", "same content");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-qm", "init"]);
        repo.git(&["mv", "old.txt", "new.txt"]);

        assert_eq!(repo.paths(), ["new.txt"]);
    }
}
