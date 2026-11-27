import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  initCrypto, newSalt, deriveKey, newIdentity, mailboxId, makeCode, parseCode,
  safetyNumber, encryptMessage, decryptMessage, randomId, b64, unb64, wipe,
} from './crypto.js'
import { vaultGet, vaultPut, delRaw, loadMeta, saveMeta } from './storage.js'
import { claim, push, pull, ack, relayConfigured } from './relay.js'
import { panic } from './panic.js'

const MAX_TEXT = 4000
const POLL_MS = 4000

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

const fmt = (t) =>
  new Date(t).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

export default function App() {
  const [phase, setPhase] = useState('boot') // boot | setup | locked | app | wiping
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [data, setData] = useState({ contacts: [], msgs: {} })
  const [view, setView] = useState({ name: 'list' }) // list | chat | add | me | settings
  const [meta, setMeta] = useState(null)

  const dataRef = useRef(data)
  const viewRef = useRef(view)
  const sess = useRef({ key: null, identity: null })
  const lastActive = useRef(Date.now())
  const hiddenAt = useRef(null)
  const polling = useRef(false)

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
    try {
      wipe(key)
    } catch {}
    sess.current = { key: null, identity: null }
    dataRef.current = { contacts: [], msgs: {} }
    setData(dataRef.current)
    await panic(creds)
  }, [])

  // ---------- Verrouillage ----------
  const lock = useCallback(() => {
    try {
      wipe(sess.current.key)
    } catch {}
    sess.current = { key: null, identity: null }
    setD({ contacts: [], msgs: {} })
    go({ name: 'list' })
    setMeta(loadMeta())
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
    if (p1 !== p2) return setErr('Les deux phrases ne correspondent pas.')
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
      saveMeta(m)
      setMeta(m)
      navigator.storage?.persist?.()
      await enter(key, identity, [])
    } catch {
      setErr('Erreur à la création du coffre.')
    }
    setBusy(false)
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

  // ---------- Réception ----------
  const poll = useCallback(async () => {
    const { identity } = sess.current
    if (!identity || polling.current || !relayConfigured || !navigator.onLine) return
    polling.current = true
    try {
      const id = mailboxId(identity.pk)
      const rows = await pull(id, identity.token)
      if (!rows?.length) return
      let contacts = [...dataRef.current.contacts]
      const msgs = { ...dataRef.current.msgs }
      const touched = new Set()
      let cdirty = false
      for (const r of rows) {
        try {
          const m = decryptMessage(identity, r.payload)
          if (m.senderPk === identity.pk) continue
          if (typeof m.id !== 'string' || typeof m.text !== 'string' || typeof m.t !== 'number') continue
          const cid = mailboxId(m.senderPk)
          let c = contacts.find((x) => x.id === cid)
          if (!c) {
            c = { id: cid, pk: m.senderPk, name: 'Inconnu ' + cid.slice(0, 4), unread: 0, addedAt: Date.now(), unknown: true }
            contacts = [...contacts, c]
            cdirty = true
          }
          const list = msgs[cid] || []
          if (list.some((x) => x.id === m.id)) continue
          msgs[cid] = [...list, { id: m.id, dir: 'in', t: m.t, text: m.text.slice(0, MAX_TEXT) }]
          touched.add(cid)
          if (viewRef.current.cid !== cid) {
            contacts = contacts.map((x) => (x.id === cid ? { ...x, unread: (x.unread || 0) + 1 } : x))
            cdirty = true
          }
        } catch {
          /* message illisible ou forgé : ignoré puis supprimé du relais */
        }
      }
      if (sess.current.key) {
        for (const cid of touched) await saveMsgs(cid, msgs[cid])
        if (cdirty) await saveContacts(contacts)
        setD({ contacts, msgs })
        await ack(id, identity.token, rows.map((r) => r.id)) // suppression côté serveur seulement après sauvegarde locale
      }
    } catch {
      /* hors ligne ou relais indisponible : on réessaie au prochain cycle */
    } finally {
      polling.current = false
    }
  }, [])

  useEffect(() => {
    if (phase !== 'app') return
    poll()
    const iv = setInterval(poll, POLL_MS)
    window.addEventListener('online', poll)
    return () => {
      clearInterval(iv)
      window.removeEventListener('online', poll)
    }
  }, [phase, poll])

  // ---------- Envoi ----------
  const deliver = async (c, m) => {
    let status = 'failed'
    try {
      const ok = await push(c.id, encryptMessage(sess.current.identity, c.pk, { id: m.id, t: m.t, text: m.text }))
      status = ok ? 'sent' : 'failed'
    } catch {}
    const cur = dataRef.current
    const list = (cur.msgs[c.id] || []).map((x) => (x.id === m.id ? { ...x, status } : x))
    const next = { ...cur, msgs: { ...cur.msgs, [c.id]: list } }
    if (sess.current.key) {
      setD(next)
      await saveMsgs(c.id, list)
    }
  }

  const send = async (c, text) => {
    const m = { id: randomId(), t: Date.now(), text: text.slice(0, MAX_TEXT), dir: 'out', status: 'pending' }
    const list = [...(dataRef.current.msgs[c.id] || []), m]
    setD({ ...dataRef.current, msgs: { ...dataRef.current.msgs, [c.id]: list } })
    await saveMsgs(c.id, list)
    deliver(c, m)
  }

  // ---------- Contacts ----------
  const addContact = async (code, name) => {
    const pk = parseCode(code)
    if (pk === sess.current.identity.pk) throw new Error("C'est votre propre code.")
    const id = mailboxId(pk)
    const exists = dataRef.current.contacts.find((c) => c.id === id)
    if (exists) return exists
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
  if (phase === 'boot') return <div className="center muted">…</div>
  if (phase === 'wiping') return <div className="center muted">Effacement…</div>

  if (phase === 'setup')
    return (
      <div className="screen auth">
        <h1>Cercle</h1>
        <p className="muted">
          Messagerie privée chiffrée de bout en bout. Tout est stocké chiffré sur cet appareil, jamais sur un
          serveur.
        </p>
        {!relayConfigured && <p className="warn">Relais non configuré (variables VITE_SUPABASE_*).</p>}
        <form onSubmit={onSetup}>
          <label>Phrase secrète (10 caractères min.)</label>
          <input name="p1" type="password" autoComplete="off" autoCapitalize="off" required />
          <label>Confirmer</label>
          <input name="p2" type="password" autoComplete="off" autoCapitalize="off" required />
          <p className="small muted">
            Elle ne peut pas être récupérée : si vous l'oubliez, les messages sont perdus.
          </p>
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
        <h1>Cercle</h1>
        <form onSubmit={onUnlock}>
          <input name="p" type="password" placeholder="Phrase secrète" autoComplete="off" autoCapitalize="off" autoFocus />
          {err && <p className="warn">{err}</p>}
          <button className="primary" disabled={busy}>
            {busy ? 'Déverrouillage…' : 'Déverrouiller'}
          </button>
        </form>
        <div className="spacer" />
        <PanicButton onTrigger={doPanic} label="TOUT EFFACER" />
        <p className="small muted center-t">Maintenir 1 s. Efface cet appareil (le relais expire seul sous 7 jours).</p>
      </div>
    )

  // phase === 'app'
  const { contacts, msgs } = data
  const identity = sess.current.identity
  const sorted = [...contacts].sort((a, b) => {
    const la = (msgs[a.id] || []).slice(-1)[0]?.t || a.addedAt
    const lb = (msgs[b.id] || []).slice(-1)[0]?.t || b.addedAt
    return lb - la
  })

  const header = (title, back) => (
    <header>
      {back ? <button className="icon" onClick={() => go({ name: 'list' })}>‹</button> : <span className="title">Cercle</span>}
      {back && <span className="title">{title}</span>}
      <PanicButton onTrigger={doPanic} />
    </header>
  )

  if (view.name === 'chat') {
    const c = contacts.find((x) => x.id === view.cid)
    if (!c) return <div />
    return (
      <Chat
        key={c.id}
        contact={c}
        list={msgs[c.id] || []}
        me={identity}
        onBack={() => go({ name: 'list' })}
        onSend={(t) => send(c, t)}
        onRetry={(m) => deliver(c, m)}
        onOpen={() => c.unread && patchContact(c.id, { unread: 0 })}
        onRename={(n) => patchContact(c.id, { name: n, unknown: false })}
        onClear={() => clearChat(c.id)}
        onRemove={() => removeContact(c.id)}
        panic={<PanicButton onTrigger={doPanic} />}
      />
    )
  }

  if (view.name === 'add')
    return (
      <div className="screen">
        {header('Ajouter un contact', true)}
        <AddContact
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
        <MyCode code={makeCode(identity.pk)} />
      </div>
    )

  if (view.name === 'settings')
    return (
      <div className="screen">
        {header('Réglages', true)}
        <Settings
          meta={loadMeta()}
          onChange={(m) => {
            saveMeta(m)
            setMeta(m)
          }}
          onLock={lock}
        />
      </div>
    )

  return (
    <div className="screen">
      {header()}
      <div className="toolbar">
        <button onClick={() => go({ name: 'add' })}>＋ Contact</button>
        <button onClick={() => go({ name: 'me' })}>Mon code</button>
        <button onClick={() => go({ name: 'settings' })}>Réglages</button>
        <button onClick={lock}>🔒</button>
      </div>
      {!relayConfigured && <p className="warn pad">Relais non configuré : l'envoi est désactivé.</p>}
      <ul className="list">
        {sorted.length === 0 && <li className="muted pad">Aucun contact. Échangez vos codes via « Mon code » puis « ＋ Contact ».</li>}
        {sorted.map((c) => {
          const last = (msgs[c.id] || []).slice(-1)[0]
          return (
            <li key={c.id} onClick={() => go({ name: 'chat', cid: c.id })}>
              <div className="row">
                <b>{c.name}</b>
                {c.unread > 0 && <span className="badge">{c.unread}</span>}
              </div>
              <div className="muted small ell">{last ? (last.dir === 'out' ? 'Vous : ' : '') + last.text : 'Aucun message'}</div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

// ---------- Conversation ----------
function Chat({ contact, list, me, onBack, onSend, onRetry, onOpen, onRename, onClear, onRemove, panic }) {
  const [text, setText] = useState('')
  const [info, setInfo] = useState(false)
  const [name, setName] = useState(contact.name)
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
    onSend(t)
    setText('')
  }

  return (
    <div className="screen chat">
      <header>
        <button className="icon" onClick={onBack}>‹</button>
        <button className="title linklike" onClick={() => setInfo(!info)}>
          {contact.name} {contact.unknown ? '⚠' : ''} <span className="muted small">ⓘ</span>
        </button>
        {panic}
      </header>
      {info && (
        <div className="info">
          {contact.unknown && <p className="warn small">Expéditeur inconnu : vérifiez son identité avant de lui faire confiance.</p>}
          <label>Nom</label>
          <div className="row">
            <input value={name} onChange={(e) => setName(e.target.value)} />
            <button onClick={() => onRename(name.trim() || contact.name)}>OK</button>
          </div>
          <label>Numéro de sécurité (à comparer en personne ou par téléphone)</label>
          <code className="safety">{safetyNumber(me.pk, contact.pk)}</code>
          <div className="row gap">
            <button onClick={() => confirm('Effacer les messages de cette conversation ?') && onClear()}>Vider</button>
            <button className="danger" onClick={() => confirm('Supprimer ce contact et ses messages ?') && onRemove()}>
              Supprimer le contact
            </button>
          </div>
        </div>
      )}
      <div className="msgs">
        {list.map((m) => (
          <div key={m.id} className={'bubble ' + m.dir}>
            <div className="txt">{m.text}</div>
            <div className="meta">
              {fmt(m.t)}
              {m.dir === 'out' && (
                <>
                  {' · '}
                  {m.status === 'pending' ? '…' : m.status === 'failed' ? (
                    <button className="linklike warn" onClick={() => onRetry(m)}>échec · réessayer</button>
                  ) : '✓'}
                </>
              )}
            </div>
          </div>
        ))}
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={submit}>
        <textarea
          rows={1}
          value={text}
          maxLength={MAX_TEXT}
          placeholder="Message"
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          onChange={(e) => setText(e.target.value)}
        />
        <button className="primary" disabled={!text.trim()}>Envoyer</button>
      </form>
    </div>
  )
}

function AddContact({ onAdd }) {
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [err, setErr] = useState('')
  return (
    <form
      className="pad"
      onSubmit={async (e) => {
        e.preventDefault()
        try {
          await onAdd(code, name)
        } catch (x) {
          setErr(x.message || 'Code invalide')
        }
      }}
    >
      <label>Code du contact</label>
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
  return (
    <div className="pad">
      <p className="muted">Votre code public (sans danger à partager) :</p>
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

function Settings({ meta, onChange, onLock }) {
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
      <button className="primary" onClick={onLock}>Verrouiller maintenant</button>
      <p className="small muted">
        Les messages en attente sur le relais sont chiffrés, supprimés dès réception et expirent au bout de 7 jours.
      </p>
    </div>
  )
}
