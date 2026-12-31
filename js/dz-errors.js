/* Dental Zone — مراقبة أخطاء الواجهة
   بيلتقط أخطاء JavaScript غير المتوقعة وأخطاء الوعود (Promises)،
   يحتفظ بآخر 50 خطأ على الجهاز (localStorage)، وبيبعتهم لسجل الـ Worker
   (POST /log) أول ما يكون متاح. القراءة من GET <worker>/errors?key=LOG_KEY. */
(function(){
  if(window.__dzErrReady) return;
  window.__dzErrReady = true;
  var KEY = 'dz_err_log', PEND = 'dz_err_pending', MAX = 50, PEND_MAX = 30, SEND_MAX = 12;
  var sessionSends = 0, lastKey = {}, flushing = false, flushTimer = null, busy = false;
  function readKey(k){ try{ var a = JSON.parse(localStorage.getItem(k) || '[]'); return Array.isArray(a) ? a : []; }catch(e){ return []; } }
  function writeKey(k, a){ try{ localStorage.setItem(k, JSON.stringify(a)); }catch(e){} }
  function build(){ try{ var m = document.querySelector('meta[name="app-build"]'); return m ? (m.getAttribute('content') || '') : ''; }catch(e){ return ''; } }
  function clean(v, n){ return String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n); }
  function report(kind, msg, extra){
    if(busy) return;
    busy = true;
    try{
      extra = extra || {};
      var e = {
        k: clean(kind, 20) || 'error',
        m: clean(msg, 300) || 'error',
        s: clean(extra.source, 160),
        l: Number(extra.line) || 0,
        c: Number(extra.col) || 0,
        st: clean(extra.stack, 700),
        p: clean(location.pathname, 120),
        b: build(),
        t: Date.now()
      };
      var log = readKey(KEY);
      log.push(e);
      writeKey(KEY, log.slice(-MAX));
      var dk = e.k + '|' + e.m + '|' + e.s + '|' + e.l;
      var n = lastKey[dk] || 0;
      if(n < 3){
        lastKey[dk] = n + 1;
        var pend = readKey(PEND);
        pend.push(e);
        writeKey(PEND, pend.slice(-PEND_MAX));
        schedule(2500);
      }
    }catch(err){
    } finally { busy = false; }
  }
  function schedule(delay){
    if(flushTimer) return;
    flushTimer = setTimeout(function(){ flushTimer = null; flush(); }, delay || 5000);
  }
  function flush(){
    if(flushing) return;
    var base = '';
    try{ base = (window.dzPushWorkerBase ? window.dzPushWorkerBase() : '') || ''; }catch(e){}
    if(!base){ schedule(20000); return; }
    if(typeof navigator !== 'undefined' && navigator.onLine === false){ schedule(30000); return; }
    var pend = readKey(PEND);
    if(!pend.length) return;
    if(sessionSends >= SEND_MAX) return;
    flushing = true;
    var batch = pend.slice(0, 5);
    sessionSends++;
    var done = function(ok){
      try{
        if(ok){ writeKey(PEND, readKey(PEND).slice(batch.length)); }
      }catch(e){}
      flushing = false;
      if(readKey(PEND).length && sessionSends < SEND_MAX) schedule(ok ? 5000 : 30000);
    };
    try{
      fetch(base + '/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: batch })
      }).then(function(res){ done(!!(res && res.ok)); }).catch(function(){ done(false); });
    }catch(e){ done(false); }
  }
  window.addEventListener('error', function(ev){
    try{
      if(ev && ev.target && ev.target !== window) return;
      var er = ev && ev.error;
      report('error', (er && er.message) || (ev && ev.message) || 'script error', {
        source: ev && ev.filename, line: ev && ev.lineno, col: ev && ev.colno, stack: er && er.stack
      });
    }catch(e){}
  }, true);
  window.addEventListener('unhandledrejection', function(ev){
    try{
      var r = ev && ev.reason;
      report('promise', (r && (r.message || r)) || 'unhandled rejection', { stack: r && r.stack });
    }catch(e){}
  });
  window.dzErrReport = function(msg, extra){ report('manual', msg, extra || {}); };
  window.dzErrLogList = function(){ return readKey(KEY); };
  window.dzErrFlush = flush;
  if(readKey(PEND).length) schedule(8000);
})();
