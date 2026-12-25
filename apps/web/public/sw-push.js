// Wicket alerts, inside the service worker: sw.js loads this file with importScripts.

// A text from the payload, or the fallback when it is missing or not a text.
const textOr = (value, fallback) => (typeof value === 'string' && value ? value : fallback);

function payload(data) {
  try {
    return data?.json() ?? {};
  } catch {
    return {};
  }
}

// A browser expects a notification for every push, so a broken payload still shows one.
self.addEventListener('push', (event) => {
  const { title, body, tag, url } = payload(event.data);
  event.waitUntil(
    self.registration.showNotification(textOr(title, 'Wicket!'), {
      body: textOr(body, 'Open Krikbuzz Live for the score.'),
      // One tag, so a new wicket replaces the last one, and says so again.
      tag: textOr(tag, 'wicket'),
      renotify: true,
      data: { url: textOr(url, '/') },
    }),
  );
});

// Only ever this site, whatever the payload asked for.
function ownAddress(path) {
  const home = new URL('/', self.location.origin);
  try {
    const url = new URL(path, home);
    return url.origin === home.origin ? url.href : home.href;
  } catch {
    return home.href;
  }
}

async function openApp(path) {
  // This lists tabs of this site only.
  const [tab] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (tab) return tab.focus();
  return self.clients.openWindow(ownAddress(path));
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openApp(event.notification.data?.url ?? '/'));
});
