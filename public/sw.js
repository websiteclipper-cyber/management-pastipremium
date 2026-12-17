self.addEventListener('push', event => {
  let data = {};
  try { data = event.data?.json() || {}; } catch {}
  event.waitUntil(self.registration.showNotification(data.title || 'Ruang Kerja', {
    body: data.body || 'Buka aplikasi untuk melihat pengingat.',
    icon: '/icon-192.png',
    tag: data.id ? 'ruang-kerja-' + data.id : undefined,
    data: { route: data.route || '' },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const route = event.notification.data?.route;
  const safe = typeof route === 'string' && /^[a-z-]+$/.test(route) ? '#' + route : '';
  const target = new URL('/' + safe, self.location.origin).href;
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async windows => {
    const window = windows.find(item => new URL(item.url).origin === self.location.origin);
    if (window) {
      await window.navigate(target);
      await window.focus();
    } else {
      await clients.openWindow(target);
    }
  }));
});
