use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Read,
    Save(String),
    Delete,
}

#[tauri::command]
pub async fn friends_session(
    window: tauri::Window,
    project: String,
    operation: Operation,
) -> Result<Option<String>, &'static str> {
    if window.label() != "main" {
        return Err("Invalid window");
    }
    #[cfg(target_os = "macos")]
    {
        use security_framework::passwords::{
            delete_generic_password, get_generic_password, set_generic_password,
        };
        const SERVICE: &str = "dev.jasongnik.grokagatchi.friends";
        const NOT_FOUND: i32 = -25300; // errSecItemNotFound
        match operation {
            Operation::Read => match get_generic_password(SERVICE, &project) {
                Ok(bytes) => String::from_utf8(bytes)
                    .map(Some)
                    .map_err(|_| "Invalid session"),
                Err(e) if e.code() == NOT_FOUND => Ok(None),
                Err(_) => Err("Keychain read failed"),
            },
            Operation::Save(value) => set_generic_password(SERVICE, &project, value.as_bytes())
                .map(|_| None)
                .map_err(|_| "Keychain save failed"),
            Operation::Delete => match delete_generic_password(SERVICE, &project) {
                Ok(()) => Ok(None),
                Err(e) if e.code() == NOT_FOUND => Ok(None),
                Err(_) => Err("Keychain delete failed"),
            },
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = project;
        match operation {
            Operation::Read => Ok(None),
            Operation::Save(_value) => Err("Requires macOS"),
            Operation::Delete => Err("Requires macOS"),
        }
    }
}
