//! Bot display names from a session's working directory.

use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
struct BotStyle {
    name: String,
    color: Option<String>,
}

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

#[derive(Deserialize)]
#[serde(untagged)]
enum Overlay {
    Name(String),
    Style {
        name: Option<String>,
        color: Option<String>,
    },
}

impl BotMap {
    pub fn defaults() -> Self {
        Self {
            folders: HashMap::new(),
        }
    }

    pub fn configured(path: Option<&Path>, inline: Option<&str>, fallback: &Path) -> Self {
        if let Some(path) = path {
            return Self::load(path);
        }
        match inline {
            Some(value) => Self::parse(value, true).unwrap_or_else(Self::invalid),
            None => Self::load(fallback),
        }
    }

    fn invalid() -> Self {
        eprintln!("Warning: invalid bot name map, using folder titles");
        Self::defaults()
    }

    pub fn load(path: &Path) -> Self {
        match std::fs::read_to_string(path) {
            Ok(text) => Self::parse(&text, false).unwrap_or_else(Self::invalid),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::defaults(),
            Err(e) => {
                eprintln!("Warning: cannot read bot name map ({e}), using folder titles");
                Self::defaults()
            }
        }
    }

    fn parse(text: &str, inline: bool) -> Option<Self> {
        let entries: HashMap<String, Overlay> = if inline && !text.trim_start().starts_with('{') {
            text.split(',')
                .map(|pair| {
                    let (key, name) = pair.split_once('=')?;
                    Some((key.trim().to_owned(), Overlay::Name(name.to_owned())))
                })
                .collect::<Option<_>>()?
        } else {
            serde_json::from_str(text).ok()?
        };
        let mut map = Self::defaults();
        for (folder, overlay) in entries {
            let (name, color) = match overlay {
                Overlay::Name(name) => (name, None),
                Overlay::Style { name, color } => (
                    name.or_else(|| color.as_ref().map(|_| title_case_slug(&folder)))?,
                    color,
                ),
            };
            if folder.trim().is_empty()
                || folder.trim() != folder
                || folder.contains(char::is_control)
                || folder.contains(['/', '\\'])
                || name.trim().is_empty()
                || name.contains(char::is_control)
            {
                return None;
            }
            map.folders.insert(
                folder,
                BotStyle {
                    name: name.trim().to_owned(),
                    color: color.and_then(|c| valid_color(&c)),
                },
            );
        }
        Some(map)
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
                let main = main_repo_folder(&repo_path);
                let folder = main.as_deref().unwrap_or(first);
                let style = self
                    .folders
                    .get(first)
                    .or_else(|| self.style_for_folder(folder))
                    .or_else(|| {
                        if self.folders.is_empty() {
                            return None;
                        }
                        repo_slug_from_git(&repo_path).and_then(|slug| self.folders.get(&slug))
                    });
                let bot = style.map_or_else(|| title_case_slug(folder), |s| s.name.clone());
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
        let bot = main_repo_folder(Path::new(cwd)).unwrap_or(bot);
        let style = self.folders.get(&bot);
        BotName {
            bot: style.map_or_else(|| title_case_slug(&bot), |s| s.name.clone()),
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
    /// e.g. `web-app-preview` -> `web-app`. Keeps scratch worktrees under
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

/// First folder under `workspace` -> mapped display name, using folder titles.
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
    fn folder_titles_and_overrides() {
        for (dir, want) in [
            ("api-server", "Api Server"),
            ("web-app", "Web App"),
            ("docs-bot", "Docs Bot"),
            ("grokagatchi", "Grokagatchi"),
        ] {
            assert_eq!(name(&format!("/workspace/{dir}")).0, want);
        }
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bots.json");
        std::fs::write(&file, r#"{"web-app":"Site"}"#).unwrap();
        for (path, inline, want) in [
            (Some(file.as_path()), Some("web-app=UI"), "Site"),
            (None, Some("web-app=UI,docs-bot=Docs"), "UI"),
            (None, Some(r#"{"web-app":"JSON"}"#), "JSON"),
            (None, None, "Site"),
            (None, Some("bad"), "Web App"),
            (None, Some("web-app=  "), "Web App"),
        ] {
            let map = BotMap::configured(path, inline, &file);
            assert_eq!(map.bot_for_repo_slug("web-app"), want);
            assert_eq!(
                map.resolve(
                    "/Users/example/code/web-app",
                    Path::new("/Users/example/code")
                )
                .bot,
                want
            );
        }
    }

    #[test]
    fn scratch_worktree_folders_map_to_their_bot() {
        let map = BotMap::parse("web-app=Site", true).unwrap();
        assert_eq!(
            map.resolve("/workspace/web-app-preview", Path::new("/workspace"))
                .bot,
            "Site"
        );
        assert_eq!(
            map.resolve("/workspace/web-appv2", Path::new("/workspace"))
                .bot,
            "Web Appv2"
        );
    }

    #[test]
    fn linked_worktree_uses_main_repo_folder() {
        let root = std::env::temp_dir().join(format!("naming-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let main_git = root.join("api-server/.git");
        let wt_meta = main_git.join("worktrees/odd-name");
        std::fs::create_dir_all(&wt_meta).unwrap();
        std::fs::write(wt_meta.join("commondir"), "../..\n").unwrap();
        let wt = root.join("odd-name");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_meta.display())).unwrap();
        let b = bot_name(&wt.join("src").to_string_lossy(), &root);
        assert_eq!(b.bot, "Api Server");
        assert_eq!(b.worktree.as_deref(), Some("src"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn exposes_worktree() {
        assert_eq!(
            name("/workspace/api-server/wt-live-tree"),
            ("Api Server".into(), Some("wt-live-tree".into()))
        );
        assert_eq!(
            name("/workspace/docs-bot/a/b"),
            ("Docs Bot".into(), Some("a/b".into()))
        );
    }

    #[test]
    fn unknown_folder_uses_folder_name() {
        assert_eq!(
            name("/workspace/definitely-unknown-zzzz/wt-x"),
            ("Definitely Unknown Zzzz".into(), Some("wt-x".into()))
        );
    }

    #[test]
    fn repo_slug_maps_grokagatchi_and_title_case() {
        let map = BotMap::defaults();
        assert_eq!(map.bot_for_repo_slug("grokagatchi"), "Grokagatchi");
        assert_eq!(map.bot_for_repo_slug("my-bot"), "My Bot");
    }

    #[test]
    fn git_remote_slug_can_map_a_clone() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("renamed-checkout");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(
            repo.join(".git/config"),
            "[remote \"origin\"]\n\turl = git@github.com:example/sample-app.git\n",
        )
        .unwrap();
        let map = BotMap::parse("sample-app=Sample", true).unwrap();
        let got = map.resolve(&repo.join("wt-feature").to_string_lossy(), dir.path());
        assert_eq!(got.bot, "Sample");
        assert_eq!(got.worktree.as_deref(), Some("wt-feature"));
    }

    #[test]
    fn outside_workspace_uses_basename() {
        assert_eq!(name("/tmp"), ("Tmp".into(), None));
        assert_eq!(name("/home/box/proj"), ("Proj".into(), None));
        assert_eq!(name("/workspacex/foo"), ("Foo".into(), None));
    }

    #[test]
    fn file_overrides_name_and_color_and_keeps_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bots.json");
        std::fs::write(
            &path,
            "{\"api-server\":{\"name\":\"Api Desk\",\"color\":\"#0Af\"},\"new-bot\":{\"name\":\"New Bot\",\"color\":\"nope\"}}",
        )
        .unwrap();
        let map = BotMap::load(&path);
        let api = map.resolve("/workspace/api-server/wt", Path::new("/workspace"));
        assert_eq!(api.bot, "Api Desk");
        assert_eq!(api.color.as_deref(), Some("#0af"));
        assert_eq!(api.worktree.as_deref(), Some("wt"));
        let docs = map.resolve("/workspace/docs-bot", Path::new("/workspace"));
        assert_eq!(docs.bot, "Docs Bot");
        assert_eq!(docs.color, None);
        let new_bot = map.resolve("/workspace/new-bot", Path::new("/workspace"));
        assert_eq!(new_bot.bot, "New Bot");
        assert_eq!(new_bot.color, None);
        let broken = dir.path().join("bad.json");
        std::fs::write(&broken, "not json").unwrap();
        assert_eq!(
            BotMap::load(&broken)
                .resolve("/workspace/api-server", Path::new("/workspace"))
                .bot,
            "Api Server"
        );
        assert_eq!(
            BotMap::load(&dir.path().join("missing.json"))
                .resolve("/workspace/web-app", Path::new("/workspace"))
                .bot,
            "Web App"
        );
    }
}
