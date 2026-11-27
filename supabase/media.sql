-- Médias éphémères (photos, vocaux) : stockés chiffrés, supprimés dès que tous les destinataires les ont ouverts,
-- et purgés après 7 jours dans tous les cas. Le serveur ne détient jamais la clé de déchiffrement.

create table if not exists public.media (
  id         text primary key check (id ~ '^[0-9a-f]{24}$'),
  owner      text not null references public.mailboxes(id) on delete cascade, -- panic => médias supprimés
  data       text not null check (length(data) <= 3000000),
  expected   int  not null check (expected between 1 and 19),
  viewers    text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists media_owner_idx on public.media (owner);

alter table public.media enable row level security;
revoke all on public.media from anon, authenticated;

create or replace function public._cp_purge() returns void
language sql security definer set search_path = public as $$
  delete from public.queue where created_at < now() - interval '7 days';
  delete from public.media where created_at < now() - interval '7 days';
$$;

-- Dépose un média chiffré. Réservé aux détenteurs d'une boîte (quotas : 20 médias / 40 M caractères en attente).
create or replace function public.cp_media_put(p_owner text, p_token text, p_id text, p_data text, p_expected int)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes m where m.id = p_owner and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  if p_expected < 1 or p_expected > 19 or length(p_data) > 3000000 then return false; end if;
  if (select count(*) from public.media where owner = p_owner) >= 20 then return false; end if;
  if (select coalesce(sum(length(data)), 0) from public.media where owner = p_owner) + length(p_data) > 40000000 then return false; end if;
  insert into public.media (id, owner, data, expected) values (p_id, p_owner, p_data, p_expected);
  return true;
end $$;

-- Lecture UNIQUE par destinataire : renvoie le média puis le supprime quand tous l'ont ouvert.
-- Renvoie null si le média n'existe plus, s'il a déjà été ouvert par ce destinataire, ou si l'appelant est l'expéditeur.
create or replace function public.cp_media_get(p_id text, p_viewer text, p_token text)
returns text
language plpgsql security definer set search_path = public as $$
declare r public.media%rowtype;
begin
  if not exists (select 1 from public.mailboxes m where m.id = p_viewer and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  select * into r from public.media where id = p_id for update;
  if not found or r.owner = p_viewer or p_viewer = any(r.viewers) then return null; end if;
  if cardinality(r.viewers) + 1 >= r.expected then
    delete from public.media where id = p_id;
  else
    update public.media set viewers = array_append(viewers, p_viewer) where id = p_id;
  end if;
  return r.data;
end $$;

-- L'expéditeur peut retirer son média (envoi échoué).
create or replace function public.cp_media_drop(p_id text, p_owner text, p_token text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.mailboxes m where m.id = p_owner and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  delete from public.media where id = p_id and owner = p_owner;
end $$;

revoke all on function public.cp_media_put(text, text, text, text, int) from public;
revoke all on function public.cp_media_get(text, text, text) from public;
revoke all on function public.cp_media_drop(text, text, text) from public;
grant execute on function public.cp_media_put(text, text, text, text, int) to anon, authenticated;
grant execute on function public.cp_media_get(text, text, text) to anon, authenticated;
grant execute on function public.cp_media_drop(text, text, text) to anon, authenticated;
