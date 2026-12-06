create type public.friendship_status as enum ('pending', 'accepted', 'blocked');
create type public.poke_type as enum ('wave', 'highfive', 'snack', 'shipit', 'heart', 'zap');

create table public.friend_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  github_username text not null unique check (github_username ~ '^[A-Za-z0-9-]{1,39}$'),
  avatar_url text,
  shell text not null default 'lemon-pop' check (shell in ('lemon-pop', 'smoke', 'bubble')),
  sharing_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.friend_scorecards (
  user_id uuid primary key references public.friend_profiles(user_id) on delete cascade,
  bots_working int not null default 0 check (bots_working >= 0 and bots_working <= 99),
  prs_merged_today int not null default 0 check (prs_merged_today >= 0 and prs_merged_today <= 999),
  prs_merged_week int not null default 0 check (prs_merged_week >= 0 and prs_merged_week <= 9999),
  streak_days int not null default 0 check (streak_days >= 0 and streak_days <= 9999),
  clean_runs int not null default 0 check (clean_runs >= 0 and clean_runs <= 99999),
  presence text not null default 'offline' check (presence in ('working', 'asleep', 'offline')),
  last_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.friend_pets (
  user_id uuid not null references public.friend_profiles(user_id) on delete cascade,
  pet_slot smallint not null check (pet_slot between 0 and 8),
  character_key text not null,
  state text not null check (state in ('working', 'asleep')),
  line_preset text not null check (line_preset in ('running_tests', 'reading_docs', 'writing_code', 'waiting_on_you', 'asleep')),
  since timestamptz not null default now(),
  primary key (user_id, pet_slot)
);

create table public.friendships (
  requester_id uuid not null references public.friend_profiles(user_id) on delete cascade,
  addressee_id uuid not null references public.friend_profiles(user_id) on delete cascade,
  status public.friendship_status not null default 'pending',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (requester_id, addressee_id),
  check (requester_id <> addressee_id)
);

create table public.friend_pokes (
  id uuid primary key default gen_random_uuid(),
  from_user_id uuid not null references public.friend_profiles(user_id) on delete cascade,
  to_user_id uuid not null references public.friend_profiles(user_id) on delete cascade,
  poke public.poke_type not null,
  sent_at timestamptz not null default now(),
  read_at timestamptz,
  check (from_user_id <> to_user_id)
);

create index friend_pokes_recent_idx on public.friend_pokes(from_user_id, to_user_id, sent_at desc);

alter table public.friend_profiles enable row level security;
alter table public.friend_scorecards enable row level security;
alter table public.friend_pets enable row level security;
alter table public.friendships enable row level security;
alter table public.friend_pokes enable row level security;

create function public.are_friends(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.friendships f
    where f.status = 'accepted'
      and ((f.requester_id = a and f.addressee_id = b) or (f.requester_id = b and f.addressee_id = a))
  )
$$;

create function public.can_send_poke(sender uuid, receiver uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.are_friends(sender, receiver)
    and not exists (
      select 1 from public.friend_pokes p
      where p.from_user_id = sender
        and p.to_user_id = receiver
        and p.sent_at > now() - interval '1 minute'
    )
$$;

create policy profiles_self_write on public.friend_profiles
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy profiles_friends_read on public.friend_profiles
  for select using (auth.uid() = user_id or (sharing_enabled and public.are_friends(auth.uid(), user_id)));

create policy scorecards_self_write on public.friend_scorecards
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy scorecards_friends_read on public.friend_scorecards
  for select using (auth.uid() = user_id or public.are_friends(auth.uid(), user_id));

create policy pets_self_write on public.friend_pets
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy pets_friends_read on public.friend_pets
  for select using (auth.uid() = user_id or public.are_friends(auth.uid(), user_id));

create policy friendships_member_read on public.friendships
  for select using (auth.uid() in (requester_id, addressee_id));
create policy friendships_request on public.friendships
  for insert with check (auth.uid() = requester_id and status = 'pending');
create policy friendships_member_update on public.friendships
  for update using (auth.uid() in (requester_id, addressee_id)) with check (auth.uid() in (requester_id, addressee_id));

create policy pokes_member_read on public.friend_pokes
  for select using (auth.uid() in (from_user_id, to_user_id));
create policy pokes_presets_only_rate_limited on public.friend_pokes
  for insert with check (auth.uid() = from_user_id and public.can_send_poke(from_user_id, to_user_id));
create policy pokes_receiver_marks_read on public.friend_pokes
  for update using (auth.uid() = to_user_id) with check (auth.uid() = to_user_id);
