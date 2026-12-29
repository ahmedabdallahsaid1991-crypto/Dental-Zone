/* ===== تثبيت التطبيق على الشاشة الرئيسية =====
   بنلتقط عرض التثبيت من المتصفح في أبكر لحظة، والزرار بيظهر بس لما المتصفح فعلاً بيعرض تثبيت.
   على الآيفون مفيش عرض تثبيت، فبنعرض سطر تعليمات بدل زرار ميت. */
(function () {
  var evt = null;
  function standalone() {
    try { return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true; } catch (e) { return false; }
  }
  function isIOS() {
    var ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function sync() {
    var btn = document.getElementById('dzInstallBtn');
    var line = document.getElementById('dzIosInstall');
    var stand = standalone();
    if (btn) btn.style.display = (evt && !stand) ? 'inline-flex' : 'none';
    if (line) line.style.display = (isIOS() && !stand && !evt) ? 'block' : 'none';
  }
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    evt = e;
    sync();
  });
  window.addEventListener('appinstalled', function () {
    evt = null;
    sync();
  });
  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('dzInstallBtn');
    if (btn) btn.addEventListener('click', function () {
      if (!evt) { btn.style.display = 'none'; return; }
      var e = evt; evt = null;
      try { e.prompt(); } catch (err) {}
      btn.style.display = 'none';
    });
    sync();
  });
  window.__dzInstallSync = sync;
})();
