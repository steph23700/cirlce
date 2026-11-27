-- Relais aveugle et éphémère : le serveur ne reçoit que du chiffré (enveloppe "sealed box"),
-- le supprime dès que le destinataire l'accuse réception, et purge tout après 7 jours.
-- Aucun accès direct aux tables : tout passe par les fonctions ci-dessous.

create table if not exists public.mailboxes (
  id         text primary key,            -- hash de la clé publique (public par construction)
  token_hash text not null,               -- sha256 du secret de lecture (jamais le secret lui-même)
  created_at timestamptz not null default now()
);

create table if not exists public.queue (
  id         uuid primary key default gen_random_uuid(),
  mailbox_id text not null references public.mailboxes(id) on delete cascade,
  payload    text not null check (length(payload) <= 32000),
  created_at timestamptz not null default now()
);

create index if not exists queue_mailbox_idx on public.queue (mailbox_id, created_at);

alter table public.mailboxes enable row level security;
alter table public.queue enable row level security;
-- Volontairement aucune policy : anon / authenticated n'ont aucun accès direct.
revoke all on public.mailboxes from anon, authenticated;
revoke all on public.queue from anon, authenticated;

create or replace function public._cp_hash(p_token text) returns text
language sql immutable as $$
  select encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
$$;

create or replace function public._cp_purge() returns void
language sql security definer set search_path = public as $$
  delete from public.queue where created_at < now() - interval '7 days';
$$;

-- Crée la boîte (idempotent). Faux si l'id existe déjà avec un autre secret.
create or replace function public.cp_claim(p_id text, p_token text) returns boolean
language plpgsql security definer set search_path = public as $$
declare h text := public._cp_hash(p_token);
begin
  if length(p_id) <> 32 or length(p_token) <> 64 then return false; end if;
  insert into public.mailboxes (id, token_hash) values (p_id, h) on conflict (id) do nothing;
  return exists (select 1 from public.mailboxes where id = p_id and token_hash = h);
end $$;

-- Dépose un message chiffré dans la boîte du destinataire.
create or replace function public.cp_push(p_id text, p_payload text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes where id = p_id) then return false; end if;
  if (select count(*) from public.queue where mailbox_id = p_id) >= 500 then return false; end if;
  insert into public.queue (mailbox_id, payload) values (p_id, p_payload);
  return true;
end $$;

-- Lit les messages en attente (ne supprime pas : voir cp_ack).
create or replace function public.cp_pull(p_id text, p_token text)
returns table (id uuid, payload text)
language plpgsql security definer set search_path = public as $$
begin
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes m where m.id = p_id and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  return query select q.id, q.payload from public.queue q where q.mailbox_id = p_id order by q.created_at limit 200;
end $$;

-- Supprime définitivement les messages livrés.
create or replace function public.cp_ack(p_id text, p_token text, p_ids uuid[]) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.mailboxes m where m.id = p_id and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  delete from public.queue q where q.mailbox_id = p_id and q.id = any(p_ids);
end $$;

-- Bouton panic : supprime la boîte et tout ce qu'elle contient.
create or replace function public.cp_panic(p_id text, p_token text) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from public.mailboxes m where m.id = p_id and m.token_hash = public._cp_hash(p_token);
end $$;

revoke all on function public.cp_claim(text, text) from public;
revoke all on function public.cp_push(text, text) from public;
revoke all on function public.cp_pull(text, text) from public;
revoke all on function public.cp_ack(text, text, uuid[]) from public;
revoke all on function public.cp_panic(text, text) from public;
revoke all on function public._cp_hash(text) from public;
revoke all on function public._cp_purge() from public;

grant execute on function public.cp_claim(text, text) to anon, authenticated;
grant execute on function public.cp_push(text, text) to anon, authenticated;
grant execute on function public.cp_pull(text, text) to anon, authenticated;
grant execute on function public.cp_ack(text, text, uuid[]) to anon, authenticated;
grant execute on function public.cp_panic(text, text) to anon, authenticated;
