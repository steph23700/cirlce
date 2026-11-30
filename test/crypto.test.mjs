import assert from 'node:assert/strict'
import * as C from '../src/crypto.js'

await C.initCrypto()

// Identités
const alice = C.newIdentity()
const bob = C.newIdentity()
const eve = C.newIdentity()

// Message aller-retour
const payload = C.encryptMessage(alice, bob.pk, { id: 'm1', t: 1, text: 'Salut Bob ☕' })
const got = C.decryptMessage(bob, payload)
assert.equal(got.text, 'Salut Bob ☕')
assert.equal(got.senderPk, alice.pk)
console.log('ok  aller-retour + expéditeur authentifié')

// Un tiers ne peut pas lire
assert.throws(() => C.decryptMessage(eve, payload))
console.log('ok  un tiers ne peut pas déchiffrer')

// Altération détectée
const bytes = C.unb64(payload)
bytes[bytes.length - 3] ^= 1
assert.throws(() => C.decryptMessage(bob, C.b64(bytes)))
console.log('ok  altération détectée')

// Le relais ne voit pas la taille exacte (arrondi par blocs de 256)
const p1 = C.unb64(C.encryptMessage(alice, bob.pk, { id: 'a', t: 1, text: 'a' })).length
const p2 = C.unb64(C.encryptMessage(alice, bob.pk, { id: 'a', t: 1, text: 'abcdefghij' })).length
assert.equal(p1, p2)
console.log('ok  taille masquée par padding')

// Deux chiffrements du même message diffèrent
assert.notEqual(
  C.encryptMessage(alice, bob.pk, { id: 'x', t: 1, text: 'x' }),
  C.encryptMessage(alice, bob.pk, { id: 'x', t: 1, text: 'x' })
)
console.log('ok  chiffrement non déterministe')

// Numéro de sécurité symétrique
assert.equal(C.safetyNumber(alice.pk, bob.pk), C.safetyNumber(bob.pk, alice.pk))
assert.notEqual(C.safetyNumber(alice.pk, bob.pk), C.safetyNumber(alice.pk, eve.pk))
console.log('ok  numéro de sécurité symétrique')

// Codes de contact
assert.equal(C.parseCode(' ' + C.makeCode(alice.pk) + '\n'), alice.pk)
assert.throws(() => C.parseCode('CP1.abc'))
assert.throws(() => C.parseCode('hello'))
assert.equal(C.mailboxId(alice.pk), C.mailboxId(alice.pk))
console.log('ok  codes de contact')

// Coffre local : bonne phrase OK, mauvaise phrase refusée
const salt = C.newSalt()
const key = C.deriveKey('phrase secrète correcte', salt)
const blob = C.encryptBlob(key, { secret: 42 })
assert.deepEqual(C.decryptBlob(key, blob), { secret: 42 })
assert.throws(() => C.decryptBlob(C.deriveKey('mauvaise phrase', salt), blob))
console.log('ok  coffre local (Argon2id + secretbox)')


// Médias chiffrés
{
  const raw = new Uint8Array(5000).map((_, i) => i % 251)
  const { data, key } = C.encryptMedia(raw)
  assert.deepEqual(C.decryptMedia(data, key), raw)
  assert.throws(() => C.decryptMedia(data, C.encryptMedia(raw).key))
  console.log('ok  médias : chiffrement aller-retour, mauvaise clé refusée')
}

// QR code : le code d'identité survit à la génération puis au décodage
{
  const QR = (await import('qrcode')).default
  const jsQR = (await import('jsqr')).default
  const id = C.newIdentity()
  const code = C.makeCode(id.pk)
  const q = QR.create(code, { errorCorrectionLevel: 'M' })
  const n = q.modules.size, scale = 6, margin = 4, size = (n + margin * 2) * scale
  const px = new Uint8ClampedArray(size * size * 4).fill(255)
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.modules.get(x, y))
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const o = (((y + margin) * scale + dy) * size + (x + margin) * scale + dx) * 4
      px[o] = px[o + 1] = px[o + 2] = 0
    }
  const r = jsQR(px, size, size)
  assert.equal(r?.data, code)
  assert.equal(C.parseCode(r.data), id.pk)
  console.log('ok  QR code : génération puis lecture identiques')
}

console.log('\nTous les tests passent.')
