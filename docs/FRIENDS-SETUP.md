# Friends Setup

Friends is shipped off by default. `app/src/friends.ts` has `FRIENDS_ENABLED = false`, so the desktop app makes no Supabase calls unless a future build turns that flag on and provides config.

## What Jason Does

1. Create a Supabase project.
2. Enable GitHub OAuth in Supabase Auth with identity-only scopes. Do not request `repo`.
3. Apply `supabase/migrations/20261206_friends.sql`.
4. Run the checks in `supabase/policy-tests.sql` in a temporary project.
5. In the future enabled build, provide the Supabase project URL and anon key as app config. Until `friends_enabled=true` and both values are present, no client module creates a network call.

## Guarantees

- The private feed remains separate. The bot machine never accepts inbound traffic from a Friends relay.
- Public scorecards contain counts, streaks, preset pet states, shell/character choices, and GitHub identity only.
- Prompts, code, diffs, command arguments, file paths, token counts, models, costs, and repo names are not represented in the Friends schema.
- Pokes are preset enum values only and are rate-limited to one poke per friend per minute.
- Every table has RLS enabled.
