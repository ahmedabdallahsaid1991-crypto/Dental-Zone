// فحص سريع لملف index.html: تشغيل: node tools/check.mjs
// بيتأكد من: صحة سكربتات الصفحة · عدم تكرار الـ id · إن كل الأزرار اللي wireBookings بيربطها موجودة في الـ HTML
import fs from 'node:fs';
import vm from 'node:vm';

const file = new URL('../index.html', import.meta.url);
const src = fs.readFileSync(file, 'utf8');
const errors = [];

// 1) السكربتات الداخلية كلها صحيحة
const scripts = [...src.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
let checked = 0;
for (const [, attrs, code] of scripts) {
  if (/\bsrc=/.test(attrs)) continue;
  if (/type\s*=\s*["'](?!text\/javascript|module)/i.test(attrs)) continue;
  checked++;
  try {
    new vm.Script(code, { filename: 'index.html#' + checked });
  } catch (e) {
    errors.push(`script #${checked}: ${e.message}`);
  }
}

// 2) معرفات HTML مكررة
const markupEnd = src.indexOf('<script>', src.indexOf('</head>'));
const markup = src.slice(0, markupEnd);
const ids = [...markup.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const seen = new Set();
for (const id of ids) {
  if (seen.has(id)) errors.push(`id مكرر: ${id}`);
  seen.add(id);
}

// 3) الأزرار اللي wireBookings بيربطها لازم تكون موجودة
const wire = src.slice(src.indexOf('function wireBookings()'));
const wireEnd = wire.indexOf('})();');
const wireBlock = wire.slice(0, wireEnd > 0 ? wireEnd : wire.length);
for (const [, id] of wireBlock.matchAll(/\bon\('([A-Za-z0-9_-]+)'/g)) {
  if (!seen.has(id)) errors.push(`wireBookings بيربط عنصر مش موجود: #${id}`);
}
// 3b) أزرار لوحة «اليوم في لمحة»
const glanceStart = src.indexOf('function wireGlance()');
if (glanceStart < 0) errors.push('wireGlance مش موجودة');
else {
  const glanceBlock = src.slice(glanceStart, src.indexOf('})();', glanceStart));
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
  'chatHeadTitle', 'chatHeadAv', 'chatBackBtn', 'chatPeopleBtn', 'chatPeople', 'chatTeamRow', 'chatPeopleList', 'chatPushBtn',
  'chatImgBtn', 'chatImgFile', 'chatImgMenu', 'chatImgCam', 'chatImgGal', 'chatCamFile',
  'chatFilePick', 'chatAnyFile', 'chatPinBar', 'chatPinText', 'chatPinInfo', 'chatPinClear',
  'chatJumpBtn', 'chatTyping', 'chatCallBtn', 'chatVideoBtn', 'chatFwdModal', 'chatFwdList', 'chatFwdClose',
  'dzCallOv', 'dzCallAv', 'dzCallName', 'dzCallStatus', 'dzCallAccept', 'dzCallEnd', 'dzCallMute',
  'dzCallCam', 'dzCallRemoteAudio', 'dzCallRemoteVideo', 'dzCallLocal', 'dzCallVideos',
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
console.log(`تم الفحص بنجاح: ${checked} سكربت سليم · ${ids.length} عنصر بدون تكرار`);
