// Stockage local : IndexedDB (blobs déjà chiffrés) + métadonnées non sensibles (sel, compteurs).
import { encryptBlob, decryptBlob } from './crypto.js'

const DB_NAME = 'cercle-v1'
const STORE = 'vault'
const META_KEY = 'cercle.meta'

let dbPromise
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, 1)
      r.onupgradeneeded = () => r.result.createObjectStore(STORE)
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
  }
  return dbPromise
}

const tx = async (mode, fn) => {
  const d = await db()
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode)
    const req = fn(t.objectStore(STORE))
    t.oncomplete = () => resolve(req?.result)
    t.onerror = () => reject(t.error)
  })
}

export const putRaw = (k, u8) => tx('readwrite', (s) => s.put(u8, k))
export const getRaw = (k) => tx('readonly', (s) => s.get(k))
export const delRaw = (k) => tx('readwrite', (s) => s.delete(k))

export const vaultPut = (key, k, obj) => putRaw(k, encryptBlob(key, obj))
export async function vaultGet(key, k) {
  const raw = await getRaw(k)
  return raw ? decryptBlob(key, new Uint8Array(raw)) : null
}

// ----- Métadonnées (sel Argon2, tentatives, réglages) : rien de secret -----
export function loadMeta() {
  try {
    return JSON.parse(localStorage.getItem(META_KEY))
  } catch {
    return null
  }
}
export const saveMeta = (m) => localStorage.setItem(META_KEY, JSON.stringify(m))

// ----- Effacement total du téléphone -----
export async function wipeLocal() {
  const jobs = []
  try {
    const d = await Promise.race([db(), new Promise((r) => setTimeout(r, 300))])
    d?.close?.()
  } catch {}
  dbPromise = null
  // Supprime toutes les bases IndexedDB de l'origine
  try {
    const dbs = (await indexedDB.databases?.()) || [{ name: DB_NAME }]
    for (const { name } of dbs) {
      if (!name) continue
      jobs.push(
        new Promise((res) => {
          const r = indexedDB.deleteDatabase(name)
          r.onsuccess = r.onerror = r.onblocked = () => res()
        })
      )
    }
  } catch {}
  try { localStorage.clear() } catch {}
  try { sessionStorage.clear() } catch {}
  try {
    for (const k of await caches.keys()) jobs.push(caches.delete(k))
  } catch {}
  try {
    for (const r of await navigator.serviceWorker.getRegistrations()) jobs.push(r.unregister())
  } catch {}
  try {
    document.cookie.split(';').forEach((c) => {
      const n = c.split('=')[0].trim()
      if (n) document.cookie = `${n}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
    })
  } catch {}
  await Promise.allSettled(jobs)
}
