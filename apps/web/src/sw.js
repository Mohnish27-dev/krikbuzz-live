importScripts('/sw-push.js');
/* global VERSION, FILES */
// The build writes this to dist/sw.js, with VERSION (made from the content of the files) and
// FILES (what to keep for a visit without a connection) added after the first line.
// Scores, chat and accounts are never cached: /api and /ws are left to the network.
const PREFIX = 'krikbuzz-';
const CACHE = PREFIX + VERSION;
// A page load that takes longer than this is answered with the kept page.
const PAGE_MS = 3000;

// The page and the files it names must be of one build: a deployment during an install, or one
// old answer, would otherwise keep a page whose script is not kept, which shows as blank. A page
// that names no files at all, such as a maintenance notice, is not the app either.
async function sameBuild(response) {
  const named = (await response.clone().text()).match(/\/assets\/[^"'\s)>]+/g) ?? [];
  return named.length > 0 && named.every((file) => FILES.includes(file));
}

async function keep(cache, file) {
  const response = await fetch(file, { cache: 'no-cache' });
  // During a deployment a missing file is answered with the page itself, which must not be kept
  // as a script. Failing here leaves the old worker and its files in charge.
  const type = response.headers.get('Content-Type') ?? '';
  if (!response.ok || (!file.endsWith('.html') && type.startsWith('text/html')))
    throw new Error('Could not keep ' + file);
  if (file === '/index.html' && !(await sameBuild(response)))
    throw new Error('The page is from another build');
  await cache.put(file, response);
}

async function install() {
  const cache = await caches.open(CACHE);
  await Promise.all(FILES.map((file) => keep(cache, file)));
  await self.skipWaiting();
}

async function activate() {
  const names = await caches.keys();
  const old = names.filter((name) => name.startsWith(PREFIX) && name !== CACHE);
  await Promise.all(old.map((name) => caches.delete(name)));
  await self.clients.claim();
}

const kept = (path) => caches.match(path, { cacheName: CACHE });

// The server's page first, so that a new deployment arrives on the next load.
async function page(request) {
  const saved = await kept('/index.html');
  if (!saved) return fetch(request);
  const network = fetch(request).then(
    // An error is no page: there is no index.html while a build runs. A redirect has status 0.
    (response) => (response.status >= 400 ? saved : response),
    () => saved,
  );
  const late = new Promise((resolve) => setTimeout(resolve, PAGE_MS, saved));
  return Promise.race([network, late]);
}

self.addEventListener('install', (event) => event.waitUntil(install()));
self.addEventListener('activate', (event) => event.waitUntil(activate()));
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === '/ws' || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') event.respondWith(page(request));
  // A built file has its content in its name, or changes VERSION: the kept copy is right.
  else if (FILES.includes(url.pathname))
    event.respondWith(kept(url.pathname).then((file) => file ?? fetch(request)));
});
