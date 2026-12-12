# Friends setup for Jason

Friends is a build-time opt-in for the macOS app. The default build keeps the existing Friends placeholder and makes no Friends requests. The read-only feed server needs no changes, inbound ports, webhook, or relay credentials.

## One-time setup

1. Create a **new Supabase Free project** for Friends. Use the same project for everyone who wants to connect. Keep the Data API enabled for `public`. Leave `grok_private` unexposed. This initial migration replaces the unreleased Unit 5 draft. If you tried that draft, use a fresh project and retire the old sandbox. Running both schemas together would leave the draft's permissive policies in place.
2. In the Supabase SQL editor, run [20261206_friends.sql](../supabase/migrations/20261206_friends.sql) once. This is the only migration. Before inviting users, run [policy-tests.sql](../supabase/policy-tests.sql) as postgres in the empty project. It creates temporary test identities inside a transaction and ends with `ROLLBACK`. Stop on any error.
3. In GitHub **Settings → Developer settings → OAuth Apps → New OAuth App**, name it Grokagatchi. Use `https://github.com/JasonGnik/grokagatchi` for the homepage. Use `https://<project-ref>.supabase.co/auth/v1/callback` for the authorization callback, substituting the project reference. Generate a client secret. **Never paste secrets in chat**, source control, app config, or build logs.
4. Under Supabase **Authentication → Providers**, enable GitHub and enter the OAuth client ID and secret there only. Disable other providers, including email login and anonymous sign-ins, for this dedicated project. Allow new GitHub users to sign up. The app requests `read:user`. Supabase also uses `user:email` for identity. Reject any repo or organization access request. See [Supabase GitHub Auth](https://supabase.com/docs/guides/auth/social-login/auth-github).
5. Under **Authentication → URL Configuration → Redirect URLs**, allow exactly `grokagatchi://auth/callback` for the desktop return. This second redirect opens the installed Mac app, which exchanges a one-time code using PKCE. There is no HTTP callback listener on the laptop or feed server.
6. From Supabase **Connect / API Keys**, copy the project URL and **publishable** key. Create the ignored file `app/.env.local` with the following three build values. Replace the example values. Vite embeds these in the app, so never use a secret key, service role key, database password, OAuth secret, or personal access token.

   ```dotenv
   VITE_SUPABASE_URL=https://<project-ref>.supabase.co
   VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_REPLACE_ME
   VITE_FRIENDS_ENABLED=true
   ```

7. On the Mac, from `app/`, run `npm ci`, then `npm run tauri build -- --bundles app`. Install and launch the resulting Grokagatchi.app so macOS registers its URL scheme. Leave it running during browser sign-in. A plain Vite browser tab cannot handle the native return. Each participant needs an enabled build pointed at this project. No paid services, hosted functions, or GitHub tokens are required.

## Using Friends

- On first launch, B starts GitHub sign-in and A skips. Supabase session tokens stay in memory. Sign in again after quitting. New accounts start with Sharing OFF. B on Friends turns it on. Existing users retain their server-side sharing choice.
- C cycles Main → Sleeping → Log → Friends → Settings. Use the caps or A/B/C keys. Hold for half a second. On Friends, A advances, B opens, and holding A switches between the list and ranks. A switches Today and This week on ranks. Click a rank to visit.
- Select Add friend, type a GitHub handle without @, and press Enter. The physical A cap cycles letters, holding A appends, C deletes, holding C cancels, and B submits. Both accounts must have sharing on. The other person accepts with B on the incoming request or adds your handle in return. A pending request exposes only the requesting handle.
- In a visit, A changes friends, B opens the picker, and holding B goes back. Click a pet row for the next group of three. A selects a preset and B sends. One unread poke can wait per directed pair. Even after delivery another send must wait one minute. Any button dismisses a received poke and restores the previous screen.
- In Settings, select Sharing and press B to toggle. Hold B there to disable sharing and sign out. Wait for confirmation before disabling the build flag. If the server is unreachable the app pauses uploads, hides the local list and retries. The previous server card may remain visible until the server confirms. Quitting alone leaves a last-known offline card. To remove Friends from a build, omit `VITE_FRIENDS_ENABLED` or set it to `false` and rebuild.

## Data and verification

The desktop app polls the project over HTTPS every 30 seconds while sharing and publishes roughly once a minute with a live feed. After two minutes without a card update, friends see offline. The app uses unauthenticated GitHub issue search for public merged PRs authored by the signed-in handle, caching totals for five minutes. Days start at midnight in America/Chicago and weeks start Monday. Ties share a rank. Search failures delay publishing. Counts are client-reported and are not tamper-proof.

The strict publication schema carries the shell, up to nine pool characters, preset activity and elapsed minutes, awake count, public PR totals, whole agent hours and completed runs without error attention. Hours sum session durations capped at 24 hours per session in the current feed. The database tracks consecutive Central dates with a working bot. An asleep line represents a sleeping pet. Names, nicknames, prompts, paths, repositories, code, token counts and raw activity strings have no upload field.

All five tables have RLS with no client policies or table grants. Six authenticated functions with an empty search path use the caller's ID. Registration reads the GitHub provider identity. Only the owner can publish or change sharing. Only a reciprocal request accepts a link. Reads and pokes require both parties to share and an accepted link. Turning sharing off deletes the card and pets and clears pending pokes. Links and account identity remain for later use.

For offline verification, run `bash supabase/test-local.sh` as a non-root user with PostgreSQL 17 server and client binaries on PATH. It starts a disposable Unix-socket-only cluster with stand-ins for Supabase roles, identity tables, and `auth.uid()`, then runs the actual migration and policy tests. Hosted OAuth and the macOS URL handoff still require a configured project and installed app.
