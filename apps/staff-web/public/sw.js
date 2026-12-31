// App shell cache so the staff app opens with no signal. API calls are never cached here — the app keeps its own offline queue.
const CACHE = 'staff-shell-v2';
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // the public booking page (/book/...) is not part of the staff app: it is never kept here, so a guest always gets the current prices and rules
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/v1/') || url.pathname.startsWith('/book/') || url.pathname === '/book.html') return;
  // a part of the app is never a web page: one kept as such (the server used to answer a missing part with the app's page) is asked for afresh
  const page = (res) => url.pathname.startsWith('/assets/') && (res.headers.get('content-type') || '').includes('text/html');
  const get = () => fetch(e.request).then((res) => (page(res) ? fetch(url.href, { cache: 'reload' }) : res)).then((res) => (page(res) ? new Response('Not found', { status: 404 }) : res));
  e.respondWith(get().then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return res; }).catch(() => caches.match(e.request).then((r) => r || (url.pathname.startsWith('/assets/') ? Response.error() : caches.match('/')))));
});
