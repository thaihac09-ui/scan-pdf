/* sw.js – lưu app trong máy để mở nhanh và dùng được khi không có mạng */
const V = 'scan-v14', LIB = 'scan-lib';
const CORE = ['./', 'index.html', 'worker.js?v=21', 'manifest.json', 'icon-192.png', 'icon-512.png'];
const CV = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(V); await c.addAll(CORE);
    /* bộ nhận diện mép giấy (~10 MB): tải sẵn một lần */
    try { const l = await caches.open(LIB); if (!(await l.match(CV))) await l.put(CV, await fetch(CV, { mode: 'no-cors' })) } catch (er) {}
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== V && k !== LIB) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {
    if (u.pathname.endsWith('version.json') || u.pathname.endsWith('sw.js')) return;   // luôn hỏi mạng
    if (r.mode === 'navigate' || u.pathname.endsWith('/') || u.pathname.endsWith('index.html')) { e.respondWith(page(r)); return }
    e.respondWith(cacheFirst(r, V)); return;
  }
  if (/(^|\.)cdn\.jsdelivr\.net$|^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) e.respondWith(cacheFirst(r, LIB));
});
/* trang chính: lấy bản mới trên mạng, mạng chậm/mất thì mở bản đã lưu */
async function page(r) {
  const c = await caches.open(V);
  try {
    const res = await Promise.race([fetch(r), new Promise((_, no) => setTimeout(() => no(new Error('chậm')), 4000))]);
    if (res.ok) c.put('index.html', res.clone()).catch(() => {});
    return res;
  } catch (e) { return (await c.match('index.html')) || (await c.match('./')) || Response.error() }
}
async function cacheFirst(r, name) {
  const c = await caches.open(name), hit = await c.match(r); if (hit) return hit;
  const res = await fetch(r);
  if (res.ok || res.type === 'opaque') c.put(r, res.clone()).catch(() => {});
  return res;
}
