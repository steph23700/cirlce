// Client du relais aveugle (Supabase RPC). Aucune session, aucun cookie, aucun stockage navigateur.
import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL
const anon = import.meta.env.VITE_SUPABASE_ANON_KEY

export const relayConfigured = Boolean(url && anon)

const sb = relayConfigured
  ? createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })
  : null

async function rpc(fn, args) {
  if (!sb) throw new Error('Relais non configuré')
  const { data, error } = await sb.rpc(fn, args)
  if (error) throw new Error(error.message)
  return data
}

export const claim = (id, token) => rpc('cp_claim', { p_id: id, p_token: token })
export const push = (id, payload, quiet = false) => rpc('cp_push', { p_id: id, p_payload: payload, p_quiet: quiet })
export const pushSub = (id, token, sub) => rpc('cp_push_sub', { p_id: id, p_token: token, p_sub: sub })
export const pushUnsub = (id, token) => rpc('cp_push_unsub', { p_id: id, p_token: token })
export const pull = (id, token) => rpc('cp_pull', { p_id: id, p_token: token })
export const ack = (id, token, ids) => rpc('cp_ack', { p_id: id, p_token: token, p_ids: ids })
export const panicRemote = (id, token) => rpc('cp_panic', { p_id: id, p_token: token })

// Médias éphémères : déposés chiffrés, lus une seule fois par destinataire, supprimés quand tous les ont ouverts.
export const mediaPut = (owner, token, id, data, expected) =>
  rpc('cp_media_put', { p_owner: owner, p_token: token, p_id: id, p_data: data, p_expected: expected })
export const mediaGet = (id, viewer, token) => rpc('cp_media_get', { p_id: id, p_viewer: viewer, p_token: token })
export const mediaDrop = (id, owner, token) => rpc('cp_media_drop', { p_id: id, p_owner: owner, p_token: token })
