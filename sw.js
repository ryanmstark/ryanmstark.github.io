// Keeps the score apps and the recipes working without a connection.
// Always tries the network first, so a saved copy is used only when the network fails or hangs.
const CACHE = 'offline-v8';
const PAGES = ['/', '/games/', '/five-crowns/', '/phase-10/', '/skyjo/', '/flip-7/', '/sea-salt-paper/', '/recipes/'];
const OFFLINE = '/offline.html';
const FILES = [
  '/games/scorekeeper.css?v=4', '/games/scorekeeper.js?v=3', '/vendor/fonts/fonts.css',
  '/vendor/fonts/inter-latin.woff2', '/vendor/fonts/space-grotesk-latin.woff2', '/icons/icon.svg', '/tennis/tile.jpg?v=2', '/games/tile.jpg?v=1',
  '/games/art/five-crowns.jpg?v=1', '/games/art/phase-10.jpg?v=1', '/games/art/skyjo.jpg?v=1', '/games/art/flip-7.jpg?v=1', '/games/art/sea-salt-paper.jpg?v=1',
  '/recipes/tile.jpg?v=3', '/site.css', OFFLINE,
];
const WAIT = 4000;

self.addEventListener('install', e => {
  self.skipWaiting();
  // One missing file must not stop the rest from being saved.
  e.waitUntil(caches.open(CACHE).then(c => Promise.allSettled([...PAGES, ...FILES].map(u => c.add(new Request(u, { cache: 'no-cache' }))))));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const path = url.pathname.replace(/index\.html$/, '');
  if (!PAGES.includes(path) && !FILES.includes(url.pathname + url.search)) {
    // Pages that need fresh data can't work offline, so say that and link to what can.
    if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).catch(async () => await caches.match(OFFLINE) || Response.error()));
    return;
  }
  const key = PAGES.includes(path) ? path : e.request;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const network = fetch(e.request, { cache: 'no-cache' }).then(res => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    });
    network.catch(() => {}); // handled below
    const saved = await cache.match(key);
    if (!saved) return network;
    const slow = new Promise(done => setTimeout(done, WAIT, saved));
    return Promise.race([network, slow]).catch(() => saved);
  })());
});
