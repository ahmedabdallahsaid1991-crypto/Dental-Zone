/* ============================================================
   FIREBASE SETUP — عدّل القيم دي من إعدادات مشروعك على Firebase
   (Firebase Console → Project settings → عادةً تحت "Your apps")
   ============================================================ */
const firebaseConfig = {
  apiKey: "AIzaSyDZQNVprwxV2tyDL9CVWopX_dwGH-zj2qA",
  authDomain: "dental-zone-941e4.firebaseapp.com",
  projectId: "dental-zone-941e4",
  storageBucket: "dental-zone-941e4.firebasestorage.app",
  messagingSenderId: "788670873951",
  appId: "1:788670873951:web:9271cdbb9ba717b53ff6ea"
};
firebase.initializeApp(firebaseConfig);
const __db = firebase.firestore();
try{ __db.settings({ experimentalAutoDetectLongPolling: true, merge: true }); }catch(e){ console.warn(e); }
/* ===== كاش أوفلاين للبيانات =====
   القراءة بتشتغل من غير نت من نسخة محفوظة على الجهاز، وأي كتابة وانتم أوفلاين بتتخزن في طابور
   وترفع لوحدها أول ما النت يرجع. شكل التخزين نفسه ما اتغيّرش: نفس مستندات Firestore بالظبط. */
const __persistenceReady = (function(){
  try{
    return __db.enablePersistence({ synchronizeTabs: true }).then(function(){ return true; }).catch(function(err){
      console.warn('offline cache غير متاح:', err && err.code);
      return false;
    });
  }catch(e){ console.warn(e); return Promise.resolve(false); }
})();
window.__dzPersistence = __persistenceReady;
const __auth = firebase.auth();
// تطبيق ثانوي منفصل يُستخدم بس لما المدير يعمل حساب لموظف جديد أو المشرف ينشئ عيادة،
// عشان إنشاء الحساب الجديد ميسجّلش خروج المدير من حسابه الحالي.
// بيتنشأ وقت الحاجة بس (مش مع أول فتح للتطبيق) لتقليل تحميل Firebase الإضافي.
let __dzSecondaryAuthRef = null;
window.__dzSecondaryAuth = function(){
  if(!__dzSecondaryAuthRef){
    const app = (firebase.apps || []).find(function(a){ return a.name === 'Secondary'; }) || firebase.initializeApp(firebaseConfig, 'Secondary');
    __dzSecondaryAuthRef = app.auth();
  }
  return __dzSecondaryAuthRef;
};

/* ------------------------------------------------------------
   Storage shim: يخلي التطبيق (اللي بنى أصلاً على window.storage
   بتاع كلود) يشتغل بره كلود من غير ما نلمس أي سطر تاني في الكود.
   - shared:false (بيانات شخصية زي "كود عيادتي") → localStorage
   - shared:true  (بيانات العيادة) → Firestore
   بيقسم أي قيمة كبيرة (زي مرفقات المعامل) لأجزاء صغيرة تلقائيًا
   عشان يفضل جوه حد Firestore (تقريبًا 1 ميجا لكل مستند).
   ------------------------------------------------------------ */
window.__firestoreClinicId = '';
(function(){
  const CHUNK_LIMIT = 700000;

  function kvDoc(key){
    return __db.collection('clinics').doc(window.__firestoreClinicId).collection('kv').doc(key);
  }
  function chunkDoc(key, i){
    return __db.collection('clinics').doc(window.__firestoreClinicId).collection('kv').doc(key+'__chunk_'+i);
  }

  window.storage = {
    async get(key, shared, opts){
      try{ await __persistenceReady; }catch(e){}
      if(!shared){
        const v = localStorage.getItem(key);
        return v!==null ? { key, value:v, shared:false } : null;
      }
      // opts.source = 'cache' → قراءة من النسخة المحفوظة على الجهاز بس (بدون شبكة) — لتسريع فتح التطبيق
      const q = (opts && opts.source) ? { source: opts.source } : undefined;
      const snap = await (q ? kvDoc(key).get(q) : kvDoc(key).get());
      if(!snap.exists) return null;
      const data = snap.data();
      if(!data.chunked) return { key, value: data.value, shared:true };
      const parts = [];
      for(let i=0;i<data.chunkCount;i++){
        const cs = await (q ? chunkDoc(key,i).get(q) : chunkDoc(key,i).get());
        parts.push(cs.exists ? cs.data().part : '');
      }
      return { key, value: parts.join(''), shared:true };
    },
    async set(key, value, shared){
      try{ await __persistenceReady; }catch(e){}
      if(!shared){
        localStorage.setItem(key, value);
        return { key, value, shared:false };
      }
      if(value.length <= CHUNK_LIMIT){
        await kvDoc(key).set({ chunked:false, value });
      } else {
        const chunks = [];
        for(let i=0;i<value.length;i+=CHUNK_LIMIT) chunks.push(value.slice(i,i+CHUNK_LIMIT));
        await kvDoc(key).set({ chunked:true, chunkCount:chunks.length });
        await Promise.all(chunks.map((part,i)=>chunkDoc(key,i).set({ part })));
      }
      return { key, value, shared:true };
    },
    async delete(key, shared){
      try{ await __persistenceReady; }catch(e){}
      if(!shared){ localStorage.removeItem(key); return { key, deleted:true, shared:false }; }
      await kvDoc(key).delete();
      return { key, deleted:true, shared:true };
    },
    async list(){ return { keys: [] }; }
  };
})();

/* ===== حالة النت والمزامنة ===== */
(function(){
  var pending = 0;
  function barEl(){ return document.getElementById('offlineBar'); }
  function render(){
    var b = barEl(); if(!b) return;
    if(!navigator.onLine){
      b.style.display = 'block';
      b.innerHTML = '📴 مفيش نت — التطبيق شغال من النسخة المحفوظة على الجهاز. أي تعديل بيتحفظ هنا' + (pending ? ' (<b>' + pending + '</b> عملية مستنية الرفع)' : '') + ' وهيروح لوحده أول ما النت يرجع.';
    } else if(pending){
      b.style.display = 'block';
      b.innerHTML = '⏳ فيه <b>' + pending + '</b> عملية مستنية المزامنة…';
    } else {
      b.style.display = 'none'; b.innerHTML = '';
    }
  }
  window.dzPendingWrite = function(){ pending++; render(); };
  window.dzQueued = function(){ if(!navigator.onLine) window.dzPendingWrite(); };
  window.dzSyncNow = function(){
    if(!navigator.onLine){ render(); return; }
    var p;
    try { p = __db.waitForPendingWrites(); } catch(e){ p = null; }
    function done(){
      if(pending){ pending = 0; try{ if(typeof toast === 'function') toast('تمت المزامنة ✅ — كل التعديلات اترفعت'); }catch(e){} }
      render();
    }
    if(p && p.then) p.then(done, done); else done();
  };
  window.addEventListener('offline', render);
  window.addEventListener('online', function(){ setTimeout(window.dzSyncNow, 700); });
  document.addEventListener('DOMContentLoaded', render);
  setInterval(function(){ if(navigator.onLine && pending) window.dzSyncNow(); }, 20000);
})();
