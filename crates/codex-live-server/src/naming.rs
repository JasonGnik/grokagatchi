//! Bot display names from a session's working directory.
//!
//! The built-in folder map is the default. A user file (`BOTS_PATH`, otherwise
//! `<config dir>/codex-live/bots.json`) overlays `{folder: {name, color}}`.

use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
struct BotStyle {
    name: String,
    color: Option<String>,
}

const BOT_NAMES: &[(&str, &str)] = &[
    ("design-studio", "Design Studio"),
    ("career-agent", "Career Agent"),
    ("redwood-rag", "Redwood RAG"),
    ("redwood-rag-work", "Redwood RAG"),
    ("dyson-swarm", "Dyson Swarm"),
    ("music-makers", "Music Makers"),
    ("smb-outreach", "SMB Outreach"),
    ("kardashev-clock", "Kardashev Clock"),
    ("grokagatchi", "Grokagatchi"),
    ("codex-live", "Grokagatchi"),
    ("codex-big-build", "Grokagatchi"),
    ("codex-live-repo", "Grokagatchi"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotName {
    pub bot: String,
    pub worktree: Option<String>,
    pub color: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotMap {
    folders: HashMap<String, BotStyle>,
}

#[derive(Debug, Deserialize)]
struct Overlay {
    name: Option<String>,
    color: Option<String>,
}

impl BotMap {
    pub fn defaults() -> Self {
        let folders = BOT_NAMES
            .iter()
            .map(|(dir, name)| {
                (
                    (*dir).to_string(),
                    BotStyle {
                        name: (*name).to_string(),
                        color: None,
                    },
                )
            })
            .collect();
        Self { folders }
    }

    /// Missing or unreadable file keeps the defaults. Invalid JSON keeps the defaults.
    pub fn load(path: &Path) -> Self {
        let mut map = Self::defaults();
        let Ok(text) = std::fs::read_to_string(path) else {
            return map;
        };
        let Ok(over) = serde_json::from_str::<HashMap<String, Overlay>>(&text) else {
            return map;
        };
        for (folder, overlay) in over {
            let name = overlay
                .name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    map.folders
                        .get(&folder)
                        .map(|s| s.name.clone())
                        .unwrap_or_else(|| folder.clone())
                });
            map.folders.insert(
                folder,
                BotStyle {
                    name,
                    color: overlay.color.and_then(|c| valid_color(&c)),
                },
            );
        }
        map
    }

    /// First folder under `workspace` -> mapped display name (else the folder name);
    /// cwd outside `workspace` -> its basename. Compared as slash-separated text so the
    /// same cwd string resolves on Windows and Unix.
    pub fn resolve(&self, cwd: &str, workspace: &Path) -> BotName {
        let cwd_s = slash(cwd);
        let ws = slash(&workspace.to_string_lossy());
        if cwd_s == ws || cwd_s.starts_with(&(ws.clone() + "/")) {
            let rest = cwd_s[ws.len()..].trim_start_matches('/');
            let mut parts = rest.split('/').filter(|p| !p.is_empty());
            if let Some(first) = parts.next() {
                let repo_path = Path::new(&ws).join(first);
                let remote_style =
                    repo_slug_from_git(&repo_path).and_then(|slug| self.folders.get(&slug));
                let style = self
                    .folders
                    .get(first)
                    .or_else(|| {
                        main_repo_folder(&repo_path).and_then(|main| self.style_for_folder(&main))
                    })
                    .or(remote_style)
                    .or_else(|| self.prefix_style(first));
                let bot = style
                    .map(|s| s.name.clone())
                    .unwrap_or_else(|| first.to_string());
                let color = style.and_then(|s| s.color.clone());
                let tail: Vec<&str> = parts.collect();
                let worktree = (!tail.is_empty()).then(|| tail.join("/"));
                return BotName {
                    bot,
                    worktree,
                    color,
                };
            }
        }
        let bot = Path::new(cwd)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| cwd.to_string());
        let style = self.folders.get(&bot);
        BotName {
            bot: style.map_or(bot, |s| s.name.clone()),
            worktree: None,
            color: style.and_then(|s| s.color.clone()),
        }
    }

    fn style_for_folder(&self, folder: &str) -> Option<&BotStyle> {
        self.folders
            .get(folder)
            .or_else(|| self.prefix_style(folder))
    }

    /// Longest mapped folder that `folder` extends with a `-` or `_` suffix,
    /// e.g. `grokagatchi-v011` -> `grokagatchi`. Keeps scratch worktrees under
    /// the bot that owns them instead of minting a fake bot.
    fn prefix_style(&self, folder: &str) -> Option<&BotStyle> {
        self.folders
            .iter()
            .filter(|(key, _)| {
                folder.len() > key.len()
                    && folder.starts_with(key.as_str())
                    && matches!(folder.as_bytes()[key.len()], b'-' | b'_')
            })
            .max_by_key(|(key, _)| key.len())
            .map(|(_, style)| style)
    }

    /// Repo short name (folder) -> display bot title for cloud grouping.
    pub fn bot_for_repo_slug(&self, slug: &str) -> String {
        let slug = slug.trim().trim_end_matches(".git");
        if slug.is_empty() {
            return "Unknown".into();
        }
        if let Some(style) = self.folders.get(slug) {
            return style.name.clone();
        }
        if let Some(base) = slug.strip_suffix("-work") {
            return self.bot_for_repo_slug(base);
        }
        title_case_slug(slug)
    }
}

/// The `.git` directory holding the repo config. For a linked worktree the
/// `.git` file points at `<main>/.git/worktrees/<name>`, whose `commondir`
/// names the main repo's `.git`.
fn git_common_dir(repo: &Path) -> Option<PathBuf> {
    let git = repo.join(".git");
    if git.is_dir() {
        return Some(git);
    }
    let text = std::fs::read_to_string(&git).ok()?;
    let dir = text.trim().strip_prefix("gitdir:")?.trim();
    let gitdir = if Path::new(dir).is_absolute() {
        PathBuf::from(dir)
    } else {
        repo.join(dir)
    };
    match std::fs::read_to_string(gitdir.join("commondir")) {
        Ok(common) => {
            let common = common.trim();
            Some(if Path::new(common).is_absolute() {
                PathBuf::from(common)
            } else {
                gitdir.join(common)
            })
        }
        Err(_) => Some(gitdir),
    }
}

/// Folder name of the main repository when `repo` is a linked worktree.
fn main_repo_folder(repo: &Path) -> Option<String> {
    if repo.join(".git").is_dir() {
        return None;
    }
    let common = git_common_dir(repo)?;
    let common = std::fs::canonicalize(&common).unwrap_or(common);
    let main = if common.file_name()? == ".git" {
        common.parent()?
    } else {
        common.as_path()
    };
    main.file_name()
        .map(|s| s.to_string_lossy().trim_end_matches(".git").to_string())
        .filter(|s| !s.is_empty())
}

fn repo_slug_from_git(repo: &Path) -> Option<String> {
    let config = git_common_dir(repo)?.join("config");
    let text = std::fs::read_to_string(config).ok()?;
    text.lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix("url =").map(str::trim))
        .and_then(remote_slug)
}

fn remote_slug(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let last = trimmed.rsplit(['/', ':']).next()?.trim();
    (!last.is_empty()).then(|| last.to_string())
}

fn title_case_slug(slug: &str) -> String {
    slug.split(['-', '_'])
        .filter(|p| !p.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().chain(chars).collect(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn slash(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_string()
}

fn valid_color(color: &str) -> Option<String> {
    let bytes = color.as_bytes();
    if bytes.first() != Some(&b'#') {
        return None;
    }
    let hex = &color[1..];
    if matches!(hex.len(), 3 | 6) && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(color.to_ascii_lowercase())
    } else {
        None
    }
}

/// First folder under `workspace` -> mapped display name, using the built-in map.
pub fn bot_name(cwd: &str, workspace: &Path) -> BotName {
    BotMap::defaults().resolve(cwd, workspace)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(cwd: &str) -> (String, Option<String>) {
        let b = bot_name(cwd, Path::new("/workspace"));
        (b.bot, b.worktree)
    }

    #[test]
    fn maps_known_folders() {
        for (dir, want) in BOT_NAMES {
            assert_eq!(name(&format!("/workspace/{dir}")).0, *want);
        }
    }

    #[test]
    fn scratch_worktree_folders_map_to_their_bot() {
        assert_eq!(name("/workspace/grokagatchi-v011").0, "Grokagatchi");
        assert_eq!(
            name("/workspace/grokagatchi-smoke-fix/app").0,
            "Grokagatchi"
        );
        assert_eq!(name("/workspace/codex-big-build").0, "Grokagatchi");
        assert_eq!(name("/workspace/career-agent-wt2").0, "Career Agent");
        assert_eq!(name("/workspace/grokagatchiv2").0, "grokagatchiv2");
    }

    #[test]
    fn linked_worktree_uses_main_repo_folder() {
        let root = std::env::temp_dir().join(format!("naming-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let main_git = root.join("career-agent/.git");
        let wt_meta = main_git.join("worktrees/odd-name");
        std::fs::create_dir_all(&wt_meta).unwrap();
        std::fs::write(wt_meta.join("commondir"), "../..\n").unwrap();
        let wt = root.join("odd-name");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_meta.display())).unwrap();
        let b = bot_name(&wt.join("src").to_string_lossy(), &root);
        assert_eq!(b.bot, "Career Agent");
        assert_eq!(b.worktree.as_deref(), Some("src"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn exposes_worktree() {
        assert_eq!(
            name("/workspace/career-agent/wt-sidebar-gaps"),
            ("Career Agent".into(), Some("wt-sidebar-gaps".into()))
        );
        assert_eq!(
            name("/workspace/redwood-rag-work/a/b"),
            ("Redwood RAG".into(), Some("a/b".into()))
        );
    }

    #[test]
    fn unknown_folder_uses_folder_name() {
        assert_eq!(
            name("/workspace/definitely-unknown-zzzz/wt-x"),
            ("definitely-unknown-zzzz".into(), Some("wt-x".into()))
        );
    }

    #[test]
    fn repo_slug_maps_grokagatchi_and_title_case() {
        let map = BotMap::defaults();
        assert_eq!(map.bot_for_repo_slug("grokagatchi"), "Grokagatchi");
        assert_eq!(map.bot_for_repo_slug("codex-live"), "Grokagatchi");
        assert_eq!(map.bot_for_repo_slug("codex-big-build"), "Grokagatchi");
        assert_eq!(map.bot_for_repo_slug("codex-live-repo"), "Grokagatchi");
        assert_eq!(map.bot_for_repo_slug("my-bot"), "My Bot");
    }

    #[test]
    fn git_remote_slug_can_map_a_clone() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("renamed-checkout");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(
            repo.join(".git/config"),
            "[remote \"origin\"]\n\turl = git@github.com:JasonGnik/codex-live.git\n",
        )
        .unwrap();
        let map = BotMap::defaults();
        let got = map.resolve(&repo.join("wt-feature").to_string_lossy(), dir.path());
        assert_eq!(got.bot, "Grokagatchi");
        assert_eq!(got.worktree.as_deref(), Some("wt-feature"));
    }

    #[test]
    fn outside_workspace_uses_basename() {
        assert_eq!(name("/tmp"), ("tmp".into(), None));
        assert_eq!(name("/home/box/proj"), ("proj".into(), None));
        assert_eq!(name("/workspacex/foo"), ("foo".into(), None));
    }

    #[test]
    fn file_overrides_name_and_color_and_keeps_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bots.json");
        std::fs::write(
            &path,
            "{\"career-agent\":{\"name\":\"Career Desk\",\"color\":\"#0Af\"},\"new-bot\":{\"name\":\"New Bot\",\"color\":\"nope\"}}",
        )
        .unwrap();
        let map = BotMap::load(&path);
        let career = map.resolve("/workspace/career-agent/wt", Path::new("/workspace"));
        assert_eq!(career.bot, "Career Desk");
        assert_eq!(career.color.as_deref(), Some("#0af"));
        assert_eq!(career.worktree.as_deref(), Some("wt"));
        let redwood = map.resolve("/workspace/redwood-rag-work", Path::new("/workspace"));
        assert_eq!(redwood.bot, "Redwood RAG");
        assert_eq!(redwood.color, None);
        let new_bot = map.resolve("/workspace/new-bot", Path::new("/workspace"));
        assert_eq!(new_bot.bot, "New Bot");
        assert_eq!(new_bot.color, None);
        let broken = dir.path().join("bad.json");
        std::fs::write(&broken, "not json").unwrap();
        assert_eq!(
            BotMap::load(&broken)
                .resolve("/workspace/career-agent", Path::new("/workspace"))
                .bot,
            "Career Agent"
        );
        assert_eq!(
            BotMap::load(&dir.path().join("missing.json"))
                .resolve("/workspace/dyson-swarm", Path::new("/workspace"))
                .bot,
            "Dyson Swarm"
        );
    }
}
