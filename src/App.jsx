import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  initCrypto, newSalt, deriveKey, newIdentity, mailboxId, makeCode, parseCode,
  safetyNumber, encryptMessage, decryptMessage, randomId, b64, unb64, wipe, encryptMedia, decryptMedia,
} from './crypto.js'
import { vaultGet, vaultPut, delRaw, loadMeta, saveMeta } from './storage.js'
import { claim, push, pull, ack, mediaPut, mediaGet, mediaDrop, relayConfigured } from './relay.js'
import { compressImage, startRecording, baseMime, OK_MIME } from './media.js'
import { panic } from './panic.js'
import InstallPrompt from './InstallPrompt.jsx'
import { passStrength } from './strength.js'
import { askNotif, notifState, notifyNew, setBadge, enablePush, disablePush, pushSupported, isIOS, isStandalone } from './notify.js'
import { enablePin, unlockWithPin, disablePin, pinProblem, pinSupported, PIN_MAX_TRIES } from './pin.js'

const MAX_TEXT = 4000
// Cadence d'interrogation adaptative (réduit fortement la charge du relais sans pénaliser la réactivité) :
// 1,5 s tant que l'utilisateur agit ou qu'un message vient d'arriver/partir ; plus lent ensuite.
const POLL_MS = 1500
const HOT_MS = 120000 // fenêtre « active » après une action ou un message
const POLL_IDLE_MS = 3000 // visible mais inactif
const POLL_IDLE_PUSH_MS = 5000 // idem, notifications push actives (le push réveille l'application)
const POLL_HIDDEN_MS = 10000 // arrière-plan sans push
const POLL_HIDDEN_PUSH_MS = 45000 // arrière-plan avec push
const MAX_MEMBERS = 20
const previewOf = (m) => m.deleted ? '🚫 Message supprimé' : (m.kind === 'media' ? (m.mt === 'img' ? '📷 Photo' : '🎤 Message vocal') : m.text)
const validGid = (g) => typeof g === 'string' && /^g_[0-9a-f]{24}$/.test(g)
const validPk = (p) => {
  try {
    return typeof p === 'string' && unb64(p).length === 32
  } catch {
    return false
  }
}

// ---------- Bouton panic : maintenir 0,8 s ----------
function PanicButton({ onTrigger, label = 'PANIC' }) {
  const [holding, setHolding] = useState(false)
  const t = useRef()
  const start = () => {
    setHolding(true)
    t.current = setTimeout(() => {
      setHolding(false)
      onTrigger()
    }, 800)
  }
  const stop = () => {
    clearTimeout(t.current)
    setHolding(false)
  }
  return (
    <button
      className={'panic' + (holding ? ' holding' : '')}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(e) => e.preventDefault()}
      aria-label="Panic : maintenir pour tout effacer"
    >
      <span className="bar" />
      <span className="lbl">⏻ {label}</span>
    </button>
  )
}

const hm = (t) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
const dayKey = (t) => new Date(t).toDateString()
const dayLabel = (t) => {
  const d = new Date(t), n = new Date()
  if (d.toDateString() === n.toDateString()) return "Aujourd'hui"
  if (d.toDateString() === new Date(n - 864e5).toDateString()) return 'Hier'
  return d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })
}
const listTime = (t) => {
  const d = new Date(t), n = new Date()
  if (d.toDateString() === n.toDateString()) return hm(t)
  if (d.toDateString() === new Date(n - 864e5).toDateString()) return 'Hier'
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' })
}
const HUES = [212, 262, 172, 28, 330, 196, 100, 8]
function Avatar({ c, size = 46 }) {
  let h = 0
  for (const ch of c.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  const hue = HUES[h % HUES.length]
  const ini = (c.name || '?').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 1).toUpperCase() || '?'
  return (
    <span className={'avatar' + (c.group ? ' grp' : '')} style={{ width: size, height: size, fontSize: size * 0.42, '--h': hue }}>
      {c.group ? '👥' : ini}
    </span>
  )
}
const fmt = (t) =>
  new Date(t).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

export default function App() {
  const [phase, setPhase] = useState('boot') // boot | setup | locked | app | wiping
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [data, setData] = useState({ contacts: [], msgs: {} })
  const [view, setView] = useState({ name: 'list' }) // list | chat | add | me | settings
  const [meta, setMeta] = useState(null)
  const [viewer, setViewer] = useState(null) // média ouvert en plein écran
  const [q, setQ] = useState('')
  const [nbar, setNbar] = useState(true)
  const [pw, setPw] = useState('')
  const [welcome, setWelcome] = useState(true) // page d'accueil : uniquement à l'ouverture de l'application
  const [passMode, setPassMode] = useState(false) // true : saisie de la phrase au lieu du code à 6 chiffres
  const viewerUrl = useRef(null)
  const viewerBmp = useRef(null)
  const freeViewer = () => {
    if (viewerUrl.current) URL.revokeObjectURL(viewerUrl.current)
    viewerUrl.current = null
    viewerBmp.current?.close?.()
    viewerBmp.current = null
  }

  const dataRef = useRef(data)
  const viewRef = useRef(view)
  const sess = useRef({ key: null, identity: null })
  const lastActive = useRef(Date.now())
  const hiddenAt = useRef(null)
  const polling = useRef(false)
  const hotAt = useRef(Date.now()) // dernier message reçu ou envoyé
  const failN = useRef(0) // échecs consécutifs du relais (repli exponentiel)

  const setD = (d) => {
    dataRef.current = d
    setData(d)
  }
  const go = (v) => {
    viewRef.current = v
    setView(v)
  }

  useEffect(() => {
    initCrypto().then(() => {
      const m = loadMeta()
      setMeta(m)
      setPhase(m ? 'locked' : 'setup')
    })
  }, [])

  // ---------- Panic ----------
  const doPanic = useCallback(async () => {
    const { identity, key } = sess.current
    const creds = identity ? { id: mailboxId(identity.pk), token: identity.token } : null
    setPhase('wiping')
    // Prévenir chaque contact enregistré avant l'effacement (2,5 s maximum, en parallèle)
    if (identity) {
      const targets = dataRef.current.contacts.filter((c) => !c.group && !c.unknown).map((c) => c.pk)
      const note = { id: randomId(), t: Date.now(), k: 'pn' }
      await Promise.race([
        Promise.allSettled(targets.map((pk) => push(mailboxId(pk), encryptMessage(identity, pk, note)))),
        new Promise((r) => setTimeout(r, 2500)),
      ])
    }
    try {
      wipe(key)
    } catch {}
    sess.current = { key: null, identity: null }
    dataRef.current = { contacts: [], msgs: {} }
    setData(dataRef.current)
    setBadge(0)
    freeViewer()
    await panic(creds)
  }, [])

  // ---------- Verrouillage ----------
  const lock = useCallback(() => {
    try {
      wipe(sess.current.key)
    } catch {}
    sess.current = { key: null, identity: null }
    freeViewer()
    setViewer(null)
    setD({ contacts: [], msgs: {} })
    go({ name: 'list' })
    setMeta(loadMeta())
    setPassMode(false)
    setPhase('locked')
  }, [])

  useEffect(() => {
    if (phase !== 'app') return
    const touch = () => (lastActive.current = Date.now())
    const onVis = () => {
      const lockMin = loadMeta()?.lockMin ?? 2
      if (document.hidden) hiddenAt.current = Date.now()
      else {
        if (lockMin > 0 && hiddenAt.current && Date.now() - hiddenAt.current > lockMin * 60000) lock()
        hiddenAt.current = null
        poll()
      }
    }
    const iv = setInterval(() => {
      const lockMin = loadMeta()?.lockMin ?? 2
      if (lockMin > 0 && Date.now() - lastActive.current > lockMin * 60000) lock()
    }, 5000)
    window.addEventListener('pointerdown', touch)
    window.addEventListener('keydown', touch)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(iv)
      window.removeEventListener('pointerdown', touch)
      window.removeEventListener('keydown', touch)
      document.removeEventListener('visibilitychange', onVis)
    }
    // eslint-disable-next-line
  }, [phase])

  // ---------- Persistance ----------
  const saveContacts = (contacts) => vaultPut(sess.current.key, 'contacts', contacts)
  const saveMsgs = (cid, list) => vaultPut(sess.current.key, 'msgs:' + cid, list)

  // ---------- Création / déverrouillage ----------
  const enter = async (key, identity, contacts) => {
    sess.current = { key, identity }
    const msgs = {}
    for (const c of contacts) msgs[c.id] = (await vaultGet(key, 'msgs:' + c.id)) || []
    setD({ contacts, msgs })
    lastActive.current = Date.now()
    go({ name: 'list' })
    setPhase('app')
    claim(mailboxId(identity.pk), identity.token).catch(() => {})
  }

  const onSetup = async (e) => {
    e.preventDefault()
    const f = new FormData(e.target)
    const p1 = f.get('p1')
    const p2 = f.get('p2')
    if (p1.length < 10) return setErr('Phrase secrète : 10 caractères minimum.')
    if (passStrength(p1).level === 0) return setErr('Phrase trop faible : utilisez au moins 4 mots différents (ex. « mon chat mange du poisson »).')
    if (p1 !== p2) return setErr('Les deux phrases ne correspondent pas.')
    const c1 = (f.get('c1') || '').trim()
    const c2 = (f.get('c2') || '').trim()
    if (c1 || c2) {
      if (!pinSupported()) return setErr("Code à 6 chiffres indisponible sur ce navigateur : laissez ces champs vides.")
      if (pinProblem(c1)) return setErr(pinProblem(c1))
      if (c1 !== c2) return setErr('Les deux codes ne correspondent pas.')
    }
    setErr('')
    setBusy(true)
    await new Promise((r) => setTimeout(r, 40))
    try {
      const salt = newSalt()
      const key = deriveKey(p1, salt)
      const identity = newIdentity()
      const m = { salt: b64(salt), tries: 0, maxTries: 10, lockMin: 2 }
      await vaultPut(key, 'identity', identity)
      await vaultPut(key, 'contacts', [])
      if (c1) {
        m.pinSalt = await enablePin(key, c1)
        m.pin = true
        m.pinTries = 0
      }
      saveMeta(m)
      setMeta(m)
      navigator.storage?.persist?.()
      await enter(key, identity, [])
    } catch {
      setErr('Erreur à la création du coffre.')
    }
    setBusy(false)
  }

  const onUnlockPin = async (pin) => {
    if (busy) return
    setErr('')
    setBusy(true)
    await new Promise((r) => setTimeout(r, 40))
    const m = loadMeta()
    try {
      const key = await unlockWithPin(pin, m.pinSalt)
      const identity = await vaultGet(key, 'identity')
      if (!identity) throw new Error('bad')
      const contacts = (await vaultGet(key, 'contacts')) || []
      saveMeta({ ...m, tries: 0, pinTries: 0 })
      await enter(key, identity, contacts)
    } catch {
      const n = (m.pinTries || 0) + 1
      if (n >= PIN_MAX_TRIES) {
        await disablePin().catch(() => {})
        const { pin: _p, pinSalt: _s, ...rest } = m
        saveMeta({ ...rest, pinTries: 0 })
        setMeta({ ...rest, pinTries: 0 })
        setPassMode(true)
        setErr(`Code désactivé après ${PIN_MAX_TRIES} essais : saisissez votre phrase secrète.`)
      } else {
        saveMeta({ ...m, pinTries: n })
        setMeta({ ...m, pinTries: n })
        setErr(`Code incorrect (${n}/${PIN_MAX_TRIES} avant désactivation).`)
      }
    }
    setBusy(false)
  }

  const enablePinNow = async (pin) => {
    const salt = await enablePin(sess.current.key, pin)
    const m = { ...loadMeta(), pin: true, pinSalt: salt, pinTries: 0 }
    saveMeta(m)
    setMeta(m)
  }
  const disablePinNow = async () => {
    await disablePin()
    const { pin: _p, pinSalt: _s, ...rest } = loadMeta()
    saveMeta(rest)
    setMeta(rest)
  }

  const onUnlock = async (e) => {
    e.preventDefault()
    const p = new FormData(e.target).get('p')
    if (!p) return
    setErr('')
    setBusy(true)
    await new Promise((r) => setTimeout(r, 40))
    const m = loadMeta()
    try {
      const key = deriveKey(p, unb64(m.salt))
      const identity = await vaultGet(key, 'identity')
      if (!identity) throw new Error('bad')
      const contacts = (await vaultGet(key, 'contacts')) || []
      saveMeta({ ...m, tries: 0 })
      await enter(key, identity, contacts)
    } catch {
      const tries = (m.tries || 0) + 1
      if (m.maxTries && tries >= m.maxTries) {
        setBusy(false)
        return doPanic()
      }
      saveMeta({ ...m, tries })
      setMeta({ ...m, tries })
      setErr(`Phrase incorrecte${m.maxTries ? ` (${tries}/${m.maxTries} avant effacement)` : ''}.`)
    }
    setBusy(false)
  }

  // Pastille sur l'icône et titre : nombre de messages non lus
  const unreadTotal = data.contacts.reduce((n, c) => n + (c.unread || 0), 0)
  useEffect(() => {
    if (phase !== 'app') return
    document.title = unreadTotal > 0 ? `(${unreadTotal}) Circle Talk` : 'Circle Talk'
    setBadge(unreadTotal)
  }, [phase, unreadTotal])

  // ---------- Réception ----------
  const poll = useCallback(async () => {
    const { identity } = sess.current
    if (!identity || polling.current || !relayConfigured || !navigator.onLine) return
    polling.current = true
    try {
      const id = mailboxId(identity.pk)
      const rows = await pull(id, identity.token)
      failN.current = 0
      if (!rows?.length) return
      hotAt.current = Date.now()
      let contacts = [...dataRef.current.contacts]
      const msgs = { ...dataRef.current.msgs }
      const touched = new Set()
      let cdirty = false
      const me = identity.pk
      let newIn = 0
      const rc = {} // accusés de réception à renvoyer : expéditeur -> ids
      // Expéditeur autorisé = contact enregistré (code ou QR). Sinon le message est ignoré et supprimé du relais.
      const isKnown = (pk) => contacts.some((x) => !x.group && !x.unknown && x.pk === pk)
      const who = (pk) => contacts.find((x) => !x.group && x.pk === pk)?.name || 'Inconnu ' + mailboxId(pk).slice(0, 4)
      const addIn = (cid, msg) => {
        const list = msgs[cid] || []
        if (list.some((x) => x.id === msg.id)) return
        msgs[cid] = [...list, msg]
        touched.add(cid)
        if ((msg.dir === 'in' || msg.alert) && (document.hidden || viewRef.current.cid !== cid)) newIn++
        if ((msg.dir !== 'sys' || msg.alert) && viewRef.current.cid !== cid) {
          contacts = contacts.map((x) => (x.id === cid ? { ...x, unread: (x.unread || 0) + 1 } : x))
          cdirty = true
        }
      }
      for (const r of rows) {
        try {
          const m = decryptMessage(identity, r.payload)
          if (m.senderPk === me) continue
          if (typeof m.id !== 'string' || typeof m.t !== 'number') continue
          // Invitation / mise à jour de groupe : acceptée uniquement de l'administrateur du groupe
          if (m.k === 'gi') {
            if (!validGid(m.g) || typeof m.gn !== 'string') continue
            if (!Array.isArray(m.gm) || m.gm.length > MAX_MEMBERS || !m.gm.every(validPk)) continue
            const members = [...new Set(m.gm)]
            const g = contacts.find((x) => x.group && x.id === m.g)
            if (!g) {
              if (!isKnown(m.senderPk)) continue
              if (m.o !== m.senderPk || !members.includes(me) || !members.includes(m.senderPk)) continue
              contacts = [
                ...contacts,
                { id: m.g, group: true, name: m.gn.slice(0, 40) || 'Groupe', members, owner: m.senderPk, unread: 1, addedAt: Date.now() },
              ]
              cdirty = true
              addIn(m.g, { id: m.id, dir: 'sys', t: m.t, text: `${who(m.senderPk)} vous a ajouté au groupe` })
            } else {
              if (g.owner !== m.senderPk) continue
              const inGroup = members.includes(me)
              contacts = contacts.map((x) =>
                x.id === g.id ? { ...x, name: m.gn.slice(0, 40) || x.name, members, left: !inGroup } : x
              )
              cdirty = true
              addIn(g.id, {
                id: m.id, dir: 'sys', t: m.t,
                text: inGroup ? 'Le groupe a été modifié' : 'Vous avez été retiré du groupe',
              })
            }
            continue
          }
          if (m.k === 'pn') {
            if (!isKnown(m.senderPk)) continue
            const cid = mailboxId(m.senderPk)
            const nm = who(m.senderPk)
            contacts = contacts.map((x) => (x.id === cid ? { ...x, wiped: true } : x))
            cdirty = true
            const txt = `⚠ ${nm} a effacé son téléphone. Son code n'est plus valable : demandez-lui un nouveau code avant de lui réécrire.`
            addIn(cid, { id: m.id, dir: 'sys', alert: true, t: m.t, text: txt })
            for (const g of contacts.filter((x) => x.group && x.members.includes(m.senderPk)))
              addIn(g.id, { id: m.id + g.id, dir: 'sys', alert: true, t: m.t, text: `⚠ ${nm} a effacé son téléphone.` })
            continue
          }
          if (m.k === 'rc') {
            if (!isKnown(m.senderPk) || !Array.isArray(m.ids)) continue
            const cid = mailboxId(m.senderPk)
            const ids = new Set(m.ids.filter((x) => typeof x === 'string').slice(0, 200))
            if (msgs[cid]) {
              msgs[cid] = msgs[cid].map((x) => (x.dir === 'out' && x.status === 'sent' && ids.has(x.id) ? { ...x, status: 'delivered' } : x))
              touched.add(cid)
            }
            continue
          }
          if (m.k === 'dl') {
            if (!Array.isArray(m.ids)) continue
            const ids = new Set(m.ids.filter((x) => typeof x === 'string').slice(0, 20))
            let cid
            if (m.g !== undefined) {
              const g = contacts.find((x) => x.group && x.id === m.g)
              if (!g || !g.members.includes(m.senderPk)) continue
              cid = g.id
            } else {
              if (!isKnown(m.senderPk)) continue
              cid = mailboxId(m.senderPk)
            }
            if (!msgs[cid]) continue
            msgs[cid] = msgs[cid].map((x) =>
              x.dir === 'in' && ids.has(x.id) && (m.g === undefined || x.from === m.senderPk)
                ? { id: x.id, dir: 'in', t: x.t, from: x.from, deleted: true }
                : x
            )
            touched.add(cid)
            continue
          }
          if (m.k === 'gl') {
            const g = contacts.find((x) => x.group && x.id === m.g)
            if (!g || !g.members.includes(m.senderPk)) continue
            const name = who(m.senderPk)
            contacts = contacts.map((x) => (x.id === g.id ? { ...x, members: x.members.filter((p) => p !== m.senderPk) } : x))
            cdirty = true
            addIn(g.id, { id: m.id, dir: 'sys', t: m.t, text: `${name} a quitté le groupe` })
            continue
          }
          let item
          if (m.k === 'm') {
            if (m.mt !== 'img' && m.mt !== 'aud') continue
            if (!/^[0-9a-f]{24}$/.test(m.mid || '') || !validPk(m.mk) || !OK_MIME.includes(baseMime(m.mime))) continue
            const dur = typeof m.dur === 'number' ? Math.max(0, Math.min(600, Math.round(m.dur))) : undefined
            item = { id: m.id, dir: 'in', t: m.t, kind: 'media', mt: m.mt, mid: m.mid, mk: m.mk, mime: baseMime(m.mime), dur }
          } else if (typeof m.text === 'string') {
            item = { id: m.id, dir: 'in', t: m.t, text: m.text.slice(0, MAX_TEXT) }
          } else continue
          if (m.r && typeof m.r.s === 'string') item.reply = { s: m.r.s.slice(0, 80) }
          if (typeof m.x === 'number' && m.x > 0 && m.x <= 7 * 86400) item.exp = Date.now() + m.x * 1000
          if (m.g !== undefined) {
            const g = contacts.find((x) => x.group && x.id === m.g)
            if (!g || g.left || !g.members.includes(m.senderPk)) continue
            addIn(g.id, { ...item, from: m.senderPk })
            continue
          }
          if (!isKnown(m.senderPk)) continue
          const dcid = mailboxId(m.senderPk)
          if (!(msgs[dcid] || []).some((x) => x.id === item.id)) (rc[m.senderPk] = rc[m.senderPk] || []).push(item.id)
          addIn(dcid, item)
        } catch {
          /* message illisible ou forgé : ignoré puis supprimé du relais */
        }
      }
      if (sess.current.key) {
        setD({ contacts, msgs }) // affichage immédiat
        if (newIn > 0) notifyNew(newIn)
        for (const cid of touched) await saveMsgs(cid, msgs[cid])
        if (cdirty) await saveContacts(contacts)
        // accusés de réception envoyés tout de suite (en parallèle), avant même la suppression sur le relais
        const receipts =
          loadMeta()?.receipts !== false
            ? Object.entries(rc).map(([pk, ids]) =>
                push(mailboxId(pk), encryptMessage(identity, pk, { id: randomId(), t: Date.now(), k: 'rc', ids: ids.slice(0, 100) }), true).catch(() => {})
              )
            : []
        await ack(id, identity.token, rows.map((r) => r.id)) // suppression côté serveur seulement après sauvegarde locale
        await Promise.allSettled(receipts)
      }
    } catch {
      /* hors ligne ou relais indisponible : on réessaie plus tard, avec un délai croissant */
      failN.current += 1
    } finally {
      polling.current = false
    }
  }, [])

  useEffect(() => {
    if (phase !== 'app') return
    // Quasi temps réel : 1,5 s quand l'application est active, plus lent au repos ou en arrière-plan
    let t
    let stop = false
    const nextDelay = () => {
      if (failN.current) return Math.min(30000, POLL_MS * 2 ** Math.min(failN.current, 5))
      const push = notifState() === 'granted'
      if (document.hidden) return push ? POLL_HIDDEN_PUSH_MS : POLL_HIDDEN_MS
      const hot = Date.now() - Math.max(hotAt.current, lastActive.current) < HOT_MS
      return hot ? POLL_MS : push ? POLL_IDLE_PUSH_MS : POLL_IDLE_MS
    }
    const tick = async () => {
      await poll()
      if (!stop) t = setTimeout(tick, nextDelay())
    }
    const wake = () => {
      clearTimeout(t)
      tick()
    }
    tick()
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    return () => {
      stop = true
      clearTimeout(t)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('online', wake)
    }
  }, [phase, poll])

  // Web Push : (ré)abonnement silencieux à chaque ouverture si les notifications sont autorisées
  useEffect(() => {
    if (phase !== 'app' || !relayConfigured) return
    const { identity } = sess.current
    if (identity && notifState() === 'granted') enablePush({ id: mailboxId(identity.pk), token: identity.token }).catch(() => {})
    const onMsg = (e) => e.data?.type === 'poll' && poll()
    navigator.serviceWorker?.addEventListener('message', onMsg)
    return () => navigator.serviceWorker?.removeEventListener('message', onMsg)
  }, [phase, poll])

  const notifCreds = () => ({ id: mailboxId(sess.current.identity.pk), token: sess.current.identity.token })
  const enableNotifs = async () => {
    const st = await askNotif()
    if (st === 'granted') await enablePush(notifCreds())
    return st
  }
  const testNotif = async () => {
    const { identity } = sess.current
    await push(mailboxId(identity.pk), randomId() + randomId()) // charge illisible : sert uniquement à réveiller cet appareil
  }

  // ---------- Envoi ----------
  const pushTo = async (identity, pk, obj, quiet = false) => {
    try {
      return Boolean(await push(mailboxId(pk), encryptMessage(identity, pk, obj), quiet))
    } catch {
      return false
    }
  }

  // Envoi séquentiel (un message chiffré distinct par destinataire, sans rafale de requêtes)
  const deliver = async (c, m) => {
    const identity = sess.current.identity
    if (!identity) return
    const targets = c.group ? c.members.filter((p) => p !== identity.pk) : [c.pk]
    const payload = {
      id: m.id, t: m.t, text: m.text, ...(c.group ? { g: c.id } : {}),
      ...(m.reply ? { r: { s: m.reply.s } } : {}), ...(m.ttl ? { x: m.ttl } : {}),
    }
    let ok = true
    for (const pk of targets) if (!(await pushTo(identity, pk, payload))) ok = false
    const status = ok ? 'sent' : 'failed'
    const cur = dataRef.current
    const list = (cur.msgs[c.id] || []).map((x) => (x.id === m.id ? { ...x, status } : x))
    hotAt.current = Date.now()
    setTimeout(poll, 600)
    const next = { ...cur, msgs: { ...cur.msgs, [c.id]: list } }
    if (sess.current.key) {
      setD(next)
      await saveMsgs(c.id, list)
    }
  }

  const sendMedia = async (c, mt, bytes, mime, dur) => {
    const identity = sess.current.identity
    const targets = c.group ? c.members.filter((p) => p !== identity.pk) : [c.pk]
    if (!targets.length) throw new Error('Aucun destinataire.')
    const m = { id: randomId(), t: Date.now(), dir: 'out', kind: 'media', mt, dur, status: 'pending' }
    const list = [...(dataRef.current.msgs[c.id] || []), m]
    setD({ ...dataRef.current, msgs: { ...dataRef.current.msgs, [c.id]: list } })
    await saveMsgs(c.id, list)
    const mid = randomId()
    const myId = mailboxId(identity.pk)
    let delivered = 0
    let uploaded = false
    try {
      const { data, key } = encryptMedia(bytes)
      uploaded = Boolean(await mediaPut(myId, identity.token, mid, data, targets.length))
      if (uploaded) {
        const payload = { id: m.id, t: m.t, k: 'm', mt, mid, mk: key, mime, ...(dur ? { dur } : {}), ...(c.group ? { g: c.id } : {}) }
        for (const pk of targets) if (await pushTo(identity, pk, payload)) delivered++
      }
    } catch {}
    if (uploaded && delivered === 0) mediaDrop(mid, myId, identity.token).catch(() => {})
    const status = uploaded && delivered === targets.length ? 'sent' : 'failed'
    const cur = dataRef.current
    const next = (cur.msgs[c.id] || []).map((x) => (x.id === m.id ? { ...x, status, ...(uploaded ? { mid } : {}) } : x))
    if (sess.current.key) {
      setD({ ...cur, msgs: { ...cur.msgs, [c.id]: next } })
      await saveMsgs(c.id, next)
    }
  }

  // Ouverture unique : le média est lu, supprimé du relais (quand tous l'ont vu) puis effacé de la conversation.
  const openMedia = async (c, m) => {
    const identity = sess.current.identity
    const patch = async (p) => {
      const cur = dataRef.current
      const list = (cur.msgs[c.id] || []).map((x) => (x.id === m.id ? { ...x, ...p } : x))
      if (!sess.current.key) return
      setD({ ...cur, msgs: { ...cur.msgs, [c.id]: list } })
      await saveMsgs(c.id, list)
    }
    // Affichage : canvas (rien à enregistrer) ; si le navigateur refuse, repli sur une image temporaire.
    const show = async (data) => {
      const bytes = decryptMedia(data, m.mk)
      const blob = new Blob([bytes], { type: m.mime || 'application/octet-stream' })
      if (m.mt === 'img') {
        try {
          const bmp = await createImageBitmap(blob)
          viewerBmp.current = bmp
          setViewer({ bmp, mt: 'img' })
        } catch {
          const url = URL.createObjectURL(blob)
          viewerUrl.current = url
          setViewer({ url, mt: 'img' })
        }
      } else {
        const url = URL.createObjectURL(blob)
        viewerUrl.current = url
        setViewer({ url, mt: 'aud' })
      }
      await patch({ viewed: true, mk: null }) // clé effacée seulement une fois le média affiché
    }
    setViewer({ loading: true })
    let data
    try {
      data = await mediaGet(m.mid, mailboxId(identity.pk), identity.token)
    } catch (e) {
      // réseau : le serveur n'a rien consommé, on peut réessayer
      return setViewer({ error: 'Connexion impossible (' + (e.message || 'réseau') + ').', retry: () => openMedia(c, m) })
    }
    if (!data) {
      await patch({ viewed: true, expired: true, mk: null })
      return setViewer({ error: "Ce média n'est plus disponible (déjà ouvert ou expiré)." })
    }
    try {
      await show(data)
    } catch (e) {
      // le serveur a déjà supprimé le média : on garde les données chiffrées en mémoire pour réessayer
      const why = (e && (e.name ? e.name + ' : ' : '') + (e.message || '')) || 'erreur inconnue'
      setViewer({
        error: 'Affichage impossible — ' + why.slice(0, 140),
        retry: async () => {
          setViewer({ loading: true })
          try {
            await show(data)
          } catch (e2) {
            setViewer({ error: 'Échec à nouveau — ' + String(e2?.message || e2).slice(0, 140), failed: true })
            await patch({ viewed: true, expired: true, mk: null })
          }
        },
        failed: true,
      })
    }
  }

  const closeViewer = () => {
    freeViewer()
    setViewer(null)
  }

  const send = async (c, text, reply) => {
    const t = Date.now()
    const m = {
      id: randomId(), t, text: text.slice(0, MAX_TEXT), dir: 'out', status: 'pending',
      ...(reply ? { reply: { s: String(reply.s).slice(0, 80) } } : {}),
      ...(c.ttl ? { ttl: c.ttl, exp: t + c.ttl * 1000 } : {}),
    }
    const list = [...(dataRef.current.msgs[c.id] || []), m]
    setD({ ...dataRef.current, msgs: { ...dataRef.current.msgs, [c.id]: list } })
    await saveMsgs(c.id, list)
    deliver(c, m)
  }

  // ---------- Suppression / minuteur ----------
  const deleteMsg = async (c, m, forAll) => {
    const identity = sess.current.identity
    const cur = dataRef.current
    const old = cur.msgs[c.id] || []
    const list = forAll
      ? old.map((x) => (x.id === m.id ? { id: x.id, dir: x.dir, t: x.t, deleted: true } : x))
      : old.filter((x) => x.id !== m.id)
    setD({ ...cur, msgs: { ...cur.msgs, [c.id]: list } })
    await saveMsgs(c.id, list)
    if (forAll && m.dir === 'out' && m.mid) mediaDrop(m.mid, mailboxId(identity.pk), identity.token).catch(() => {})
    if (forAll && m.dir === 'out') {
      const targets = c.group ? c.members.filter((p) => p !== identity.pk) : [c.pk]
      const note = { id: randomId(), t: Date.now(), k: 'dl', ids: [m.id], ...(c.group ? { g: c.id } : {}) }
      for (const pk of targets) await pushTo(identity, pk, note, true)
    }
  }

  const setTtl = async (c, secs) => {
    await patchContact(c.id, { ttl: secs || 0 })
    const lbl = secs ? (secs < 86400 ? secs / 3600 + ' h' : secs / 86400 + ' j') : null
    const cur = dataRef.current
    const sys = { id: randomId(), dir: 'sys', t: Date.now(), text: lbl ? `⏳ Vos messages s'effaceront après ${lbl}.` : '⏳ Effacement automatique désactivé.' }
    const list = [...(cur.msgs[c.id] || []), sys]
    setD({ ...cur, msgs: { ...cur.msgs, [c.id]: list } })
    await saveMsgs(c.id, list)
  }

  useEffect(() => {
    if (phase !== 'app') return
    const run = () => {
      const now = Date.now()
      const cur = dataRef.current
      const msgs = { ...cur.msgs }
      const changed = []
      for (const cid of Object.keys(msgs)) {
        if (msgs[cid].some((x) => x.exp && x.exp <= now)) {
          msgs[cid] = msgs[cid].filter((x) => !(x.exp && x.exp <= now))
          changed.push(cid)
        }
      }
      if (!changed.length) return
      setD({ ...cur, msgs })
      if (sess.current.key) changed.forEach((cid) => saveMsgs(cid, msgs[cid]))
    }
    run()
    const iv = setInterval(run, 15000)
    return () => clearInterval(iv)
  }, [phase])

  // ---------- Contacts ----------
  const addContact = async (code, name) => {
    const pk = parseCode(code)
    if (pk === sess.current.identity.pk) throw new Error("C'est votre propre code.")
    const id = mailboxId(pk)
    const exists = dataRef.current.contacts.find((c) => c.id === id)
    if (exists && !exists.unknown) return exists
    if (exists) {
      // ancien expéditeur inconnu : devient un vrai contact
      const c = { ...exists, name: name.trim() || exists.name.replace(/^Inconnu/, 'Contact'), unknown: false }
      const contacts = dataRef.current.contacts.map((x) => (x.id === id ? c : x))
      setD({ ...dataRef.current, contacts })
      await saveContacts(contacts)
      return c
    }
    const c = { id, pk, name: name.trim() || 'Contact ' + id.slice(0, 4), unread: 0, addedAt: Date.now() }
    const contacts = [...dataRef.current.contacts, c]
    setD({ ...dataRef.current, contacts })
    await saveContacts(contacts)
    return c
  }

  const patchContact = async (id, patch) => {
    const contacts = dataRef.current.contacts.map((c) => (c.id === id ? { ...c, ...patch } : c))
    setD({ ...dataRef.current, contacts })
    await saveContacts(contacts)
  }

  // ---------- Groupes ----------
  const broadcast = async (pks, obj) => {
    const identity = sess.current.identity
    for (const pk of new Set(pks)) {
      if (pk !== identity?.pk) await pushTo(identity, pk, { id: randomId(), t: Date.now(), ...obj })
    }
  }

  const createGroup = async (name, ids) => {
    const me = sess.current.identity.pk
    const chosen = dataRef.current.contacts.filter((c) => !c.group && ids.includes(c.id)).map((c) => c.pk)
    const members = [me, ...chosen].slice(0, MAX_MEMBERS)
    const g = {
      id: 'g_' + randomId(), group: true, name: name.trim().slice(0, 40) || 'Groupe',
      members, owner: me, unread: 0, addedAt: Date.now(),
    }
    const sys = { id: randomId(), dir: 'sys', t: Date.now(), text: 'Groupe créé' }
    const contacts = [...dataRef.current.contacts, g]
    setD({ contacts, msgs: { ...dataRef.current.msgs, [g.id]: [sys] } })
    await saveContacts(contacts)
    await saveMsgs(g.id, [sys])
    broadcast(members, { k: 'gi', g: g.id, gn: g.name, gm: members, o: me })
    return g
  }

  const updateGroup = async (g, patch) => {
    const members = (patch.members ?? g.members).slice(0, MAX_MEMBERS)
    const name = (patch.name ?? g.name).trim().slice(0, 40) || g.name
    const contacts = dataRef.current.contacts.map((x) => (x.id === g.id ? { ...x, name, members } : x))
    const sys = { id: randomId(), dir: 'sys', t: Date.now(), text: 'Vous avez modifié le groupe' }
    const list = [...(dataRef.current.msgs[g.id] || []), sys]
    setD({ contacts, msgs: { ...dataRef.current.msgs, [g.id]: list } })
    await saveContacts(contacts)
    await saveMsgs(g.id, list)
    broadcast([...g.members, ...members], { k: 'gi', g: g.id, gn: name, gm: members, o: g.owner })
  }

  const leaveGroup = async (g) => {
    if (!g.left) broadcast(g.members, { k: 'gl', g: g.id })
    await removeContact(g.id)
  }

  const clearChat = async (id) => {
    setD({ ...dataRef.current, msgs: { ...dataRef.current.msgs, [id]: [] } })
    await saveMsgs(id, [])
  }

  const removeContact = async (id) => {
    const contacts = dataRef.current.contacts.filter((c) => c.id !== id)
    const msgs = { ...dataRef.current.msgs }
    delete msgs[id]
    setD({ contacts, msgs })
    await saveContacts(contacts)
    await delRaw('msgs:' + id)
    go({ name: 'list' })
  }

  // ---------- Rendu ----------
  if (phase === 'boot')
    return (
      <div className="boot">
        <div className="spin" />
        <div className="boot-t">Circle Talk</div>
      </div>
    )
  if (phase === 'wiping') return <div className="center muted">Effacement…</div>

  if ((phase === 'setup' || phase === 'locked') && welcome)
    return (
      <div className="welcome">
        <img className="logo" src="/icon.svg" alt="" width="120" height="120" />
        <h1>Circle Talk</h1>
        <p className="muted">Messagerie privée chiffrée</p>
        <button className="primary enter" onClick={() => setWelcome(false)}>Enter</button>
        <p className="version small muted">Version {__APP_VERSION__} · {__BUILD_DATE__}</p>
        <InstallPrompt />
      </div>
    )

  if (phase === 'setup')
    return (
      <div className="screen auth">
        <h1>Circle Talk</h1>
        <p className="muted">
          Messagerie privée chiffrée de bout en bout. Tout est stocké chiffré sur cet appareil, jamais sur un
          serveur.
        </p>
        {!relayConfigured && <p className="warn">Relais non configuré (variables VITE_SUPABASE_*).</p>}
        <form onSubmit={onSetup}>
          <label>Phrase secrète (10 caractères min.)</label>
          <input name="p1" type="password" autoComplete="off" autoCapitalize="off" required onChange={(e) => setPw(e.target.value)} />
          {pw && <p className={'small strength s' + passStrength(pw).level}>Solidité : {passStrength(pw).label}</p>}
          <label>Confirmer</label>
          <input name="p2" type="password" autoComplete="off" autoCapitalize="off" required />
          <label>Code d'accès à 6 chiffres (facultatif)</label>
          <input name="c1" type="password" inputMode="numeric" pattern="[0-9]*" maxLength={6} autoComplete="off" placeholder="6 chiffres" />
          <input name="c2" type="password" inputMode="numeric" pattern="[0-9]*" maxLength={6} autoComplete="off" placeholder="Confirmer le code" />
          <div className="explain">
            <b>Phrase secrète et code à 6 chiffres</b>
            <ul>
              <li>La phrase secrète verrouille Circle Talk et chiffre vos messages, contacts et groupes sur ce téléphone.</li>
              <li>Elle n'est jamais envoyée ni enregistrée : personne ne peut la récupérer, pas même nous. Si vous l'oubliez, l'historique est perdu. Choisissez plusieurs mots faciles à retenir.</li>
              <li>Le code à 6 chiffres (facultatif) sert à rouvrir Circle Talk rapidement, à la place de la phrase. Il protège moins bien : gardez-le pour l'usage courant.</li>
              <li>Après {PIN_MAX_TRIES} codes faux, le code est désactivé et la phrase secrète est demandée. Après 10 phrases fausses, tout est effacé.</li>
              <li>Vous pourrez activer, changer ou retirer le code plus tard dans Réglages.</li>
            </ul>
          </div>
          {err && <p className="warn">{err}</p>}
          <button className="primary" disabled={busy}>
            {busy ? 'Création du coffre…' : 'Créer mon coffre'}
          </button>
        </form>
      </div>
    )

  if (phase === 'locked')
    return (
      <div className="screen auth">
        <h1>Circle Talk</h1>
        {meta?.pin && !passMode ? (
          <div>
            <input
              className="pin"
              name="pin"
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              placeholder="Code à 6 chiffres"
              autoComplete="off"
              autoFocus
              disabled={busy}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, '')
                e.target.value = v
                if (v.length === 6) onUnlockPin(v).then(() => (e.target.value = ''))
              }}
            />
            {busy && <p className="small muted center-t">Déverrouillage…</p>}
            {err && <p className="warn">{err}</p>}
            <button type="button" className="linklike" onClick={() => { setErr(''); setPassMode(true) }}>
              Utiliser la phrase secrète
            </button>
          </div>
        ) : (
          <form onSubmit={onUnlock}>
            <input name="p" type="password" placeholder="Phrase secrète" autoComplete="off" autoCapitalize="off" autoFocus />
            {err && <p className="warn">{err}</p>}
            <button className="primary" disabled={busy}>
              {busy ? 'Déverrouillage…' : 'Déverrouiller'}
            </button>
            {meta?.pin && (
              <button type="button" className="linklike" onClick={() => { setErr(''); setPassMode(false) }}>
                Utiliser mon code à 6 chiffres
              </button>
            )}
          </form>
        )}
        <div className="spacer" />
        <PanicButton onTrigger={doPanic} label="TOUT EFFACER" />
        <p className="small muted center-t">Maintenir 1 s. Efface cet appareil (le relais expire seul sous 7 jours).</p>
      </div>
    )

  // phase === 'app'
  const { contacts, msgs } = data
  const identity = sess.current.identity
  const ql = q.trim().toLowerCase()
  const sorted = contacts
    .filter((c) => c.group || (c.unread || 0) > 0 || (msgs[c.id] || []).length > 0)
    .filter((c) => !ql || c.name.toLowerCase().includes(ql) || (msgs[c.id] || []).some((m) => m.text && m.text.toLowerCase().includes(ql)))
    .sort((a, b) => {
    const la = (msgs[a.id] || []).slice(-1)[0]?.t || a.addedAt
    const lb = (msgs[b.id] || []).slice(-1)[0]?.t || b.addedAt
    return lb - la
    })

  const nameOf = (pk) =>
    pk === identity.pk ? 'Vous' : contacts.find((x) => !x.group && x.pk === pk)?.name || 'Inconnu ' + mailboxId(pk).slice(0, 4)

  const header = (title, back) => (
    <header>
      {back ? <button className="icon" onClick={() => go({ name: 'list' })}>‹</button> : <span className="title">Circle Talk</span>}
      {back && <span className="title">{title}</span>}
      <PanicButton onTrigger={doPanic} />
    </header>
  )

  const tabbar = (active) => (
    <nav className="tabs">
      <button className={active === 'list' ? 'on' : ''} onClick={() => go({ name: 'list' })}><span>💬</span>Discussions</button>
      <button className={active === 'me' ? 'on' : ''} onClick={() => go({ name: 'me' })}><span>▦</span>Mon code</button>
      <button className={active === 'settings' ? 'on' : ''} onClick={() => go({ name: 'settings' })}><span>⚙︎</span>Réglages</button>
      <button onClick={lock}><span>🔒</span>Verrouiller</button>
    </nav>
  )

  if (view.name === 'chat') {
    const c = contacts.find((x) => x.id === view.cid)
    if (!c) return <div />
    return (
      <>
      {viewer && (
        <div className="viewer" onClick={viewer.loading || viewer.error ? undefined : closeViewer}>
          {viewer.loading && <div className="spin" />}
          {viewer.error && (
            <div className="viewerr" onClick={(e) => e.stopPropagation()}>
              <p>{viewer.error}</p>
              {viewer.retry && <button className="primary" onClick={viewer.retry}>Réessayer</button>}
              <button
                onClick={async () => {
                  closeViewer()
                }}
              >
                Fermer
              </button>
            </div>
          )}
          {viewer.bmp && <ViewerCanvas bmp={viewer.bmp} />}
          {viewer.url && viewer.mt === 'img' && (
            <img src={viewer.url} alt="" draggable={false} onContextMenu={(e) => e.preventDefault()} className="vimg" />
          )}
          {viewer.url && viewer.mt === 'aud' && (
            <audio
              src={viewer.url}
              controls
              autoPlay
              controlsList="nodownload noplaybackrate"
              onContextMenu={(e) => e.preventDefault()}
              onClick={(e) => e.stopPropagation()}
            />
          )}
          {(viewer.url || viewer.bmp) && (
            <>
              <p className="small muted">Ce média disparaît dès que vous fermez cet écran.</p>
              <button className="primary">Fermer</button>
            </>
          )}
        </div>
      )}
      <Chat
        key={c.id}
        contact={c}
        list={msgs[c.id] || []}
        me={identity}
        onBack={() => go({ name: 'list' })}
        onSend={(t, r) => send(c, t, r)}
        onDelete={(m, all) => deleteMsg(c, m, all)}
        onTtl={(n) => setTtl(c, n)}
        onVerify={() => patchContact(c.id, { verified: !c.verified })}
        onRetry={(m) => deliver(c, m)}
        onOpen={() => c.unread && patchContact(c.id, { unread: 0 })}
        onRename={(n) => patchContact(c.id, { name: n, unknown: false })}
        onClear={() => clearChat(c.id)}
        onRemove={() => (c.group ? leaveGroup(c) : removeContact(c.id))}
        nameOf={nameOf}
        candidates={contacts.filter((x) => !x.group && !(c.members || []).includes(x.pk))}
        onGroupUpdate={(patch) => updateGroup(c, patch)}
        onSendMedia={(mt, bytes, mime, dur) => sendMedia(c, mt, bytes, mime, dur)}
        onOpenMedia={(m) => openMedia(c, m)}
        panic={<PanicButton onTrigger={doPanic} />}
      />
      </>
    )
  }

  if (view.name === 'newchat')
    return (
      <div className="screen">
        {header('Nouvelle conversation', true)}
        <ul className="list">
          <li onClick={() => go({ name: 'newgroup' })}><span className="avatar act">👥</span><div className="body"><b>Nouveau groupe</b></div></li>
          <li onClick={() => go({ name: 'add' })}><span className="avatar act">＋</span><div className="body"><b>Ajouter un contact</b></div></li>
          {contacts.filter((c) => !c.group).length === 0 && (
            <li className="muted pad">Aucun contact. Échangez vos codes via « Mon code » puis « Ajouter un contact ».</li>
          )}
          {[...contacts.filter((c) => !c.group)]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((c) => (
              <li key={c.id} onClick={() => go({ name: 'chat', cid: c.id })}>
                <Avatar c={c} />
                <div className="body"><b>{c.name}</b></div>
              </li>
            ))}
        </ul>
      </div>
    )

  if (view.name === 'newgroup')
    return (
      <div className="screen">
        {header('Nouveau groupe', true)}
        <NewGroup
          contacts={contacts}
          onCreate={async (name, ids) => {
            const g = await createGroup(name, ids)
            go({ name: 'chat', cid: g.id })
          }}
        />
      </div>
    )

  if (view.name === 'add')
    return (
      <div className="screen">
        {header('Ajouter un contact', true)}
        <AddContact
          contacts={contacts}
          onAdd={async (code, name) => {
            const c = await addContact(code, name)
            go({ name: 'chat', cid: c.id })
          }}
        />
      </div>
    )

  if (view.name === 'me')
    return (
      <div className="screen">
        {header('Mon code', true)}
        <div className="scroll"><MyCode code={makeCode(identity.pk)} /></div>
        {tabbar('me')}
      </div>
    )

  if (view.name === 'settings')
    return (
      <div className="screen">
        {header('Réglages', true)}
        <div className="scroll"><Settings
          meta={loadMeta()}
          onChange={(m) => {
            saveMeta(m)
            setMeta(m)
          }}
          onLock={lock}
          onEnablePin={enablePinNow}
          onDisablePin={disablePinNow}
          onEnableNotifs={enableNotifs}
          onDisableNotifs={() => disablePush(notifCreds())}
          onTestNotif={testNotif}
        /></div>
        {tabbar('settings')}
      </div>
    )

  return (
    <div className="screen">
      {header()}
      {!relayConfigured && <p className="warn pad">Relais non configuré : l'envoi est désactivé.</p>}
      {nbar && notifState() === 'default' && pushSupported() && !(isIOS() && !isStandalone()) && (
        <div className="notifbar">
          <span>🔔 Être prévenu des nouveaux messages ?</span>
          <button onClick={async () => { await enableNotifs().catch(() => {}); setNbar(false) }}>Activer</button>
          <button className="icon" onClick={() => setNbar(false)} aria-label="Plus tard">✕</button>
        </div>
      )}
      {(sorted.length > 0 || q) && (
        <div className="search"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Rechercher" autoComplete="off" /></div>
      )}
      <ul className="list convs">
        {sorted.length === 0 && (
          <li className="empty">
            <div className="ring" />
            <b>{q ? 'Aucun résultat' : 'Aucune conversation'}</b>
            {!q && <span className="muted small">Appuyez sur ✎ pour écrire à un contact ou créer un groupe.</span>}
          </li>
        )}
        {sorted.map((c) => {
          const last = (msgs[c.id] || []).slice(-1)[0]
          return (
            <li key={c.id} onClick={() => go({ name: 'chat', cid: c.id })}>
              <Avatar c={c} />
              <div className="body">
                <div className="row">
                  <b className="ell">{c.name}</b>
                  <span className={'when small' + (c.unread > 0 ? ' hot' : '')}>{last ? listTime(last.t) : ''}</span>
                </div>
                <div className="row">
                  <span className="muted small ell">{last
                    ? (last.dir === 'out' ? (last.status === 'delivered' ? '✓✓ ' : '✓ ') : last.dir === 'in' && c.group ? nameOf(last.from) + ' : ' : '') + previewOf(last)
                    : 'Aucun message'}</span>
                  {c.unread > 0 && <span className="badge">{c.unread}</span>}
                </div>
              </div>
            </li>
          )
        })}
      </ul>
      <button className="fab" aria-label="Nouvelle conversation" onClick={() => go({ name: 'newchat' })}>✎</button>
      {tabbar('list')}
    </div>
  )
}

// ---------- Conversation ----------
function ViewerCanvas({ bmp }) {
  const ref = useRef()
  useEffect(() => {
    const cv = ref.current
    const r = Math.min(1, (window.innerWidth * 0.94) / bmp.width, (window.innerHeight * 0.72) / bmp.height)
    cv.width = Math.round(bmp.width * r * (window.devicePixelRatio || 1))
    cv.height = Math.round(bmp.height * r * (window.devicePixelRatio || 1))
    cv.style.width = Math.round(bmp.width * r) + 'px'
    cv.style.height = Math.round(bmp.height * r) + 'px'
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height)
  }, [bmp])
  return <canvas ref={ref} className="vcanvas" onContextMenu={(e) => e.preventDefault()} />
}

// Appareil photo intégré : la photo ne passe jamais par la galerie du téléphone.
function CameraCapture({ onShot, onGallery, onClose }) {
  const vref = useRef()
  const streamRef = useRef(null)
  const [facing, setFacing] = useState('environment')
  const [err, setErr] = useState('')
  useEffect(() => {
    let dead = false
    ;(async () => {
      try {
        streamRef.current?.getTracks().forEach((t) => t.stop())
        const st = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing } }, audio: false })
        if (dead) return st.getTracks().forEach((t) => t.stop())
        streamRef.current = st
        vref.current.srcObject = st
        await vref.current.play().catch(() => {})
      } catch {
        setErr('Appareil photo indisponible : autorisez-le, ou choisissez une photo dans la galerie.')
      }
    })()
    return () => {
      dead = true
      streamRef.current?.getTracks().forEach((t) => t.stop())
    }
  }, [facing])
  const shoot = () => {
    const v = vref.current
    if (!v?.videoWidth) return
    const cv = document.createElement('canvas')
    cv.width = v.videoWidth
    cv.height = v.videoHeight
    cv.getContext('2d').drawImage(v, 0, 0)
    cv.toBlob((b) => b && onShot(b), 'image/jpeg', 0.9)
  }
  return (
    <div className="camera">
      <video ref={vref} playsInline muted />
      {err && <p className="small warn pad">{err}</p>}
      <div className="camctl">
        <button type="button" onClick={onGallery}>🖼 Galerie</button>
        <button type="button" className="shutter" onClick={shoot} aria-label="Prendre la photo" />
        <button type="button" onClick={() => setFacing(facing === 'environment' ? 'user' : 'environment')}>🔄</button>
      </div>
      <button type="button" className="camclose" onClick={onClose} aria-label="Fermer">✕</button>
    </div>
  )
}

function Chat({ contact, list, me, onBack, onSend, onDelete, onTtl, onVerify, onRetry, onOpen, onRename, onClear, onRemove, panic, nameOf, candidates, onGroupUpdate, onSendMedia, onOpenMedia }) {
  const [text, setText] = useState('')
  const [info, setInfo] = useState(false)
  const [name, setName] = useState(contact.name)
  const [addPk, setAddPk] = useState('')
  const fileRef = useRef()
  const [rec, setRec] = useState(null)
  const recRef = useRef(null)
  const [secs, setSecs] = useState(0)
  const [mErr, setMErr] = useState('')
  const [mBusy, setMBusy] = useState(false)
  const [sel, setSel] = useState(null)
  const [cam, setCam] = useState(false)
  const [replyTo, setReplyTo] = useState(null)
  useEffect(() => () => recRef.current?.cancel?.(), [])

  const pickImage = async (e) => {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    await sendPhoto(f)
  }
  const sendPhoto = async (f) => {
    setCam(false)
    setMErr('')
    setMBusy(true)
    try {
      const { bytes, mime } = await compressImage(f)
      await onSendMedia('img', bytes, mime)
    } catch (x) {
      setMErr(x.message || "Envoi impossible.")
    }
    setMBusy(false)
  }
  const finishRec = async (send) => {
    const r = recRef.current
    if (!r) return
    recRef.current = null
    setRec(null)
    setSecs(0)
    if (!send) return r.cancel()
    setMBusy(true)
    try {
      const out = await r.stop()
      if (out.dur >= 1) await onSendMedia('aud', out.bytes, out.mime, out.dur)
    } catch (x) {
      setMErr(x.message || "Envoi impossible.")
    }
    setMBusy(false)
  }
  const beginRec = async () => {
    setMErr('')
    try {
      const r = await startRecording(setSecs, () => finishRec(true))
      recRef.current = r
      setRec(r)
    } catch {
      setMErr("Micro non autorisé ou indisponible.")
    }
  }
  const isOwner = contact.group && contact.owner === me.pk
  const end = useRef()
  useEffect(() => {
    onOpen()
    // eslint-disable-next-line
  }, [list.length])
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [list.length, info])

  const submit = (e) => {
    e.preventDefault()
    const t = text.trim()
    if (!t) return
    onSend(t, replyTo)
    setText('')
    setReplyTo(null)
  }

  return (
    <div className="screen chat">
      <header>
        <button className="icon" onClick={onBack}>‹</button>
        <button className="title linklike who" onClick={() => setInfo(!info)}>
          <Avatar c={contact} size={38} />
          <span className="wtxt">
            <b className="ell">{contact.name} {contact.unknown ? '⚠' : ''}</b>
            <span className="muted small ell">{contact.group ? `${contact.members.length} membres` : contact.verified ? '✔ identité vérifiée' : '🔒 chiffré de bout en bout'}{contact.ttl ? ' · ⏳' : ''}</span>
          </span>
        </button>
        {panic}
      </header>
      {contact.wiped && <p className="warn small pad wipedbar">⚠ Ce contact a effacé son téléphone : il ne recevra plus vos messages. Ajoutez-le de nouveau avec son nouveau code.</p>}
      {info && (
        <div className="info">
          <label>Effacement automatique de mes messages</label>
          <select value={contact.ttl || 0} onChange={(e) => onTtl(+e.target.value)}>
            <option value={0}>Désactivé</option>
            <option value={3600}>après 1 heure</option>
            <option value={86400}>après 24 heures</option>
            <option value={604800}>après 7 jours</option>
          </select>
        </div>
      )}
      {info && contact.group && (
        <div className="info">
          <label>Membres ({contact.members.length}/{MAX_MEMBERS})</label>
          <ul className="members">
            {contact.members.map((pk) => (
              <li key={pk} className="row">
                <span>
                  {nameOf(pk)}
                  {pk === contact.owner ? ' · admin' : ''}
                </span>
                {isOwner && !contact.left && pk !== me.pk && (
                  <button
                    className="linklike warn"
                    onClick={() => confirm('Retirer ce membre du groupe ?') && onGroupUpdate({ members: contact.members.filter((p) => p !== pk) })}
                  >
                    retirer
                  </button>
                )}
              </li>
            ))}
          </ul>
          {isOwner && !contact.left && (
            <>
              <label>Nom du groupe</label>
              <div className="row">
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
                <button onClick={() => onGroupUpdate({ name })}>OK</button>
              </div>
              {contact.members.length < MAX_MEMBERS && candidates.length > 0 && (
                <>
                  <label>Ajouter un membre</label>
                  <div className="row">
                    <select value={addPk} onChange={(e) => setAddPk(e.target.value)}>
                      <option value="">Choisir un contact…</option>
                      {candidates.map((c) => (
                        <option key={c.id} value={c.pk}>{c.name}</option>
                      ))}
                    </select>
                    <button
                      disabled={!addPk}
                      onClick={() => {
                        onGroupUpdate({ members: [...contact.members, addPk] })
                        setAddPk('')
                      }}
                    >
                      Ajouter
                    </button>
                  </div>
                </>
              )}
            </>
          )}
          <div className="row gap">
            <button onClick={() => confirm('Effacer les messages de ce groupe ?') && onClear()}>Vider</button>
            <button className="danger" onClick={() => confirm('Quitter et supprimer ce groupe ?') && onRemove()}>
              Quitter le groupe
            </button>
          </div>
        </div>
      )}
      {info && !contact.group && (
        <div className="info">
          {contact.unknown && <p className="warn small">Expéditeur inconnu : vérifiez son identité avant de lui faire confiance.</p>}
          <label>Nom</label>
          <div className="row">
            <input value={name} onChange={(e) => setName(e.target.value)} />
            <button onClick={() => onRename(name.trim() || contact.name)}>OK</button>
          </div>
          <label>Numéro de sécurité (à comparer en personne ou par téléphone)</label>
          <code className="safety">{safetyNumber(me.pk, contact.pk)}</code>
          <button className="gap" onClick={onVerify}>{contact.verified ? '✔ Identité vérifiée (retirer)' : 'Marquer comme vérifié'}</button>
          <div className="row gap">
            <button onClick={() => confirm('Effacer les messages de cette conversation ?') && onClear()}>Vider</button>
            <button className="danger" onClick={() => confirm('Supprimer ce contact et ses messages ?') && onRemove()}>
              Supprimer le contact
            </button>
          </div>
        </div>
      )}
      <div className="msgs">
        {list.map((m, i) => (
          <React.Fragment key={m.id}>
          {(i === 0 || dayKey(list[i - 1].t) !== dayKey(m.t)) && <div className="day">{dayLabel(m.t)}</div>}
          <div
            className={'bubble ' + m.dir + (m.alert ? ' alert' : '') + (sel === m.id ? ' sel' : '')}
            onClick={() => m.dir !== 'sys' && !m.deleted && setSel(sel === m.id ? null : m.id)}
          >
            {contact.group && m.dir === 'in' && <div className="from">{nameOf(m.from)}</div>}
            {m.reply && <div className="quote ell">↩ {m.reply.s}</div>}
            {m.deleted ? (
              <i className="muted">🚫 Message supprimé</i>
            ) : m.kind === 'media' ? (
              m.dir === 'in' ? (
                m.viewed ? (
                  <i className="muted">{m.expired ? 'Média expiré' : m.mt === 'img' ? '📷 Photo ouverte' : '🎤 Vocal écouté'}</i>
                ) : (
                  <button className="media-btn" onClick={(e) => { e.stopPropagation(); onOpenMedia(m) }}>
                    {m.mt === 'img' ? '📷 Photo' : `🎤 Message vocal${m.dur ? ' · ' + m.dur + ' s' : ''}`}
                    <span className="small"> — appuyer pour ouvrir (une seule fois)</span>
                  </button>
                )
              ) : (
                <i>{m.mt === 'img' ? '📷 Photo envoyée' : '🎤 Vocal envoyé'}</i>
              )
            ) : (
              <div className="txt">{m.text}</div>
            )}
            <div className="meta">
              {m.exp ? '⏳ ' : ''}{m.dir !== 'sys' && !m.deleted && hm(m.t)}
              {m.dir === 'out' && (
                <>
                  {' '}
                  {m.deleted ? '' : m.status === 'pending' ? '…' : m.status === 'failed' ? (
                    m.kind === 'media' ? (
                      <span className="warn">échec · renvoyez le média</span>
                    ) : (
                      <button className="linklike warn" onClick={() => onRetry(m)}>échec · réessayer</button>
                    )
                  ) : m.status === 'delivered' ? '✓✓' : '✓'}
                </>
              )}
            </div>
          </div>
          </React.Fragment>
        ))}
        <div ref={end} />
      </div>
      {list.find((x) => x.id === sel) && (() => {
        const sm = list.find((x) => x.id === sel)
        const snip = sm.kind === 'media' ? (sm.mt === 'img' ? '📷 Photo' : '🎤 Vocal') : (sm.text || '').slice(0, 80)
        return (
          <div className="actions">
            {!contact.left && <button onClick={() => { setReplyTo({ id: sm.id, s: snip }); setSel(null) }}>↩ Répondre</button>}
            {sm.text && <button onClick={() => { navigator.clipboard?.writeText(sm.text).catch(() => {}); setSel(null) }}>Copier</button>}
            <button onClick={() => { onDelete(sm, false); setSel(null) }}>Supprimer pour moi</button>
            {sm.dir === 'out' && sm.status !== 'failed' && sm.status !== 'pending' && (
              <button className="danger" onClick={() => { onDelete(sm, true); setSel(null) }}>Pour tous</button>
            )}
            <button className="icon" onClick={() => setSel(null)} aria-label="Fermer">✕</button>
          </div>
        )
      })()}
      {replyTo && (
        <div className="replybar"><span className="ell">↩ {replyTo.s}</span><button className="icon" onClick={() => setReplyTo(null)} aria-label="Annuler">✕</button></div>
      )}
      {contact.left ? (
        <p className="muted small pad">Vous n'êtes plus membre de ce groupe.</p>
      ) : (
      <>
        {mErr && <p className="warn small pad">{mErr}</p>}
        {rec ? (
          <div className="composer rec">
            <span className="recdot">● {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')} / 1:00</span>
            <button type="button" onClick={() => finishRec(false)}>Annuler</button>
            <button type="button" className="primary" onClick={() => finishRec(true)}>Envoyer</button>
          </div>
        ) : (
          <form className="composer" onSubmit={submit}>
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={pickImage} />
            {cam && <CameraCapture onShot={sendPhoto} onGallery={() => fileRef.current?.click()} onClose={() => setCam(false)} />}
            <div className="pill">
              <textarea
                rows={1}
                value={text}
                maxLength={MAX_TEXT}
                placeholder={mBusy ? 'Envoi du média…' : 'Message'}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                onChange={(e) => setText(e.target.value)}
              />
              <button type="button" className="icon" disabled={mBusy} onClick={() => (navigator.mediaDevices?.getUserMedia ? setCam(true) : fileRef.current?.click())} aria-label="Envoyer une photo">📷</button>
            </div>
            {text.trim() ? (
              <button className="round" aria-label="Envoyer">➤</button>
            ) : (
              <button type="button" className="round" disabled={mBusy} onClick={beginRec} aria-label="Message vocal">🎤</button>
            )}
          </form>
        )}
      </>
      )}
    </div>
  )
}

function NewGroup({ contacts, onCreate }) {
  const [name, setName] = useState('')
  const [sel, setSel] = useState([])
  const [busy, setBusy] = useState(false)
  const people = contacts.filter((c) => !c.group)
  const toggle = (id) => setSel((x) => (x.includes(id) ? x.filter((i) => i !== id) : [...x, id]))
  return (
    <form
      className="pad"
      onSubmit={async (e) => {
        e.preventDefault()
        if (!sel.length || busy) return
        setBusy(true)
        await onCreate(name, sel)
      }}
    >
      <label>Nom du groupe</label>
      <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
      <label>Membres (jusqu'à {MAX_MEMBERS - 1} contacts)</label>
      {people.length === 0 && <p className="muted small">Ajoutez d'abord des contacts.</p>}
      <ul className="members">
        {people.map((c) => (
          <li key={c.id}>
            <label className="check">
              <input type="checkbox" checked={sel.includes(c.id)} disabled={!sel.includes(c.id) && sel.length >= MAX_MEMBERS - 1} onChange={() => toggle(c.id)} />
              {c.name}
            </label>
          </li>
        ))}
      </ul>
      <button className="primary" disabled={!sel.length || busy}>{busy ? 'Création…' : 'Créer le groupe'}</button>
      <p className="small muted">
        Chaque message est chiffré séparément pour chaque membre. L'administrateur (vous) peut ajouter ou retirer des membres.
      </p>
    </form>
  )
}

function QrScanner({ onResult, onClose }) {
  const video = useRef()
  const [msg, setMsg] = useState('Démarrage de la caméra…')
  useEffect(() => {
    let stop = false
    let stream
    let raf
    ;(async () => {
      try {
        const jsQR = (await import('jsqr')).default
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
        if (stop) return stream.getTracks().forEach((t) => t.stop())
        const v = video.current
        v.srcObject = stream
        await v.play()
        setMsg('Placez le QR code dans le cadre.')
        const cv = document.createElement('canvas')
        const ctx = cv.getContext('2d', { willReadFrequently: true })
        let last = 0
        const tick = (now) => {
          if (stop) return
          if (now - last > 120 && v.videoWidth) {
            last = now
            const k = Math.min(1, 640 / v.videoWidth)
            cv.width = Math.round(v.videoWidth * k)
            cv.height = Math.round(v.videoHeight * k)
            ctx.drawImage(v, 0, 0, cv.width, cv.height)
            const img = ctx.getImageData(0, 0, cv.width, cv.height)
            const r = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })
            if (r?.data && r.data.startsWith('CP1.')) {
              stop = true
              stream.getTracks().forEach((t) => t.stop())
              onResult(r.data)
              return
            }
          }
          raf = requestAnimationFrame(tick)
        }
        raf = requestAnimationFrame(tick)
      } catch {
        setMsg("Caméra indisponible ou refusée. Autorisez-la dans les réglages, ou collez le code.")
      }
    })()
    return () => {
      stop = true
      cancelAnimationFrame(raf)
      stream?.getTracks().forEach((t) => t.stop())
    }
    // eslint-disable-next-line
  }, [])
  return (
    <div className="viewer scanner">
      <video ref={video} playsInline muted autoPlay />
      <div className="frame" />
      <p className="small">{msg}</p>
      <button type="button" onClick={onClose}>Annuler</button>
    </div>
  )
}

function AddContact({ onAdd, contacts }) {
  const [scan, setScan] = useState(false)
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [err, setErr] = useState('')
  return (
    <form
      className="pad"
      onSubmit={async (e) => {
        e.preventDefault()
        try {
          const pk = parseCode(code)
          const nm = name.trim().toLowerCase()
          const twin = nm && contacts.find((c) => !c.group && c.pk !== pk && c.name.toLowerCase() === nm)
          if (twin && !confirm(`Un contact « ${twin.name} » existe déjà avec un autre code. S'agit-il d'une nouvelle personne, ou de la même qui a changé de téléphone ? Comparez le numéro de sécurité en personne avant de lui faire confiance. Ajouter quand même ?`)) return
          await onAdd(code, name)
        } catch (x) {
          setErr(x.message || 'Code invalide')
        }
      }}
    >
      <button type="button" className="primary" onClick={() => setScan(true)}>📷 Scanner un QR code</button>
      {scan && (
        <QrScanner
          onClose={() => setScan(false)}
          onResult={(t) => {
            setCode(t)
            setErr('')
            setScan(false)
          }}
        />
      )}
      <label>Ou collez le code du contact</label>
      <textarea rows={3} value={code} onChange={(e) => setCode(e.target.value)} placeholder="CP1.…" autoCapitalize="off" spellCheck={false} />
      <label>Nom (facultatif)</label>
      <input value={name} onChange={(e) => setName(e.target.value)} />
      {err && <p className="warn">{err}</p>}
      <button className="primary">Ajouter</button>
      <p className="small muted">Transmettez votre code par un canal de confiance, puis comparez le numéro de sécurité dans la conversation.</p>
    </form>
  )
}

function MyCode({ code }) {
  const [done, setDone] = useState(false)
  const [qr, setQr] = useState('')
  useEffect(() => {
    let alive = true
    import('qrcode')
      .then((Q) => Q.toDataURL(code, { errorCorrectionLevel: 'M', margin: 2, width: 320, color: { dark: '#000000', light: '#ffffff' } }))
      .then((u) => alive && setQr(u))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [code])
  return (
    <div className="pad">
      <p className="muted">Faites scanner ce QR code par votre contact, ou envoyez-lui le code ci-dessous. Il est public, sans danger à partager.</p>
      {qr && <img className="qr" src={qr} alt="QR code de votre identité Circle Talk" />}
      <code className="code">{code}</code>
      <div className="row gap">
        <button
          className="primary"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(code)
              setDone(true)
              setTimeout(() => setDone(false), 1500)
            } catch {}
          }}
        >
          {done ? 'Copié ✓' : 'Copier'}
        </button>
        {navigator.share && <button onClick={() => navigator.share({ text: code }).catch(() => {})}>Partager</button>}
      </div>
    </div>
  )
}

function NotifSetting({ onEnable, onDisable, onTest }) {
  const [st, setSt] = useState(notifState())
  const [msg, setMsg] = useState('')
  const needInstall = isIOS() && !isStandalone()
  const act = async (fn) => {
    setMsg('')
    try {
      await fn()
    } catch (e) {
      setMsg('Échec : ' + (e.message || 'réessayez'))
    }
  }
  return (
    <div>
      {needInstall && (
        <p className="small warn">Sur iPhone, les notifications ne marchent que dans l'application installée : Safari → Partager → « Sur l'écran d'accueil », puis ouvrez Circle Talk depuis son icône et revenez ici.</p>
      )}
      {st === 'unsupported' && !needInstall && <p className="small warn">Non disponibles sur ce navigateur.</p>}
      {st === 'denied' && <p className="small warn">Bloquées. Autorisez-les dans les réglages du téléphone (Notifications, Circle Talk), puis rouvrez l'application.</p>}
      {st === 'default' && !needInstall && (
        <button onClick={() => act(async () => setSt(await onEnable()))}>Activer les notifications</button>
      )}
      {st === 'granted' && (
        <>
          <p className="small muted">
            {pushSupported()
              ? 'Activées, même application fermée : « Nouveau message » s\'affiche, sans contenu ni expéditeur.'
              : 'Activées tant que l\'application est ouverte (Web Push indisponible ici).'}
          </p>
          <div className="row gap">
            <button onClick={() => act(async () => { await onTest(); setMsg('Test envoyé : fermez l\'application, la notification arrive en quelques secondes.') })}>Envoyer un test</button>
            <button onClick={() => act(onDisable)}>Désactiver ici</button>
          </div>
        </>
      )}
      {msg && <p className="small muted">{msg}</p>}
      <p className="small muted">
        Pour réveiller votre téléphone, le service de notification d'Apple ou de Google apprend seulement qu'un message est arrivé pour cet appareil, jamais son contenu ni son expéditeur.
      </p>
    </div>
  )
}

function PinSetting({ meta, onEnable, onDisable }) {
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [ok, setOk] = useState('')
  if (!pinSupported()) return <p className="small muted">Indisponible sur ce navigateur.</p>
  const save = async () => {
    setOk('')
    const p = pinProblem(a)
    if (p) return setErr(p)
    if (a !== b) return setErr('Les deux codes ne correspondent pas.')
    setErr('')
    setBusy(true)
    await new Promise((r) => setTimeout(r, 40))
    try {
      await onEnable(a)
      setA('')
      setB('')
      setOk('Code enregistré.')
    } catch {
      setErr("Impossible d'enregistrer le code.")
    }
    setBusy(false)
  }
  return (
    <div>
      <p className="small muted">
        {meta.pin
          ? 'Activé : il remplace la phrase à chaque déverrouillage. Après 5 codes faux, il est désactivé et la phrase redevient nécessaire.'
          : 'Désactivé : la phrase secrète est demandée à chaque fois.'}
      </p>
      <input type="password" inputMode="numeric" pattern="[0-9]*" maxLength={6} placeholder={meta.pin ? 'Nouveau code (6 chiffres)' : 'Code (6 chiffres)'} value={a} onChange={(e) => setA(e.target.value.replace(/\D/g, ''))} />
      <input type="password" inputMode="numeric" pattern="[0-9]*" maxLength={6} placeholder="Confirmer le code" value={b} onChange={(e) => setB(e.target.value.replace(/\D/g, ''))} />
      {err && <p className="warn small">{err}</p>}
      {ok && <p className="small muted">{ok}</p>}
      <div className="row gap">
        <button disabled={busy || a.length < 6} onClick={save}>{busy ? 'Enregistrement…' : meta.pin ? 'Changer le code' : 'Activer le code'}</button>
        {meta.pin && <button className="danger" onClick={() => onDisable().then(() => setOk('Code désactivé.'))}>Désactiver</button>}
      </div>
    </div>
  )
}

function Settings({ meta, onChange, onLock, onEnablePin, onDisablePin, onEnableNotifs, onDisableNotifs, onTestNotif }) {
  return (
    <div className="pad">
      <label>Verrouillage automatique</label>
      <select value={meta.lockMin ?? 2} onChange={(e) => onChange({ ...meta, lockMin: +e.target.value })}>
        <option value={1}>après 1 min</option>
        <option value={2}>après 2 min</option>
        <option value={5}>après 5 min</option>
        <option value={15}>après 15 min</option>
        <option value={0}>jamais</option>
      </select>
      <label>Effacement après des phrases incorrectes</label>
      <select value={meta.maxTries ?? 10} onChange={(e) => onChange({ ...meta, maxTries: +e.target.value })}>
        <option value={5}>5 essais</option>
        <option value={10}>10 essais</option>
        <option value={20}>20 essais</option>
        <option value={0}>désactivé</option>
      </select>
      <label>Code d'accès à 6 chiffres</label>
      <PinSetting meta={meta} onEnable={onEnablePin} onDisable={onDisablePin} />
      <label>Accusés de réception (✓✓)</label>
      <select value={meta.receipts === false ? 'off' : 'on'} onChange={(e) => onChange({ ...meta, receipts: e.target.value === 'on' })}>
        <option value="on">Activés : mes contacts voient « distribué »</option>
        <option value="off">Désactivés : je n'en envoie pas</option>
      </select>
      <label>Notifications</label>
      <NotifSetting onEnable={onEnableNotifs} onDisable={onDisableNotifs} onTest={onTestNotif} />
      <button className="primary" onClick={onLock}>Verrouiller maintenant</button>
      <p className="small muted">
        Les messages en attente sur le relais sont chiffrés, supprimés dès réception et expirent au bout de 7 jours.
      </p>
    </div>
  )
}
