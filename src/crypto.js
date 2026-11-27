// Couche cryptographique (libsodium). Aucune dépendance au navigateur : testable sous Node.
import sodium from 'libsodium-wrappers-sumo'

export async function initCrypto() {
  await sodium.ready
  return sodium
}

const V = () => sodium.base64_variants.URLSAFE_NO_PADDING
export const b64 = (u8) => sodium.to_base64(u8, V())
export const unb64 = (s) => sodium.from_base64(s, V())

function concat(...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(len)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

// ---------- Clé locale dérivée de la phrase secrète (Argon2id) ----------
export const newSalt = () => sodium.randombytes_buf(16) // taille du sel Argon2id

export function deriveKey(passphrase, salt) {
  return sodium.crypto_pwhash(
    32,
    passphrase,
    salt,
    3, // opslimit
    64 * 1024 * 1024, // 64 Mo : supportable sur mobile
    sodium.crypto_pwhash_ALG_ARGON2ID13
  )
}

// ---------- Chiffrement du stockage local (secretbox) ----------
export function encryptBlob(key, obj) {
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES)
  const pt = sodium.from_string(JSON.stringify(obj))
  return concat(nonce, sodium.crypto_secretbox_easy(pt, nonce, key))
}

export function decryptBlob(key, blob) {
  const n = sodium.crypto_secretbox_NONCEBYTES
  const pt = sodium.crypto_secretbox_open_easy(blob.slice(n), blob.slice(0, n), key)
  return JSON.parse(sodium.to_string(pt))
}

// ---------- Identité ----------
export function newIdentity() {
  const kp = sodium.crypto_box_keypair()
  return {
    pk: b64(kp.publicKey),
    sk: b64(kp.privateKey),
    token: sodium.to_hex(sodium.randombytes_buf(32)), // secret d'accès à la boîte du relais
  }
}

export const mailboxId = (pkB64) => sodium.to_hex(sodium.crypto_generichash(16, unb64(pkB64)))

export const makeCode = (pkB64) => 'CP1.' + pkB64

export function parseCode(code) {
  const c = String(code || '').trim().replace(/\s+/g, '')
  if (!c.startsWith('CP1.')) throw new Error('Code invalide')
  const pk = c.slice(4)
  if (unb64(pk).length !== sodium.crypto_box_PUBLICKEYBYTES) throw new Error('Code invalide')
  return pk
}

// Numéro de sécurité identique des deux côtés : à comparer en personne ou par un autre canal.
export function safetyNumber(pkA, pkB) {
  const [a, b] = [pkA, pkB].sort()
  const h = sodium.crypto_generichash(48, concat(unb64(a), unb64(b)))
  const dv = new DataView(h.buffer, h.byteOffset, h.byteLength)
  const groups = []
  for (let i = 0; i < 12; i++) groups.push(String(dv.getUint32(i * 4) % 100000).padStart(5, '0'))
  return groups.join(' ')
}

// ---------- Messages ----------
// Enveloppe : crypto_box_seal( version | pkExpéditeur | nonce | crypto_box(message) ).
// Le relais ne voit ni l'expéditeur, ni le contenu ; la taille est arrondie à 256 octets.
const BLOCK = 256

export function encryptMessage(me, theirPkB64, message) {
  const theirPk = unb64(theirPkB64)
  const body = sodium.pad(sodium.from_string(JSON.stringify(message)), BLOCK)
  const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES)
  const box = sodium.crypto_box_easy(body, nonce, theirPk, unb64(me.sk))
  const inner = concat(new Uint8Array([1]), unb64(me.pk), nonce, box)
  return b64(sodium.crypto_box_seal(inner, theirPk))
}

export function decryptMessage(me, payloadB64) {
  const pk = unb64(me.pk)
  const sk = unb64(me.sk)
  const inner = sodium.crypto_box_seal_open(unb64(payloadB64), pk, sk)
  if (inner[0] !== 1) throw new Error('Version inconnue')
  const senderPk = inner.slice(1, 33)
  const nonce = inner.slice(33, 33 + sodium.crypto_box_NONCEBYTES)
  const box = inner.slice(33 + sodium.crypto_box_NONCEBYTES)
  const body = sodium.crypto_box_open_easy(box, nonce, senderPk, sk)
  const msg = JSON.parse(sodium.to_string(sodium.unpad(body, BLOCK)))
  return { ...msg, senderPk: b64(senderPk) }
}

export const randomId = () => sodium.to_hex(sodium.randombytes_buf(12))
export const wipe = (u8) => u8 && sodium.memzero(u8)

// ---------- Médias (photos, vocaux) : chiffrés avec une clé aléatoire unique, transmise dans le message ----------
export function encryptMedia(bytes) {
  const key = sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES)
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES)
  const blob = concat(nonce, sodium.crypto_secretbox_easy(bytes, nonce, key))
  return { data: b64(blob), key: b64(key) }
}

export function decryptMedia(dataB64, keyB64) {
  const blob = unb64(dataB64)
  const n = sodium.crypto_secretbox_NONCEBYTES
  return sodium.crypto_secretbox_open_easy(blob.slice(n), blob.slice(0, n), unb64(keyB64))
}
