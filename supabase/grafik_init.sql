-- Grafik zmian: tabele i funkcje w Supabase (projekt grafik-zmian)
create schema if not exists grafik;
revoke all on schema grafik from public, anon, authenticated;

create table if not exists grafik.state (
  id int primary key default 1 check (id = 1),
  data jsonb not null,
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);
create table if not exists grafik.history (
  id bigserial primary key,
  data jsonb not null,
  version bigint not null,
  saved_at timestamptz not null default now()
);
create table if not exists grafik.secret (
  id int primary key default 1 check (id = 1),
  token text not null
);
alter table grafik.state enable row level security;
alter table grafik.history enable row level security;
alter table grafik.secret enable row level security;

create or replace function public.grafik_get(p_secret text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from grafik.secret where token = p_secret) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return coalesce(
    (select jsonb_build_object('data', data, 'version', version) from grafik.state where id = 1),
    jsonb_build_object('data', null, 'version', 0));
end $$;

create or replace function public.grafik_put(p_secret text, p_data jsonb, p_version bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v bigint;
begin
  if not exists (select 1 from grafik.secret where token = p_secret) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_version = 0 then
    insert into grafik.state (id, data, version) values (1, p_data, 1)
      on conflict (id) do nothing returning version into v;
  else
    update grafik.state set data = p_data, version = version + 1, updated_at = now()
      where id = 1 and version = p_version returning version into v;
  end if;
  if v is null then
    return jsonb_build_object('ok', false, 'conflict', true);
  end if;
  insert into grafik.history (data, version) values (p_data, v);
  delete from grafik.history where id not in (select id from grafik.history order by id desc limit 100);
  return jsonb_build_object('ok', true, 'version', v);
end $$;

revoke all on function public.grafik_get(text) from public;
revoke all on function public.grafik_put(text, jsonb, bigint) from public;
grant execute on function public.grafik_get(text) to anon;
grant execute on function public.grafik_put(text, jsonb, bigint) to anon;
