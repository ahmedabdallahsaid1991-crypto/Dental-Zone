// اختبارات آلية لجزء الخادم والمنطق الحسّاس: node tools/test.mjs
// (بدون أي مكتبات خارجية — node:assert فقط، وتشتغل في GitHub Actions)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import worker, {
  b64urlEncode, b64urlDecode, endpointAllowed, encryptPayload,
  normalizeOcrImage, sanitizeOcrFields, geminiOcr,
  markDead, isDead, runPlans
} from '../push-worker/worker.js';

let pass = 0, fail = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function mockKV(store) {
  store = store || new Map();
  return {
    map: store,
    async put(k, v) { store.set(k, v); },
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async delete(k) { store.delete(k); },
    async list(opts) {
      const prefix = (opts && opts.prefix) || '';
      return { keys: Array.from(store.keys()).filter(k => k.startsWith(prefix)).map(name => ({ name })) };
    }
  };
}
const ORIGIN = 'https://ahmedabdallahsaid1991-crypto.github.io';
const env = { ALLOWED_ORIGIN: ORIGIN, DZ_KV: mockKV(), LOG_KEY: 'test-key' };

/* ---------- أدوات الـ Worker ---------- */
test('b64url: ترميز وفك', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 255]);
  const s = b64urlEncode(bytes);
  assert(!/[+/=]/.test(s));
  assert.deepEqual(Array.from(b64urlDecode(s)), Array.from(bytes));
});

test('endpointAllowed: خدمات الإشعارات المعروفة فقط', () => {
  assert.equal(endpointAllowed('https://fcm.googleapis.com/fcm/send/x'), true);
  assert.equal(endpointAllowed('https://web.push.apple.com/abc'), true);
  assert.equal(endpointAllowed('http://fcm.googleapis.com/x'), false);
  assert.equal(endpointAllowed('https://evil.example.com/x'), false);
  assert.equal(endpointAllowed('not-a-url'), false);
});

test('normalizeOcrImage: يقبل ويضبط البادئة والحد', () => {
  const ok = normalizeOcrImage({ image: 'data:image/jpeg;base64,AAAA' });
  assert.deepEqual(ok, { mime: 'image/jpeg', data: 'AAAA' });
  assert.equal(normalizeOcrImage({ image: 'data:text/html;base64,AAAA' }), null);
  assert.equal(normalizeOcrImage({ image: 'data:image/png;base64,@@@' }), null);
  assert.equal(normalizeOcrImage(null), null);
});

test('sanitizeOcrFields: أرقام عربية وتاريخ ومبالغ ونصوص', () => {
  const f = sanitizeOcrFields({
    receipt: '١٢٣٤٥a', medNum: '٢٢٢٠٥', name: '22205 - محمد أحمد', phone: '01012345678',
    service: 'حشو عصب 3', date: '٢٠٢٦/١٢/٣١', paid: '٧٥٠,٠٠', total: '750.00', text: 'x'
  });
  assert.equal(f.receipt, '12345');
  assert.equal(f.medNum, '22205');
  assert.equal(f.name, 'محمد أحمد');
  assert.equal(f.phone, '01012345678');
  assert.equal(f.service, 'حشو عصب');
  assert.equal(f.date, '2026-12-31');
  assert.equal(f.paid, '750');
  assert.equal(f.total, '750');
  assert.equal(sanitizeOcrFields({ date: '2026-13-40' }).date, '');
  assert.equal(sanitizeOcrFields({ total: '-5' }).total, '');
});

test('geminiOcr: فشل كل المحاولات يرجع خطأ واضح', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('x', { status: 503 }); };
  try {
    const r = await geminiOcr({ GEMINI_API_KEY: 'k' }, { mime: 'image/jpeg', data: 'AAAA' });
    assert.equal(r.error, 'gemini http 503');
    assert(calls >= 1);
  } finally { globalThis.fetch = realFetch; }
});

test('geminiOcr: رد سليم بيتحول لحقول الإيصال', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ receipt: '123', medNum: '9', name: 'سالم', phone: '', service: 'كشف', date: '2027-01-01', paid: '100', total: '100', text: '' }) }] } }]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    const r = await geminiOcr({ GEMINI_API_KEY: 'k' }, { mime: 'image/jpeg', data: 'AAAA' });
    assert.equal(r.fields.receipt, '123');
    assert.equal(r.fields.name, 'سالم');
    assert.equal(r.fields.date, '2027-01-01');
    assert.equal(r.fields.paid, '100');
  } finally { globalThis.fetch = realFetch; }
});

/* ---------- مسارات الـ Worker ---------- */
const call = (method, path, body, extraHeaders, e) => worker.fetch(
  new Request('https://worker.test' + path, {
    method,
    headers: Object.assign({ Origin: ORIGIN, 'Content-Type': 'application/json' }, extraHeaders || {}),
    body: body ? JSON.stringify(body) : undefined
  }),
  e || env
);

test('/version: يرجع الإصدار مع Origin المسموح ويرفض غيره', async () => {
  const ok = await call('GET', '/version');
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.ok, true);
  assert(j.routes.includes('/log') && j.routes.includes('/errors'));
  const bad = await worker.fetch(new Request('https://worker.test/version', { headers: { Origin: 'https://other.example' } }), env);
  assert.equal(bad.status, 403);
});

test('/errors: مرفوض بدون مفتاح، ومقبول بالمفتاح (HTML + JSON)', async () => {
  const noKey = await worker.fetch(new Request('https://worker.test/errors'), env);
  assert.equal(noKey.status, 403);
  const wrong = await worker.fetch(new Request('https://worker.test/errors?key=wrong'), env);
  assert.equal(wrong.status, 403);
  const kv = mockKV();
  const e2 = Object.assign({}, env, { DZ_KV: kv });
  const post = await call('POST', '/log', { events: [{ k: 'error', m: '<script>alert(1)</script>', s: 'a.js', l: 3, t: Date.now() }] }, {}, e2);
  assert.equal(post.status, 200);
  assert.equal((await post.json()).stored, 1);
  const htmlRes = await worker.fetch(new Request('https://worker.test/errors?key=test-key'), e2);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert(html.includes('&lt;script&gt;') && !html.includes('<script>alert'));
  const jsonRes = await worker.fetch(new Request('https://worker.test/errors?key=test-key&format=json'), e2);
  const j = await jsonRes.json();
  assert.equal(j.count, 1);
  assert.equal(j.errors[0].m, '<script>alert(1)</script>');
});

test('/upload + /file: يرفع صورة صغيرة ويرجعها inline', async () => {
  const kv = mockKV();
  const e2 = Object.assign({}, env, { DZ_KV: kv });
  const up = await call('POST', '/upload', { name: 'img.jpg', type: 'image/jpeg', data: 'AAAA' }, {}, e2);
  assert.equal(up.status, 200);
  const uj = await up.json();
  assert.equal(uj.ok, true);
  const id = uj.url.split('/file/')[1];
  const got = await worker.fetch(new Request('https://worker.test/file/' + id), e2);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('Content-Type'), 'image/jpeg');
  assert(got.headers.get('Content-Disposition').startsWith('inline'));
});

test('/ocr: صورة غلط ترجع 400 بدون نداء Gemini', async () => {
  const e2 = Object.assign({}, env, { GEMINI_API_KEY: 'k', DZ_KV: mockKV() });
  const r = await call('POST', '/ocr', { image: 'not-base64!!' }, {}, e2);
  assert.equal(r.status, 400);
});

test('/send: بدون اشتراكات يرجع 400', async () => {
  const r = await call('POST', '/send', { title: 'x', subs: [] });
  assert.equal(r.status, 400);
});

/* ---------- مشفّر Web Push ---------- */
test('encryptPayload: ينتج جسم aes128gcm صحيح البداية', async () => {
  // زوج مفاتيح P-256 وهمي + سر مشترك
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
  const sub = { endpoint: 'https://fcm.googleapis.com/x', p256dh: b64urlEncode(new Uint8Array(raw)), auth: b64urlEncode(new Uint8Array(16)) };
  const body = await encryptPayload(sub, JSON.stringify({ title: 'x' }));
  assert(body.length > 86);
  // أول 16 بايت = salt، بعدها rs (4 bytes) و idlen (1 byte) = 65
  const rs = (body[16] << 24 | body[17] << 16 | body[18] << 8 | body[19]) >>> 0;
  assert.equal(rs, 4096);
  assert.equal(body[20], 65);
});

/* ---------- dz-errors.js ---------- */
test('dz-errors: يلتقط الأخطاء ويبعتها لـ /log ويفضي القائمة', async () => {
  const src = fs.readFileSync(new URL('../js/dz-errors.js', import.meta.url), 'utf8');
  const store = {};
  const listeners = {};
  const posted = [];
  const sandbox = {
    window: { dzPushWorkerBase: () => 'https://worker.test' },
    location: { pathname: '/index.html' },
    navigator: { onLine: true },
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; }
    },
    document: { querySelector: () => ({ getAttribute: () => 'test-build' }) },
    setTimeout: (fn) => { sandbox.__flush = fn; return 1; },
    clearTimeout: () => {},
    fetch: async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      return { ok: true };
    },
    console
  };
  sandbox.window.addEventListener = (ev, fn) => { listeners[ev] = fn; };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  sandbox.window.__dzErrReady = true;
  listeners.error({ message: 'boom', filename: 'a.js', lineno: 10, colno: 2, error: { message: 'boom', stack: 's' } });
  listeners.unhandledrejection({ reason: { message: 'rej', stack: 't' } });
  assert.equal(sandbox.window.dzErrLogList().length, 2);
  sandbox.window.dzErrFlush();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, 'https://worker.test/log');
  assert.equal(posted[0].body.events.length, 2);
  assert.equal(posted[0].body.events[0].m, 'boom');
  assert.equal(JSON.parse(store.dz_err_pending).length, 0);
});

/* ---------- الاشتراكات الميتة (410/404) ---------- */
async function makeVapid() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
  return { v: { GEMINI_API_KEY: 'k', VAPID_PRIVATE_KEY: JSON.stringify(jwk), VAPID_PUBLIC_KEY: b64urlEncode(new Uint8Array(raw)), VAPID_SUBJECT: 'mailto:test@example.com' } };
}
async function makeSub(endpoint) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
  return { endpoint, p256dh: b64urlEncode(new Uint8Array(raw)), auth: b64urlEncode(new Uint8Array(16)) };
}

test('markDead/isDead: يسجّل الاشتراك الميت ويقراه', async () => {
  const kv = mockKV();
  const e2 = Object.assign({}, env, { DZ_KV: kv });
  assert.equal(await isDead(e2, 'https://fcm.googleapis.com/fcm/send/aaa'), false);
  assert.equal(await markDead(e2, 'https://fcm.googleapis.com/fcm/send/aaa'), true);
  assert.equal(await isDead(e2, 'https://fcm.googleapis.com/fcm/send/aaa'), true);
  assert.equal(await isDead(e2, 'https://fcm.googleapis.com/fcm/send/bbb'), false);
  assert(Array.from(kv.map.keys()).every(k => k.startsWith('dead:')));
});

test('/send: 410 يسجّل الاشتراك الميت ويرجّع endpoint في النتيجة', async () => {
  const { v } = await makeVapid();
  const kv = mockKV();
  const e2 = Object.assign({}, env, v, { DZ_KV: kv });
  const sub = await makeSub('https://fcm.googleapis.com/fcm/send/dead-1');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('gone', { status: 410 });
  try {
    const r = await call('POST', '/send', { title: 'x', body: 'y', subs: [sub] }, {}, e2);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.sent, 0);
    assert.equal(j.results[0].gone, true);
    assert.equal(j.results[0].endpoint, sub.endpoint);
    assert.equal(await isDead(e2, sub.endpoint), true);
  } finally { globalThis.fetch = realFetch; }
});

test('/plan: الاشتراكات الميتة بتتشال من الخطة قبل الحفظ', async () => {
  const { v } = await makeVapid();
  const kv = mockKV();
  const e2 = Object.assign({}, env, v, { DZ_KV: kv });
  const deadSub = await makeSub('https://fcm.googleapis.com/fcm/send/dead-2');
  const liveSub = await makeSub('https://fcm.googleapis.com/fcm/send/live-2');
  await markDead(e2, deadSub.endpoint);
  const when = Date.now() + 3600 * 1000;
  const r = await call('POST', '/plan', { key: 'k1', when, subs: [deadSub, liveSub], title: 't', body: 'b' }, {}, e2);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  const saved = JSON.parse(await kv.get('plan:k1'));
  assert.equal(saved.subs.length, 1);
  assert.equal(saved.subs[0].endpoint, liveSub.endpoint);
  /* كلهم موتى → مفيش خطة بتتحفظ */
  const r2 = await call('POST', '/plan', { key: 'k2', when, subs: [deadSub] }, {}, e2);
  const j2 = await r2.json();
  assert.equal(j2.skipped, 'all subscriptions dead');
  assert.equal(await kv.get('plan:k2'), null);
});

test('runPlans: خطة باشتراكات ميتة بس بتتمسح من غير إرسال', async () => {
  const { v } = await makeVapid();
  const kv = mockKV();
  const e2 = Object.assign({}, env, v, { DZ_KV: kv });
  const deadSub = await makeSub('https://fcm.googleapis.com/fcm/send/dead-3');
  await markDead(e2, deadSub.endpoint);
  await kv.put('plan:old', JSON.stringify({ when: Date.now() - 1000, title: 't', body: 'b', tag: 'g', url: './', subs: [deadSub] }));
  const realFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called++; return new Response('ok', { status: 201 }); };
  try {
    const out = await runPlans(e2);
    assert.equal(called, 0);
    assert.equal(out.sent, 0);
    assert.equal(await kv.get('plan:old'), null);
  } finally { globalThis.fetch = realFetch; }
});

/* ---------- الحسابات المالية والتقارير (js/dz-finance.js) ---------- */
const finCtx = { window: {} };
vm.createContext(finCtx);
vm.runInContext(fs.readFileSync(new URL('../js/dz-finance.js', import.meta.url), 'utf8'), finCtx);
const FIN = finCtx.window.DzFinance;

const SPLITS = {
  'د. أحمد': { checkup: { doctor: 40, me: 20, hospital: 40 }, crown: { doctor: 30, me: 30, hospital: 40 } },
  'د. سارة': { checkup: { doctor: 50, me: 25, hospital: 25 }, crown: { doctor: 35, me: 25, hospital: 40 } }
};
function finData(over) {
  return Object.assign({
    entries: [
      { id: 'e1', date: '2027-01-10', doctor: 'د. أحمد', type: 'كشف', value: 200, paid: 200, proc: 'كشف', items: [{ name: 'كشف', value: 200, qty: 1 }] },
      { id: 'e2', date: '2027-01-11', doctor: 'د. أحمد', type: 'تركيبات', value: 1000, paid: 1000, proc: 'تركيبة زيركون', items: [{ name: 'تركيبة زيركون', value: 1000, qty: 2 }] },
      { id: 'e3', date: '2027-01-12', doctor: 'د. أحمد', type: 'تركيبات', value: 0, paid: 200, groupId: 'e2', proc: 'دفعة إضافية — تركيبة زيركون' }
    ],
    labWork: [
      { id: 'w1', date: '2027-01-12', doctor: 'د. أحمد', total: 300 },
      { id: 'w2', date: '2027-01-13', doctor: '', total: 100 },
      { id: 'w3', date: '2027-01-13', doctor: 'د. أحمد', total: 999, approval: 'pending' }
    ],
    adjustments: [{ doctorName: 'د. أحمد', date: '2027-01-15', amount: 50 }],
    expenses: [{ date: '2027-01-20', amount: 120 }, { date: '2027-02-01', amount: 999 }],
    labPays: [{ date: '2027-01-18', amount: 250 }],
    doctorNames: ['د. أحمد', 'د. سارة'],
    services: [{ name: 'كشف', category: 'كشف' }, { name: 'تركيبة زيركون', category: 'تركيبات' }],
    getSplits: n => SPLITS[n],
    isCountedWork: w => w.approval !== 'pending' && w.approval !== 'rejected',
    normName: s => String(s || '').trim()
  }, over || {});
}

test('dz-finance: التقرير المختصر — الإيراد والمعمل والمستحقات وصافي الربح', () => {
  const rep = FIN.computeFinancialReport(finData(), { from: '2027-01-01', to: '2027-01-31' });
  const s = rep.sum;
  assert.equal(s.incomeClinic, 200);
  assert.equal(s.incomeCrowns, 1200);
  assert.equal(s.totalIncome, 1400);
  assert.equal(s.labCost, 400);           // 300 منسوب + 100 غير منسوب موزّعة على التركيبات
  assert.equal(s.netCrowns, 800);
  assert.equal(rep.perDoc['د. أحمد'].labCost, 400);
  assert.equal(rep.perDoc['د. أحمد'].crownNet, 800);
  assert.equal(s.docShareClinic, 80);     // 200 × 40%
  assert.equal(s.docShareCrown, 240);     // 800 × 30%
  assert.equal(s.adjTotal, 50);
  assert.equal(s.dues, 370);
  assert.equal(s.expensesTotal, 120);
  assert.equal(s.labPaid, 250);
  assert.equal(s.receiptsCount, 3);
  assert.equal(s.netProfit, 510);         // 1400 - 400 - 120 - 370
  assert.equal(rep.perDoc['د. سارة'].labCost, 0);
});

test('dz-finance: التقرير المفصل — توزيع البنود ودفعة الاستكمال', () => {
  const rep = FIN.computeFinancialReport(finData(), { from: '2027-01-01', to: '2027-01-31' });
  const crown = rep.rows.find(r => r.name === 'تركيبة زيركون');
  assert.equal(crown.count, 2);           // دفعة الاستكمال مش بتنفيذ جديد
  assert.equal(crown.revenue, 1200);      // 1000 + 200
  assert.equal(crown.share, 240);         // (1000+200) × 800/1200 × 30%
  assert.equal(crown.category, 'تركيبات');
  const check = rep.rows.find(r => r.name === 'كشف');
  assert.equal(check.count, 1);
  assert.equal(check.revenue, 200);
  assert.equal(check.share, 80);
  assert.equal(rep.det.count, 3);
  assert.equal(rep.det.revenue, 1400);
  assert.equal(rep.det.share, 320);
  assert.equal(rep.det.adj, 50);
  assert.equal(rep.det.dues, 370);
});

test('dz-finance: فلتر التاريخ يستبعد اللي بره الفترة', () => {
  const rep = FIN.computeFinancialReport(finData(), { from: '2027-01-11', to: '2027-01-11' });
  const s = rep.sum;
  assert.equal(s.incomeClinic, 0);
  assert.equal(s.incomeCrowns, 1000);
  assert.equal(s.labCost, 0);             // مفيش شغل معمل في اليوم ده
  assert.equal(s.docShareCrown, 300);     // 1000 × 100% × 30%
  assert.equal(s.dues, 300);
  assert.equal(s.expensesTotal, 0);
  assert.equal(s.receiptsCount, 1);
  assert.equal(s.netProfit, 700);
  assert.equal(rep.rows.length, 1);
  assert.equal(rep.rows[0].revenue, 1000);
});

test('dz-finance: فلتر الطبيب + فلتر النوع', () => {
  const rep = FIN.computeFinancialReport(finData(), { doctor: 'د. أحمد', from: '2027-01-01', to: '2027-01-31' });
  assert.equal(rep.sum.expensesTotal, null);  // المصروفات على مستوى العيادة بس
  assert.equal(rep.sum.labPaid, null);
  assert.equal(rep.sum.netProfit, 630);    // من غير مصروفات العيادة: 1400 - 400 - 370
  assert.equal(rep.rows[0].pct, 30);          // نسبة الطبيب في التركيبات
  const onlyCheck = FIN.computeFinancialReport(finData(), { from: '2027-01-01', to: '2027-01-31', type: 'كشف' });
  assert.equal(onlyCheck.rows.length, 1);
  assert.equal(onlyCheck.rows[0].name, 'كشف');
  assert.equal(onlyCheck.det.adj, 0);         // التسويات بتظهر بس مع التقرير الكامل
  assert.equal(onlyCheck.det.dues, onlyCheck.det.share);
});

test('dz-finance: إيصال استكمال مالوش أصل + إيصال بدون بنود', () => {
  const entries = [
    { id: 'x1', date: '2027-01-05', doctor: 'د. أحمد', type: 'اجراءات', value: 0, paid: 150, groupId: 'gone', proc: 'دفعة إضافية — حشو عصب' }
  ];
  assert.equal(FIN.isContinuationEntry(entries[0]), true);
  const lines = FIN.reportLinesFor(entries, entries[0]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].name, 'حشو عصب');
  assert.equal(lines[0].w, 1);
  const plain = { id: 'x2', date: '2027-01-05', doctor: 'د. أحمد', type: 'كشف', value: 100, paid: 100, proc: 'كشف' };
  const rep = FIN.computeFinancialReport(finData({ entries: [entries[0], plain], labWork: [], adjustments: [], expenses: [], labPays: [] }), {});
  assert.equal(rep.rows.find(r => r.name === 'حشو عصب').count, 0);  // استكمال = مش تنفيذ جديد
  assert.equal(rep.rows.find(r => r.name === 'كشف').count, 1);
  assert.equal(rep.sum.incomeClinic, 250);
});

/* ---------- تشغيل ---------- */
for (const t of tests) {
  try { await t.fn(); pass++; console.log('✓ ' + t.name); }
  catch (e) { fail++; console.error('✗ ' + t.name + '\n   ' + (e && e.message)); }
}
console.log(`\n${pass} ناجح · ${fail} فاشل`);
process.exit(fail ? 1 : 0);
