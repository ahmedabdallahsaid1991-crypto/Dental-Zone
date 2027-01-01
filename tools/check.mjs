// فحص سريع لملفات التطبيق: تشغيل: node tools/check.mjs
// بيتأكد من: صحة سكربتات JS المنفصلة · إن الصفحة مفيهاش سكربت/ستايل مضمّن · عدم تكرار الـ id ·
// إن كل ملف محلي في الصفحة موجود ومتسجّل في sw.js · إن كل الأزرار اللي wireBookings بيربطها موجودة في الـ HTML
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = new URL('..', import.meta.url);
const file = new URL('index.html', root);
const src = fs.readFileSync(file, 'utf8');
const errors = [];

// 0) ملفات الصفحة: سكربتات خارجية محلية + ستايلات محلية
const localScripts = [];
for (const [, attrs] of src.matchAll(/<script([^>]*)>/g)) {
  const m = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/);
  if (m && !/^(https?:)?\/\//.test(m[1]) && !m[1].startsWith('data:')) localScripts.push(m[1]);
}
const localStyles = [];
for (const [, attrs] of src.matchAll(/<link([^>]*)>/g)) {
  if (!/\brel\s*=\s*["']stylesheet["']/i.test(attrs)) continue;
  const m = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/);
  if (m && !/^(https?:)?\/\//.test(m[1]) && !m[1].startsWith('data:')) localStyles.push(m[1]);
}
const localFiles = [...localStyles, ...localScripts];

// 0b) مفيش سكربت/ستايل مضمّن في الصفحة
for (const [, attrs, code] of [...src.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]) {
  if (!/\bsrc=/.test(attrs) && code.trim()) errors.push('فيه سكربت مضمّن في index.html — خليه في ملف JS منفصل');
}
if (/<style\b/i.test(src)) errors.push('فيه <style> مضمّن في index.html — خليه في ملف CSS منفصل');

// 0c) كل ملف محلي موجود + متسجّل في SHELL بتاع الـ service worker
const sw = fs.readFileSync(new URL('sw.js', root), 'utf8');
const shellMatch = sw.match(/var SHELL = \[([\s\S]*?)\];/);
const shell = shellMatch ? [...shellMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1].replace(/^\.\//, '')) : [];
for (const rel of localFiles) {
  const p = path.join(file.pathname, '..', rel);
  if (!fs.existsSync(p)) { errors.push(`ملف مش موجود: ${rel}`); continue; }
  if (!shell.includes(rel)) errors.push(`ملف مش متسجّل في sw.js SHELL: ${rel}`);
}

// 0d) أي url() في ملفات CSS المحلية لازم يشاور على ملف موجود
for (const rel of localStyles) {
  const p = path.join(file.pathname, '..', rel);
  if (!fs.existsSync(p)) continue;
  const css = fs.readFileSync(p, 'utf8');
  for (const [, ref] of css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
    if (/^(data:|https?:|\/\/|#)/i.test(ref)) continue;
    const target = path.join(p, '..', ref.split(/[?#]/)[0]);
    if (!fs.existsSync(target)) errors.push(`ملف مش موجود (url في ${rel}): ${ref}`);
  }
}

// 1) السكربتات المحلية كلها صحيحة
let checked = 0;
for (const rel of localScripts) {
  const p = path.join(file.pathname, '..', rel);
  if (!fs.existsSync(p)) continue;
  checked++;
  try {
    new vm.Script(fs.readFileSync(p, 'utf8'), { filename: rel });
  } catch (e) {
    errors.push(`${rel}: ${e.message}`);
  }
}

// 2) معرفات HTML مكررة
const ids = [...src.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const seen = new Set();
for (const id of ids) {
  if (seen.has(id)) errors.push(`id مكرر: ${id}`);
  seen.add(id);
}

// 3) الأزرار اللي wireBookings بيربطها لازم تكون موجودة
const allCode = localScripts
  .map(rel => { const p = path.join(file.pathname, '..', rel); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; })
  .join('\n');
const wire = allCode.slice(allCode.indexOf('function wireBookings()'));
const wireEnd = wire.indexOf('})();');
const wireBlock = wire.slice(0, wireEnd > 0 ? wireEnd : wire.length);
if (!wire.trim()) errors.push('wireBookings مش موجودة');
for (const [, id] of wireBlock.matchAll(/\bon\('([A-Za-z0-9_-]+)'/g)) {
  if (!seen.has(id)) errors.push(`wireBookings بيربط عنصر مش موجود: #${id}`);
}
// 3b) أزرار لوحة «اليوم في لمحة»
const glanceStart = allCode.indexOf('function wireGlance()');
if (glanceStart < 0) errors.push('wireGlance مش موجودة');
else {
  const glanceBlock = allCode.slice(glanceStart, allCode.indexOf('})();', glanceStart));
  for (const [, id] of glanceBlock.matchAll(/\bon2\('([A-Za-z0-9_-]+)'/g)) {
    if (!seen.has(id)) errors.push(`wireGlance بيربط عنصر مش موجود: #${id}`);
  }
}

// 4) عناصر أساسية للحجوزات والنسخ الاحتياطي
const required = [
  'bkDate', 'bkList', 'bkAddToggle', 'bkSaveBtn', 'bkCancelBtn', 'bkShareDay', 'bkCopyPhones',
  'bkRemindTomorrow', 'bkRepeat', 'bkRepeatRow', 'bkRepeatCount', 'bkName', 'bkPhone', 'bkDateIn',
  'bkTime', 'bkDoctor', 'bkProc', 'bkNote', 'bkStats', 'bkReceipts', 'bkRecCount',
  'bkSvcPick', 'bkSvcAdd', 'bkSvcList', 'bkSvcTotal',
  'ocrFile', 'ocrPickBtn', 'ocrCamBtn', 'ocrProgress', 'ocrReview', 'photoPreview',
  'chatList', 'chatInput', 'chatSendBtn', 'chatBadge', 'chatErr',
  'chatHeadTitle', 'chatHeadAv', 'chatBackBtn', 'chatPeopleBtn', 'chatPeople', 'chatTeamRow', 'chatPeopleList', 'chatPushBtn', 'chatPushTestBtn',
  'chatImgBtn', 'chatImgFile', 'chatImgMenu', 'chatImgCam', 'chatImgGal', 'chatVideoFile',
  'chatVideoPick', 'chatFilePick', 'chatAnyFile', 'chatPinBar', 'chatPinText', 'chatPinInfo', 'chatPinClear',
  'chatJumpBtn', 'chatTyping', 'chatFwdModal', 'chatFwdList', 'chatFwdClose',
  'chatReactBar', 'chatCamModal', 'chatCamVideo', 'chatCamLayer', 'chatCamCanvas', 'chatCamEffects',
  'chatCamShoot', 'chatCamClose', 'chatCamFlip', 'chatCamMode', 'chatCamTimer', 'chatCamGallery',
  'appLock', 'lockBioBtn', 'lockLogoutBtn', 'lockModal', 'lockModalBody',
  'instrAlert', 'instrAlertOk', 'presenceBar', 'bkNotifBtn',
  'backupBtn', 'restoreFile', 'restoreAutoBtn',
  'todayGlance', 'glanceDate', 'glanceStats', 'glanceList', 'glanceOpenQueue',
  'glanceNewBooking', 'glanceNewEntry', 'glanceNewExpense', 'glanceNewPatient'
];
for (const id of required) {
  if (!seen.has(id)) errors.push(`عنصر مطلوب مش موجود: #${id}`);
}

if (errors.length) {
  console.error('فشل الفحص:');
  errors.forEach(e => console.error(' - ' + e));
  process.exit(1);
}
console.log(`تم الفحص بنجاح: ${checked} سكربت سليم · ${ids.length} عنصر بدون تكرار · ${localFiles.length} ملف محلي`);
