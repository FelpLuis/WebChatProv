// Notificações do webchat. O servidor manda um Web Push a cada mensagem do atendente;
// se o chat estiver aberto e em foco, a página já avisa (som) e não mostramos nada aqui.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data.json(); } catch { data = { body: e.data?.text() }; }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    if (list.some((c) => c.focused && c.visibilityState === 'visible')) return;
    return self.registration.showNotification(data.title || 'updown internet', {
      body: data.body || 'Nova mensagem',
      icon: '/assets/icon-512.png',
      badge: '/assets/badge-96.png',
      tag: 'updown-webchat',
      renotify: true,
      vibrate: [120, 60, 120],
    });
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) =>
    list.length ? list[0].focus() : self.clients.openWindow('/')));
});
