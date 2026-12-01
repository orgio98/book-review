/*
 * 여백의 서재 — 오프라인용 서비스 워커
 *
 * index.html과 같은 폴더(저장소)에 sw.js 이름으로 올린다.
 *
 * - 앱 화면(index.html): 연결돼 있으면 항상 최신 파일을 받고(새 버전이 바로 반영됨),
 *   연결이 없거나 4초 안에 응답이 없으면 마지막으로 받아 둔 화면을 연다.
 * - 화면 꾸밈·글꼴·바코드/OCR 라이브러리: 한 번 받은 것을 저장해 두고 오프라인에서도 쓴다.
 * - 책 표지 이미지: 본 적 있는 표지를 최대 MAX_COVERS장까지 저장해 둔다.
 * - 도서 조회·동기화·중계 서버 같은 데이터 요청은 건드리지 않는다 (항상 실제 네트워크로 간다).
 */

const VERSION = 'v1';
const SHELL_CACHE = `marginalia-shell-${VERSION}`;
const LIB_CACHE = `marginalia-lib-${VERSION}`;
const COVER_CACHE = `marginalia-covers-${VERSION}`;
const KEEP = [SHELL_CACHE, LIB_CACHE, COVER_CACHE];
const MAX_COVERS = 200;
const NAV_TIMEOUT_MS = 4000;

// 처음 설치할 때 미리 받아 둘 외부 파일 (실패해도 설치는 계속한다)
const PRECACHE_LIBS = [
  'https://cdn.tailwindcss.com',
  'https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css',
  'https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;500;600;700&family=Noto+Serif+KR:wght@400;600;700&display=swap',
  'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js',
  'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js',
];

// 저장해 두고 오프라인에서도 쓰는 라이브러리·글꼴 서버
const LIB_HOSTS = [
  'cdn.tailwindcss.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'tessdata.projectnaptha.com',
];

// 데이터 요청은 캐시하지 않는다
const NEVER_CACHE_HOSTS = [
  'dapi.kakao.com',
  'www.googleapis.com',
  'openlibrary.org',
  'api.github.com',
  'gist.githubusercontent.com',
  'data4library.kr',
];

const scopeUrl = () => self.registration.scope; // 예: https://사용자명.github.io/저장소명/

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      try {
        const res = await fetch(scopeUrl(), { cache: 'no-cache' });
        if (res.ok) await shell.put(scopeUrl(), res);
      } catch (_) {}

      const lib = await caches.open(LIB_CACHE);
      await Promise.all(
        PRECACHE_LIBS.map(async (url) => {
          try {
            const res = await fetch(new Request(url, { mode: 'no-cors' }));
            if (res.ok || res.type === 'opaque') await lib.put(url, res);
          } catch (_) {}
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith('marginalia-') && !KEEP.includes(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;

  // 1) 앱 화면
  if (req.mode === 'navigate') {
    if (url.origin === self.location.origin) event.respondWith(handleNavigation(event));
    return;
  }

  if (NEVER_CACHE_HOSTS.includes(url.hostname)) return;
  if (url.hostname.endsWith('.workers.dev')) return; // 중계 서버

  // 2) 라이브러리·글꼴
  if (LIB_HOSTS.includes(url.hostname)) {
    event.respondWith(staleWhileRevalidate(event, req, LIB_CACHE));
    return;
  }

  // 3) 같은 저장소의 다른 파일 (홈 화면 아이콘 등)
  if (url.origin === self.location.origin) {
    event.respondWith(staleWhileRevalidate(event, req, SHELL_CACHE));
    return;
  }

  // 4) 책 표지 이미지
  if (req.destination === 'image') {
    event.respondWith(coverFirst(event, req));
  }
});

async function handleNavigation(event) {
  const shell = await caches.open(SHELL_CACHE);
  const network = (async () => {
    // HTTP 캐시를 거치지 않고 서버에 확인한다 → 저장소를 고치면 다음에 열 때 바로 새 버전.
    const res = await fetch(event.request.url, { cache: 'no-cache', credentials: 'same-origin' });
    if (res.ok) await shell.put(scopeUrl(), res.clone());
    return res;
  })();
  event.waitUntil(network.catch(() => {}));

  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  try {
    const first = await Promise.race([network, timeout]);
    if (first && first.ok) return first;
  } catch (_) {}

  const cached = (await shell.match(scopeUrl())) || (await shell.match(event.request, { ignoreSearch: true }));
  if (cached) return cached;

  // 저장된 화면이 없으면 (아주 처음이면) 네트워크를 끝까지 기다린다.
  try {
    return await network;
  } catch (_) {
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<body style="font-family:sans-serif;padding:24px;line-height:1.6">' +
        '<h1 style="font-size:18px">여백의 서재</h1><p>인터넷에 연결돼 있지 않습니다. 한 번 연결된 상태에서 앱을 열면, 그다음부터는 오프라인에서도 열립니다.</p></body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

async function staleWhileRevalidate(event, req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req, { ignoreVary: true });
  const update = fetch(req)
    .then(async (res) => {
      if (res && (res.ok || res.type === 'opaque')) await cache.put(req, res.clone());
      return res;
    })
    .catch(() => null);
  if (cached) {
    event.waitUntil(update);
    return cached;
  }
  const res = await update;
  return res || Response.error();
}

async function coverFirst(event, req) {
  const cache = await caches.open(COVER_CACHE);
  const cached = await cache.match(req, { ignoreVary: true });
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      event.waitUntil(
        (async () => {
          try {
            await cache.put(req, res.clone());
            const keys = await cache.keys();
            for (let i = 0; i < keys.length - MAX_COVERS; i++) await cache.delete(keys[i]);
          } catch (_) {
            // 저장 공간이 모자라면 표지는 저장하지 않는다
          }
        })()
      );
    }
    return res;
  } catch (_) {
    return Response.error();
  }
}
