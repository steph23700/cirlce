import React, { useEffect, useState } from 'react'

const KEY = 'cercle.installDismissed'
const standalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true
const isIOS = () =>
  /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const isMobile = () => /android|iphone|ipad|ipod/i.test(navigator.userAgent) || isIOS()

// Popup « Ajouter à l'écran d'accueil » (Android : bouton natif ; iOS : mode d'emploi).
export default function InstallPrompt() {
  const [open, setOpen] = useState(false)
  const [evt, setEvt] = useState(null)
  const ios = isIOS()

  useEffect(() => {
    let skip = false
    try { skip = !!localStorage.getItem(KEY) } catch {}
    if (skip || standalone() || !isMobile()) return
    const onBip = (e) => { e.preventDefault(); setEvt(e); setOpen(true) }
    const onInstalled = () => setOpen(false)
    window.addEventListener('beforeinstallprompt', onBip)
    window.addEventListener('appinstalled', onInstalled)
    // iOS (pas d'événement) et Android sans événement : popup d'explication après un court délai
    const t = setTimeout(() => setOpen(true), 1200)
    return () => {
      clearTimeout(t)
      window.removeEventListener('beforeinstallprompt', onBip)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  if (!open) return null
  const close = (forever) => {
    if (forever) try { localStorage.setItem(KEY, '1') } catch {}
    setOpen(false)
  }
  const install = async () => {
    if (!evt) return
    evt.prompt()
    await evt.userChoice.catch(() => {})
    close(true)
  }

  return (
    <div className="install-back" onClick={() => close(false)}>
      <div className="install" role="dialog" aria-label="Installer Circle Talk" onClick={(e) => e.stopPropagation()}>
        <img src="/icon-192.png" alt="" width="56" height="56" />
        <h2>Installer Circle Talk</h2>
        <p className="muted small">Ajoutez l'application à votre écran d'accueil : plein écran, accès direct, et les notifications fonctionnent mieux.</p>
        {evt ? (
          <button className="primary" onClick={install}>Ajouter à l'écran d'accueil</button>
        ) : ios ? (
          <ol className="small">
            <li>Ouvrez cette page dans <b>Safari</b>.</li>
            <li>Touchez le bouton <b>Partager</b> <span className="ico">⬆︎</span> en bas de l'écran.</li>
            <li>Choisissez <b>« Sur l'écran d'accueil »</b>, puis <b>Ajouter</b>.</li>
          </ol>
        ) : (
          <ol className="small">
            <li>Ouvrez le menu <b>⋮</b> de Chrome (en haut à droite).</li>
            <li>Choisissez <b>« Ajouter à l'écran d'accueil »</b> ou <b>« Installer l'application »</b>.</li>
          </ol>
        )}
        <button onClick={() => close(false)}>Plus tard</button>
        <button className="link" onClick={() => close(true)}>Ne plus me le proposer</button>
      </div>
    </div>
  )
}
