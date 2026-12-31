// Opens pages from copies saved on the device, and keeps the score apps and the recipes working offline.
// - Files with ?v= in their address, /vendor/ and /icons/: the saved copy, always. Raise ?v= when a file
//   changes, and raise CACHE when something in /vendor/ or /icons/ does.
// - Everything else on this site: the saved copy if it is under 10 minutes old, otherwise the network.
//   That is only for a page opened from another page of the site. Reloading a page, or opening the site
//   again after closing it, always asks the network, for the page and its data.
// Pages with the tab bar ask for a fresh copy of every page ("warm", in tabs.js), so the tabs open without waiting.
// The home address opens the News tab.
const CACHE = 'offline-v13';
const FRESH = 10 * 60 * 1000;
// How long a slow connection may take before a page that works offline opens from its saved copy.
const WAIT = 1500;
const WAIT_REOPEN = 4000;
const WAIT_RELOAD = 10000;
const PAGES = ['/sports/', '/other/', '/games/', '/five-crowns/', '/phase-10/', '/skyjo/', '/flip-7/', '/sea-salt-paper/', '/recipes/'];
const OFFLINE = '/offline.html';
const FILES = [
  '/tabs.css?v=1', '/desktop.css?v=2', '/tabs.js?v=1', '/teams/teams.css?v=2', '/teams/teams.js?v=3', '/tennis/calendar.js?v=3', '/games/scorekeeper.css?v=5', '/games/scorekeeper.js?v=4', '/vendor/fonts/fonts.css',
  '/vendor/fonts/inter-latin.woff2', '/vendor/fonts/space-grotesk-latin.woff2', '/icons/icon.svg', '/icons/logo.svg', '/tennis/tile.jpg?v=2',
  '/games/art/five-crowns.jpg?v=1', '/games/art/phase-10.jpg?v=1', '/games/art/skyjo.jpg?v=1', '/games/art/flip-7.jpg?v=1', '/games/art/sea-salt-paper.jpg?v=1',
  '/recipes/tile.jpg?v=3', '/site.css', OFFLINE,
];
// These need fresh data, so an old copy is never shown for them. Each comes with the data it opens with.
const LIVE_PAGES = {
  '/news/': ['/news/index.json', '/news/top-week.json', '/news/anthropic.json', '/news/ai-brief.json', '/news/filings.json'],
  '/flashcards/': [],
  '/stock-report/': [],
  '/apartments/': ['/apartments/listings.json'],
  '/michigan-nba/': ['/michigan-nba/rosters.json'],
  '/tennis/': ['/tennis/data/index.json'],
};

const isFixed = url => url.searchParams.has('v') || /^\/(vendor|icons)\//.test(url.pathname);
const age = res => Date.now() - Number(res.headers.get('x-saved'));

// Fetches from the network and saves the answer, stamped with the time.
async function load(key, request = key) {
  const res = await fetch(request, { cache: 'no-cache' });
  if (!res.ok) return res;
  const headers = new Headers(res.headers);
  headers.set('x-saved', Date.now());
  const copy = new Response(res.clone().body, { status: res.status, statusText: res.statusText, headers });
  const cache = await caches.open(CACHE);
  // A failed save (storage full) must not stop the page.
  const saving = (async () => {
    const url = new URL(key, location.origin);
    if (url.searchParams.has('v')) await cache.delete(key, { ignoreSearch: true }); // the older version
    await cache.put(key, copy);
  })().catch(() => {});
  return Object.assign(res, { saving });
}

// How a page is being opened: 'tap' from another page of the site, 'reload', or 'reopen' (nothing of the site was open).
// Safari doesn't mark a normal reload in request.cache, so look at which pages are open: on a reload, it is this one.
async function howOpened(e, path) {
  const { cache, headers } = e.request;
  if (/^(reload|no-cache)$/.test(cache) || /no-cache|max-age=0/.test(headers.get('cache-control'))) return 'reload';
  const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .filter(c => c.id !== e.resultingClientId && c.visibilityState === 'visible')
    .map(c => new URL(c.url).pathname.replace(/index\.html$/, ''));
  if (open.includes(path)) return 'reload';
  return open.length ? 'tap' : 'reopen';
}

// Makes the saved data of a page count as old, so the page gets it from the network. It stays as a fallback.
async function expireData(cache, path) {
  const old = (await cache.keys()).map(r => new URL(r.url))
    .filter(u => !isFixed(u) && !u.pathname.endsWith('/') && (u.pathname.startsWith(path) || u.pathname === '/site.css'));
  await Promise.all(old.map(async u => {
    const res = await cache.match(u.pathname);
    if (!res) return;
    const headers = new Headers(res.headers);
    headers.set('x-saved', 0);
    await cache.put(u.pathname, new Response(res.body, { headers }));
  }));
}

self.addEventListener('install', e => {
  self.skipWaiting();
  // One missing file must not stop the rest from being saved.
  e.waitUntil(Promise.allSettled([...PAGES, ...FILES].map(async u => (await load(u)).saving)));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || e.request.headers.has('range')) return;
  const path = url.pathname.replace(/index\.html$/, '');
  if (path === '/' && e.request.mode === 'navigate') return e.respondWith(Response.redirect('/news/'));
  const isPage = path.endsWith('/');
  const fixed = isFixed(url);
  if (!isPage && !fixed && url.search) return;
  const key = isPage ? path : url.pathname + url.search;
  const opening = e.request.mode === 'navigate';

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const saved = await cache.match(key);
    const how = opening ? await howOpened(e, path) : '';
    const newest = how === 'reload' || how === 'reopen';
    if (saved && (fixed || (!newest && age(saved) < FRESH))) return saved;

    const network = load(key, e.request).then(async res => {
      if (res.saving) e.waitUntil(res.saving);
      if (newest && res.ok) await expireData(cache, path).catch(() => {});
      return res;
    });
    if (saved && (PAGES.includes(key) || FILES.includes(key))) {
      const slow = new Promise(done => setTimeout(done, { reload: WAIT_RELOAD, reopen: WAIT_REOPEN }[how] || WAIT, saved));
      return Promise.race([network, slow]).catch(() => saved);
    }
    // Pages that need fresh data can't work offline, so say that and link to what can.
    return opening ? network.catch(async () => await cache.match(OFFLINE) || Response.error()) : network;
  })());
});

// Returns the text of a file, from a recent copy or the network.
async function warm(key) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(key);
  if (saved && (isFixed(new URL(key, location.origin)) || age(saved) < FRESH / 2)) return saved.text();
  const res = await load(key);
  const text = await res.text();
  await res.saving;
  if (!res.ok) throw new Error(`${res.status} from ${key}`);
  return text;
}
async function warmPage(page) {
  const html = await warm(page);
  const files = [...html.matchAll(/<(?:script|link rel="stylesheet")[^>]* (?:src|href)="([^":]+)"/g)]
    .map(m => new URL(m[1], location.origin + page)).map(u => u.pathname + u.search);
  const deck = page === '/flashcards/' && /AVAILABLE_DATES = \["([\d-]+)"/.exec(html);
  if (deck) files.push(`/flashcards/${deck[1]}.json`);
  await Promise.allSettled([...files, ...(LIVE_PAGES[page] || [])].map(async u => {
    const text = await warm(u);
    if (u === '/news/index.json') await warm(`/news/runs/${JSON.parse(text).runs[0].id}.json`);
  }));
}
self.addEventListener('message', e => {
  if (e.data === 'warm') e.waitUntil(Promise.allSettled([...PAGES, ...Object.keys(LIVE_PAGES)].map(warmPage)));
});
