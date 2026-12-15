use std::{env, fs, path::PathBuf};

fn main() {
    let target = env::var("TARGET").unwrap();
    let ext = if target.contains("-windows-") {
        ".exe"
    } else {
        ""
    };
    let path = PathBuf::from(format!("binaries/codex-live-server-{target}{ext}"));
    println!("cargo:rerun-if-changed={}", path.display());
    if env::var("PROFILE").unwrap() == "release" {
        assert!(
            fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() > 1024),
            "Missing or placeholder server. Run npm run sidecar -- --target {target} in app first"
        );
    } else if !path.exists() {
        fs::create_dir_all("binaries").unwrap();
        fs::write(
            path,
            b"DEBUG ONLY placeholder. Run npm run sidecar to enable Local.\n",
        )
        .unwrap();
    }
    tauri_build::build()
}
