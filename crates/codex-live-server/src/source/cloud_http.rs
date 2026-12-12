//! GET client for the Grok Build Cloud Agents API.
//!
//! This is the only HTTP exit. It sends `Authorization: Basic` (the `-u KEY:` form)
//! and never puts the key in the URL or in an error string. Write methods are not
//! implemented: the feed must not create, steer, cancel, or archive an agent.

use std::io::Read;
use std::time::Duration;

pub struct GetResponse {
    pub status: u16,
    pub retry_after_secs: Option<u64>,
    pub body: String,
}

pub trait CloudGet: Send + Sync {
    fn get(&self, url: &str, authorization: &str) -> GetResponse;

    /// SSE for one run. The default reads the same way as [`CloudGet::get`].
    /// A live stream stops after a short read timeout and keeps the bytes already received.
    fn get_events(&self, url: &str, authorization: &str) -> GetResponse {
        self.get(url, authorization)
    }
}

/// GET client for public GitHub commit and pull-request metadata.
///
/// The dashboard key is never sent here. A bearer token, when one is configured,
/// is a header only. This trait has no write method.
pub trait GithubGet: Send + Sync {
    fn get(&self, url: &str, bearer: Option<&str>) -> GetResponse;
}

pub struct UreqGet {
    agent: ureq::Agent,
    events: ureq::Agent,
}

pub struct UreqGithub {
    agent: ureq::Agent,
}

impl Default for UreqGet {
    fn default() -> Self {
        Self::new()
    }
}

impl UreqGet {
    pub fn new() -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(10))
            .redirects(0)
            .build();
        let events = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(Duration::from_millis(1200))
            .timeout_write(Duration::from_secs(5))
            .redirects(0)
            .build();
        Self { agent, events }
    }
}

impl Default for UreqGithub {
    fn default() -> Self {
        Self::new()
    }
}

impl UreqGithub {
    pub fn new() -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(10))
            .redirects(0)
            .build();
        Self { agent }
    }
}

// The verification server runs a local dashboard stand-in. It receives
// anonymous GETs only. Production builds have no loopback dashboard transport.
#[cfg(all(debug_assertions, feature = "fixture-http"))]
fn fixture_get(agent: &ureq::Agent, url: &str) -> Option<GetResponse> {
    let origin = std::env::var("VERIFY_DASHBOARD_ORIGIN").ok()?;
    let port: u16 = origin.strip_prefix("http://127.0.0.1:")?.parse().ok()?;
    if !url.starts_with(&format!("http://127.0.0.1:{port}/v1/")) {
        return None;
    }
    agent.get(url).call().ok().map(read_resp)
}

impl CloudGet for UreqGet {
    fn get(&self, url: &str, authorization: &str) -> GetResponse {
        #[cfg(all(debug_assertions, feature = "fixture-http"))]
        if let Some(response) = fixture_get(&self.agent, url) {
            return response;
        }
        if !url_is_safe(url) {
            return GetResponse {
                status: 0,
                retry_after_secs: None,
                body: String::new(),
            };
        }
        match self
            .agent
            .get(url)
            .set("Authorization", authorization)
            .set("Accept", "application/json")
            .call()
        {
            Ok(resp) => read_resp(resp),
            Err(ureq::Error::Status(_, resp)) => read_resp(resp),
            Err(_) => GetResponse {
                status: 0,
                retry_after_secs: None,
                body: String::new(),
            },
        }
    }

    fn get_events(&self, url: &str, authorization: &str) -> GetResponse {
        #[cfg(all(debug_assertions, feature = "fixture-http"))]
        if let Some(response) = fixture_get(&self.events, url) {
            return response;
        }
        if !url_is_safe(url) {
            return GetResponse {
                status: 0,
                retry_after_secs: None,
                body: String::new(),
            };
        }
        match self
            .events
            .get(url)
            .set("Authorization", authorization)
            .set("Accept", "text/event-stream")
            .call()
        {
            Ok(resp) => read_events(resp),
            Err(ureq::Error::Status(_, resp)) => read_events(resp),
            Err(_) => GetResponse {
                status: 0,
                retry_after_secs: None,
                body: String::new(),
            },
        }
    }
}

impl GithubGet for UreqGithub {
    fn get(&self, url: &str, bearer: Option<&str>) -> GetResponse {
        if !github_url_ok(url) {
            return GetResponse {
                status: 0,
                retry_after_secs: None,
                body: String::new(),
            };
        }
        let request = self
            .agent
            .get(url)
            .set("Accept", "application/vnd.github+json")
            .set("User-Agent", "grokagatchi");
        let request = match bearer {
            Some(token) if !token.is_empty() && url.starts_with("https://api.github.com/") => {
                request.set("Authorization", &format!("Bearer {token}"))
            }
            _ => request,
        };
        match request.call() {
            Ok(resp) => read_resp(resp),
            Err(ureq::Error::Status(_, resp)) => read_resp(resp),
            Err(_) => GetResponse {
                status: 0,
                retry_after_secs: None,
                body: String::new(),
            },
        }
    }
}

fn github_url_ok(url: &str) -> bool {
    let rest = url
        .strip_prefix("https://api.github.com/")
        .or_else(|| {
            url.strip_prefix("http://127.0.0.1:")
                .and_then(|rest| rest.split_once('/').map(|(_, path)| path))
        })
        .or_else(|| {
            url.strip_prefix("http://localhost:")
                .and_then(|rest| rest.split_once('/').map(|(_, path)| path))
        });
    match rest {
        Some(rest) => {
            !rest.is_empty() && !rest.contains('@') && !rest.contains("..") && !rest.contains(' ')
        }
        None => false,
    }
}

fn read_events(resp: ureq::Response) -> GetResponse {
    let status = resp.status();
    let retry_after_secs = resp
        .header("retry-after")
        .and_then(|v| v.trim().parse().ok());
    let mut buf = Vec::new();
    let mut reader = resp.into_reader().take(256_000);
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    GetResponse {
        status,
        retry_after_secs,
        body: String::from_utf8_lossy(&buf).into_owned(),
    }
}

fn read_resp(resp: ureq::Response) -> GetResponse {
    let status = resp.status();
    let retry_after_secs = resp
        .header("retry-after")
        .and_then(|v| v.trim().parse().ok());
    let mut buf = Vec::new();
    let _ = resp.into_reader().take(1_000_000).read_to_end(&mut buf);
    GetResponse {
        status,
        retry_after_secs,
        body: String::from_utf8_lossy(&buf).into_owned(),
    }
}

/// Dashboard credentials are scoped to the production API origin.
fn url_is_safe(url: &str) -> bool {
    url.starts_with("https://api.cursor.com/v1/")
        && !url.contains(['@', '#', '\\'])
        && !url.chars().any(char::is_whitespace)
}

pub fn basic_authorization(key: &str) -> String {
    format!("Basic {}", b64(format!("{key}:").as_bytes()))
}

fn b64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8) | data[i + 2] as u32;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(T[((n >> 6) & 63) as usize] as char);
        out.push(T[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = data.len() - i;
    if rem == 1 {
        let n = (data[i] as u32) << 16;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8);
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(T[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

pub fn note(msg: &str) {
    eprintln!("codex-live: {msg}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    #[test]
    fn dashboard_origin_is_fixed() {
        assert!(url_is_safe("https://api.cursor.com/v1/agents"));
        assert!(!url_is_safe("https://dashboard.example/v1/agents"));
        assert!(!url_is_safe("https://api.cursor.com:444/v1/agents"));
    }

    #[test]
    fn http_base_is_rejected_without_echoing_credentials() {
        let client = UreqGet::new();
        for url in [
            "http://127.0.0.1:9/v1/agents",
            "http://api.cursor.com/v1/agents",
            "https://user:secret-key@api.cursor.com/v1/agents",
            "ftp://api.cursor.com/v1/agents",
        ] {
            let resp = client.get(url, "Basic c2VjcmV0LWtleTo=");
            assert_eq!(resp.status, 0, "{url}");
            assert!(resp.body.is_empty(), "{url}");
            assert!(!resp.body.contains("secret-key"), "{url}");
        }
    }

    #[test]
    fn basic_header_is_key_colon() {
        let header = basic_authorization("fixture-key");
        assert!(header.starts_with("Basic "));
        assert_eq!(header, "Basic Zml4dHVyZS1rZXk6");
    }

    #[test]
    fn adapters_are_get_only_and_do_not_open_credential_files() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/source");
        for name in ["cloud_http.rs", "grok_cloud.rs", "codex_cloud.rs"] {
            let text = fs::read_to_string(dir.join(name)).unwrap();
            // The assertions below name the banned calls, so this file's tests are excluded.
            let prod = text.split("#[cfg(test)]").next().unwrap_or(&text);
            let lower = prod.to_ascii_lowercase();
            assert!(!lower.contains(".post("), "{name}");
            assert!(!prod.contains("POST"), "{name}");
            assert!(!prod.contains("auth.json"), "{name}");
            assert!(!lower.contains("chatgpt.com"), "{name}");
            assert!(!lower.contains("/wham"), "{name}");
            assert!(!lower.contains("api.openai.com"), "{name}");
        }
    }
}
