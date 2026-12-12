#!/usr/bin/env bash
# Exercise PostgreSQL permissions and functions without a hosted project.
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
cleanup() {
  if [[ -f "$tmp/db/postmaster.pid" ]]; then
    pg_ctl -D "$tmp/db" -m fast -w stop
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
initdb -D "$tmp/db" --auth-local=trust --auth-host=reject -U postgres >/dev/null
pg_ctl -D "$tmp/db" -l "$tmp/log" -o "-k '$tmp' -c listen_addresses=''" -w start
db=(psql -X -h "$tmp" -U postgres -d postgres -v ON_ERROR_STOP=1)
"${db[@]}" <<'SQL'
create role anon;
create role authenticated;
create schema auth;
create table auth.users(id uuid primary key);
create table auth.identities(user_id uuid, provider text, provider_id text, identity_data jsonb);
create function auth.uid() returns uuid language sql as $$
  select current_setting('request.jwt.claim.sub', true)::uuid
$$;
-- Model a project that grants new public functions to API roles by default.
alter default privileges in schema public grant execute on functions to anon, authenticated;
SQL
"${db[@]}" -f migrations/20261206_friends.sql -f migrations/20261211_github_metrics.sql -f policy-tests.sql
