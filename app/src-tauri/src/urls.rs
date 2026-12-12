/// The saved list is the user's allowlist of exact feed origins.
pub fn normalize(servers: Vec<String>) -> Result<Vec<String>, String> {
    const INVALID: &str = "Use an HTTPS server address or a local HTTP address without credentials, paths, queries or fragments";
    let mut out = Vec::new();
    for raw in servers {
        let s = raw.trim();
        if s.is_empty() {
            continue;
        }
        let u = url::Url::parse(s).map_err(|_| INVALID)?;
        let local = match u.host() {
            Some(url::Host::Domain("localhost")) => true,
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        };
        if !(u.scheme() == "https" || (local && u.scheme() == "http"))
            || u.host().is_none()
            || !u.username().is_empty()
            || u.password().is_some()
            || u.query().is_some()
            || u.fragment().is_some()
            || u.path() != "/"
            || s.contains(['@', '\\'])
            || s.chars().any(char::is_whitespace)
        {
            return Err(INVALID.into());
        }
        let origin = u.origin().ascii_serialization();
        if !out.contains(&origin) {
            out.push(origin);
        }
    }
    if out.is_empty() {
        return Err("add at least one server URL".into());
    }
    Ok(out)
}

#[cfg(any(test, target_os = "macos"))]
pub fn callback_code(url: &url::Url) -> Option<String> {
    // Accept only the exact desktop return URI with a single UUID code.
    let code = url
        .as_str()
        .strip_prefix("grokagatchi://auth/callback?code=")?;
    if code.len() != 36
        || !code.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
    {
        return None;
    }
    Some(code.to_owned())
}

pub fn feed_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_list_accepts_only_origins_and_keeps_errors_generic() {
        for invalid in [
            "http://box.example",
            "https://box.example/path",
            "https://box.example?q",
            "https://box.example#section",
            "https://name@box.example",
            "bad input",
        ] {
            assert!(!normalize(vec![invalid.into()])
                .unwrap_err()
                .contains(invalid));
        }
        assert_eq!(
            normalize(vec![
                "https://BOX.ts.net/".into(),
                "https://box.ts.net".into(),
                "http://[::1]".into()
            ])
            .unwrap(),
            ["https://box.ts.net", "http://[::1]"]
        );
    }

    #[test]
    fn callback_requires_one_code_on_exact_route() {
        let code = "00000000-0000-4000-8000-000000000000";
        let base = "grokagatchi://auth/callback";
        let parse = |s: String| callback_code(&url::Url::parse(&s).unwrap());
        assert_eq!(parse(format!("{base}?code={code}")).as_deref(), Some(code));
        for route in [
            "grokagatchi://auth:80/callback",
            "grokagatchi://name@auth/callback",
            "https://auth/callback",
            "grokagatchi://other/callback",
            "grokagatchi://auth/other",
        ] {
            assert!(parse(format!("{route}?code={code}")).is_none());
        }
        for params in [
            "code=0",
            &format!("code={code}&code={code}"),
            &format!("code={code}#extra"),
        ] {
            assert!(parse(format!("{base}?{params}")).is_none());
        }
    }

    #[tokio::test]
    async fn feed_does_not_follow_redirects() {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = server.local_addr().unwrap();
        let task = std::thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            let mut buf = [0; 1024];
            let _ = stream.read(&mut buf).unwrap();
            stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: /elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        });
        let result = feed_client()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(3))
            .build()
            .unwrap()
            .get(format!("http://{addr}/health"))
            .send()
            .await;
        task.join().unwrap();
        assert_eq!(result.unwrap().status(), 302);
    }
}
