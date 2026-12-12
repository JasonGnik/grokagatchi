begin;
alter table grok_private.cards
  add column commits_today integer not null default 0 check (commits_today between 0 and 99999),
  add column commits_week integer not null default 0 check (commits_week between commits_today and 99999),
  add column prs_today integer not null default 0 check (prs_today between 0 and 9999),
  add column prs_week integer not null default 0 check (prs_week between prs_today and 99999);
update grok_private.cards set prs_today=today, prs_week=week;
alter table grok_private.cards drop column week, drop column today;

drop function public.friend_publish(text,int,int,int,int,int,jsonb);
create function public.friend_publish(skin text, bots int, prs_today int, prs_week int, commits_today int, commits_week int, agent_hours int, runs int, pets jsonb)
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
  insert into grok_private.cards(owner,working,prs_today,prs_week,commits_today,commits_week,hours,clean)
    values(me,bots,prs_today,prs_week,commits_today,commits_week,agent_hours,runs);
  insert into grok_private.pets(owner,slot,face,line,minutes)
    select me,i,p->>'face',p->>'line',(p->>'minutes')::int
    from jsonb_array_elements(pets) with ordinality as t(p,i);
end $$;

create or replace function public.friend_snapshot() returns jsonb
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
        'prs_today',case when (c.seen at time zone 'America/Chicago')::date=d then c.prs_today else 0 end,
        'prs_week',case when date_trunc('week',c.seen at time zone 'America/Chicago')=date_trunc('week',d::timestamp) then c.prs_week else 0 end,
        'commits_today',case when (c.seen at time zone 'America/Chicago')::date=d then c.commits_today else 0 end,
        'commits_week',case when date_trunc('week',c.seen at time zone 'America/Chicago')=date_trunc('week',d::timestamp) then c.commits_week else 0 end),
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

revoke all on function public.friend_publish(text,int,int,int,int,int,int,int,jsonb) from public, anon, authenticated;
grant execute on function public.friend_publish(text,int,int,int,int,int,int,int,jsonb) to authenticated;
commit;
