//! Resolve the session project before applying optional display styles.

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
    pub origin_key: Option<String>,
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
        eprintln!("Warning: invalid bot name map, using project titles");
        Self::defaults()
    }

    pub fn load(path: &Path) -> Self {
        match std::fs::read_to_string(path) {
            Ok(text) => Self::parse(&text, false).unwrap_or_else(Self::invalid),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::defaults(),
            Err(e) => {
                eprintln!("Warning: cannot read bot name map ({e}), using project titles");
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
                || slash(&folder).is_empty()
                || name.trim().is_empty()
                || name.contains(char::is_control)
            {
                return None;
            }
            map.folders.insert(
                slash(&folder),
                BotStyle {
                    name: name.trim().to_owned(),
                    color: color.and_then(|c| valid_color(&c)),
                },
            );
        }
        Some(map)
    }

    pub fn resolve(&self, cwd: &str, workspace: &Path) -> BotName {
        self.resolve_with_origin(cwd, workspace, None)
    }

    pub(crate) fn resolve_with_origin(
        &self,
        cwd: &str,
        workspace: &Path,
        origin_key: Option<&str>,
    ) -> BotName {
        let cwd = slash(cwd);
        let ws = slash(&workspace.to_string_lossy());
        let relative = cwd
            .strip_prefix(&ws)
            .and_then(|s| s.strip_prefix('/'))
            .unwrap_or("");
        let mut parts = relative.split('/').filter(|s| !s.is_empty());
        let folder = parts
            .next()
            .or_else(|| Path::new(&cwd).file_name()?.to_str());
        let tail = parts.collect::<Vec<_>>().join("/");
        let (repo, origin_key) = project(cwd.as_ref(), origin_key);
        let slug = origin_key.as_deref().and_then(|key| key.rsplit('/').next());
        let style = repo
            .as_deref()
            .and_then(|key| self.style_for_folder(key))
            .or_else(|| slug.and_then(|key| self.style_for_folder(key)))
            .or_else(|| self.path_style(&cwd, relative))
            .or_else(|| folder.and_then(|key| self.style_for_folder(key)));
        let bot = style.map(|s| s.name.clone()).unwrap_or_else(|| {
            self.bot_for_repo_slug(slug.or(repo.as_deref()).or(folder).unwrap_or(""))
        });
        BotName {
            bot,
            origin_key,
            worktree: (!tail.is_empty()).then_some(tail),
            color: style.and_then(|s| s.color.clone()),
        }
    }

    fn path_style(&self, cwd: &str, relative: &str) -> Option<&BotStyle> {
        self.folders
            .iter()
            .filter(|(key, _)| {
                key.contains('/')
                    && [cwd, relative].iter().any(|path| {
                        path.strip_prefix(key.as_str())
                            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                    })
            })
            .max_by_key(|(key, _)| key.len())
            .map(|(_, style)| style)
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
                if let Some(prefix) = key.strip_suffix('*') {
                    return !prefix.is_empty() && folder.starts_with(prefix);
                }
                folder.len() > key.len()
                    && folder.starts_with(key.as_str())
                    && matches!(folder.as_bytes()[key.len()], b'-' | b'_')
            })
            .max_by_key(|(key, _)| key.len())
            .map(|(_, style)| style)
    }

    /// Shared display title for local and cloud repository slugs.
    pub fn bot_for_repo_slug(&self, slug: &str) -> String {
        let slug = slug.trim().trim_end_matches(".git");
        if slug.is_empty() {
            return "Other".into();
        }
        if let Some(style) = self.folders.get(slug) {
            return style.name.clone();
        }
        title_case_slug(slug)
    }
}

fn project(path: &Path, saved: Option<&str>) -> (Option<String>, Option<String>) {
    if !path.is_absolute() || path.read_dir().is_err() {
        return (None, saved.and_then(normalized_origin));
    }
    let physical = path.canonicalize().unwrap_or_else(|_| path.to_owned());
    let Some(common) = physical.ancestors().find_map(git_common_dir) else {
        return (None, None);
    };
    let root = if common.ends_with(".git") {
        common.parent().unwrap_or(&common)
    } else {
        &common
    };
    let folder = root
        .file_name()
        .map(|name| name.to_string_lossy().trim_end_matches(".git").to_owned());
    (folder, git_origin(&common))
}

/// Linked worktrees point to a private gitdir whose commondir names the main .git.
fn git_common_dir(repo: &Path) -> Option<PathBuf> {
    let git = repo.join(".git");
    let meta = git.symlink_metadata().ok()?;
    if meta.is_dir() {
        // Empty .git placeholders do not establish a repository.
        return (git.join("HEAD").is_file() || git.join("config").is_file()).then_some(git);
    }
    let text = crate::source::read::read_capped(&git)?;
    let gitdir = repo.join(text.trim().strip_prefix("gitdir:")?.trim());
    let common = crate::source::read::read_capped(&gitdir.join("commondir"))
        .map_or_else(|| gitdir.clone(), |dir| gitdir.join(dir.trim()));
    common.canonicalize().ok()
}

fn git_origin(common: &Path) -> Option<String> {
    let text = crate::source::read::read_capped(&common.join("config"))?;
    let mut origin = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            origin = line.split_whitespace().eq(["[remote", "\"origin\"]"]);
        } else if origin {
            if let Some((key, value)) = line.split_once('=') {
                if key.trim().eq_ignore_ascii_case("url") {
                    return normalized_origin(value.trim().trim_matches('"'));
                }
            }
        }
    }
    None
}

/// Canonicalize both URL and scp-style remotes before storing any identity.
pub(crate) fn normalized_origin(url: &str) -> Option<String> {
    let url = url.trim();
    if url.contains(char::is_control) {
        return None;
    }
    let parsed;
    let (authority, path) = if url.contains("://") {
        parsed = url::Url::parse(url).ok()?;
        // Selecting only host, port and path also excludes passwords, queries and fragments.
        (
            &parsed[url::Position::BeforeHost..url::Position::AfterPort],
            parsed.path(),
        )
    } else {
        let remote = url.split(['?', '#']).next()?.rsplit('@').next()?;
        match remote.split_once('/') {
            Some((host, path))
                if !host.contains(':') || host.rsplit_once(':')?.1.parse::<u16>().is_ok() =>
            {
                (host, path)
            }
            _ => remote.split_once(':').unwrap_or(("", remote)),
        }
    };
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    if path.is_empty() || path.contains('@') {
        return None;
    }
    Some(if authority.is_empty() {
        path.to_owned()
    } else {
        format!("{}/{path}", authority.to_ascii_lowercase())
    })
}

pub(crate) fn title_case_slug(slug: &str) -> String {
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

/// Default project display without a bot map.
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
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let main_git = root.join("grokagatchi/.git");
        let wt_meta = main_git.join("worktrees/odd-name");
        std::fs::create_dir_all(&wt_meta).unwrap();
        std::fs::write(wt_meta.join("commondir"), "../..\n").unwrap();
        let wt = root.join("odd-name");
        std::fs::create_dir_all(wt.join("src")).unwrap();
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_meta.display())).unwrap();
        let cwd = wt.join("src");
        let cwd = cwd.to_str().unwrap();
        let b = BotMap::defaults().resolve_with_origin(cwd, root, Some("stale-origin"));
        assert_eq!(b.bot, "Grokagatchi");
        assert_eq!(b.worktree.as_deref(), Some("src"));
        let map = BotMap::parse(
            r##"{"grokagatchi":{"name":"Grokagatchi","color":"#0af"},"odd-name":"Scratch"}"##,
            false,
        )
        .unwrap();
        let styled = map.resolve(cwd, root);
        assert_eq!(styled.bot, "Grokagatchi");
        assert_eq!(styled.color.as_deref(), Some("#0af"));
    }

    #[test]
    fn closest_repository_wins_inside_and_outside_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let repo = root.join("group/nested-repo");
        let cwd = repo.join("src");
        std::fs::create_dir_all(&cwd).unwrap();
        let cwd = cwd.to_str().unwrap();
        let map = BotMap::defaults();
        let outside = root.join("elsewhere");
        assert_eq!(map.resolve_with_origin(cwd, root, Some("old")).bot, "Group");
        assert_eq!(map.resolve(cwd, &outside).bot, "Src");
        std::fs::create_dir(repo.join(".git")).unwrap();
        std::fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        for ws in [root, &outside] {
            assert_eq!(map.resolve(cwd, ws).bot, "Nested Repo");
        }
    }

    #[test]
    fn missing_location_uses_origin_or_other() {
        let map = BotMap::defaults();
        let ws = Path::new("/workspace");
        assert_eq!(map.resolve("", ws).bot, "Other");
        assert_eq!(
            map.resolve_with_origin("", ws, Some("my-app")).bot,
            "My App"
        );
        let slug = normalized_origin("git@example.invalid:owner/my-app.git").unwrap();
        assert_eq!(
            map.resolve_with_origin("/workspace/gg-sidecar", ws, Some(&slug))
                .bot,
            "My App"
        );
    }

    #[test]
    fn prefix_styles_match_folders_and_component_bounded_paths() {
        let map = BotMap::parse(
            r#"{"gg-*":"Family","group/app":"App","/workspace/group/app/ui":"UI"}"#,
            false,
        )
        .unwrap();
        let ws = Path::new("/workspace");
        for (path, expected) in [
            ("gg-sidecar/src", "Family"),
            ("group/app/src", "App"),
            ("group/app/ui/src", "UI"),
            ("group/apple", "Group"),
        ] {
            assert_eq!(map.resolve(&format!("/workspace/{path}"), ws).bot, expected);
        }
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
    fn origin_omits_credentials_and_preserves_path_case_and_port() {
        assert_eq!(
            normalized_origin(
                "ssh://git:password@HOST:2222/Team/Project.git/?token=secret#private"
            )
            .as_deref(),
            Some("host:2222/Team/Project")
        );
        assert_eq!(normalized_origin("https://user:password@host"), None);
        assert_eq!(
            normalized_origin("git@HOST:Project.git").as_deref(),
            Some("host/Project")
        );
    }

    #[test]
    fn origin_groups_renamed_clones_and_deleted_worktrees() {
        let temp = tempfile::tempdir().unwrap();
        let ws = temp.path();
        let map = BotMap::load(&ws.join("bots.json"));
        let url = "https://user:secret@EXAMPLE.org/team/my-app.git/?token=private";
        let deleted = map.resolve_with_origin("", ws, Some(url));
        assert_eq!(
            deleted.origin_key.as_deref(),
            Some("example.org/team/my-app")
        );
        assert_eq!(deleted.bot, "My App");
        for (folder, remote) in [
            ("parent/repo", url),
            ("clone", "git@example.org:team/my-app.git"),
        ] {
            let repo = ws.join(folder);
            std::fs::create_dir_all(repo.join(".git")).unwrap();
            std::fs::write(
                repo.join(".git/config"),
                format!("[remote \"other\"]\n url = wrong\n[remote \"origin\"]\n url={remote}\n"),
            )
            .unwrap();
            let cwd = repo.to_str().unwrap();
            let name = map.resolve(cwd, ws);
            assert_eq!(name.origin_key, deleted.origin_key);
            assert_eq!(name.bot, deleted.bot);
            assert!(!format!("{name:?}").contains("secret"));
            for key in ["my-app", repo.file_name().unwrap().to_str().unwrap()] {
                let styled = BotMap::parse(&format!("{key}=Custom"), true).unwrap();
                assert_eq!(styled.resolve(cwd, ws).bot, "Custom");
            }
        }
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
        std::fs::create_dir(repo.join("wt-feature")).unwrap();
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
