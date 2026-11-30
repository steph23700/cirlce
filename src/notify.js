// Notifications locales : uniquement tant que l'application tourne (premier plan ou arrière-plan récent).
// Le contenu des messages n'apparaît jamais dans la notification (écran verrouillé).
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
