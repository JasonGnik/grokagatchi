//! Host allow middleware.
//!
//! ```text
//! request
//!   ├─ Host: loopback (any port) | *.ts.net | ALLOWED_HOSTS  → continue
//!   ├─ anything else, including Host: attacker.example       → 403
//!   └─ ALLOWED_LOGINS set and Tailscale-User-Login missing   → 403
//! /events then takes one of 16 semaphore permits and reads the shared snapshot.
//! ```
//!
//! Loopback is `localhost`, `127.0.0.0/8`, and `::1`, with or without a port. A tailnet host
//! is a name that is `ts.net` or ends in `.ts.net`. `ALLOWED_HOSTS` is a comma-separated
//! extra list. `ALLOWED_LOGINS` is optional: an empty list does not check the header.

/// How many `/events` streams may be open at once. Further clients get 503.
pub const EVENTS_CONNECTIONS: usize = 16;

pub fn host_allowed(host_header: &str, extra: &[String]) -> bool {
    let host = host_name(host_header);
    if host.is_empty() {
        return false;
    }
    if is_loopback(host) || is_ts_net(host) {
        return true;
    }
    extra.iter().any(|entry| {
        let name = host_name(entry.trim());
        !name.is_empty() && name.eq_ignore_ascii_case(host)
    })
}

pub fn origin_allowed(origin: Option<&str>, extra: &[String]) -> bool {
    let Some(origin) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let Some(rest) = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
    else {
        return false;
    };
    let host = rest.split('/').next().unwrap_or("");
    host_allowed(host, extra)
}

/// An empty allowlist means the header is not required. A non-empty list must match.
pub fn login_allowed(login: Option<&str>, allowed: &[String]) -> bool {
    if allowed.is_empty() {
        return true;
    }
    let Some(login) = login.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    allowed
        .iter()
        .any(|entry| entry.eq_ignore_ascii_case(login))
}

fn host_name(header: &str) -> &str {
    let header = header.trim().trim_end_matches('.');
    if header.is_empty() {
        return "";
    }
    if let Some(rest) = header.strip_prefix('[') {
        if let Some((addr, _)) = rest.split_once(']') {
            return addr;
        }
    }
    if let Some((host, port)) = header.rsplit_once(':') {
        if !host.is_empty() && !host.contains(':') && port.chars().all(|c| c.is_ascii_digit()) {
            return host;
        }
    }
    header
}

fn is_loopback(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

fn is_ts_net(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "ts.net" || host.ends_with(".ts.net")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extra(hosts: &[&str]) -> Vec<String> {
        hosts.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn loopback_any_port_and_tailnet_are_allowed() {
        for host in [
            "127.0.0.1",
            "127.0.0.1:8787",
            "127.0.0.1:9",
            "localhost",
            "localhost:443",
            "[::1]",
            "[::1]:8787",
            "::1",
            "box.tailnet.ts.net",
            "box.tailnet.ts.net:443",
            "BOX.TAILNET.TS.NET",
        ] {
            assert!(host_allowed(host, &[]), "{host}");
        }
    }

    #[test]
    fn other_hosts_are_rejected_unless_listed() {
        assert!(!host_allowed("evil.example", &[]));
        assert!(!host_allowed("attacker.example", &[]));
        assert!(!host_allowed("attacker.example:443", &[]));
        assert!(!host_allowed("notts.net", &[]));
        assert!(!host_allowed("ts.net.evil.example", &[]));
        assert!(!host_allowed("", &[]));
        assert!(!host_allowed("127.0.0.1.evil.example", &[]));
        let listed = extra(&["friend.example:8443"]);
        assert!(host_allowed("friend.example", &listed));
        assert!(host_allowed("Friend.Example:443", &listed));
        assert!(!host_allowed("evil.example", &listed));
    }

    #[test]
    fn foreign_origins_are_rejected() {
        assert!(origin_allowed(None, &[]));
        assert!(origin_allowed(Some("https://box.tailnet.ts.net"), &[]));
        assert!(origin_allowed(Some("http://127.0.0.1:8787"), &[]));
        assert!(!origin_allowed(Some("https://evil.example"), &[]));
        assert!(!origin_allowed(Some("null"), &[]));
        assert!(origin_allowed(
            Some("https://friend.example"),
            &extra(&["friend.example"])
        ));
    }

    #[test]
    fn logins_are_optional_until_the_list_is_set() {
        assert!(login_allowed(None, &[]));
        assert!(login_allowed(Some("a@example.com"), &[]));
        let allowed = extra(&["a@example.com"]);
        assert!(login_allowed(Some("A@Example.com"), &allowed));
        assert!(!login_allowed(None, &allowed));
        assert!(!login_allowed(Some("other@example.com"), &allowed));
    }
}
