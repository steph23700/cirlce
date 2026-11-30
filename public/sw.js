// Service worker minimal : permet d'ouvrir l'application sans réseau (coquille uniquement).
// Aucun message ni donnée utilisateur n'est jamais mis en cache ici.
const CACHE = 'cercle-shell-v2'

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon.svg'])))
  self.skipWaiting()
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
  )
  self.clients.claim()
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== self.location.origin) return // le relais passe toujours par le réseau
  e.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone()
        caches.open(CACHE).then((c) => c.put(req, copy))
        return res
      })
      .catch(() => caches.match(req).then((r) => r || caches.match('/')))
  )
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const c = list.find((x) => 'focus' in x)
      return c ? c.focus() : self.clients.openWindow('/')
    })
  )
})

// Réveil Web Push : aucun contenu reçu. Si l'application est au premier plan on la fait relever ses messages,
// sinon on affiche une notification générique.
self.addEventListener('push', (e) => {
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const front = wins.find((w) => w.visibilityState === 'visible' && w.focused)
      if (front) return front.postMessage({ type: 'poll' })
      await self.registration.showNotification('Circle Talk', {
        body: 'Nouveau message',
        tag: 'cercle-new',
        renotify: true,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
      })
    })()
  )
})
