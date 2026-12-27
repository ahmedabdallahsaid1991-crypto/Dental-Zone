/* ============================================================
   Dental Zone — Cloudflare Worker لإرسال إشعارات Web Push
   ------------------------------------------------------------
   ليه محتاجين Worker؟ الإشعار والتطبيق مقفول لازم يتبعت من سيرفر
   (VAPID + تشفير Web Push). الـ Worker ده بياخد رسالة + اشتراكات
   الأجهزة من التطبيق، ويشفّرها ويبعتها لخدمة إشعارات المتصفح
   (جوجل / أبل / موزيلا / مايكروسوفت).

   الإعداد (شوف docs/push-worker-setup.md):
     Secret  VAPID_PRIVATE_KEY  = المفتاح الخاص (سطر JSON من tools/vapid.html)
     Var     VAPID_PUBLIC_KEY   = المفتاح العام (base64url)
     Var     VAPID_SUBJECT      = mailto:your@email.com
     Var     ALLOWED_ORIGIN     = https://ahmedabdallahsaid1991-crypto.github.io  (اختياري)
   ============================================================ */

const te = new TextEncoder();

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {})
  });
}

export function b64urlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function concatBytes() {
  const parts = Array.prototype.slice.call(arguments);
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
  return out;
}

async function hkdf(ikm, salt, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt, info: info }, key, len * 8
  );
  return new Uint8Array(bits);
}

/* خدمات الإشعارات المسموح الإرسال ليها بس (حماية من إرسال لأي عنوان) */
export function endpointAllowed(endpoint) {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'fcm.googleapis.com'
      || h === 'updates.push.services.mozilla.com'
      || h === 'web.push.apple.com'
      || h.endsWith('.push.apple.com')
      || h.endsWith('.notify.windows.com');
  } catch (e) { return false; }
}

function normalizeSub(s) {
  if (!s || typeof s !== 'object') return null;
  const endpoint = typeof s.endpoint === 'string' ? s.endpoint : '';
  const p256dh = typeof s.p256dh === 'string' ? s.p256dh : '';
  const auth = typeof s.auth === 'string' ? s.auth : '';
  if (!endpointAllowed(endpoint) || !p256dh || !auth) return null;
  return { endpoint: endpoint, p256dh: p256dh, auth: auth };
}

/* تشفير الرسالة حسب RFC 8291 (Content-Encoding: aes128gcm) */
export async function encryptPayload(sub, plaintext) {
  const uaPub = b64urlDecode(sub.p256dh);
  const authSecret = b64urlDecode(sub.auth);
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));
  const keyInfo = concatBytes(te.encode('WebPush: info'), new Uint8Array([0]), uaPub, asPub);
  const ikm = await hkdf(shared, authSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, concatBytes(te.encode('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16);
  const nonce = await hkdf(ikm, salt, concatBytes(te.encode('Content-Encoding: nonce'), new Uint8Array([0])), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const record = concatBytes(te.encode(plaintext), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, record));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concatBytes(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

function vapidJwk(env) {
  let raw = env && env.VAPID_PRIVATE_KEY;
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { return null; }
  }
  if (!raw || raw.kty !== 'EC' || raw.crv !== 'P-256' || !raw.d || !raw.x || !raw.y) return null;
  return raw;
}

function vapidPublic(env, jwk) {
  if (env && env.VAPID_PUBLIC_KEY) return String(env.VAPID_PUBLIC_KEY).trim();
  if (jwk) return b64urlEncode(concatBytes(new Uint8Array([4]), b64urlDecode(jwk.x), b64urlDecode(jwk.y)));
  return '';
}

/* توكن VAPID (JWT ES256) لخدمة إشعارات معينة (aud = أصل رابط الاشتراك) */
export async function vapidToken(aud, subject, privKey, pubKey) {
  const header = b64urlEncode(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64urlEncode(te.encode(JSON.stringify({
    aud: aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject
  })));
  const data = te.encode(header + '.' + payload);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, data);
  return 'vapid t=' + header + '.' + payload + '.' + b64urlEncode(new Uint8Array(sig)) + ', k=' + pubKey;
}

/* تجهيز طلب Web Push كامل (هيدرز + جسم مشفّر) لاشتراك واحد */
export async function buildPushRequest(sub, payloadText, env) {
  const jwk = vapidJwk(env);
  if (!jwk) throw new Error('vapid not configured');
  const pub = vapidPublic(env, jwk);
  const privKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const body = await encryptPayload(sub, payloadText);
  const aud = new URL(sub.endpoint).origin;
  const subject = (env && env.VAPID_SUBJECT) || 'mailto:example@example.com';
  const auth = await vapidToken(aud, subject, privKey, pub);
  return {
    endpoint: sub.endpoint,
    init: {
      method: 'POST',
      headers: {
        'Authorization': auth,
        'TTL': '86400',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        'Urgency': 'normal'
      },
      body: body
    }
  };
}

function corsHeaders(env, origin) {
  let allow = '*';
  if (env && env.ALLOWED_ORIGIN) {
    const list = String(env.ALLOWED_ORIGIN).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (!origin || list.indexOf(origin) < 0) return null;
    allow = origin;
  }
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS, GET',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
}

export default {
  async fetch(request, env) {
    env = env || {};
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(env, origin);
    let url;
    try { url = new URL(request.url); } catch (e) { return json({ error: 'bad url' }, 400, {}); }

    if (request.method === 'OPTIONS') {
      if (!cors) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === 'GET' && url.pathname === '/vapid') {
      if (!cors) return json({ error: 'origin not allowed' }, 403, {});
      const jwk = vapidJwk(env);
      const pub = vapidPublic(env, jwk);
      if (!pub) return json({ error: 'vapid not configured' }, 500, cors);
      return json({ key: pub }, 200, cors);
    }

    if (request.method === 'GET') {
      return new Response('Dental Zone push worker OK', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors || {});
    if (!cors) return json({ error: 'origin not allowed' }, 403, {});

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, cors); }

    const title = String((body && body.title) || '').slice(0, 120);
    const text = String((body && body.body) || '').slice(0, 500);
    const tag = String((body && body.tag) || '').slice(0, 80);
    const link = String((body && body.url) || './').slice(0, 300);
    const rawSubs = Array.isArray(body && body.subs) ? body.subs.slice(0, 100) : [];
    if (!rawSubs.length) return json({ error: 'no subscriptions' }, 400, cors);
    if (!vapidJwk(env)) return json({ error: 'vapid not configured' }, 500, cors);

    const payloadText = JSON.stringify({ title: title || 'Dental Zone', body: text, tag: tag, url: link });
    const results = [];
    await Promise.all(rawSubs.map(async function (raw) {
      const sub = normalizeSub(raw);
      if (!sub) { results.push({ ok: false, status: 0, error: 'bad subscription' }); return; }
      try {
        const req = await buildPushRequest(sub, payloadText, env);
        const res = await fetch(req.endpoint, req.init);
        const ok = res.status >= 200 && res.status < 300;
        const gone = res.status === 404 || res.status === 410;
        results.push({ ok: ok, status: res.status, gone: gone });
      } catch (e) {
        results.push({ ok: false, status: 0, error: String((e && e.message) || e) });
      }
    }));

    return json({ ok: true, sent: results.filter(function (r) { return r.ok; }).length, results: results }, 200, cors);
  }
};
