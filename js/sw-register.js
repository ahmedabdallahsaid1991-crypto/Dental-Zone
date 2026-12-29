/* ===== service worker: يخلي التطبيق يفتح من غير نت =====
   نسخة الكاش بتتبني من رقم الـbuild، فأي build جديد بينضّف الكاش القديم لوحده. */
(function () {
  if (!('serviceWorker' in navigator)) return;
  var build = (document.querySelector('meta[name="app-build"]') || {}).content || '1';
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('./sw.js?b=' + encodeURIComponent(build)).then(function (reg) {
      try { setInterval(function () { reg.update(); }, 30 * 60 * 1000); } catch (e) {}
    }).catch(function () {});
  });
})();
