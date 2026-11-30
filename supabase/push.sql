-- Notifications Web Push (application fermée). Le serveur n'envoie JAMAIS de contenu :
-- un « réveil » vide qui fait afficher « Nouveau message ». Nécessite pg_net et l'Edge Function push-notify.
-- Les clés VAPID et le secret partagé sont dans public.config (non exposée), à insérer séparément :
--   insert into public.config values ('vapid_public','…'),('vapid_private','…'),('vapid_subject','mailto:…'),('push_secret','…');

create extension if not exists pg_net;

create table if not exists public.config (k text primary key, v text not null);
alter table public.config enable row level security;
revoke all on public.config from anon, authenticated;

create table if not exists public.push_subs (
  mailbox_id text primary key references public.mailboxes(id) on delete cascade,
  sub jsonb not null,
  last_push timestamptz,
  created_at timestamptz not null default now()
);
alter table public.push_subs enable row level security;
revoke all on public.push_subs from anon, authenticated;

alter table public.queue add column if not exists quiet boolean not null default false;

create or replace function public.cp_push_sub(p_id text, p_token text, p_sub jsonb) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.mailboxes m where m.id = p_id and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  if not public._cp_rl('sub', 30, 3600) then return false; end if;
  if coalesce(p_sub->>'endpoint', '') !~ '^https://' or length(p_sub->>'endpoint') > 1000
     or coalesce(p_sub#>>'{keys,p256dh}', '') = '' or coalesce(p_sub#>>'{keys,auth}', '') = '' then
    return false;
  end if;
  insert into public.push_subs (mailbox_id, sub) values (p_id, jsonb_build_object('endpoint', p_sub->>'endpoint', 'keys', p_sub->'keys'))
  on conflict (mailbox_id) do update set sub = excluded.sub, last_push = null;
  return true;
end $$;

create or replace function public.cp_push_unsub(p_id text, p_token text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.mailboxes m where m.id = p_id and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  delete from public.push_subs where mailbox_id = p_id;
end $$;

-- cp_push : paramètre p_quiet (messages de contrôle : accusés, suppressions) = pas de réveil.
drop function if exists public.cp_push(text, text);
create or replace function public.cp_push(p_id text, p_payload text, p_quiet boolean default false) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if length(p_payload) > 32000 then return false; end if;
  if not public._cp_rl('push', 600, 60) then return false; end if;
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes where id = p_id) then return false; end if;
  if (select count(*) from public.queue where mailbox_id = p_id) >= 500 then return false; end if;
  insert into public.queue (mailbox_id, payload, quiet) values (p_id, p_payload, coalesce(p_quiet, false));
  return true;
end $$;

-- Réveil : au plus un envoi par boîte toutes les 8 secondes (les rafales de groupe sont regroupées).
create or replace function public._cp_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare s record; sec text;
begin
  select * into s from public.push_subs where mailbox_id = new.mailbox_id;
  if not found then return new; end if;
  if s.last_push is not null and s.last_push > now() - interval '8 seconds' then return new; end if;
  select v into sec from public.config where k = 'push_secret';
  if sec is null then return new; end if;
  update public.push_subs set last_push = now() where mailbox_id = new.mailbox_id;
  perform net.http_post(
    url := 'https://hczcljixrcglxdvlaeya.supabase.co/functions/v1/push-notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cp-secret', sec),
    body := jsonb_build_object('mailbox_id', new.mailbox_id),
    timeout_milliseconds := 5000
  );
  return new;
exception when others then
  return new; -- une notification ratée ne doit jamais bloquer l'envoi d'un message
end $$;

drop trigger if exists queue_notify on public.queue;
create trigger queue_notify after insert on public.queue
  for each row when (not new.quiet) execute function public._cp_notify();

revoke all on function public.cp_push_sub(text, text, jsonb) from public;
revoke all on function public.cp_push_unsub(text, text) from public;
revoke all on function public.cp_push(text, text, boolean) from public;
revoke all on function public._cp_notify() from public;
grant execute on function public.cp_push_sub(text, text, jsonb) to anon, authenticated;
grant execute on function public.cp_push_unsub(text, text) to anon, authenticated;
grant execute on function public.cp_push(text, text, boolean) to anon, authenticated;
