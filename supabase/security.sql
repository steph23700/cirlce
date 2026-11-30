-- Durcissement du relais : limites de débit par adresse IP (hachée, jamais stockée en clair),
-- purge des boîtes inactives. S'applique après schema.sql et media.sql.

create table if not exists public.rate_limit (
  k text primary key,          -- action + sha256(IP)
  n int  not null,
  w timestamptz not null       -- début de la fenêtre
);
alter table public.rate_limit enable row level security;
revoke all on public.rate_limit from anon, authenticated;

alter table public.mailboxes add column if not exists last_seen timestamptz not null default now();

-- Vrai si la requête est dans la limite (p_max appels par fenêtre de p_secs secondes et par IP).
create or replace function public._cp_rl(p_action text, p_max int, p_secs int) returns boolean
language plpgsql security definer set search_path = public as $$
declare hdr json; ip text; kk text; cur int;
begin
  begin hdr := nullif(current_setting('request.headers', true), '')::json; exception when others then hdr := null; end;
  ip := btrim(split_part(coalesce(hdr->>'cf-connecting-ip', hdr->>'sb-forwarded-for', hdr->>'x-forwarded-for', ''), ',', 1));
  if ip = '' then return true; end if;
  kk := p_action || ':' || encode(sha256(convert_to(ip, 'UTF8')), 'hex');
  insert into public.rate_limit as r (k, n, w) values (kk, 1, now())
  on conflict (k) do update set
    n = case when r.w < now() - make_interval(secs => p_secs) then 1 else r.n + 1 end,
    w = case when r.w < now() - make_interval(secs => p_secs) then now() else r.w end
  returning n into cur;
  return cur <= p_max;
end $$;
revoke all on function public._cp_rl(text, int, int) from public;

create or replace function public._cp_purge() returns void
language sql security definer set search_path = public as $$
  delete from public.queue where created_at < now() - interval '7 days';
  delete from public.media where created_at < now() - interval '7 days';
  delete from public.rate_limit where w < now() - interval '1 day';
  delete from public.mailboxes where last_seen < now() - interval '30 days';
$$;

create or replace function public.cp_claim(p_id text, p_token text) returns boolean
language plpgsql security definer set search_path = public as $$
declare h text := public._cp_hash(p_token);
begin
  if length(p_id) <> 32 or length(p_token) <> 64 then return false; end if;
  if not public._cp_rl('claim', 60, 3600) then return false; end if;
  insert into public.mailboxes (id, token_hash) values (p_id, h) on conflict (id) do nothing;
  update public.mailboxes set last_seen = now() where id = p_id and token_hash = h;
  return exists (select 1 from public.mailboxes where id = p_id and token_hash = h);
end $$;

create or replace function public.cp_push(p_id text, p_payload text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if length(p_payload) > 32000 then return false; end if;
  if not public._cp_rl('push', 600, 60) then return false; end if;
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes where id = p_id) then return false; end if;
  if (select count(*) from public.queue where mailbox_id = p_id) >= 500 then return false; end if;
  insert into public.queue (mailbox_id, payload) values (p_id, p_payload);
  return true;
end $$;

create or replace function public.cp_pull(p_id text, p_token text)
returns table (id uuid, payload text)
language plpgsql security definer set search_path = public as $$
begin
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes m where m.id = p_id and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  update public.mailboxes m set last_seen = now() where m.id = p_id;
  return query select q.id, q.payload from public.queue q where q.mailbox_id = p_id order by q.created_at limit 200;
end $$;

create or replace function public.cp_media_put(p_owner text, p_token text, p_id text, p_data text, p_expected int)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes m where m.id = p_owner and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  if not public._cp_rl('media', 60, 3600) then return false; end if;
  if p_expected < 1 or p_expected > 19 or length(p_data) > 3000000 then return false; end if;
  if (select count(*) from public.media where owner = p_owner) >= 20 then return false; end if;
  if (select coalesce(sum(length(data)), 0) from public.media where owner = p_owner) + length(p_data) > 40000000 then return false; end if;
  insert into public.media (id, owner, data, expected) values (p_id, p_owner, p_data, p_expected);
  return true;
end $$;
