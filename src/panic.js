// Bouton panic : efface tout sur le téléphone ET la boîte du relais, puis recharge une application vierge.
import { panicRemote } from './relay.js'
import { wipeLocal } from './storage.js'

// creds = { id, token } si la session est déverrouillée, sinon null (effacement local seul).
export async function panic(creds) {
  const remote = creds
    ? Promise.race([
        panicRemote(creds.id, creds.token).catch(() => {}),
        new Promise((r) => setTimeout(r, 2500)), // ne jamais bloquer l'effacement local sur le réseau
      ])
    : Promise.resolve()
  await Promise.allSettled([wipeLocal(), remote])
  location.replace('/')
}
