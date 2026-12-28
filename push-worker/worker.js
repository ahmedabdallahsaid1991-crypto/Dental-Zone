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
     Binding KV: DZ_KV            = KV Namespace (لتذكير مواعيد بكرة والتطبيق مقفول)
     Cron Trigger: كل ٥ دقايق      = يفحص خطط التذكير المستحقة
     Secret  GEMINI_API_KEY     = مفتاح Google AI Studio (لقراءة الإيصال بالصور)
     Var     GEMINI_MODEL       = gemini-3.8-flash (اختياري — اسم الموديل)

   إصدار الكود: WORKER_VERSION تحت — يظهر في GET /version.

   المسارات:
     GET  /         → رسالة OK
     GET  /version  → إصدار الكود والمسارات المدعومة (للتأكد إن النسخة الجديدة اننشرت)
     GET  /vapid    → المفتاح العام
     POST /send     → إرسال إشعار فوري (شات / رسالة خاصة / تعليمات / مخزن)
     POST /plan     → حفظ خطة تذكير مستقبلي: { key, when, subs, title, body, tag, url }
     POST /plan مع { key, cancel:true } → إلغاء الخطة
     POST /ocr      → قراءة صورة إيصال بالذكاء الاصطناعي: { image: dataURL }
   ============================================================ */

/* رقم إصدار كود الـ Worker — زيده مع أي تعديل جديد على الكود */
const WORKER_VERSION = '20261228-3';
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

/* بيانات الرد السريع: للشات الفريق أو رسالة خاصة لشخص معين */
function normalizeReply(r) {
  if (!r || typeof r !== 'object') return null;
  const col = r.col === 'dm' ? 'dm' : (r.col === 'chat' ? 'chat' : '');
  if (!col) return null;
  return { col: col, to: String(r.to || '').slice(0, 80), toName: String(r.toName || '').slice(0, 80) };
}

/* خطة تذكير مستقبلي (تذكير مواعيد بكرة والتطبيق مقفول) */
function normalizePlan(body) {
  if (!body || typeof body !== 'object') return null;
  const when = Number(body.when);
  if (!isFinite(when) || when < 1e12) return null;
  const rawSubs = Array.isArray(body.subs) ? body.subs.slice(0, 100) : [];
  const subs = [];
  rawSubs.forEach(function (r) { const s = normalizeSub(r); if (s) subs.push(s); });
  if (!subs.length) return null;
  return {
    when: Math.round(when),
    title: String(body.title || 'Dental Zone').slice(0, 120),
    body: String(body.body || '').slice(0, 500),
    tag: String(body.tag || '').slice(0, 80),
    url: String(body.url || './').slice(0, 300),
    subs: subs
  };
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

/* إرسال نفس نص الإشعار لمجموعة اشتراكات (مستخدم في /send وفي cron) */
async function deliver(env, subs, payloadText) {
  const results = [];
  await Promise.all(subs.map(async function (sub) {
    try {
      const req = await buildPushRequest(sub, payloadText, env);
      const res = await fetch(req.endpoint, req.init);
      results.push({ ok: res.status >= 200 && res.status < 300, status: res.status, gone: res.status === 404 || res.status === 410 });
    } catch (e) {
      results.push({ ok: false, status: 0, error: String((e && e.message) || e) });
    }
  }));
  return results;
}

/* فحص خطط التذكير المستحقة (بتتنادى من Cron Trigger كل ٥ دقايق) */
export async function runPlans(env) {
  const out = { checked: 0, sent: 0, removed: 0 };
  if (!env || !env.DZ_KV || !vapidJwk(env)) return out;
  const now = Date.now();
  let cursor;
  const keys = [];
  for (let page = 0; page < 10; page++) {
    const res = await env.DZ_KV.list({ prefix: 'plan:', cursor: cursor, limit: 200 });
    (res.keys || []).forEach(function (k) { keys.push(k.name); });
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  for (const name of keys) {
    let plan;
    try { plan = JSON.parse(await env.DZ_KV.get(name)); } catch (e) { plan = null; }
    if (!plan || !Array.isArray(plan.subs) || !plan.subs.length) {
      try { await env.DZ_KV.delete(name); } catch (e) {}
      out.removed++;
      continue;
    }
    out.checked++;
    if (Number(plan.when) > now) continue;
    const payloadText = JSON.stringify({
      title: plan.title || 'Dental Zone',
      body: plan.body || '',
      tag: plan.tag || '',
      url: plan.url || './'
    });
    const results = await deliver(env, plan.subs, payloadText);
    const okCount = results.filter(function (r) { return r.ok; }).length;
    out.sent += okCount;
    const retryable = results.some(function (r) { return r.status === 0 || r.status === 500 || r.status === 502 || r.status === 503 || r.status === 429; });
    if (!okCount && retryable && (Number(plan.attempts) || 0) < 4) {
      plan.attempts = (Number(plan.attempts) || 0) + 1;
      plan.when = Date.now() + 10 * 60 * 1000;
      try { await env.DZ_KV.put(name, JSON.stringify(plan), { expirationTtl: 86400 }); } catch (e) {}
      continue;
    }
    try { await env.DZ_KV.delete(name); } catch (e) {}
    out.removed++;
  }
  return out;
}

/* ---------- قراءة الإيصال بالصور بالذكاء الاصطناعي (Gemini) ----------
   الصورة بتبعت لـ Google وقت القراءة بس، ومش بتتخزن في الـ Worker ولا في KV. */
const OCR_MIME_ALLOWED = ['image/jpeg', 'image/png', 'image/webp'];

/* استخراج الصورة من الطلب: dataURL أو base64 خام، بحد أقصى ~6.7 ميجا */
export function normalizeOcrImage(body) {
  if (!body || typeof body !== 'object') return null;
  let image = typeof body.image === 'string' ? body.image : '';
  if (!image) return null;
  let mime = typeof body.mime === 'string' ? body.mime.toLowerCase() : '';
  const m = image.match(/^data:([^;,]+);base64,/i);
  if (m) { if (!mime) mime = m[1].toLowerCase(); image = image.slice(m[0].length); }
  if (!mime) mime = 'image/jpeg';
  if (OCR_MIME_ALLOWED.indexOf(mime) < 0) return null;
  image = image.replace(/\s+/g, '');
  if (!image || image.length > 9000000) return null;
  if (!/^[A-Za-z0-9+/]+=*$/.test(image)) return null;
  return { mime: mime, data: image };
}

const OCR_SCHEMA = {
  type: 'object',
  properties: {
    receipt: { type: 'string' },
    date: { type: 'string' },
    medNum: { type: 'string' },
    patientName: { type: 'string' },
    phone: { type: 'string' },
    amount: { type: ['number', 'null'] },
    type: { type: 'string' },
    doctorText: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, qty: { type: ['number', 'null'] }, total: { type: ['number', 'null'] } },
        required: ['name', 'qty', 'total']
      }
    },
    totalPaid: { type: ['number', 'null'] },
    previousPaid: { type: ['number', 'null'] },
    remaining: { type: ['number', 'null'] },
    continuation: { type: 'boolean' },
    text: { type: 'string' }
  },
  required: ['receipt', 'date', 'medNum', 'patientName', 'phone', 'amount', 'type', 'doctorText', 'items', 'continuation', 'text']
};

const OCR_PROMPT = [
  'أنت تقرأ صورة إيصال استلام نقدي من عيادة أسنان (طباعة حرارية، عربي وأرقام). اقرأ النص بدقة ولا تخترع أي معلومة غير موجودة في الصورة.',
  'قواعد الحقول:',
  '- receipt: رقم الإيصال بعد كلمة «رقم» في العنوان، أرقام لاتينية فقط.',
  '- date: تاريخ الإيصال بصيغة YYYY-MM-DD.',
  '- medNum: الرقم الطبي للمريض (الرقم اللي قبل اسم المريض بعد «وصلنا من:» مثل «22205 - محمد أحمد»).',
  '- patientName: اسم المريض زي ما هو مكتوب بعد الرقم الطبي بدون الرقم.',
  '- phone: تليفون المريض فقط (01xxxxxxxxx) لو مكتوب في سطر بيانات المريض. متاخدش تليفونات العيادة أو الإدارة اللي في أول الإيصال.',
  '- amount: المبلغ المدفوع في «مبلغ وقدره» (أو المبلغ اللي جنبه EGP).',
  '- type: «كشف» لو «الترتيب: ... كشف»، «اجراءات» لو «... عمل اجراء»، «تركيبات» لو البنود فيها تلبيس/زيركون/كوبري/تركيب/معمل.',
  '- doctorText: اسم الطبيب بعد «الطبيب:».',
  '- items: بنود جدول الخدمات (بين رأس الجدول اللي فيه «الخدمة/العدد/الاجمالي» وفوق إجماليات المريض): لكل بند name (اسم الخدمة كامل — لو الاسم مقطوع على أكتر من سطر اجمع السطور)، qty = العدد، total = الإجمالي. لو الإيصال مكتوب فيه «يستكمل» أو «استكمال» حط continuation = true واسم البند في items.',
  '- totalPaid: «المدفوع»، previousPaid: «سابق/لحالات…»، remaining: «المتبقي/النهائي».',
  '- text: كل النص اللي في الإيصال سطر بسطر زي ما هو.',
  '- أي حقل مش موجود: string فاضي أو null للأرقام، و items مصفوفة فاضية.'
].join('\n');

function sanitizeOcrFields(f) {
  f = (f && typeof f === 'object') ? f : {};
  const s = function (v, n) { return (v === null || v === undefined) ? '' : String(v).slice(0, n || 120); };
  const n = function (v) { return (typeof v === 'number' && isFinite(v) && v >= 0) ? v : null; };
  const items = (Array.isArray(f.items) ? f.items : []).slice(0, 40).map(function (it) {
    it = (it && typeof it === 'object') ? it : {};
    return { name: s(it.name, 120), qty: n(it.qty), total: n(it.total) };
  }).filter(function (it) { return it.name || it.total !== null; });
  return {
    receipt: s(f.receipt, 20), date: s(f.date, 20), medNum: s(f.medNum, 20), patientName: s(f.patientName, 140),
    phone: s(f.phone, 30), amount: n(f.amount), type: s(f.type, 20), doctorText: s(f.doctorText, 140),
    items: items, totalPaid: n(f.totalPaid), previousPaid: n(f.previousPaid), remaining: n(f.remaining),
    continuation: !!f.continuation, text: s(f.text, 6000)
  };
}

/* نداء Gemini: صورة + طلب JSON بمخطط ثابت */
export async function geminiOcr(env, img) {
  const key = env && env.GEMINI_API_KEY;
  if (!key) return { error: 'ocr not configured' };
  const model = String((env && env.GEMINI_MODEL) || 'gemini-3.8-flash').replace(/[^a-zA-Z0-9._-]/g, '') || 'gemini-3.8-flash';
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
  const payload = {
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: img.mime, data: img.data } }, { text: OCR_PROMPT }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseJsonSchema: OCR_SCHEMA }
  };
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': String(key) },
    body: JSON.stringify(payload)
  });
  if (!res.ok) return { error: 'gemini http ' + res.status };
  let data;
  try { data = await res.json(); } catch (e) { return { error: 'gemini bad response' }; }
  const cand = data && data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  let text = parts.map(function (p) { return (p && typeof p.text === 'string') ? p.text : ''; }).join('');
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  let fields;
  try { fields = JSON.parse(text); } catch (e) { return { error: 'gemini bad json' }; }
  return { fields: sanitizeOcrFields(fields) };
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

    if (request.method === 'GET' && url.pathname === '/version') {
      if (!cors) return json({ error: 'origin not allowed' }, 403, {});
      return json({ ok: true, version: WORKER_VERSION, routes: ['/vapid', '/send', '/plan', '/ocr', '/version'] }, 200, cors);
    }

    if (request.method === 'GET' && url.pathname === '/vapid') {
      if (!cors) return json({ error: 'origin not allowed' }, 403, {});
      const jwk = vapidJwk(env);
      const pub = vapidPublic(env, jwk);
      if (!pub) return json({ error: 'vapid not configured' }, 500, cors);
      return json({ key: pub }, 200, cors);
    }

    if (request.method === 'GET') {
      return new Response('Dental Zone push worker OK v' + WORKER_VERSION, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors || {});
    if (!cors) return json({ error: 'origin not allowed' }, 403, {});

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, cors); }

    /* حفظ / إلغاء خطة تذكير مستقبلي (تذكير مواعيد بكرة والتطبيق مقفول) */
    if (url.pathname === '/plan') {
      if (!env.DZ_KV) return json({ error: 'kv not configured' }, 500, cors);
      const key = String((body && body.key) || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
      if (!key) return json({ error: 'bad key' }, 400, cors);
      if (body && body.cancel) {
        try { await env.DZ_KV.delete('plan:' + key); } catch (e) {}
        return json({ ok: true, cancelled: true }, 200, cors);
      }
      const plan = normalizePlan(body);
      if (!plan) return json({ error: 'bad plan' }, 400, cors);
      if (!vapidJwk(env)) return json({ error: 'vapid not configured' }, 500, cors);
      const ttl = Math.max(3600, Math.min(7 * 86400, Math.ceil((plan.when - Date.now()) / 1000) + 86400));
      try {
        await env.DZ_KV.put('plan:' + key, JSON.stringify(plan), { expirationTtl: ttl });
      } catch (e) {
        return json({ error: 'kv write failed' }, 500, cors);
      }
      return json({ ok: true, at: plan.when }, 200, cors);
    }

    /* قراءة صورة إيصال بالذكاء الاصطناعي (Gemini) */
    if (url.pathname === '/ocr') {
      if (!env.GEMINI_API_KEY) return json({ error: 'ocr not configured' }, 503, cors);
      const img = normalizeOcrImage(body);
      if (!img) return json({ error: 'bad image' }, 400, cors);
      let r;
      try { r = await geminiOcr(env, img); } catch (e) { return json({ error: 'ocr request failed' }, 502, cors); }
      if (r.error) return json({ error: r.error }, 502, cors);
      return json({ ok: true, fields: r.fields }, 200, cors);
    }

    const title = String((body && body.title) || '').slice(0, 120);
    const text = String((body && body.body) || '').slice(0, 500);
    const tag = String((body && body.tag) || '').slice(0, 80);
    const link = String((body && body.url) || './').slice(0, 300);
    const reply = normalizeReply(body && body.reply);
    const rawSubs = Array.isArray(body && body.subs) ? body.subs.slice(0, 100) : [];
    if (!rawSubs.length) return json({ error: 'no subscriptions' }, 400, cors);
    if (!vapidJwk(env)) return json({ error: 'vapid not configured' }, 500, cors);

    const payloadObj = { title: title || 'Dental Zone', body: text, tag: tag, url: link };
    if (reply) payloadObj.reply = reply;
    const payloadText = JSON.stringify(payloadObj);
    const subs = [];
    rawSubs.forEach(function (raw) { const s = normalizeSub(raw); subs.push(s); });
    const results = [];
    await Promise.all(subs.map(async function (sub) {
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
  },

  /* Cron Trigger: كل ٥ دقايق — يبعت خطط التذكير المستحقة */
  async scheduled(event, env, ctx) {
    try { await runPlans(env); } catch (e) { /* ignore */ }
  }
};
