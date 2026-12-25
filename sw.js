'use strict';

const CACHE_NAME = 'wk-paired-v111';
const PRECACHE_URLS = ['./'];
const OPTIONAL_ASSETS = [
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

function shouldBypassRequest(request) {
  if (!request || request.method !== 'GET') return true;
  if (request.headers && request.headers.has('Authorization')) return true;

  let url;
  try {
    url = new URL(request.url);
  } catch (e) {
    return true;
  }

  if (url.hostname === 'api.wanikani.com') return true;
  if (url.origin !== self.location.origin) return true;
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(PRECACHE_URLS);
      await Promise.allSettled(OPTIONAL_ASSETS.map((asset) => cache.add(asset)));
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (shouldBypassRequest(request)) return;

  event.respondWith(
    fetch(request).then((response) => {
      if (response && response.ok && response.type === 'basic') {
        const clone = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {});
      }
      return response;
    }).catch(() => caches.match(request).then((cached) => {
      if (cached) return cached;
      if (request.mode === 'navigate') return caches.match('./');
      return new Response('Offline', { status: 503, statusText: 'Offline' });
    }))
  );
});
