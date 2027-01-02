const CACHE_NAME = 'pharmatrack-cache-v6';
// Replaced with the release id by scripts/stamp-sw.mjs in every build, so each
// deploy is a byte-different worker: it installs, takes control and the open
// page reloads once (index.html: controllerchange). Without this a code-only
// deploy never reached a long-open window.
const BUILD_STAMP = '20270102155312-9af1eb0';

// App shell — cached on install so the UI loads offline. Hashed build assets
// (JS/CSS) change their names every build and can't be hardcoded here: install reads
// them from index.html (cacheAssets), later chunks are cached when first used.
const APP_SHELL = ['./', './index.html', './manifest.json', './icon.png'];

// Data snapshots ship as static files (they are NOT inlined in the JS bundle),
// so they must be precached for the tabs to have data offline. The label
// corpora (data/smpc/, data/uspi/ — ~2,700 files) are runtime-cached instead:
// any label the user has opened stays available offline.
const DATA_SNAPSHOTS = [
  './data/ema-medicines.json',
  './data/novel-approvals.json',
  './data/critical-medicines.json',
  './data/pdufa.json',
  './data/cgt-products.json',
  './data/disease-entities.json',
  './data/biomarkers.json',
  './data/fda-cdx.json',
  './data/announcements.json',
  './data/us-recent.json',
  './data/eu-extensions.json',
  './data/pending-labels.json',
  './data/smpc-index.json',
  './data/uspi-index.json',
  './data/release.json', // names the hashes of one release: proves that cached files belong together
];

// bg48-sa.github.io hosts several apps, and Cache Storage belongs to the whole
// ORIGIN: only this app's own obsolete shell caches may be deleted. Never the
// caches of the other apps, nor 'dr-verified-release' — the page's last complete,
// hash-checked data release (services/liveData.ts), which every deploy used to
// wipe just when it could be needed.
const isObsoleteShell = (name) => name.startsWith('pharmatrack-cache-') && name !== CACHE_NAME;

// Only this app's shell cache; caches.match() would search every cache of the origin.
const fromShell = (request) => caches.open(CACHE_NAME).then((cache) => cache.match(request));

// "Try later" answers. A 404 is an answer (a retired label), not an outage.
const isOutage = (res) => res.status === 429 || res.status >= 500;

// A saved data file is marked, so the app can tell it from a download: it is not
// a sync, and files of different releases are never combined (liveData.ts).
const savedData = async (request) => {
  const cached = await fromShell(request);
  if (!cached) return undefined;
  const headers = new Headers(cached.headers);
  headers.set('X-DrugRadar-Cache', 'fallback');
  return new Response(await cached.blob(), { status: 200, headers });
};

// The JS/CSS that the cached index.html names. The first visit loads them before this
// worker is in control, so without this an outage on the second visit showed a blank page.
const cacheAssets = async (cache) => {
  const html = await (await cache.match('./index.html')).text();
  await cache.addAll([...new Set(html.match(/[^"'\s]*assets\/[^"'\s]+\.(?:js|css)/g) || [])]);
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll([...APP_SHELL, ...DATA_SNAPSHOTS].map((u) => new Request(u, { cache: 'no-cache' }))).then(() => cacheAssets(cache)))
      .then(() => self.skipWaiting())
  );
});

// Clean up this app's old shell caches on activate.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter(isObsoleteShell).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;

  // Visitor counter (GoatCounter): let the browser handle it directly — never
  // cache a count, and never replay one from cache when offline.
  if (url.hostname === 'gc.zgo.at' || url.hostname.endsWith('.goatcounter.com')) return;

  // Runtime data snapshots (/data/*.json): always network-first so the app never
  // shows a snapshot older than what's published. Offline, or while the server
  // refuses (429 / 5xx), the saved copy is served, marked as such.
  if (url.pathname.includes('/data/') && url.pathname.endsWith('.json')) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' }) /* revalidate with the server; never trust the 10-min HTTP cache for data */
        .then(async (res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return (isOutage(res) && (await savedData(request))) || res;
        })
        .catch(async () => (await savedData(request)) || Response.error())
    );
    return;
  }

  if (sameOrigin) {
    const isHTMLShell =
      request.mode === 'navigate' ||
      url.pathname === '/' ||
      url.pathname.endsWith('/') ||
      url.pathname.endsWith('.html');

    if (isHTMLShell) {
      // The HTML shell is network-first: a new deploy references freshly-hashed
      // JS/CSS, so serving stale HTML would pin the old UI for a whole session.
      // Fresh HTML → latest assets → new UI immediately. Cached index.html is
      // the offline fallback.
      // `cache: 'no-cache'` revalidates with the server (ETag), so the browser's
      // own 10-minute HTTP cache of index.html can't hand back the previous build.
      event.respondWith(
        fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' })
          .then(async (res) => {
            if (res.ok) {
              const copy = res.clone(); // before the page starts reading the body
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return (isOutage(res) && (await fromShell(request))) || res;
          })
          .catch(async () => (await fromShell(request)) || (await fromShell('./index.html')) || Response.error())
      );
      return;
    }

    // Hashed build assets (content-hashed filenames are immutable per build):
    // stale-while-revalidate — instant from cache, refreshed in the background.
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        const network = fetch(request)
          .then((res) => {
            if (res && res.ok) cache.put(request, res.clone());
            return res;
          })
          .catch(() => cached);
        return cached || network;
      })
    );
  } else {
    // External regulatory APIs (openFDA, ClinicalTrials.gov): network-first so
    // data stays fresh, falling back to the last successful response offline.
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return res;
        })
        .catch(async () => (await fromShell(request)) || Response.error())
    );
  }
});
