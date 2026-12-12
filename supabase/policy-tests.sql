-- Run as postgres in a disposable project. All fixtures and changes roll back.
begin;
insert into auth.users(id) values
 ('00000000-0000-4000-8000-000000000001'),
 ('00000000-0000-4000-8000-000000000002'),
 ('00000000-0000-4000-8000-000000000003'),
 ('00000000-0000-4000-8000-000000000004');
insert into auth.identities(user_id,provider,provider_id,identity_data)
 select id,'github',id::text,jsonb_build_object('sub',id,'user_name','cl9test'||right(id::text,1))
 from auth.users where id::text like '00000000-0000-4000-8000-00000000000_' and right(id::text,1) in ('1','2','3');

do $$
begin
  assert (select count(*)=5 from pg_class where relnamespace='grok_private'::regnamespace
    and relkind='r' and relrowsecurity);
  assert not has_schema_privilege('authenticated','grok_private','usage');
  assert not has_function_privilege('anon','public.friend_publish(text,int,int,int,int,int,int,int,jsonb)','execute');
  assert not has_function_privilege('anon','public.friend_snapshot()','execute');
end $$;

set local role authenticated;
do $$
declare
  prefix constant text := '00000000-0000-4000-8000-00000000000';
  sample constant jsonb := '[{"face":"kc","line":"tests","minutes":9}]';
  data jsonb;
begin
  perform set_config('request.jwt.claim.sub',prefix||4,true);
  begin perform public.friend_register(); raise exception 'non-GitHub identity registered';
  exception when no_data_found then null; end;
  begin update grok_private.profiles set sharing=true; raise exception 'direct update allowed';
  exception when insufficient_privilege then null; end;
  for i in 1..3 loop
    perform set_config('request.jwt.claim.sub',prefix||i,true);
    assert public.friend_register()='cl9test'||i;
    assert public.friend_snapshot()->>'sharing'='false';
    perform public.friend_share(true);
    perform public.friend_publish('bubble',1,i,7,i+4,60,5,4,sample);
    assert jsonb_array_length(public.friend_snapshot()->'people')=1;
  end loop;
  perform set_config('request.jwt.claim.sub',prefix||1,true);
  begin perform public.friend_publish('bubble',1,0,0,0,0,0,0,'[{"face":"path","line":"tests","minutes":9}]');
    raise exception 'free text accepted'; exception when check_violation then null; end;
  begin perform public.friend_publish('bubble',1,0,0,0,0,0,0,'[{"face":"kc","line":"tests","minutes":9,"extra":"bad"}]');
    raise exception 'extra key accepted'; exception when raise_exception then assert sqlerrm='invalid pet'; end;
  perform public.friend_connect('CL9test2');
  perform public.friend_connect('cl9test2');
  assert jsonb_array_length(public.friend_snapshot()->'people')=1;
  begin perform public.friend_poke('cl9test2','wave'); raise exception 'self-accepted';
    exception when raise_exception then assert sqlerrm='unavailable'; end;
  perform set_config('request.jwt.claim.sub',prefix||2,true);
  data:=public.friend_snapshot();
  assert data->'requests'='["cl9test1"]' and jsonb_array_length(data->'people')=1;
  perform public.friend_connect('cl9test1');
  data:=public.friend_snapshot();
  assert jsonb_array_length(data->'people')=2 and data#>'{people,0,pets}'=sample;
  assert data#>>'{people,0,score,prs_today}'='1' and data#>>'{people,1,score,prs_today}'='2';
  assert data#>'{people,0,score}' @> '{"prs_week":7,"commits_today":5,"commits_week":60}';
  begin perform public.friend_publish('bubble',1,1,7,-1,2,5,4,sample);
    raise exception 'negative commits'; exception when check_violation then null; end;
  begin perform public.friend_publish('bubble',1,1,7,5,4,5,4,sample);
    raise exception 'inverted commits'; exception when check_violation then null; end;
  begin perform public.friend_publish('bubble',1,1,100000,5,6,5,4,sample);
    raise exception 'unbounded PRs'; exception when check_violation then null; end;
  begin perform public.friend_poke('cl9test1','hello'); raise exception 'free text poke';
    exception when invalid_text_representation then null; end;
  perform public.friend_poke('cl9test1','wave');
  perform set_config('request.jwt.claim.sub',prefix||3,true);
  assert jsonb_array_length(public.friend_snapshot()->'people')=1;
  perform set_config('request.jwt.claim.sub',prefix||1,true);
  assert public.friend_snapshot()->'poke'='{"handle":"cl9test2","kind":"wave"}';
  assert public.friend_snapshot()->'poke'='null';
  perform set_config('request.jwt.claim.sub',prefix||2,true);
  begin perform public.friend_poke('cl9test1','zap'); raise exception 'cooldown bypass';
    exception when raise_exception then assert sqlerrm='cooldown'; end;
  perform public.friend_share(false);
  assert public.friend_snapshot()->'people'='[]';
  begin perform public.friend_publish('bubble',1,1,7,3,9,5,4,sample); raise exception 'published while off';
    exception when raise_exception then assert sqlerrm='sharing disabled'; end;
  perform set_config('request.jwt.claim.sub',prefix||1,true);
  assert jsonb_array_length(public.friend_snapshot()->'people')=1;
  begin perform public.friend_poke('cl9test2','wave'); raise exception 'poked while off';
    exception when raise_exception then assert sqlerrm='unavailable'; end;
end $$;
reset role;
do $$ begin
  assert not exists(select from grok_private.cards where owner='00000000-0000-4000-8000-000000000002');
  assert not exists(select from grok_private.pets where owner='00000000-0000-4000-8000-000000000002');
end $$;
rollback;
