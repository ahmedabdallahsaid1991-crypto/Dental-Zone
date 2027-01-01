# Dental Zone

تطبيق PWA لإدارة حسابات عيادات الأسنان. بيشتغل على GitHub Pages، والبيانات على Firebase Firestore، والإشعارات ورفع الملفات وسجل الأخطاء عبر Cloudflare Worker `dz-push`.

## الملفات

| المسار | الوظيفة |
| --- | --- |
| `index.html` | الصفحة (HTML فقط) |
| `css/*.css` | مصادر الستايل (`base` · `responsive` · `perf` · `ui`) |
| `css/app.min.css` | النسخة المدموجة المصغرة اللي الصفحة بتستخدمها |
| `js/app.js` | نواة التطبيق (IIFE) |
| `js/app-realtime.js` | وحدة الحضور والشات والإشعارات (بتتحمّل بعد الدخول) |
| `js/app-ocr.js` | وحدة قراءة الإيصال وصور الإيصال والعارض (بتتحمّل عند الحاجة) |
| `js/app.min.js` · `js/app-realtime.min.js` · `js/app-ocr.min.js` | النسخ المصغرة اللي الصفحة بتستخدمها |
| `js/firebase-setup.js` | تهيئة Firebase والتخزين المحلي |
| `js/zoom-lock.js` · `dz-errors.js` · `install.js` · `sw-register.js` · `gov-bind.js` | سكربتات صغيرة (`dz-errors.js`: تسجيل أخطاء الواجهة) |
| `sw.js` | Service Worker (كاش أوفلاين + إشعارات Push) |
| `push-worker/worker.js` | Cloudflare Worker: إشعارات، OCR، رفع ملفات، سجل أخطاء، خطط تذكير |
| `tools/check.mjs` | فحص المشروع |
| `tools/test.mjs` | اختبارات آلية (Worker + dz-errors) |
| `tools/build.mjs` | بناء الملفات المصغرة (محتاج esbuild) |
| `docs/` | القواعد والملاحظات وسجل التغييرات (`CHANGELOG.md`) |

## تشغيل محلي

```bash
python3 -m http.server 3000
```

أو أي سيرفر ثابت تاني. التطبيق ملفات ثابتة.

## بناء النسخ المصغرة

بعد أي تعديل على `css/*.css` أو `js/app.js` أو `js/app-realtime.js` أو `js/app-ocr.js`:

```bash
npm i esbuild
node tools/build.mjs
```

بيكتب `css/app.min.css` و`js/app*.min.js` — ودي الملفات اللي `index.html` و`sw.js` بيستخدموها.

## فحص قبل أي رفع

```bash
node tools/check.mjs
node --check sw.js
for f in js/*.js; do node --check "$f"; done
node --input-type=module --check < push-worker/worker.js
node tools/test.mjs
```

نفس الأوامر بتشتغل تلقائيًا في GitHub Actions على كل push (`.github/workflows/check.yml`).

## النشر

- **الموقع:** أي push على `main` بيتنشر تلقائيًا على GitHub Pages.
- **الـ Worker:** من `Dental-Zone/` بعد أي تعديل على `push-worker/worker.js`:

```bash
META='{"main_module":"worker.js","compatibility_date":"2026-12-27","keep_bindings":["plain_text","secret_text","kv_namespace"]}'
curl -s -X PUT "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/dz-push" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -F "metadata=$META;type=application/json" \
  -F "worker.js=@push-worker/worker.js;type=application/javascript+module"
```

وزوّد `WORKER_VERSION` في أول الملف قبل النشر، وتأكد من `/version`.

## الأسرار (Secrets)

كلها تتساب في Freebuff → Settings → Project settings → Secrets، ومتتكتبش في أي ملف:

- `CLOUDFLARE_API_TOKEN` · `CLOUDFLARE_ACCOUNT_ID`
- `GITHUB_TOKEN`
- على الـ Worker: `GEMINI_API_KEY` · `VAPID_PRIVATE_KEY` · `LOG_KEY` (مفتاح قراءة سجل الأخطاء)

## مراقبة الأخطاء

`js/dz-errors.js` بيلتقط أخطاء JavaScript وأخطاء الوعود، يحتفظ بآخر 50 خطأ في `localStorage` على الجهاز (`dz_err_log`)، وبيبعتهم لـ `POST <worker>/log` (الـ Worker بيخزنهم في KV لمدة 14 يوم).

- **قراءة السجل:** افتح `<worker>/errors?key=<LOG_KEY>` في المتصفح (صفحة HTML)، أو `?key=<LOG_KEY>&format=json`.
- `LOG_KEY` لازم يتضبط كـ Secret على الـ Worker، ومن غيره `/errors` بيرجع 403.

## تحديث الكاش

غيّر `app-build` في `<meta name="app-build">` في `index.html` (مثلًا `202612291800` → `202612291900`). `sw.js` بياخد الرقم ده تلقائيًا ويفتح كاش جديد ويمسح القديم.

## قواعد Firestore

أحدث نص جاهز للصق: `docs/firestore-rules-full-2027-01-01.txt` (يتنشر من Firebase Console → Firestore → Rules).
