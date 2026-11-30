// Code d'accès à 6 chiffres : raccourci de déverrouillage. La phrase secrète reste la clé principale.
// La clé maîtresse est enveloppée deux fois : Argon2id(code) puis AES-GCM avec une clé d'appareil non exportable.
// Sans cette clé d'appareil, copier les données du téléphone ne permet pas de tester les codes ailleurs.
import { deriveKey, newSalt, encryptBlob, decryptBlob, b64, unb64 } from './crypto.js'
import { putRaw, getRaw, delRaw } from './storage.js'

const DEV = 'devkey'
const WRAP = 'pinwrap'
export const PIN_MAX_TRIES = 5

export const pinSupported = () => Boolean(globalThis.crypto?.subtle && globalThis.indexedDB)

export function pinProblem(pin) {
  if (!/^\d{6}$/.test(pin)) return 'Le code doit contenir exactement 6 chiffres.'
  if (/^(\d)\1{5}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) return 'Code trop simple (ex. 123456, 000000).'
  return ''
}

async function deviceKey(create) {
  let k = await getRaw(DEV)
  if (!k && create) {
    k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    await putRaw(DEV, k)
  }
  return k
}

export async function enablePin(masterKey, pin) {
  const salt = newSalt()
  const inner = encryptBlob(deriveKey(pin, salt), { k: b64(masterKey) })
  const dk = await deviceKey(true)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dk, inner))
  const out = new Uint8Array(12 + ct.length)
  out.set(iv)
  out.set(ct, 12)
  await putRaw(WRAP, out)
  return b64(salt)
}

// Renvoie la clé maîtresse, ou lève une erreur si le code est faux.
export async function unlockWithPin(pin, saltB64) {
  const dk = await deviceKey(false)
  const w = await getRaw(WRAP)
  if (!dk || !w) throw new Error('Code non configuré')
  const u = new Uint8Array(w)
  const inner = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12) }, dk, u.slice(12)))
  return unb64(decryptBlob(deriveKey(pin, unb64(saltB64)), inner).k)
}

export async function disablePin() {
  await delRaw(WRAP)
  await delRaw(DEV)
}
