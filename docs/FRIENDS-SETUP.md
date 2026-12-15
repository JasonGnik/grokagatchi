# Friends setup

Friends is a build-time opt-in for the macOS app. The default build keeps the existing Friends placeholder and makes no Friends requests. The read-only feed server needs no changes, inbound ports, webhook, or relay credentials.

## One-time setup

1. Create a **new Supabase Free project** for Friends. Use the same project for everyone who wants to connect. Keep the Data API enabled for `public`. Leave `grok_private` unexposed. This initial migration replaces the unreleased Unit 5 draft. If you tried that draft, use a fresh project and retire the old sandbox. Running both schemas together would leave the draft's permissive policies in place.
2. In the Supabase SQL editor, run [20261206_friends.sql](../supabase/migrations/20261206_friends.sql) once. Then apply [20261211_github_metrics.sql](../supabase/migrations/20261211_github_metrics.sql). Existing projects only need the second migration. Update participating apps together because the publication and snapshot formats change. Before inviting users, run [policy-tests.sql](../supabase/policy-tests.sql) as postgres in the empty project. It creates temporary test identities inside a transaction and ends with `ROLLBACK`. Stop on any error.
3. In GitHub **Settings → Developer settings → OAuth Apps → New OAuth App**, name it Grokagatchi. Use `https://github.com/JasonGnik/grokagatchi` for the homepage. Use `https://<project-ref>.supabase.co/auth/v1/callback` for the authorization callback, substituting the project reference. Generate a client secret. **Never paste secrets in chat**, source control, app config, or build logs.
4. Under Supabase **Authentication → Providers**, enable GitHub and enter the OAuth client ID and secret there only. Disable other providers, including email login and anonymous sign-ins, for this dedicated project. Allow new GitHub users to sign up. Leave additional OAuth scopes unset. [Supabase’s GitHub provider](https://github.com/supabase/auth/blob/master/internal/api/provider/github.go) requests `user:email` for identity and reads `/user` and `/user/emails`. Friends uses the GitHub handle from the Supabase identity. Public counts need [no extra GitHub scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps). See [Supabase GitHub Auth](https://supabase.com/docs/guides/auth/social-login/auth-github).
5. Under **Authentication → URL Configuration → Redirect URLs**, allow exactly `grokagatchi://auth/callback` for the desktop return. This second redirect opens the installed Mac app, which exchanges a one-time code using PKCE. There is no HTTP callback listener on the laptop or feed server.
6. From Supabase **Connect / API Keys**, copy the project URL and **publishable** key. Create the ignored file `app/.env.local` with the following three build values. Replace the example values. Vite embeds these in the app, so never use a secret key, service role key, database password, OAuth secret, or personal access token.

   ```dotenv
   VITE_SUPABASE_URL=https://<project-ref>.supabase.co
   VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_REPLACE_ME
   VITE_FRIENDS_ENABLED=true
   ```

7. On the Mac, from `app/`, run `npm ci`, then `npm run tauri build -- --bundles app`. Install and launch the resulting Grokagatchi.app so macOS registers its URL scheme. Leave it running during browser sign-in. A plain Vite browser tab cannot handle the native return. Each participant needs an enabled build pointed at this project. No paid services, hosted functions, or GitHub tokens are required.

## Upgrading from an earlier grant

Older builds requested `read:user repo`, including write access to private repositories. Updating or signing out locally does not revoke that GitHub authorization. Sign out in the old build to remove the previous shared card, quit it, then go to **GitHub → Settings → Applications → Authorized OAuth Apps** and revoke the entry for this project's OAuth app. Sign in again with the updated build. If GitHub asks for repository permissions, cancel and check the build and provider settings.

## Using Friends

- Choose Sign in with GitHub or use BACK to skip. After your first sign-in on this version, macOS Keychain saves the Supabase session and GitHub token for this project. Allow Keychain access if prompted after an update. If Friends cannot read the saved sign-in, sign in again. Sign Out removes the saved session after sharing is disabled. New accounts start with sharing off. Choose Turn sharing on to participate.
- NEXT cycles Main → Sleeping → Friends → Settings. HOME opens the highlighted tile on Main and returns to Main from other screens. BACK or Escape returns one level. Use the FRIENDS and RANKS tabs and click Today or This week to change the period. Click a friend to visit.
- Choose Add friend, type a GitHub username and click Send request or Cancel. Both accounts must share. The recipient can accept the request or add your handle in return.
- In Visit, click a pet row for the next three pets. Choose Poke, pick a preset and click Send poke. Only one unread poke can wait per pair in each direction. Allow a minute between sends.
- In Settings, click Sharing to toggle or Sign Out to stop sharing and end the session. Wait for confirmation before disabling the build flag. If the server is unreachable the app pauses uploads, hides the local list and retries. The previous server card may remain visible until the server confirms. Quitting alone leaves a last-known offline card. To remove Friends from a build, omit `VITE_FRIENDS_ENABLED` or set it to `false` and rebuild.

## Data and verification

The desktop app polls the project over HTTPS every 30 seconds while sharing and publishes roughly once a minute with a live feed. After two minutes without a card update, friends see offline.

At sign-in the app checks the provider token’s `X-OAuth-Scopes` header via GitHub’s `GET /rate_limit`. Only a grant of exactly `user:email` is retained in memory for authenticated metrics. Even `read:user` can include private contributions. A missing, broader or unverifiable grant leaves sign-in working and uses unauthenticated public commit and issue searches. These searches can hit lower rate limits and miss pushes outside the default branch.

Friends counts public activity only. GitHub GraphQL supplies [commit contributions](https://docs.github.com/en/graphql/reference/users#contributionscollection) and a separate search count for PRs authored by the user and merged in each period. “Commits pushed” takes the larger of credited contributions and authenticated PushEvent totals for each period. The app checks up to 300 events from the public user events feed across branches. For events without counts it tries GitHub’s compare API using the before and head revisions. New branches without a base, unavailable comparisons, delayed events, and the page limit can leave pushes uncounted. GitHub errors on the events feed leave the GraphQL totals intact. Repository and revision data stay between the app and GitHub. The app caches counts for five minutes. Days start at midnight in America/Chicago and weeks start Monday. Ties share a rank. Search failures delay publishing. Counts are client-reported and are not tamper-proof.

The strict publication schema carries the shell, up to nine pool characters, preset activity and elapsed minutes, awake count, merged PR and commit counts, whole agent hours and completed runs without error attention. Hours sum session durations capped at 24 hours per session in the current feed. The database tracks consecutive Central dates with a working bot. An asleep line represents a sleeping pet. Names, nicknames, prompts, paths, repositories, code, token counts and raw activity strings have no upload field.

All five tables have RLS with no client policies or table grants. Six authenticated functions with an empty search path use the caller's ID. Registration reads the GitHub provider identity. Only the owner can publish or change sharing. Only a reciprocal request accepts a link. Reads and pokes require both parties to share and an accepted link. Turning sharing off deletes the card and pets and clears pending pokes. Links and account identity remain for later use.

For offline verification, run `bash supabase/test-local.sh` as a non-root user with PostgreSQL 17 server and client binaries on PATH. It starts a disposable Unix-socket-only cluster with stand-ins for Supabase roles, identity tables, and `auth.uid()`, then runs both migrations and the policy tests. Hosted OAuth and the macOS URL handoff still require a configured project and installed app.
