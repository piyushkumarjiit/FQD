// Network-first static shell cache for the FQD web UI; API traffic is never cached.
const CACHE = 'fqd-v1';
const SHELL_ASSETS = ['/', '/manifest.webmanifest', '/icon.svg'];
self.addEventListener('install', (e) => {
    e.waitUntil(
        caches.open(CACHE).then((cache) => cache.addAll(SHELL_ASSETS)),
    );
    self.skipWaiting();
}); // end install
self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys().then((names) =>
            Promise.all(
                names
                    .filter((name) => name !== CACHE)
                    .map((staleName) => caches.delete(staleName)),
            ),
        ),
    );
    self.clients.claim();
}); // end activate
self.addEventListener('fetch', (e) => {
    const req = e.request;
    const parsedUrl = new URL(req.url);
    if (
        req.method !== 'GET' ||
        parsedUrl.origin !== self.location.origin ||
        parsedUrl.pathname.startsWith('/api/')
    ) {
        return;
    }
    e.respondWith(
        fetch(req)
            .then((networkRes) => {
                if (networkRes.ok) {
                    const cloned = networkRes.clone();
                    void caches.open(CACHE).then((cache) => cache.put(req, cloned));
                }
                return networkRes;
            })
            .catch(async () => {
                const cached = await caches.match(req);
                return cached || caches.match('/');
            }),
    );
}); // end fetch
