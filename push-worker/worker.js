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
     Secret  LOG_KEY            = مفتاح قراءة سجل الأخطاء (/errors?key=...) — من غيره القراءة مرفوضة

   إصدار الكود: WORKER_VERSION تحت — يظهر في GET /version.

   المسارات:
     GET  /         → رسالة OK
     GET  /version  → إصدار الكود والمسارات المدعومة (للتأكد إن النسخة الجديدة اننشرت)
     GET  /vapid    → المفتاح العام
     POST /send     → إرسال إشعار فوري (شات / رسالة خاصة / تعليمات / مخزن)
     POST /plan     → حفظ خطة تذكير مستقبلي: { key, when, subs, title, body, tag, url }
     POST /plan مع { key, cancel:true } → إلغاء الخطة
     POST /ocr      → قراءة صورة إيصال بالذكاء الاصطناعي: { image: dataURL }
     POST /upload   → رفع ملف للشات: { name, type, data(base64) } → { ok, url }
     GET  /file/<id> → تنزيل الملف المرفوع (الكود العشوائي هو الإذن)
     POST /log      → تسجيل أخطاء التطبيق: { events: [{ k, m, s, l, c, st, p, b, t }] }
     GET  /errors   → قراءة آخر الأخطاء المسجّلة (محتاج ?key=LOG_KEY) — HTML أو ?format=json
   ملاحظة: أي اشتراك يرجّع 404/410 أثناء الإرسال (فوري أو cron) بيتسجّل في KV تحت dead: لمدة 30 يوم ويتشال من خطط التذكير.
   ============================================================ */

/* رقم إصدار كود الـ Worker — زيده مع أي تعديل جديد على الكود */
const WORKER_VERSION = '20270101-13';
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

/* ---------- سجل الاشتراكات الميتة (410/404) ----------
   أي اشتراك خدمة الإشعارات ترفضه بـ 404 أو 410 يتسجّل في KV لمدة 30 يوم،
   فمش بنبعتله تاني ولا بندخّله في خطط التذكير. */
async function endpointDeadKey(endpoint) {
  const buf = await crypto.subtle.digest('SHA-256', te.encode(String(endpoint || '')));
  return 'dead:' + b64urlEncode(new Uint8Array(buf)).slice(0, 22);
}
export async function markDead(env, endpoint) {
  try {
    if (!env || !env.DZ_KV || !endpoint) return false;
    await env.DZ_KV.put(await endpointDeadKey(endpoint), '1', { expirationTtl: 30 * 86400 });
    return true;
  } catch (e) { return false; }
}
export async function isDead(env, endpoint) {
  try {
    if (!env || !env.DZ_KV || !endpoint) return false;
    return !!(await env.DZ_KV.get(await endpointDeadKey(endpoint)));
  } catch (e) { return false; }
}

/* إرسال نفس نص الإشعار لمجموعة اشتراكات (مستخدم في /send وفي cron) */
async function deliver(env, subs, payloadText) {
  const results = [];
  await Promise.all(subs.map(async function (sub) {
    try {
      const req = await buildPushRequest(sub, payloadText, env);
      const res = await fetch(req.endpoint, req.init);
      const ok = res.status >= 200 && res.status < 300;
      const gone = res.status === 404 || res.status === 410;
      if (gone) await markDead(env, req.endpoint);
      results.push({ ok: ok, status: res.status, gone: gone, endpoint: req.endpoint });
    } catch (e) {
      results.push({ ok: false, status: 0, error: String((e && e.message) || e), endpoint: sub.endpoint || '' });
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
    /* نشيل الاشتراكات الميتة المعروفة قبل الإرسال */
    const aliveSubs = [];
    for (const s of plan.subs) { if (!(await isDead(env, s.endpoint))) aliveSubs.push(s); }
    if (!aliveSubs.length || Number(plan.when) > now) {
      if (!aliveSubs.length) { try { await env.DZ_KV.delete(name); } catch (e) {} out.removed++; }
      continue;
    }
    const payloadText = JSON.stringify({
      title: plan.title || 'Dental Zone',
      body: plan.body || '',
      tag: plan.tag || '',
      url: plan.url || './'
    });
    const results = await deliver(env, aliveSubs, payloadText);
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
    medNum: { type: 'string' },
    name: { type: 'string' },
    phone: { type: 'string' },
    service: { type: 'string' },
    date: { type: 'string' },
    paid: { type: 'string' },
    total: { type: 'string' },
    text: { type: 'string' }
  },
  required: ['receipt', 'medNum', 'name', 'phone', 'service', 'date', 'paid', 'total', 'text']
};

const OCR_PROMPT = [
  'اقرأ الأرقام واسم المريض واسم الخدمة والتاريخ والمبالغ فقط من صورة إيصال استلام نقدي من عيادة أسنان (طباعة حرارية، عربي وأرقام). لغة الصورة عربية. لا تخترع أي رقم أو اسم مش موجود في الصورة، ومتترجمش أي كلمة عربية.',
  'قواعد الحقول:',
  '- receipt: رقم الإيصال اللي بعد كلمة «رقم» في عنوان الإيصال (مثال: «رقم 12345» ← «12345»). أرقام لاتينية فقط بدون أي حروف.',
  '- medNum: الرقم الطبي للمريض: أول رقم في سطر المريض بعد «وصلنا من:» (مثال: «22205 - محمد أحمد» ← «22205»). لو فيه سطر «الرقم الطبي» خد الرقم اللي جنبه.',
  '- name: اسم المريض زي ما هو مكتوب بالعربي في سطر المريض بعد الرقم (مثال: «22205 - محمد أحمد» ← «محمد أحمد»). من غير الرقم ومن غير أي كلمة زيادة. لو الاسم مش مقروء بوضوح سيبه فاضي.',
  '- phone: تليفون المريض فقط (11 رقم يبدأ بـ 01) لو مكتوب في سطر بيانات المريض. متاخدش تليفونات العيادة أو الإدارة اللي في أول الإيصال.',
  '- service: اسم الخدمة أو الإجراء من جدول حركة الإيصال تحت عمود «الخدمة» (مثال: «كشف»، «حشو عصب»). اكتب الاسم بس بالعربي من غير رقم الحركة ومن غير كلمة «إضافة» ومن غير أي سعر. لو الجدول فيه أكتر من سطر خدمة، اكتبهم بفاصلة «، ». لو مش مقروء بوضوح سيبه فاضي.',
  '- date: تاريخ الإيصال اللي جنب كلمة «التاريخ:» (مثال: «٢٠٢٦/١٢/٣١» ← «2026-12-31»). حوّل الأرقام العربية للاتينية واكتبها بصيغة YYYY-MM-DD. لو مش مقروء بوضوح سيبه فاضي.',
  '- paid: المبلغ المدفوع من سطر «إجمالي المدفوع:» أو «المدفوع:» (مثال: «٧٥٠,٠٠» ← «750.00»). أرقام لاتينية فقط بنقطة عشرية، من غير أي كلمة أو عملة. لو مش موجود سيبه فاضي.',
  '- total: إجمالي الإيصال من عمود «الإجمالي» في جدول الحركة أو من سطر «مبلغ وقدره:» (مثال: «٧٥٠,٠٠» ← «750.00»). أرقام لاتينية فقط بنقطة عشرية، من غير أي كلمة أو عملة. لو مش موجود سيبه فاضي.',
  '- text: الأرقام اللي لقيتها بس، كل رقم في سطر مع كلمة قصيرة تشرح مكانه (مثال: «رقم الإيصال: 12345»). من غير أسماء مرضى ومن غير أي نص عربي طويل.',
  '- أي حقل مش موجود: string فاضي. لو الرقم مش مقروء بوضوح سيبه فاضي — متخمّنش.'
].join('\n');

function toLatinDigits(v) {
  const ar = '٠١٢٣٤٥٦٧٨٩', fa = '۰۱۲۳۴۵۶۷۸۹';
  return String(v === null || v === undefined ? '' : v).replace(/[٠-٩۰-۹]/g, function (d) {
    let i = ar.indexOf(d); if (i < 0) i = fa.indexOf(d);
    return String(i);
  });
}

export function sanitizeOcrFields(f) {
  f = (f && typeof f === 'object') ? f : {};
  const s = function (v, n) { return (v === null || v === undefined) ? '' : String(v).slice(0, n || 120); };
  const digits = function (v, n) { return toLatinDigits(s(v, 60)).replace(/[^\d]/g, '').slice(0, n); };
  const dateClean = function (v) {
    const t = toLatinDigits(s(v, 30)).replace(/[^\d]+/g, '-').replace(/^-+|-+$/g, '');
    const m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/) || t.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
    if (!m) return '';
    let y, mo, dd;
    if (m[1].length === 4) { y = +m[1]; mo = +m[2]; dd = +m[3]; }
    else { dd = +m[1]; mo = +m[2]; y = +m[3]; }
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || dd < 1 || dd > 31) return '';
    return y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + dd).slice(-2);
  };
  const moneyClean = function (v) {
    const raw = toLatinDigits(s(v, 40));
    if (/^\s*[-−]/.test(raw)) return '';
    let t = raw.replace(/[^\d.,]/g, '');
    t = t.replace(/,(?=\d{1,2}$)/, '.').replace(/,/g, '');
    const first = t.indexOf('.');
    if (first >= 0) t = t.slice(0, first + 1) + t.slice(first + 1).replace(/\./g, '');
    if (!t || t === '.') return '';
    const n = Number(t);
    if (!isFinite(n) || n < 0 || n > 10000000) return '';
    return String(Math.round(n * 100) / 100);
  };
  const nameClean = function (v) {
    return s(v, 80).replace(/[\d]/g, '').replace(/[-–—ـ_.]/g, ' ').replace(/[^\u0600-\u06FF\s]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  };
  const serviceClean = function (v) {
    return s(v, 80).replace(/[\d]/g, '').replace(/[-–—ـ_.،,]/g, ' ').replace(/[^\u0600-\u06FF\s]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  };
  return {
    receipt: digits(f.receipt, 10), medNum: digits(f.medNum, 10), name: nameClean(f.name), phone: digits(f.phone, 15), service: serviceClean(f.service),
    date: dateClean(f.date), paid: moneyClean(f.paid), total: moneyClean(f.total),
    text: s(f.text, 600)
  };
}

/* قراءة رد Gemini: JSON بمخطط ثابت → حقول الإيصال */
function parseOcrReply(data) {
  const cand = data && data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  let text = parts.map(function (p) { return (p && typeof p.text === 'string') ? p.text : ''; }).join('');
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  let fields;
  try { fields = JSON.parse(text); } catch (e) { return { error: 'gemini bad json' }; }
  return { fields: sanitizeOcrFields(fields) };
}

/* نداء Gemini: صورة + طلب JSON بمخطط ثابت.
   الموديل المجاني بيضرب 503/429/timeout كتير من عند Google، فبنعيد المحاولة
   بانتظار قصير وبنبدّل لموديلات بديلة. أقصى ٤ محاولات (~٩٠ ث بالكتير). */
const OCR_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'];
const OCR_TRY_TIMEOUT_MS = 35000;      // مهلة المحاولة الواحدة (قراءة صورة كبيرة بتحتاج وقت أطول)
const OCR_MAX_ATTEMPTS = 4;
const OCR_TOTAL_BUDGET_MS = 80000;     // أقصى وقت كلي للـ Worker — بعده يرجع خطأ والتطبيق يقفل "جاري…"
const OCR_RETRY_WAIT_MS = [700, 1500, 2500];

export async function geminiOcr(env, img) {
  const key = env && env.GEMINI_API_KEY;
  if (!key) return { error: 'ocr not configured' };
  const clean = function (m) { return String(m || '').replace(/[^a-zA-Z0-9._-]/g, ''); };
  const models = [];
  [clean(env && env.GEMINI_MODEL)].concat(OCR_MODELS).forEach(function (m) {
    if (m && models.indexOf(m) < 0) models.push(m);
  });
  const genCfg = { temperature: 0, responseMimeType: 'application/json', responseJsonSchema: OCR_SCHEMA };
  // إطفاء «التفكير» في الموديلات اللي بتدعمه: الرد بيبقى أسرع بكتير في قراءة الأرقام
  const payload = {
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: img.mime, data: img.data } }, { text: OCR_PROMPT }] }],
    generationConfig: Object.assign({ thinkingConfig: { thinkingBudget: 0 } }, genCfg)
  };
  const call = function (endpoint, ms) {
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': String(key) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(1000, ms || OCR_TRY_TIMEOUT_MS))
    });
  };
  const startedAt = Date.now();
  const budgetLeft = function () { return OCR_TOTAL_BUDGET_MS - (Date.now() - startedAt); };
  let lastErr = 'gemini failed';
  let attempts = 0;
  for (const model of models) {
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
    if (attempts >= OCR_MAX_ATTEMPTS) break;
    for (let tryNo = 0; tryNo < 2 && attempts < OCR_MAX_ATTEMPTS; tryNo++) {
      if (budgetLeft() < 5000) break;
      attempts++;
      const tryMs = Math.min(OCR_TRY_TIMEOUT_MS, budgetLeft());
      let res = null;
      try { res = await call(endpoint, tryMs); } catch (e) { res = null; }
      if (res && res.status === 400 && payload.generationConfig.thinkingConfig) {
        // الموديل مش بيدعم thinkingConfig — نعيد بدونها
        payload.generationConfig = genCfg;
        try { res = await call(endpoint, Math.min(OCR_TRY_TIMEOUT_MS, budgetLeft())); } catch (e) { res = null; }
      }
      if (res && res.ok) {
        let data;
        try { data = await res.json(); } catch (e) { return { error: 'gemini bad response' }; }
        return parseOcrReply(data);
      }
      lastErr = res ? ('gemini http ' + res.status) : 'gemini timeout';
      // timeout/404/401/403/400: مش هيظبط بإعادة المحاولة على نفس الموديل → نبدّل للموديل اللي بعده
      if (!res || res.status < 500 && res.status !== 429) break;
      if (attempts < OCR_MAX_ATTEMPTS) {
        const wait = OCR_RETRY_WAIT_MS[Math.min(attempts - 1, OCR_RETRY_WAIT_MS.length - 1)];
        if (budgetLeft() <= wait + 5000) break;
        await new Promise(function (r) { setTimeout(r, wait); });
      }
    }
  }
  return { error: lastErr };
}

/* ---------- ملفات الشات (مستندات وصور وأي حاجة) عبر KV ----------
   حد الملف ~6 ميجا، والرابط فيه كود عشوائي طويل (مش متخمّن) وصلاحيته 60 يوم. */
const FILE_MIME_ALLOWED = [
  'application/pdf', 'text/plain', 'text/csv',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/zip', 'application/x-rar-compressed', 'application/vnd.rar', 'application/octet-stream',
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg', 'video/mp4', 'video/webm'
];

function normalizeUpload(body) {
  if (!body || typeof body !== 'object') return null;
  let name = String(body.name || 'file').replace(/[\\\r\n\t]/g, ' ').trim().slice(0, 120) || 'file';
  let type = String(body.type || 'application/octet-stream').toLowerCase().trim();
  if (FILE_MIME_ALLOWED.indexOf(type) < 0) type = 'application/octet-stream';
  let data = typeof body.data === 'string' ? body.data : '';
  const m = data.match(/^data:([^;,]+);base64,/i);
  if (m) data = data.slice(m[0].length);
  data = data.replace(/\s+/g, '');
  if (!data || data.length > 8000000) return null;
  if (!/^[A-Za-z0-9+/]+=*$/.test(data)) return null;
  const size = Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : (data.endsWith('=') ? 1 : 0));
  return { name: name, type: type, data: data, size: Math.max(0, size) };
}

function randomFileId() {
  const b = crypto.getRandomValues(new Uint8Array(12));
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

function rawBase64ToBytes(s) {
  s = String(s || '').replace(/\s+/g, '');
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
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

/* ---------- سجل أخطاء التطبيق (مراقبة الأخطاء) ----------
   التطبيق بيبعت batches صغيرة لـ POST /log → تتخزن في KV لمدة 14 يوم.
   القراءة من GET /errors?key=LOG_KEY (HTML) أو ?key=...&format=json. */
const ERR_KINDS = ['error', 'promise', 'manual'];
function cleanErrText(v, n) {
  return String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}
function normalizeErrEvents(body) {
  const arr = Array.isArray(body && body.events) ? body.events.slice(0, 5) : [];
  const now = Date.now();
  const out = [];
  arr.forEach(function (e) {
    if (!e || typeof e !== 'object') return;
    const m = cleanErrText(e.m, 300);
    if (!m) return;
    let t = Number(e.t) || now;
    if (!isFinite(t) || t <= 0 || t > now + 86400000 || t < now - 31 * 86400000) t = now;
    out.push({
      k: ERR_KINDS.indexOf(e.k) >= 0 ? e.k : 'error',
      m: m,
      s: cleanErrText(e.s, 160),
      l: parseInt(e.l, 10) || 0,
      c: parseInt(e.c, 10) || 0,
      st: cleanErrText(e.st, 700),
      p: cleanErrText(e.p, 120),
      b: cleanErrText(e.b, 30),
      t: t
    });
  });
  return out;
}
function escHtml(v) {
  return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (ch) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
  });
}
function errorsHtmlPage(items, key) {
  const rows = items.map(function (e) {
    const d = new Date(Number(e.t) || 0);
    const when = isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19);
    const src = [e.s, e.l ? ':' + e.l + (e.c ? ':' + e.c : '') : ''].filter(Boolean).join('');
    return '<tr><td>' + escHtml(when) + '</td><td>' + escHtml(e.k || '') + '</td><td>' + escHtml(e.m || '') +
      '</td><td>' + escHtml(src) + '</td><td>' + escHtml(e.b || '') + '</td><td>' + escHtml(e.p || '') + '</td>' +
      '<td><details><summary>stack</summary><pre>' + escHtml(e.st || '') + '</pre></details></td></tr>';
  }).join('');
  return '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>أخطاء Dental Zone</title><style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:16px;font-size:13px}' +
    'table{border-collapse:collapse;width:100%}td,th{border:1px solid #333;padding:6px;vertical-align:top;text-align:right}' +
    'th{background:#222}pre{white-space:pre-wrap;word-break:break-word;margin:4px 0;max-width:420px;font-size:11px;color:#bbb}</style></head><body>' +
    '<h2>آخر أخطاء التطبيق (' + items.length + ')</h2>' +
    '<p><a style="color:#e6c46b" href="?key=' + encodeURIComponent(key || '') + '&format=json">JSON</a> — آخر 100 خطأ من 14 يوم.</p>' +
    (items.length ? '<table><tr><th>الوقت (UTC)</th><th>النوع</th><th>الخطأ</th><th>المصدر</th><th>البناء</th><th>الصفحة</th><th>التفاصيل</th></tr>' + rows + '</table>' : '<p>مفيش أخطاء مسجّلة.</p>') +
    '</body></html>';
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
      return json({ ok: true, version: WORKER_VERSION, routes: ['/vapid', '/send', '/plan', '/ocr', '/upload', '/file', '/log', '/errors', '/version'] }, 200, cors);
    }

    /* قراءة سجل الأخطاء — محمي بمفتاح LOG_KEY (مش محتاج Origin) */
    if (request.method === 'GET' && url.pathname === '/errors') {
      const want = String(env.LOG_KEY || '').trim();
      const rawKey = String(url.searchParams.get('key') || '');
      const key = rawKey.trim();
      if (!want || key !== want) {
        /* ?debug=1 بيرجّع اللي وصل فعلاً للـ Worker (المفتاح اللي المستخدم بعته بنفسه) عشان يعرف لو اللينك اتقص أو اتغير */
        if (url.searchParams.get('debug') === '1') {
          return json({ error: 'forbidden', debug: { sent: key, sent_len: key.length, had_spaces: rawKey !== key, secret_set: !!want } }, 403, { 'Cache-Control': 'no-store' });
        }
        return json({ error: 'forbidden' }, 403, {});
      }
      if (!env.DZ_KV) return json({ error: 'kv not configured' }, 500, {});
      let names = [];
      try {
        const ls = await env.DZ_KV.list({ prefix: 'err:', limit: 1000 });
        names = (ls && ls.keys) || [];
      } catch (e) { names = []; }
      names.sort(function (a, b) { return String(b.name).localeCompare(String(a.name)); });
      const items = [];
      for (const n of names.slice(0, 100)) {
        try {
          const raw = await env.DZ_KV.get(n.name);
          if (raw) items.push(JSON.parse(raw));
        } catch (e) {}
      }
      if (url.searchParams.get('format') === 'json') return json({ ok: true, count: items.length, errors: items }, 200, {});
      return new Response(errorsHtmlPage(items, key), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    }

    /* تنزيل ملف من الشات — الكود العشوائي هو الإذن، عشان كده مش محتاج Origin */
    if (request.method === 'GET' && url.pathname.indexOf('/file/') === 0) {
      const id = url.pathname.slice(6).replace(/[^a-f0-9]/g, '');
      if (!id || !env.DZ_KV) return new Response('not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
      let raw = null;
      try { raw = await env.DZ_KV.get('file:' + id); } catch (e) { raw = null; }
      if (!raw) return new Response('not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
      let f = null;
      try { f = JSON.parse(raw); } catch (e) { f = null; }
      if (!f || !f.data) return new Response('not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
      let bytes;
      try { bytes = rawBase64ToBytes(f.data); } catch (e) { return new Response('not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } }); }
      const inline = /^(image|audio|video)\//.test(String(f.type || ''));
      const headers = {
        'Content-Type': f.type || 'application/octet-stream',
        'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(f.name || 'file'),
        'Cache-Control': 'private, max-age=604800',
        'X-Content-Type-Options': 'nosniff',
        'Access-Control-Allow-Origin': '*'
      };
      return new Response(bytes, { status: 200, headers: headers });
    }

    if (request.method === 'GET' && url.pathname === '/vapid') {
      if (!cors) return json({ error: 'origin not allowed' }, 403, {});
      const jwk = vapidJwk(env);
      const pub = vapidPublic(env, jwk);
      if (!pub) return json({ error: 'vapid not configured' }, 500, cors);
      return json({ key: pub }, 200, cors);
    }

    if (request.method === 'GET') {
      if (url.pathname === '/') return new Response('Dental Zone push worker OK v' + WORKER_VERSION, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      return json({ error: 'not found' }, 404, cors || {});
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
      const aliveSubs = [];
      for (const s of plan.subs) { if (!(await isDead(env, s.endpoint))) aliveSubs.push(s); }
      if (!aliveSubs.length) return json({ ok: true, skipped: 'all subscriptions dead' }, 200, cors);
      plan.subs = aliveSubs;
      const ttl = Math.max(3600, Math.min(7 * 86400, Math.ceil((plan.when - Date.now()) / 1000) + 86400));
      try {
        await env.DZ_KV.put('plan:' + key, JSON.stringify(plan), { expirationTtl: ttl });
      } catch (e) {
        return json({ error: 'kv write failed' }, 500, cors);
      }
      return json({ ok: true, at: plan.when }, 200, cors);
    }

    /* رفع ملف للشات */
    if (url.pathname === '/upload') {
      if (!env.DZ_KV) return json({ error: 'kv not configured' }, 500, cors);
      const f = normalizeUpload(body);
      if (!f) return json({ error: 'bad file' }, 400, cors);
      const id = randomFileId();
      try {
        await env.DZ_KV.put('file:' + id, JSON.stringify({ name: f.name, type: f.type, size: f.size, data: f.data, ts: Date.now() }), { expirationTtl: 60 * 86400 });
      } catch (e) {
        return json({ error: 'kv write failed' }, 500, cors);
      }
      return json({ ok: true, id: id, url: url.origin + '/file/' + id, name: f.name, type: f.type, size: f.size }, 200, cors);
    }

    /* تسجيل أخطاء التطبيق (مراقبة الأخطاء) */
    if (url.pathname === '/log') {
      const evs = normalizeErrEvents(body);
      if (!env.DZ_KV) return json({ ok: true, stored: 0 }, 200, cors);
      let stored = 0;
      for (const e of evs) {
        const id = String(e.t).padStart(14, '0') + '-' + randomFileId().slice(0, 8);
        try {
          await env.DZ_KV.put('err:' + id, JSON.stringify(e), { expirationTtl: 14 * 86400 });
          stored++;
        } catch (err) {}
      }
      return json({ ok: true, stored: stored }, 200, cors);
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
        if (gone) await markDead(env, req.endpoint);
        results.push({ ok: ok, status: res.status, gone: gone, endpoint: req.endpoint });
      } catch (e) {
        results.push({ ok: false, status: 0, error: String((e && e.message) || e), endpoint: sub.endpoint || '' });
      }
    }));

    return json({ ok: true, sent: results.filter(function (r) { return r.ok; }).length, results: results }, 200, cors);
  },

  /* Cron Trigger: كل ٥ دقايق — يبعت خطط التذكير المستحقة */
  async scheduled(event, env, ctx) {
    try { await runPlans(env); } catch (e) { /* ignore */ }
  }
};
