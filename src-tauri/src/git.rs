//! Local git repositories as a watering source: the page asks which repos live in ~/dev
//! and, every few minutes, for the commits made in each connected one since it was
//! connected. Only `git log` and `git config`/`git remote` are run, read-only, with no shell.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

/// Folder under the home folder where the repos live.
const REPOS_FOLDER: &str = "dev";
/// Most commits read per check.
const MAX_COMMITS: &str = "200";

#[derive(Serialize)]
pub struct RepoInfo {
    pub name: String,
    pub path: String,
}

#[derive(Serialize)]
pub struct RepoLog {
    /// Raw `git log` output: fields split by U+001F, commits by U+001E.
    pub log: String,
    /// URL of the `origin` remote ('' if none), to link each commit on GitHub.
    pub remote: String,
    /// Whose commits were read (`user.email` of the repo), '' = everybody's.
    pub author: String,
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "No encuentro tu carpeta de usuario.".to_string())
}

fn is_repo(dir: &Path) -> bool {
    dir.is_dir() && dir.join(".git").exists()
}

/// `~/x` → home/x. Then it must be an existing folder with a `.git` inside.
pub fn resolve_repo(path: &str) -> Result<PathBuf, String> {
    let text = path.trim();
    if text.is_empty() {
        return Err("Falta la carpeta del repo.".into());
    }
    let raw = match text.strip_prefix("~/") {
        Some(rest) => home()?.join(rest),
        None if text == "~" => home()?,
        None => PathBuf::from(text),
    };
    if !raw.is_absolute() {
        return Err("La carpeta debe ser una ruta completa (por ejemplo ~/dev/mi-app).".into());
    }
    let dir = raw.canonicalize().map_err(|_| format!("No encuentro la carpeta {text}."))?;
    if !is_repo(&dir) {
        return Err(format!("{text} no es un repo de git (no tiene carpeta .git)."));
    }
    Ok(dir)
}

/// A date for `--since`: only digits and the characters of an ISO date.
pub fn is_safe_since(since: &str) -> bool {
    !since.is_empty() && since.len() <= 40 && since.chars().all(|c| c.is_ascii_digit() || "-:.TZ+".contains(c))
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    // Finder-launched apps have a short PATH; /usr/bin/git is always there on macOS.
    let program = if Path::new("/usr/bin/git").exists() { "/usr/bin/git" } else { "git" };
    let output = Command::new(program)
        .arg("-C")
        .arg(dir)
        // Never run hooks or helpers that a repo's own config could name.
        .args(["-c", "core.fsmonitor=false", "-c", "core.pager=cat"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("No se pudo ejecutar git: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// Code editors tried, in order, to open a repo folder; Finder if none is installed.
const EDITORS: [&str; 5] = ["Visual Studio Code", "Cursor", "Zed", "Sublime Text", "Nova"];

/// The first installed editor (in /Applications or ~/Applications), if any.
fn installed_editor() -> Option<(String, PathBuf)> {
    let home = home().ok();
    EDITORS.iter().find_map(|name| {
        let app = format!("{name}.app");
        let mut places = vec![PathBuf::from("/Applications").join(&app)];
        if let Some(home) = &home {
            places.push(home.join("Applications").join(&app));
        }
        places.into_iter().find(|p| p.exists()).map(|p| (name.to_string(), p))
    })
}

/// Opens the repo folder in your code editor, or in Finder. Returns where it opened.
pub fn open_repo(path: &str) -> Result<String, String> {
    let dir = resolve_repo(path)?;
    let (label, mut command) = match installed_editor() {
        Some((name, app)) => {
            let mut c = Command::new("/usr/bin/open");
            c.arg("-a").arg(app);
            (name, c)
        }
        None => ("Finder".to_string(), Command::new("/usr/bin/open")),
    };
    let status = command.arg(&dir).status().map_err(|e| format!("No se pudo abrir la carpeta: {e}"))?;
    if status.success() {
        Ok(label)
    } else {
        Err("No se pudo abrir la carpeta.".into())
    }
}

/// Repos directly inside ~/dev, sorted by name.
pub fn list_repos() -> Result<Vec<RepoInfo>, String> {
    let base = home()?.join(REPOS_FOLDER);
    let entries = std::fs::read_dir(&base).map_err(|_| format!("No encuentro la carpeta ~/{REPOS_FOLDER}."))?;
    let mut repos: Vec<RepoInfo> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| is_repo(path))
        .filter_map(|path| {
            let name = path.file_name()?.to_string_lossy().into_owned();
            (!name.starts_with('.')).then(|| RepoInfo { name, path: path.to_string_lossy().into_owned() })
        })
        .collect();
    repos.sort_by_key(|repo| repo.name.to_lowercase());
    Ok(repos)
}

/// Commits on local branches since `since`, made by the repo's own user (user.email) when set.
pub fn recent_commits(path: &str, since: &str) -> Result<RepoLog, String> {
    if !is_safe_since(since) {
        return Err("Fecha no válida.".into());
    }
    let dir = resolve_repo(path)?;
    let author = git(&dir, &["config", "user.email"]).map(|s| s.trim().to_string()).unwrap_or_default();
    let since_arg = format!("--since={since}");
    let mut args = vec!["log", "--branches", "--no-merges", "-n", MAX_COMMITS, since_arg.as_str(), "--format=%H%x1f%aI%x1f%an%x1f%s%x1e"];
    let author_arg = format!("--author={author}");
    if !author.is_empty() {
        args.extend(["--fixed-strings", author_arg.as_str()]);
    }
    let log = match git(&dir, &args) {
        Ok(log) => log,
        // A brand-new repo without commits yet.
        Err(e) if e.contains("does not have any commits") => String::new(),
        Err(e) => return Err(format!("git log falló: {e}")),
    };
    let remote = git(&dir, &["remote", "get-url", "origin"]).map(|s| s.trim().to_string()).unwrap_or_default();
    Ok(RepoLog { log, remote, author })
}

#[cfg(test)]
mod tests {
    use super::is_safe_since;

    #[test]
    fn accepts_iso_dates_only() {
        assert!(is_safe_since("2026-12-10T21:00:00.000Z"));
        assert!(is_safe_since("2026-12-10T22:00:00+01:00"));
        assert!(!is_safe_since(""));
        assert!(!is_safe_since("2026-12-10 --exec=rm"));
        assert!(!is_safe_since("yesterday"));
    }
}
