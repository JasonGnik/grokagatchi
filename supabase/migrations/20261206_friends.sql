-- Initial CL-9 schema. No table API: RLS defaults to deny, including for members.
begin;
create schema grok_private;
revoke all on schema grok_private from public, anon, authenticated;

create type public.poke_type as enum ('wave','highfive','snack','shipit','heart','zap');
create table grok_private.profiles (
  id uuid primary key references auth.users on delete cascade,
  handle text unique not null check (handle ~ '^[a-z0-9](-?[a-z0-9]){0,38}$' and length(handle)<=39),
  sharing boolean not null default false,
  shell text not null default 'lemon-pop' check (shell in ('lemon-pop','smoke','bubble')),
  active_day date,
  streak int not null default 0 check (streak between 0 and 99999)
);
create table grok_private.cards (
  owner uuid primary key references grok_private.profiles on delete cascade,
  working int not null check (working between 0 and 999),
  today int not null check (today between 0 and 9999),
  week int not null check (week between today and 99999),
  hours int not null check (hours between 0 and 99999),
  clean int not null check (clean between 0 and 99999),
  seen timestamptz not null default now()
);
create table grok_private.pets (
  owner uuid references grok_private.cards on delete cascade,
  slot smallint check (slot between 1 and 9),
  primary key (owner,slot),
  face text not null check (face in ('career','redwood','dyson','music','smb','kc','scout','planner','painter','cog','chat','coin','radio')),
  line text not null check (line in ('tests','docs','code','waiting','asleep')),
  minutes int not null check (minutes between 0 and 99999)
);
create table grok_private.links (
  sender uuid not null references grok_private.profiles on delete cascade,
  recipient uuid not null references grok_private.profiles on delete cascade,
  accepted boolean not null default false,
  check (sender<>recipient)
);
create unique index one_pair on grok_private.links(least(sender,recipient),greatest(sender,recipient));
create table grok_private.pokes (
  sender uuid references grok_private.profiles on delete cascade,
  recipient uuid references grok_private.profiles on delete cascade,
  primary key(sender,recipient),
  kind public.poke_type not null,
  sent timestamptz not null default clock_timestamp(),
  unread boolean not null default true,
  check (sender<>recipient)
);
alter table grok_private.profiles enable row level security;
alter table grok_private.cards enable row level security;
alter table grok_private.pets enable row level security;
alter table grok_private.links enable row level security;
alter table grok_private.pokes enable row level security;
revoke all on all tables in schema grok_private from public, anon, authenticated;

-- Only provider-managed identities are authoritative. Never trust raw_user_meta_data.
create function public.friend_register() returns text
language plpgsql security definer set search_path='' as $$
declare username text;
begin
  select lower(coalesce(identity_data->>'preferred_username',identity_data->>'user_name'))
    into strict username from auth.identities where user_id=auth.uid() and provider='github';
  insert into grok_private.profiles(id,handle) values(auth.uid(),username)
    on conflict(id) do update set handle=excluded.handle;
  return username;
end $$;

create function public.friend_share(enabled boolean) returns void
language plpgsql security definer set search_path='' as $$
begin
  update grok_private.profiles set sharing=enabled where id=auth.uid();
  if not found then raise exception 'register first'; end if;
  if not enabled then
    delete from grok_private.cards where owner=auth.uid();
    update grok_private.pokes set unread=false where auth.uid() in (sender,recipient);
  end if;
end $$;

create function public.friend_publish(skin text, bots int, daily int, weekly int, agent_hours int, runs int, pets jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare
  me uuid := auth.uid();
  d date := (now() at time zone 'America/Chicago')::date;
begin
  update grok_private.profiles set shell=skin,
    streak=case when bots=0 or active_day=d then streak when active_day=d-1 then streak+1 else 1 end,
    active_day=case when bots>0 then d else active_day end
    where id=me and sharing;
  if not found then raise exception 'sharing disabled'; end if;
  if pets is null or jsonb_array_length(pets)>9 or exists (
    select from jsonb_array_elements(pets) p where jsonb_typeof(p)<>'object'
      or p - array['face','line','minutes'] <> '{}'::jsonb or jsonb_typeof(p->'minutes')<>'number'
  ) then raise exception 'invalid pet'; end if;
  delete from grok_private.cards where owner=me;
  insert into grok_private.cards(owner,working,today,week,hours,clean) values(me,bots,daily,weekly,agent_hours,runs);
  insert into grok_private.pets(owner,slot,face,line,minutes)
    select me,i,p->>'face',p->>'line',(p->>'minutes')::int
    from jsonb_array_elements(pets) with ordinality as t(p,i);
end $$;

-- Lock both profiles in canonical order against concurrent opt-out. A reciprocal
-- request is consent from the original recipient. Repeating your own is inert.
create function public.friend_connect(handle text) returns void
language plpgsql security definer set search_path='' as $$
declare me uuid := auth.uid(); peer uuid;
begin
  select p.id into peer from grok_private.profiles p where p.handle=lower($1);
  perform 1 from grok_private.profiles where id in (me,peer) and sharing order by id for update;
  if (select count(*) from grok_private.profiles where id in (me,peer) and sharing)<>2 then
    raise exception 'unavailable';
  end if;
  update grok_private.links set accepted=true where sender=peer and recipient=me;
  if not found then
    insert into grok_private.links(sender,recipient) values(me,peer) on conflict do nothing;
  end if;
end $$;

create function public.friend_poke(handle text, preset public.poke_type) returns void
language plpgsql security definer set search_path='' as $$
declare me uuid := auth.uid(); peer uuid;
begin
  select p.id into peer from grok_private.profiles p where p.handle=lower($1);
  perform 1 from grok_private.profiles where id in (me,peer) and sharing order by id for update;
  if (select count(*) from grok_private.profiles where id in (me,peer) and sharing)<>2 or not exists (
    select from grok_private.links where accepted and
    ((sender=me and recipient=peer) or (recipient=me and sender=peer))
  ) then raise exception 'unavailable'; end if;
  -- One mailbox per directed pair. The unique index serializes competing sends.
  insert into grok_private.pokes as p(sender,recipient,kind) values(me,peer,preset)
    on conflict(sender,recipient) do update set kind=preset,sent=clock_timestamp(),unread=true
    where p.sent<=clock_timestamp()-interval '1 minute' and not p.unread;
  if not found then raise exception 'cooldown'; end if;
end $$;

-- Poll and consume at most one unread preset, only for the current recipient.
create function public.friend_snapshot() returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  me uuid := auth.uid();
  d date := (now() at time zone 'America/Chicago')::date;
  enabled boolean;
  incoming jsonb;
  people jsonb;
  requests jsonb;
begin
  select sharing into strict enabled from grok_private.profiles where id=me for share;
  if enabled then
    select jsonb_agg(p.handle order by p.handle) into requests
      from grok_private.links l join grok_private.profiles p on p.id=l.sender
      where l.recipient=me and not l.accepted and p.sharing;
    update grok_private.pokes k set unread=false
      from grok_private.profiles p
      where p.id=k.sender and k.recipient=me and k.unread and k.sender=(
        select q.sender from grok_private.pokes q join grok_private.profiles s on s.id=q.sender
        where q.recipient=me and q.unread and s.sharing and exists (
          select from grok_private.links where accepted and
          ((sender=me and recipient=q.sender) or (recipient=me and sender=q.sender)))
        order by q.sent limit 1 for update of q skip locked)
      returning jsonb_build_object('handle',p.handle,'kind',k.kind) into incoming;

    select jsonb_agg(jsonb_build_object(
      'handle',p.handle,'shell',p.shell,'seen',c.seen,
      'score',jsonb_build_object(
        'bots',coalesce(c.working,0),'hours',coalesce(c.hours,0),'clean',coalesce(c.clean,0),
        'streak',case when p.active_day>=d-1 then p.streak else 0 end,
        'today',case when (c.seen at time zone 'America/Chicago')::date=d then c.today else 0 end,
        'week',case when date_trunc('week',c.seen at time zone 'America/Chicago')=date_trunc('week',d::timestamp) then c.week else 0 end),
      'pets',coalesce((select jsonb_agg(jsonb_build_object('face',face,'line',line,'minutes',minutes) order by slot)
        from grok_private.pets where owner=p.id),'[]'::jsonb)
    ) order by p.handle) into people
    from grok_private.profiles p left join grok_private.cards c on c.owner=p.id
    where p.sharing and (p.id=me or exists(select from grok_private.links where accepted and
      ((sender=me and recipient=p.id) or (recipient=me and sender=p.id))));
  end if;
  return jsonb_build_object('sharing',enabled,'people',coalesce(people,'[]'::jsonb),
    'requests',coalesce(requests,'[]'::jsonb),'poke',incoming);
end $$;

revoke all on function public.friend_register(), public.friend_share(boolean),
  public.friend_publish(text,int,int,int,int,int,jsonb), public.friend_connect(text),
  public.friend_poke(text,public.poke_type), public.friend_snapshot() from public,anon,authenticated;
grant execute on function public.friend_register(), public.friend_share(boolean),
  public.friend_publish(text,int,int,int,int,int,jsonb), public.friend_connect(text),
  public.friend_poke(text,public.poke_type), public.friend_snapshot() to authenticated;
commit;
