// Notifications : locales (application ouverte) + Web Push (application fermée).
// Le serveur n'envoie jamais de contenu : un simple réveil qui affiche « Nouveau message ».
import { pushSub, pushUnsub } from './relay.js'

const VAPID_PUBLIC = 'BOef3SW7kDh9NmdrzV9_CvPdJLS6GaBlZvjPqLuM9TBu8kIFqyPArhChsmjwD8Z0SYoH1BIbHkeaBXVp7XMN1ms'
export const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true
export const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && notifSupported()

const toKey = (b64) => {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4)
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

// Abonne cet appareil au réveil et l'enregistre sur le relais (idempotent).
export async function enablePush(creds) {
  if (!pushSupported() || notifState() !== 'granted') return false
  const reg = await navigator.serviceWorker.ready
  let sub = await reg.pushManager.getSubscription()
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toKey(VAPID_PUBLIC) })
  return Boolean(await pushSub(creds.id, creds.token, sub.toJSON()))
}

export async function disablePush(creds) {
  try {
    const reg = await navigator.serviceWorker.ready
    const sub = await reg.pushManager.getSubscription()
    await sub?.unsubscribe()
  } catch {}
  try { await pushUnsub(creds.id, creds.token) } catch {}
}
export const notifSupported = () => typeof Notification !== 'undefined'
export const notifState = () => (notifSupported() ? Notification.permission : 'unsupported')

export async function askNotif() {
  if (!notifSupported()) return 'unsupported'
  try {
    return await Notification.requestPermission()
  } catch {
    return 'denied'
  }
}

export async function notifyNew(n) {
  if (notifState() !== 'granted') return
  const opts = {
    body: n > 1 ? `${n} nouveaux messages` : 'Nouveau message',
    tag: 'cercle-new',
    renotify: true,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
  }
  try {
    const reg = await navigator.serviceWorker?.getRegistration()
    if (reg) await reg.showNotification('Circle Talk', opts)
    else new Notification('Circle Talk', opts)
  } catch {}
}

export function setBadge(n) {
  try {
    if (n > 0) navigator.setAppBadge?.(n)
    else navigator.clearAppBadge?.()
  } catch {}
}
