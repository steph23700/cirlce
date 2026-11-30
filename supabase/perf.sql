-- Performance du relais (v1.4.0)
-- Constat : chaque interrogation (cp_pull) exécutait 4 DELETE sans index et écrivait last_seen.
-- Correctifs : index, purge planifiée (pg_cron) + purge opportuniste rare, last_seen écrit au plus toutes les 5 min.

create index if not exists queue_created_idx     on public.queue (created_at);
create index if not exists media_created_idx     on public.media (created_at);
create index if not exists mailboxes_seen_idx    on public.mailboxes (last_seen);
create index if not exists rate_limit_w_idx      on public.rate_limit (w);

-- Purge complète (appelée par la tâche planifiée).
create or replace function public._cp_purge_all() returns void
language sql security definer set search_path = public as $$
  delete from public.queue where created_at < now() - interval '7 days';
  delete from public.media where created_at < now() - interval '7 days';
  delete from public.rate_limit where w < now() - interval '1 day';
  delete from public.mailboxes where last_seen < now() - interval '30 days';
$$;
revoke all on function public._cp_purge_all() from public;

-- Les appelants existants gardent `perform _cp_purge()` : elle ne fait plus qu'un tirage au sort bon marché.
create or replace function public._cp_purge() returns void
language plpgsql security definer set search_path = public as $$
begin
  if random() < 0.002 then perform public._cp_purge_all(); end if;
end $$;
revoke all on function public._cp_purge() from public;

create or replace function public.cp_pull(p_id text, p_token text)
returns table(id uuid, payload text)
language plpgsql security definer set search_path = public as $$
begin
  perform public._cp_purge();
  if not exists (select 1 from public.mailboxes m where m.id = p_id and m.token_hash = public._cp_hash(p_token)) then
    raise exception 'denied';
  end if;
  -- écriture évitée dans 99 % des cas : last_seen sert seulement à purger les boîtes abandonnées (30 jours)
  update public.mailboxes m set last_seen = now()
   where m.id = p_id and m.last_seen < now() - interval '5 minutes';
  return query select q.id, q.payload from public.queue q where q.mailbox_id = p_id order by q.created_at limit 200;
end $$;
revoke all on function public.cp_pull(text, text) from public;
grant execute on function public.cp_pull(text, text) to anon, authenticated;

-- Tâche planifiée : toutes les 10 minutes.
create extension if not exists pg_cron;
select cron.unschedule('cp_purge_all') where exists (select 1 from cron.job where jobname = 'cp_purge_all');
select cron.schedule('cp_purge_all', '*/10 * * * *', 'select public._cp_purge_all()');
