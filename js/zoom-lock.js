/* ===== منع تكبير/تصغير التطبيق نفسه =====
   التطبيق بيملأ شاشة الجهاز على أي مقاس. الزووم مسموح بس جوه العارضات اللي عليها data-dz-zoomable
   (فاتورة المعمل وصورها). */
(function () {
  function zoomable(t) {
    try { return !!(t && t.closest && t.closest('[data-dz-zoomable]')); } catch (e) { return false; }
  }
  function stop(ev) {
    try { ev.preventDefault(); } catch (e) {}
    return false;
  }
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (n) {
    document.addEventListener(n, stop, { passive: false });
  });
  document.addEventListener('touchstart', function (ev) {
    if (ev.touches && ev.touches.length > 1 && !zoomable(ev.target)) stop(ev);
  }, { passive: false });
  document.addEventListener('touchmove', function (ev) {
    if (ev.touches && ev.touches.length > 1 && !zoomable(ev.target)) stop(ev);
  }, { passive: false });
  document.addEventListener('dblclick', stop, { passive: false });
  window.addEventListener('wheel', function (ev) {
    if (ev.ctrlKey && !zoomable(ev.target)) stop(ev);
  }, { passive: false });
  window.addEventListener('keydown', function (ev) {
    if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
    var k = ev.key || '';
    if (k === '+' || k === '-' || k === '=' || k === '_' || k === '0') stop(ev);
  }, { passive: false });
  /* iOS بيكبّر الصفحة لوحده لما حقل خطه أصغر من 16px — نرفعه وقت الكتابة */
  document.addEventListener('focusin', function (ev) {
    var el = ev.target;
    if (!el || !el.tagName) return;
    var tag = el.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return;
    if (tag === 'input') {
      var ty = (el.type || 'text').toLowerCase();
      if (ty === 'checkbox' || ty === 'radio' || ty === 'range' || ty === 'color' || ty === 'hidden' || ty === 'file') return;
    }
    try {
      if (parseFloat(getComputedStyle(el).fontSize) < 16) el.style.fontSize = '16px';
    } catch (e) {}
  });
})();
