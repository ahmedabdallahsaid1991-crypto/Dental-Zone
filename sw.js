/* Dental Zone — service worker
   بيخلي التطبيق يفتح من غير نت: الصفحة + الأيقونات + المانيفست + مكتبات CDN + خطوط جوجل.
   نسخة الكاش بتتغير لوحدها مع باراميتر ?b= اللي بيتحط وقت التسجيل (بياخده من build التطبيق)،
   فأي build جديد بيعمل كاش جديد ويمسح القديم. مفيش داعي تعدّل الرقم هنا بإيدك. */
var VERSION = (function () {
  try { return new URL(self.location.href).searchParams.get('b') || '1'; } catch (e) { return '1'; }
})();
var CACHE = 'dz-' + VERSION;

var SHELL = [
  './',
  './index.html',
  './css/app.min.css',
  './js/zoom-lock.js',
  './js/dz-errors.js',
  './js/install.js',
  './js/sw-register.js',
  './js/firebase-setup.js',
  './js/dz-finance.js',
  './js/app.min.js',
  './js/gov-bind.js',
  './site.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png',
  './apple-touch-icon-180.png',
  './favicon-32.png',
  './favicon-16.png',
  /* xlsx (~900 كيلو) وexceljs (~1 ميجا) وChart.js (~200 كيلو) بيتحمّلوا عند أول استخدام ويتكاشوا وقتها — مش لازم يتنزّلوا مع أول فتح للتطبيق */
  'https://www.gstatic.com/firebasejs/10.13.0/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore-compat.js',
  'https://www.gstatic.com/firebasejs/10.13.0/firebase-auth-compat.js'
];

var CDN_HOSTS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com', 'tessdata.projectnaptha.com', 'www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', function (e) {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function (c) {
    /* ملف ملف لوحده: لو واحد فشل (شبكة/CDN) الباقي يتكاش برضه */
    return Promise.all(SHELL.map(function (u) {
      return c.add(new Request(u, { cache: 'reload' })).catch(function () {});
    }));
  }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('dz-') === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function putCopy(req, res) {
  try {
    var copy = res.clone();
    caches.open(CACHE).then(function (c) { c.put(req, copy); }).catch(function () {});
  } catch (e) {}
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  /* طلبات فيها dznet=1 بتعدي للشبكة على طول من غير كاش (فحص الإصدار مثلًا) */
  if (url.searchParams.has('dznet')) return;

  /* ١) فتح التطبيق: الشبكة الأول عشان التحديثات توصل، والكاش بديل لما مفيش نت */
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then(function (r) {
        if (r && r.status === 200) putCopy(new Request('./index.html', { mode: 'same-origin' }), r);
        return r;
      }).catch(function () {
        return caches.match('./index.html', { ignoreSearch: true }).then(function (r) { return r || caches.match('./'); });
      })
    );
    return;
  }

  /* ٢) نفس الموقع: الصفحة شبكة-أول، وأي ملف تاني كاش-أول مع تحديث في الخلفية */
  if (url.origin === self.location.origin) {
    if (/\/$/.test(url.pathname) || /\/index\.html$/.test(url.pathname)) {
      e.respondWith(fetch(req).then(function (r) {
        /* بنخزنه بمفتاح واحد ثابت مهما كانت ?cb= أو ?v=، عشان الكاش مايتضخمش */
        if (r && r.status === 200) putCopy(new Request('./index.html', { mode: 'same-origin' }), r);
        return r;
      }).catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (r) { return r || caches.match('./index.html'); });
      }));
      return;
    }
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(function (hit) {
      var net = fetch(req).then(function (r) { if (r && r.ok) putCopy(req, r); return r; }).catch(function () { return hit; });
      return hit || net;
    }));
    return;
  }

  /* ٣) مكتبات CDN والخطوط: كاش-أول (روابطها بإصدار ثابت) */
  if (CDN_HOSTS.indexOf(url.hostname) > -1) {
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (r) {
        if (r && (r.status === 200 || r.type === 'opaque')) putCopy(req, r);
        return r;
      });
    }));
    return;
  }

  /* ٤) أي حاجة تانية (Firestore / Auth) تعدي زي ما هي */
});

/* ===== إشعارات Web Push (والتطبيق مقفول) ===== */
self.addEventListener('push', function (e) {
  var data = {};
  try { data = e.data ? (e.data.json ? e.data.json() : {}) : {}; } catch (err) { data = {}; }
  if (!data || typeof data !== 'object') data = {};
  var title = data.title || 'Dental Zone';
  var opts = {
    body: data.body || '',
    icon: './icon-192.png',
    badge: './favicon-32.png',
    dir: 'rtl',
    lang: 'ar',
    vibrate: [180, 80, 180],
    data: { url: data.url || './', reply: data.reply || null }
  };
  if (data.tag) { opts.tag = String(data.tag); opts.renotify = true; }
  if (data.reply) {
    opts.actions = [
      { action: 'qr1', title: '✅ تمام' },
      { action: 'qr2', title: '🙏 شكراً' }
    ];
  }
  e.waitUntil((async function () {
    try { await self.registration.showNotification(title, opts); } catch (err) {}
    try {
      if (self.navigator && self.navigator.setAppBadge) {
        var n = Number(data.badge || 0);
        if (n > 0) await self.navigator.setAppBadge(n);
        else await self.navigator.setAppBadge();
      }
    } catch (err) {}
  })());
});

self.addEventListener('pushsubscriptionchange', function (e) {
  e.waitUntil((async function () {
    try {
      var sub = e.newSubscription || null;
      var old = e.oldSubscription || null;
      if (!sub && old && old.options && old.options.applicationServerKey) {
        sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: old.options.applicationServerKey });
      }
      if (!sub) return;
      var j = sub.toJSON ? sub.toJSON() : sub;
      var keys = j.keys || {};
      if (!j.endpoint || !keys.p256dh || !keys.auth) return;
      /* الاشتراك الجديد ينتظر في الكاش — التطبيق ياخده ويسجله أول ما يفتح */
      var c = await caches.open('dz-push');
      await c.put('pending-sub', new Response(JSON.stringify({ endpoint: j.endpoint, p256dh: keys.p256dh, auth: keys.auth }), { headers: { 'Content-Type': 'application/json' } }));
    } catch (err) {}
  })());
});

self.addEventListener('notificationclick', function (e) {
  try { e.notification.close(); } catch (err) {}
  var target = './';
  var reply = null;
  try { target = (e.notification.data && e.notification.data.url) || './'; } catch (err) {}
  try { reply = (e.notification.data && e.notification.data.reply) || null; } catch (err) {}
  var quickText = (e.action === 'qr1') ? 'تمام ✅' : ((e.action === 'qr2') ? 'شكراً 🙏' : '');
  if (!reply) quickText = '';
  e.waitUntil((async function () {
    try {
      var all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (var i = 0; i < all.length; i++) {
        var c = all[i];
        if (c.url && c.url.indexOf(self.location.origin) === 0) {
          try {
            if (quickText) c.postMessage({ dzQuickReply: { text: quickText, reply: reply } });
            else c.postMessage({ dzOpen: target });
          } catch (err) {}
          if (c.focus) { try { await c.focus(); } catch (err) {} }
          return;
        }
      }
      var openUrl = target;
      if (quickText) openUrl += (openUrl.indexOf('?') > -1 ? '&' : '?') + 'qr=' + encodeURIComponent(quickText);
      if (self.clients.openWindow) await self.clients.openWindow(openUrl);
    } catch (err) {}
  })());
});
