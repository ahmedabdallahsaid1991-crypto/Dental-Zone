// بناء الملفات المصغرة اللي الصفحة بتستخدمها:
// css/app.min.css · js/app.min.js · js/app-realtime.min.js · js/app-ocr.min.js
// التشغيل: npm i esbuild ثم node tools/build.mjs (المصادر: css/*.css و js/app*.js بدون .min)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let esbuild;
try { esbuild = require('esbuild'); } catch (e) { console.error('محتاج esbuild: npm i esbuild'); process.exit(1); }
const root = new URL('..', import.meta.url).pathname;
const cssOrder = ['css/base.css', 'css/responsive.css', 'css/perf.css', 'css/ui.css'];
const css = cssOrder.map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
const cssOut = await esbuild.transform(css, { loader: 'css', minify: true, charset: 'utf8' });
fs.writeFileSync(path.join(root, 'css/app.min.css'), cssOut.code);
console.log('css', css.length, '->', cssOut.code.length);
for (const name of ['app', 'app-realtime', 'app-ocr']) {
  const src = fs.readFileSync(path.join(root, `js/${name}.js`), 'utf8');
  const out = await esbuild.transform(src, { loader: 'js', minifyWhitespace: true, charset: 'utf8' });
  fs.writeFileSync(path.join(root, `js/${name}.min.js`), out.code);
  console.log(name, src.length, '->', out.code.length);
}
