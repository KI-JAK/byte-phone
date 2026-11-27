// Offline cache: after one load with internet, both pages (detector model,
// greetings and all) run with no connection at all. Files are served from the
// cache first and refreshed in the background, so after publishing an update
// a page picks it up on its second reload.
//
// Bump CACHE when renaming or removing files.
const CACHE = 'byte-v4';

const CORE = [
  './',
  'index.html',
  'byte.html',
  'byte.js',
  'master.html',
  'master.js',
  'common.js',
  'manifest.webmanifest',
  'prompts/commentary_prompt.txt',
  'prompts/canned_lines.txt',
  'vendor/peerjs.min.js',
  'vendor/mediapipe/vision_bundle.mjs',
  'vendor/mediapipe/wasm/vision_wasm_internal.js',
  'vendor/mediapipe/wasm/vision_wasm_internal.wasm',
  'vendor/models/efficientdet_lite0.tflite',
  'audio/greetings/greeting_01.wav',
  'audio/greetings/greeting_02.wav',
  'audio/greetings/greeting_03.wav',
  'audio/greetings/greeting_04.wav',
  'audio/greetings/greeting_05.wav',
  'audio/greetings/greeting_06.wav',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(req, { ignoreSearch: true });
    const network = fetch(req).then((res) => {
      if (res.ok) cache.put(req.url.split('?')[0], res.clone());
      return res;
    }).catch(() => null);
    if (cached) {
      e.waitUntil(network);
      return cached;
    }
    return (await network) || new Response('Offline and not cached yet', { status: 503 });
  }));
});
