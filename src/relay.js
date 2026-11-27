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
export const push = (id, payload) => rpc('cp_push', { p_id: id, p_payload: payload })
export const pull = (id, token) => rpc('cp_pull', { p_id: id, p_token: token })
export const ack = (id, token, ids) => rpc('cp_ack', { p_id: id, p_token: token, p_ids: ids })
export const panicRemote = (id, token) => rpc('cp_panic', { p_id: id, p_token: token })
