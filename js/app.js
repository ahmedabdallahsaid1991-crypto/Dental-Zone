(function(){
  const SHARED = true;
  const PERSONAL_KEY = 'dz-my-clinic-code';
  // حالة مشتركة بين النواة والوحدات المؤجلة (بتُقرأ/تُكتب من خلال خصائص على window)
  const __dzState = {
    clinicCode: '', users: [], currentUser: null, expenses: [], inventoryItems: [],
    entries: [], doctors: [], patients: [], services: [], editingId: null, cartItems: [],
    queue: [], instructions: [], diaryDay: null,
    ocrState: { active:false, phone:'', applying:false }, photoState: { dataUrl:'', removed:false }, photoLoadToken: 0,
    dzPlanLast: 0
  };
  Object.keys(__dzState).forEach(function(k){
    Object.defineProperty(window, k, { get: function(){ return __dzState[k]; }, set: function(v){ __dzState[k] = v; }, configurable: true });
  });

  // تحميل مكتبة Excel (xlsx) وقت الحاجة بس
  const DZ_XLSX_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
  let dzXlsxPromise = null;
  function dzLoadXlsx(){
    if(typeof XLSX !== 'undefined') return Promise.resolve(XLSX);
    if(dzXlsxPromise) return dzXlsxPromise;
    dzXlsxPromise = new Promise(function(resolve, reject){
      const s = document.createElement('script');
      s.src = DZ_XLSX_CDN; s.async = true;
      s.onload = function(){ if(typeof XLSX !== 'undefined'){ resolve(XLSX); } else { dzXlsxPromise = null; reject(new Error('xlsx')); } };
      s.onerror = function(){ dzXlsxPromise = null; reject(new Error('xlsx')); };
      document.head.appendChild(s);
    });
    return dzXlsxPromise;
  }
  let K = {};
  function buildKeys(){
    window.__firestoreClinicId = clinicCode;
    K = {
      entries:`dz-${clinicCode}-entries`, doctors:`dz-${clinicCode}-doctors`, patients:`dz-${clinicCode}-patients`,
      settings:`dz-${clinicCode}-settings`, labs:`dz-${clinicCode}-labs`, services:`dz-${clinicCode}-services`,
      adjustments:`dz-${clinicCode}-adjustments`, users:`dz-${clinicCode}-users`, audit:`dz-${clinicCode}-audit`,
      notifications:`dz-${clinicCode}-notifications`, expenses:`dz-${clinicCode}-expenses`,
      inventoryItems:`dz-${clinicCode}-inventoryItems`, inventoryTx:`dz-${clinicCode}-inventoryTx`,
      treatmentPlans:`dz-${clinicCode}-treatmentPlans`, visits:`dz-${clinicCode}-visits`, priceHistory:`dz-${clinicCode}-priceHistory`,
      queue:`dz-${clinicCode}-queue`, packages:`dz-${clinicCode}-packages`,
      instructions:`dz-${clinicCode}-instructions`, approvalReqs:`dz-${clinicCode}-approvalReqs`
    };
  }
  function sanitizeClinicCode(raw){
    return (raw||'').toString().trim().replace(/['"\\\/]/g,'').replace(/\s+/g,'-').slice(0,60);
  }

  const SUPERVISOR_EMAIL = 'ahmed.abdallah.said1991@gmail.com';
  const isSupEmail = (email)=> ((email||'')+'').toLowerCase() === SUPERVISOR_EMAIL;
  const PLATFORM_CLINIC_ID = '__platform__';
  const ROLE_LABEL = { manager:'مدير', doctor:'طبيب', reception:'استقبال', purchasing:'مدير مشتريات', inventory:'أمين مخزن', lab:'حساب معمل' };

  // ---------- Cross-clinic KV access (للمشرف العام بس) ----------
  async function getClinicKV(clinicId, key){
    const snap = await __db.collection('clinics').doc(clinicId).collection('kv').doc(key).get();
    if(!snap.exists) return null;
    const data = snap.data();
    if(!data.chunked) return data.value;
    const parts = [];
    for(let i=0;i<data.chunkCount;i++){
      const cs = await __db.collection('clinics').doc(clinicId).collection('kv').doc(key+'__chunk_'+i).get();
      parts.push(cs.exists ? cs.data().part : '');
    }
    return parts.join('');
  }
  async function setClinicKV(clinicId, key, value){
    const ref = __db.collection('clinics').doc(clinicId).collection('kv').doc(key);
    const CHUNK_LIMIT = 700000;
    if(value.length <= CHUNK_LIMIT){
      await ref.set({ chunked:false, value });
    } else {
      const chunks = [];
      for(let i=0;i<value.length;i+=CHUNK_LIMIT) chunks.push(value.slice(i,i+CHUNK_LIMIT));
      await ref.set({ chunked:true, chunkCount:chunks.length });
      await Promise.all(chunks.map((part,i)=>__db.collection('clinics').doc(clinicId).collection('kv').doc(key+'__chunk_'+i).set({ part })));
    }
  }
  const ROLE_TABS = {
    manager: ['dash','add','records','expenses','patients','queue','chat','doctors','labs','prices','inventory','reports','compare','import','users','audit','notifications','approvals'],
    doctor: ['dash','add','records','patients','queue','chat','compare'],
    reception: ['add','records','expenses','patients','queue','chat'],
    purchasing: ['inventory','chat'],
    inventory: ['inventory','chat'],
    lab: ['labportal']
  };
  const PENDING_MANAGER_TABS = ['doctors','labs','prices','users'];
  let auditLog = [];       // [{ts, user, role, action}]
  let notifications = [];  // [{id, ts, message, read}] — تنبيهات للمدير عند تعديل أي عملية
  let inventoryTx = [];    // [{id,itemId,type:'in'|'out',qty,date,note,recordedBy}]
  let visits = [];         // الزيارات الفعلية: {id,patientId,date,time,doctor,procedures,notes,createdBy,createdByUid,createdAt}
  let priceHistory = [];   // سجل تغييرات الأسعار (إضافة فقط): {id,ts,kind,refId,name,oldPrice,newPrice,by,byUid}
  let treatmentPlans = []; // [{id,patientId,patientName,date,doctor,diagnosis,notes,procedures,medications,sessions,paid,createdBy,createdAt}]

  function canManageEntry(e){
    if(!currentUser) return false;
    if(currentUser.role==='manager') return true;
    if(currentUser.role==='doctor') return currentUser.linkedDoctor && e.doctor===currentUser.linkedDoctor;
    return false;
  }
  function askReason(what){
    const r = prompt('اكتب سبب التعديل (مطلوب) — ' + what);
    if(r===null) return null;
    const s = String(r).trim();
    if(!s){ toast('لازم تكتب سبب التعديل'); return ''; }
    return s.slice(0,300);
  }
  function invApplyMoveDelta(rec, sign){
    if(!rec) return;
    const it = inventoryItems.find(x=>x.id===rec.itemId); if(!it) return;
    const q = Number(rec.qty)||0;
    it.qty = Math.round((Number(it.qty)||0) + sign*(rec.type==='in' ? q : -q))*1e6/1e6;
  }
  function allowedTabs(){
    if(!currentUser) return [];
    const pending = currentUser.role==='manager' && currentUser.approved && currentUser.approved!=='approved';
    let tabs;
    if(pending){
      tabs = PENDING_MANAGER_TABS.slice();
    } else {
      tabs = (ROLE_TABS[currentUser.role]||[]).slice();
      // الصلاحيات لكل موديول + المنح المؤقتة (إضافة تابات مسموحة، مش إخفاء تابات الدور)
      GOV_MODULES.forEach(m=>{ if(govPerm(currentUser, m[0])!=='none' && tabs.indexOf(m[0])<0) tabs.push(m[0]); });
      tabs = tabs.filter(t=> govPerm(currentUser, t)!=='none');
    }
    if(isSupEmail(currentUser.email)){
      if(!tabs.includes('approvals')) tabs.push('approvals');
      if(!tabs.includes('clinics')) tabs.push('clinics');
    }
    // بوابة المعمل لحساب المعمل بس — مش للمدير ولا باقي الأدوار
    if(currentUser.role!=='lab'){ const li = tabs.indexOf('labportal'); if(li>=0) tabs.splice(li,1); }
    return tabs;
  }

  async function logAction(action, opts){
    if(currentUser && (currentUser.role==='lab' || currentUser.supervisorView)) return;
    // العيادة لسه مش معتمدة: تسجيل النشاط متعطّل لحد ما المشرف يعتمدها (قواعد قاعدة البيانات بترفض الكتابة وقتها)
    if(currentUser && currentUser.role==='manager' && currentUser.approved && currentUser.approved!=='approved') return;
    opts = opts || {};
    const rec = { id: genId(), ts: new Date().toISOString(), user: currentUser?currentUser.name:'—',
      uid: currentUser?(currentUser.uid||currentUser.id||''):'', role: currentUser?currentUser.role:'', action };
    if(opts.module) rec.module = opts.module;
    if(opts.entity) rec.entity = opts.entity;
    if(opts.before !== undefined) rec.before = opts.before;
    if(opts.after !== undefined) rec.after = opts.after;
    if(opts.reason) rec.reason = opts.reason;
    auditLog.unshift(rec);
    if(auditLog.length>2000) auditLog = auditLog.slice(0,2000);
    await saveColl('audit', true);
  }

  let inactivityTimer = null;
  function resetInactivityTimer(){
    if(inactivityTimer) clearTimeout(inactivityTimer);
    if(!currentUser) return;
    inactivityTimer = setTimeout(()=>{
      logAction('خروج تلقائي بعد فترة خمول');
      logout();
      toast('تم تسجيل الخروج تلقائيًا لعدم النشاط');
    }, 15*60*1000);
  }
  ['click','keydown','touchstart'].forEach(ev=>document.addEventListener(ev, resetInactivityTimer));

  let settings = { me:'' };
  let labsData = { labs:[], items:[], work:[] }; // labs:[{id,name}] items:[{id,labId,name,price}] work:[{id,labId,date,patient,itemId,itemName,qty,unitPrice,total,discPct}]
  let adjustments = [];   // [{id, doctorName, date, amount, note}]

  let selectedPeriod = null;
  let expandedPatients = new Set();
  let expandedLabs = new Set();
  let compareChartObj = null;

  const MONTHS_AR = ['يناير','فبراير','مارس','ابريل','مايو','يونيو','يوليو','اغسطس','سبتمبر','اكتوبر','نوفمبر','ديسمبر'];

  const fmt = n => (Math.round((n||0)*100)/100).toLocaleString('en-US');
  const genId = () => Date.now().toString(36)+Math.random().toString(36).slice(2,7);
  const norm = s => (s||'').toString().trim().replace(/\s+/g,' ').toLowerCase();
  const escapeHtml = s => (s||'').toString().replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const doctorNames = () => doctors.map(d=>d.name);
  const defaultSplits = () => ({ checkup:{doctor:0,me:0,hospital:100}, crown:{doctor:0,me:0,hospital:100} });
  function getSplits(name){
    const d = doctors.find(d=>d.name===name);
    return d && d.splits ? d.splits : defaultSplits();
  }

  let toastTimer = null;
  function toast(msg){
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('show');
    if(toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(()=>t.classList.remove('show'), 2400);
  }

  // ---------- Accounting period (21st -> 20th of next month) ----------
  function periodKeyForDate(dateStr){
    const d = new Date(dateStr+'T00:00:00');
    let year = d.getFullYear(), month = d.getMonth();
    if(d.getDate() < 21){ month -= 1; if(month < 0){ month = 11; year -= 1; } }
    return year + '-' + String(month+1).padStart(2,'0');
  }
  function currentPeriodKey(){
    const t = new Date();
    return periodKeyForDate(t.getFullYear()+'-'+String(t.getMonth()+1).padStart(2,'0')+'-'+String(t.getDate()).padStart(2,'0'));
  }
  function periodLabel(key){
    if(key.startsWith('year:')){ const y=Number(key.slice(5)); return `السنة المحاسبية ${y} (21 يناير ${y} – 20 يناير ${y+1})`; }
    const [y,m] = key.split('-').map(Number);
    let endMonth = m+1, endYear = y;
    if(endMonth>12){ endMonth=1; endYear+=1; }
    return `21 ${MONTHS_AR[m-1]} – 20 ${MONTHS_AR[endMonth-1]} ${endYear}`;
  }
  function shiftPeriodKey(key, delta){
    let [y,m] = key.split('-').map(Number);
    let idx = (y*12 + (m-1)) + delta;
    const ny = Math.floor(idx/12), nm = (idx%12)+1;
    return ny + '-' + String(nm).padStart(2,'0');
  }
  function entriesInPeriod(key){
    if(!key || key==='all') return entries;
    if(key.startsWith('year:')){ const y=key.slice(5); return entries.filter(e=>periodKeyForDate(e.date).startsWith(y+'-')); }
    return entries.filter(e => periodKeyForDate(e.date) === key);
  }
  function labWorkInPeriod(key){
    const counted = labsData.work.filter(isCountedWork);
    if(!key || key==='all') return counted;
    if(key.startsWith('year:')){ const y=key.slice(5); return counted.filter(w=>periodKeyForDate(w.date).startsWith(y+'-')); }
    return counted.filter(w => periodKeyForDate(w.date) === key);
  }
  function adjustmentsInPeriod(key){
    if(!key || key==='all') return adjustments;
    if(key.startsWith('year:')){ const y=key.slice(5); return adjustments.filter(a=>periodKeyForDate(a.date).startsWith(y+'-')); }
    return adjustments.filter(a => periodKeyForDate(a.date) === key);
  }
  function expensesInPeriod(key){
    if(!key || key==='all') return expenses;
    if(key.startsWith('year:')){ const y=key.slice(5); return expenses.filter(x=>periodKeyForDate(x.date).startsWith(y+'-')); }
    return expenses.filter(x => periodKeyForDate(x.date) === key);
  }

  function activeViewName(){
    const v = document.querySelector('.view.active');
    return v ? v.id.replace('view-','') : '';
  }
  // رسم التاب المفتوح بس — التابات التانية بتترسم أول ما تفتحها (أخف على الموبايل)
  function renderActiveView(){
    const name = activeViewName();
    if(name==='dash') renderDashboard();
    else if(name==='records') renderRecords();
    else if(name==='expenses'){ renderExpenseFilterPeriod(); renderExpenses(); }
    else if(name==='inventory') renderInventory();
    else if(name==='patients') renderPatients();
    else if(name==='doctors'){ initPayrollRangeUi(); renderDoctorsSettings(); }
    else if(name==='labs') renderLabs();
    else if(name==='prices') renderServices();
    else if(name==='compare'){ renderCompareRangeOptions(); renderCompareChart(); }
    else if(name==='queue'){ try{ renderDiary(); }catch(e){} }
    else if(name==='users') renderUsers();
    else if(name==='audit') renderAuditLog();
    else if(name==='notifications') renderNotifications();
    else if(name==='approvals'){ renderApprovals(); try{ govRenderApprovalRequests(); }catch(e){} }
    else if(name==='clinics') renderClinics();
    else if(name==='chat'){ renderChat(); }
    else if(name==='labportal') renderLabPortal();
    else if(name==='reports') openReportsTab();
  }
  function renderAll(){
    if(currentUser && currentUser.role==='lab'){ renderLabPortal(); return; }
    renderPeriodSelect(); renderFilterPeriodSelect();
    renderDoctorSelects();
    rebuildPatientDatalist();
    rebuildServicesDatalist();
    try{ govRenderInstructions(); }catch(e){}
    try{ govRenderApprovalRequests(); }catch(e){}
    renderActiveView();   // التاب المفتوح بس — لو دش مفتوح renderActiveView بيرسم الدش
  }

  // ---------- New version check (mobile cache fix) ----------
  const CURRENT_BUILD = (document.querySelector('meta[name="app-build"]')||{}).content || '';
  // علامات قياس سريعة لمراحل الفتح (تظهر في window.__dzT)
  const __dzT = (window.__dzT = window.__dzT || []);
  function dzMark(name){ try{ __dzT.push([name, Math.round(performance.now())]); }catch(e){} }
  dzMark('script');
  let dzLastVerCheck = 0;
  async function checkForNewVersion(){
    try{
      if(document.visibilityState !== 'visible') return;
      const now = Date.now();
      if(now - dzLastVerCheck < 60000) return;   // مش أكتر من مرة كل دقيقة
      // لو الـ service worker القديم لسه هو اللي شغال، نستنى التحديث بدل ما نجيب جزء من الصفحة
      try{
        const ctrl = navigator.serviceWorker && navigator.serviceWorker.controller;
        if(ctrl && ctrl.scriptURL){
          const b = new URL(ctrl.scriptURL).searchParams.get('b') || '';
          if(b && CURRENT_BUILD && b !== CURRENT_BUILD) return;
        }
      }catch(e){}
      dzLastVerCheck = now;
      // نجيب أول 1 كيلو بس من الصفحة (رقم الإصدار في أول سطور) بدل ما ننزل الملف كله (~800 كيلو) كل شوية
      const res = await fetch(location.pathname + '?cb=' + now + '&dznet=1', { cache:'no-store', headers:{ 'Range':'bytes=0-1023' } });
      if(!res.ok) return;
      const txt = await res.text();
      const m = txt.match(/name="app-build" content="([^"]+)"/);
      if(m && CURRENT_BUILD && m[1]!==CURRENT_BUILD) document.getElementById('updateBanner').style.display = 'flex';
    }catch(e){}
  }
  document.getElementById('updateNowBtn').addEventListener('click', ()=>{ location.replace(location.pathname + '?v=' + Date.now()); });
  setTimeout(checkForNewVersion, 4000);
  setInterval(checkForNewVersion, 5*60*1000);
  document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState==='visible') checkForNewVersion(); });
  const footerEl = document.querySelector('.app-footer');
  if(footerEl && CURRENT_BUILD) footerEl.insertAdjacentHTML('beforeend', `<div style="font-size:10px;opacity:.6;margin-top:6px;">إصدار ${CURRENT_BUILD}</div>`);

  // ---------- Doc collections (per-document storage) ----------
  // كل إيصال/مريض/مصروف/صنف/حركة مخزن/خطة/إشعار/سجل نشاط بقى مستند لوحده. الحفظ بيكتب المستندات اللي اتغيّرت بس،
  // فجهازين مش هيمسحوا تحديثات بعض. رصيد المخزن = مجموع حركاته (دفتر إضافة فقط)، فمفيش فقد تحديثات على الرصيد.
  let docMode = false;          // true = البيانات في مستندات منفصلة (علامة docsMigrated على مستند العيادة)
  let docsAttached = false;
  let servicesInDocs = false;   // قائمة الخدمات في مستندات منفصلة (علامة servicesDocs على مستند العيادة)
  const docSnap = {};           // collection -> { id: json } (آخر نسخة معروفة على السيرفر)
  const docUnsubs = {};
  const docChain = {};          // سلسلة حفظ لكل مجموعة عشان العمليات ما تتداخلش
  const DOC_COLLECTIONS = {
    entries:       { arr:()=>entries,        set:v=>{ entries = v; },        blob:()=>K.entries },
    patients:      { arr:()=>patients,       set:v=>{ patients = v; },       blob:()=>K.patients },
    expenses:      { arr:()=>expenses,       set:v=>{ expenses = v; },       blob:()=>K.expenses },
    invItems:      { arr:()=>inventoryItems, set:v=>{ inventoryItems = v; }, blob:()=>K.inventoryItems, strip:['qty'] },
    invTx:         { arr:()=>inventoryTx,    set:v=>{ inventoryTx = v; },    blob:()=>K.inventoryTx },
    plans:         { arr:()=>treatmentPlans, set:v=>{ treatmentPlans = v; }, blob:()=>K.treatmentPlans },
    services:      { arr:()=>services,       set:v=>{ services = v; },       blob:()=>K.services },
    visits:        { arr:()=>visits,         set:v=>{ visits = v; },         blob:()=>K.visits },
    priceHistory:  { arr:()=>priceHistory,   set:v=>{ priceHistory = v; },   blob:()=>K.priceHistory, byTs:true, limit:500, noDelete:true },
    notifications: { arr:()=>notifications,  set:v=>{ notifications = v; },  blob:()=>K.notifications, byTs:true, limit:200, noDelete:true },
    audit:         { arr:()=>auditLog,       set:v=>{ auditLog = v; },       blob:()=>K.audit,         byTs:true, limit:2000, noDelete:true },
    queue:         { arr:()=>queue,          set:v=>{ queue = v; },          blob:()=>K.queue },
    packages:      { arr:()=>pkgList,        set:v=>{ pkgList = v; },        blob:()=>K.packages },
    instructions:  { arr:()=>instructions,   set:v=>{ instructions = v; },   blob:()=>K.instructions, byTs:true, limit:100 },
    approvalReqs:  { arr:()=>approvalReqs,   set:v=>{ approvalReqs = v; },   blob:()=>K.approvalReqs, byTs:true, limit:300 }
  };
  function readableDocCollections(){
    const role = currentUser ? currentUser.role : '';
    if(role==='manager') return (currentUser.approved && currentUser.approved!=='approved') ? ['services'] : Object.keys(DOC_COLLECTIONS);
    if(role==='doctor' || role==='reception') return ['entries','patients','expenses','plans','services','visits','queue','packages','instructions'];
    if(role==='inventory' || role==='purchasing') return ['invItems','invTx'];
    return [];
  }
  function docOut(spec, o){
    const d = JSON.parse(JSON.stringify(o));
    (spec.strip||[]).forEach(k=>{ delete d[k]; });
    return d;
  }
  function sortDocArr(name, arr){
    const spec = DOC_COLLECTIONS[name];
    if(spec.byTs) arr.sort((a,b)=> (b.ts||'') > (a.ts||'') ? 1 : ((b.ts||'') < (a.ts||'') ? -1 : 0));
    else arr.sort((a,b)=> (b._c||0) - (a._c||0));
  }
  function recomputeInventoryQty(){
    const sums = {};
    inventoryTx.forEach(t=>{ sums[t.itemId] = (sums[t.itemId]||0) + (t.type==='in' ? Number(t.qty) : -Number(t.qty)); });
    inventoryItems.forEach(it=>{ it.qty = Math.round((sums[it.id]||0)*1e6)/1e6; });
  }

  // ---------- قراءة أولية سريعة لكل مجموعات المستندات من نسخة بدون كاش محلي ----------
  // أول فتح للتطبيق (الكاش المحلي فاضي) كان Firestore SDK بياخد ~10–25 ث يكتب آلاف المستندات في الكاش المحلي
  // قبل ما يعرضها. هنا بنقرا كل المجموعات من تطبيق Firebase تاني (كاش في الذاكرة بس) بنفس حساب المستخدم
  // الحالي (نفس قواعد الأمان)، فالتطبيق يظهر بسرعة. وبعد أول رسم بنربط listeners العادية (بكاش Firestore
  // المحلي والمزامنة اللحظية) بتاعتهم في الخلفية.
  const DZ_BIG_DOCS = ['entries', 'patients', 'audit'];
  let dzFastDb = null, dzFastAuth = null;
  async function dzFastFirestore(){
    if(!dzFastDb){
      const app = (firebase.apps || []).find(a => a.name === 'DZFast') || firebase.initializeApp(firebaseConfig, 'DZFast');
      dzFastAuth = firebase.auth(app);
      try{ await dzFastAuth.setPersistence(firebase.auth.Auth.Persistence.NONE); }catch(e){}
      dzFastDb = firebase.firestore(app);
      try{ dzFastDb.settings({ experimentalForceLongPolling: true, merge:true }); }catch(e){}
    }
    const me = __auth.currentUser;
    if(me && (!dzFastAuth.currentUser || dzFastAuth.currentUser.uid !== me.uid)){
      await dzFastAuth.updateCurrentUser(me);
      try{ await dzFastAuth.currentUser.getIdToken(); }catch(e){}
      await new Promise(r => setTimeout(r, 150));
    }
    return dzFastDb;
  }
  let coldPrefetchActive = false;
  async function prefetchColdDocs(onProgress){
    if(!docMode || !currentUser) return;
    const names = readableDocCollections().filter(n => DZ_BIG_DOCS.includes(n) && (n!=='services' || servicesInDocs));
    if(!names.length) return;
    coldPrefetchActive = true;
    try{
      const fdb = await dzFastFirestore();
      const fclinic = fdb.collection('clinics').doc(clinicCode);
      // كل مجموعة تظهر أول ما توصل لوحدها (العمليات أهم من السجل)
      names.sort((a,b)=> (a==='entries'?0:1) - (b==='entries'?0:1));
      await Promise.all(names.map(async n => {
        let arr = null;
        try{
          const spec = DOC_COLLECTIONS[n];
          let q = fclinic.collection(n);
          if(spec.limit) q = q.orderBy('ts','desc').limit(spec.limit);
          const snap = await q.get();
          arr = snap.docs.map(d => Object.assign({ id:d.id }, d.data()));
        }
        catch(e){ console.warn('fast prefetch', n, e); }
        if(!arr || !currentUser) return;
        const spec = DOC_COLLECTIONS[n];
        sortDocArr(n, arr);
        docSnap[n] = {};
        arr.forEach(o => { docSnap[n][o.id] = JSON.stringify(docOut(spec, o)); });
        spec.set(arr);
        dzMark('prefetch:' + n);
        if(typeof onProgress === 'function'){ try{ onProgress(n); }catch(e){} }
      }));
    }catch(e){ console.warn('prefetchColdDocs', e); }
    finally{ coldPrefetchActive = false; }
  }

  function attachDocCollection(name){
    return new Promise(resolve=>{
      const spec = DOC_COLLECTIONS[name];
      let first = true;
      let q = clinicRef().collection(name);
      if(spec.limit) q = q.orderBy('ts','desc').limit(spec.limit);
      docUnsubs[name] = q.onSnapshot(snap=>{
        if(first){
          first = false;
          const arr = []; docSnap[name] = {};
          snap.docs.forEach(d=>{ const o = Object.assign({ id:d.id }, d.data()); arr.push(o); docSnap[name][d.id] = JSON.stringify(docOut(spec, o)); });
          sortDocArr(name, arr); spec.set(arr);
          resolve(); return;
        }
        let changed = false;
        snap.docChanges().forEach(ch=>{
          if(ch.doc.metadata.hasPendingWrites) return;      // ده تغييرنا إحنا
          const arr = spec.arr(); const id = ch.doc.id;
          const idx = arr.findIndex(x=>x.id===id);
          if(ch.type==='removed'){ if(idx>-1) arr.splice(idx,1); delete docSnap[name][id]; changed = true; return; }
          const o = Object.assign({ id }, ch.doc.data());
          if(idx>-1) arr[idx] = o; else arr.push(o);
          docSnap[name][id] = JSON.stringify(docOut(spec, o));
          changed = true;
        });
        if(changed){
          sortDocArr(name, spec.arr());
          if(name==='invItems' || name==='invTx') recomputeInventoryQty();
          scheduleRemoteRefresh('docs');
        }
      }, err=>{ console.warn('docs listener', name, err); resolve(); });
    });
  }
  function detachDocs(){
    Object.keys(docUnsubs).forEach(n=>{ try{ docUnsubs[n](); }catch(e){} delete docUnsubs[n]; });
    docsAttached = false;
  }
  let docsAttachP = null;
  let deferDocsOnNextAttach = false;
  let deferredDocNames = [];
  let onDeferredDocsAttached = null;
  function attachAllDocs(){
    if(docsAttachP) return docsAttachP;
    docsAttachP = (async function(){
      detachDocs();
      const allNames = readableDocCollections().filter(n=> n!=='services' || servicesInDocs);
      const deferred = deferDocsOnNextAttach ? allNames.filter(n => DZ_BIG_DOCS.includes(n)) : [];
      deferDocsOnNextAttach = false;
      const names = allNames.filter(n => !deferred.includes(n));
      deferredDocNames = deferred;
      Object.keys(DOC_COLLECTIONS).forEach(n=>{ if(n==='services' && !servicesInDocs) return; if(!names.includes(n) && !deferred.includes(n)){ DOC_COLLECTIONS[n].set([]); docSnap[n] = {}; } });
      await Promise.all(names.map(attachDocCollection));
      recomputeInventoryQty();
      docsAttached = true;
    })().catch(function(e){ console.warn('attachAllDocs', e); }).then(function(){ docsAttachP = null; });
    return docsAttachP;
  }
  // ربط listeners كل مجموعات المستندات اللي اتأجلت بعد أول رسم للتطبيق (كاش Firestore المحلي + المزامنة اللحظية)
  function attachDeferredDocsNow(){
    if(!docMode || !deferredDocNames.length) return Promise.resolve();
    const allowed = readableDocCollections();
    const names = deferredDocNames.filter(n => allowed.includes(n) && (n!=='services' || servicesInDocs));
    deferredDocNames = [];
    return Promise.all(names.map(n => {
      if(docUnsubs[n]){ try{ docUnsubs[n](); }catch(e){} delete docUnsubs[n]; }
      return attachDocCollection(n);
    })).then(function(){
      recomputeInventoryQty();
      if(typeof onDeferredDocsAttached === 'function'){ try{ onDeferredDocsAttached(); }catch(e){ console.warn(e); } }
    }).catch(function(e){ console.warn('attachDeferredDocs', e); });
  }
  function saveCollection(name, quiet){
    if(currentUser && currentUser.supervisorView){ if(!quiet) toast('وضع المتابعة — القراءة فقط'); return Promise.resolve(false); }
    const spec = DOC_COLLECTIONS[name];
    const run = async ()=>{
      try{
        const col = clinicRef().collection(name);
        const arr = spec.arr();
        const snap = docSnap[name] || (docSnap[name] = {});
        const base = Date.now();
        const ops = []; const seen = new Set();
        arr.forEach((o,i)=>{
          if(!o.id) o.id = genId();
          if(!spec.byTs && !o._c) o._c = base - i;
          seen.add(o.id);
          const data = docOut(spec, o); const j = JSON.stringify(data);
          if(snap[o.id]!==j) ops.push({ t:'set', ref: col.doc(o.id), data, id:o.id, j });
        });
        if(!spec.noDelete){
          Object.keys(snap).forEach(id=>{ if(!seen.has(id)) ops.push({ t:'del', ref: col.doc(id), id }); });
        }
        for(let i=0;i<ops.length;i+=400){
          const part = ops.slice(i, i+400);
          const batch = __db.batch();
          part.forEach(o=>{ if(o.t==='set') batch.set(o.ref, o.data); else batch.delete(o.ref); });
          await batch.commit(); try{ window.dzQueued && window.dzQueued(); }catch(e){}
          part.forEach(o=>{ if(o.t==='set') snap[o.id] = o.j; else delete snap[o.id]; });
        }
        return true;
      }catch(e){
        console.error('saveCollection', name, e);
        const denied = e && (e.code==='permission-denied' || /permission/i.test(String(e.message||'')));
        if(!quiet) toast(denied ? 'تعذر الحفظ — قواعد قاعدة البيانات بتمنع العملية دي' : 'تعذر الحفظ — التغيير ما اتسجلش. راجع الاتصال أو الصلاحيات');
        return false;
      }
    };
    docChain[name] = (docChain[name] || Promise.resolve()).then(run, run);
    return docChain[name];
  }
  async function saveColl(name, quiet){
    if(currentUser && currentUser.supervisorView){ if(!quiet) toast('وضع المتابعة — القراءة فقط'); return false; }
    const __blk2 = govWriteBlocked(GOV_KEY_MODULE[name] || '');
    if(__blk2){ if(!quiet) toast(__blk2); return false; }
    if(docMode) return saveCollection(name, quiet);
    const spec = DOC_COLLECTIONS[name];
    return saveBlob(spec.blob(), spec.arr(), quiet);
  }

  // ----- ترحيل من النص الكامل إلى مستندات -----
  // ترتيب الأمان: (١) كتابة كل المستندات (٢) علامة docsMigrated على مستند العيادة (٣) التحويل. أي فشل قبل العلامة = العيادة تفضل زي ما هي.
  async function migrateDocs(){
    if(!memberMode || docMode || !currentUser || currentUser.role!=='manager') return false;
    if(currentUser.approved && currentUser.approved!=='approved') return false;
    let stage = 'read';
    try{
      const data = {};
      for(const name of Object.keys(DOC_COLLECTIONS)){
        const r = await window.storage.get(DOC_COLLECTIONS[name].blob(), SHARED);
        data[name] = r ? JSON.parse(r.value) : [];
      }
      const base = Date.now();
      Object.keys(data).forEach(name=>{
        const spec = DOC_COLLECTIONS[name];
        data[name].forEach((o,i)=>{ if(!o.id) o.id = genId() + String(i); if(!spec.byTs && !o._c) o._c = base - i; });
      });
      // المخزن: نتأكد إن مجموع الحركات = رصيد كل صنف (بنضيف حركة تسوية لو فيه فرق)
      const sums = {};
      data.invTx.forEach(t=>{ sums[t.itemId] = (sums[t.itemId]||0) + (t.type==='in' ? Number(t.qty) : -Number(t.qty)); });
      const today = govToday(); let adj = 0;
      data.invItems.forEach(it=>{
        const diff = Math.round(((Number(it.qty)||0) - (sums[it.id]||0))*1e6)/1e6;
        if(Math.abs(diff) > 1e-9){
          data.invTx.unshift({ id: genId() + 'a' + adj, _c: base + 1 + adj, itemId: it.id, type: diff>0?'in':'out', qty: Math.abs(diff), date: today, note:'رصيد/تسوية عند ترحيل المخزن', recordedBy:'النظام' });
          adj++;
        }
      });
      stage = 'write';
      for(const name of Object.keys(DOC_COLLECTIONS)){
        const spec = DOC_COLLECTIONS[name]; const col = clinicRef().collection(name);
        const ids = new Set(data[name].map(o=>o.id));
        const ops = data[name].map(o=>({ t:'set', ref: col.doc(o.id), data: docOut(spec, o) }));
        const ex = await col.get();                         // بقايا محاولة سابقة ناقصة
        ex.docs.forEach(d=>{ if(!ids.has(d.id)) ops.push({ t:'del', ref: d.ref }); });
        for(let i=0;i<ops.length;i+=400){
          const batch = __db.batch();
          ops.slice(i, i+400).forEach(o=>{ if(o.t==='set') batch.set(o.ref, o.data); else batch.delete(o.ref); });
          await batch.commit(); try{ window.dzQueued && window.dzQueued(); }catch(e){}
        }
      }
      stage = 'flag';
      await clinicRef().update({ docsMigrated:true, servicesDocs:true, docsMigratedAt: new Date().toISOString() });
      stage = 'switch';
      docMode = true; servicesInDocs = true;
      await attachAllDocs();
      logAction('ترحيل البيانات (إيصالات، مرضى، مصروفات، مخزن، خطط) لمستندات منفصلة');
      toast('تم ترحيل البيانات لمستندات منفصلة ✅');
      return true;
    }catch(e){
      console.error('docs migration failed at stage', stage, e);
      docMode = false; servicesInDocs = false; detachDocs();
      toast('تعذر ترحيل البيانات (مرحلة: ' + stage + ') — بياناتك سليمة وهتفضل شغالة زي ما هي');
      return false;
    }
  }
  // ترحيل قائمة الخدمات فقط (للعيادات اللي اتحوّلت قبل كده): بيحمي الأسعار بقاعدة تمنع تغيير السعر من غير سجل
  async function migrateServicesToDocs(){
    if(!memberMode || !docMode || servicesInDocs || !currentUser || currentUser.role!=='manager') return false;
    if(currentUser.approved && currentUser.approved!=='approved') return false;
    let stage = 'read';
    try{
      const r = await window.storage.get(K.services, SHARED);
      const arr = r ? JSON.parse(r.value) : [];
      const base = Date.now();
      arr.forEach((o,i)=>{ if(!o.id) o.id = genId() + 's' + i; if(!o._c) o._c = base - i; });
      stage = 'write';
      const col = clinicRef().collection('services');
      const ex = await col.get();                                  // بقايا محاولة سابقة: نمسحها الأول عشان قاعدة السعر ما تعترضش
      const runBatches = async ops=>{ for(let i=0;i<ops.length;i+=400){ const b = __db.batch(); ops.slice(i,i+400).forEach(o=>{ if(o.t==='set') b.set(o.ref,o.data); else b.delete(o.ref); }); await b.commit(); try{ window.dzQueued && window.dzQueued(); }catch(e){} } };
      await runBatches(ex.docs.map(d=>({ t:'del', ref:d.ref })));
      await runBatches(arr.map(o=>({ t:'set', ref: col.doc(o.id), data: docOut(DOC_COLLECTIONS.services, o) })));
      stage = 'flag';
      await clinicRef().update({ servicesDocs:true, servicesMigratedAt: new Date().toISOString() });
      stage = 'switch';
      servicesInDocs = true;
      await attachDocCollection('services');
      logAction('ترحيل قائمة الخدمات لمستندات منفصلة');
      toast('تم ترحيل قائمة الخدمات ✅ — الأسعار بقت محمية بسجل التغييرات');
      return true;
    }catch(e){
      console.error('services migration failed at', stage, e);
      servicesInDocs = false;
      toast('تعذر ترحيل الخدمات (مرحلة: ' + stage + ') — قائمتك سليمة');
      return false;
    }
  }
  // ---------- /Doc collections ----------

  // ---------- Members + labs persistence (Firestore documents) ----------
  let memberMode = false;   // true = العيادة اتحوّلت لنظام العضوية ومستندات المعامل
  let membersSnap = {};     // uid -> json (آخر نسخة اتحفظت)
  let labsSnap = {};        // docPath -> json أو 'f' (آخر نسخة اتحفظت)
  const attCache = {};      // attachmentId -> dataUrl
  const ATT_PART = 700000;
  const clinicRef = ()=> __db.collection('clinics').doc(clinicCode);
  const labsCol = ()=> clinicRef().collection('labs');
  const cleanJson = o => JSON.parse(JSON.stringify(o));
  function isCountedWork(w){ return w.approval!=='pending' && w.approval!=='rejected'; }

  function memberData(u){
    const d = { uid:u.uid, name:u.name||'', email:u.email||'', role:u.role, linkedDoctor:u.linkedDoctor||'' };
    if(u.labId) d.labId = u.labId;
    if(u.approved) d.approved = u.approved;
    if(u.autoEmail) d.autoEmail = true;
    if(u.createdAt) d.createdAt = u.createdAt;
    if(u.sessionEpoch) d.sessionEpoch = u.sessionEpoch;
    return d;
  }
  // قراءة مستند: من الكاش المحلي الأول للفتح السريع، ولو مش موجود من السيرفر
  async function docCachedGet(ref){
    try{
      const c = await ref.get({ source:'cache' });
      if(c && c.exists) return c;
    }catch(e){}
    try{ return await ref.get(); }catch(e){ return null; }
  }
  async function readMemberDoc(uid){
    try{
      const d = await docCachedGet(clinicRef().collection('members').doc(uid));
      return (d && d.exists) ? Object.assign({ id:uid, uid }, d.data()) : null;
    }catch(e){ return null; }
  }
  async function fetchUsersFor(){
    if(!memberMode) return fetchLegacyUsers();
    if(currentUser && currentUser.role==='manager'){
      try{
        const snap = await clinicRef().collection('members').get();
        const arr = snap.docs.map(d=>Object.assign({ id:d.id, uid:d.id }, d.data()));
        membersSnap = {};
        arr.forEach(u=>{ membersSnap[u.uid] = JSON.stringify(cleanJson(memberData(u))); });
        return arr;
      }catch(e){ console.warn(e); }
    }
    return currentUser ? [currentUser] : [];
  }
  async function saveUsers(){
    if(currentUser && currentUser.supervisorView){ toast('وضع المتابعة — القراءة فقط'); return false; }
    let ok = true;
    if(memberMode){
      try{
        const base = clinicRef().collection('members');
        const batch = __db.batch(); let n = 0;
        users.forEach(u=>{
          const data = cleanJson(memberData(u));
          if(membersSnap[u.uid]!==JSON.stringify(data)){ batch.set(base.doc(u.uid), data); n++; }
        });
        Object.keys(membersSnap).forEach(uid=>{ if(!users.some(u=>u.uid===uid)){ batch.delete(base.doc(uid)); n++; } });
        if(n){ await batch.commit(); try{ window.dzQueued && window.dzQueued(); }catch(e){} }
        membersSnap = {};
        users.forEach(u=>{ membersSnap[u.uid] = JSON.stringify(cleanJson(memberData(u))); });
      }catch(e){ console.error(e); ok = false; toast('تعذر حفظ المستخدمين — راجع الصلاحيات'); }
    }
    try{ await window.storage.set(K.users, JSON.stringify(users), SHARED); }
    catch(e){ if(!memberMode){ console.error(e); ok = false; } }
    return ok;
  }

  // ----- labs -----
  function labDocContent(lab){
    return {
      name: lab.name||'', doctorList: lab.doctorList||[], lastActivityAt: lab.lastActivityAt||'',
      items: labsData.items.filter(i=>i.labId===lab.id).map(i=>({ id:i.id, name:i.name, price:i.price })),
      attachments: (lab.attachments||[]).map(a=>({ id:a.id, name:a.name, mime:a.mime||'', size:a.size||0, uploadedAt:a.uploadedAt||'', parts: Math.max(1, Math.ceil((a.dataUrl||'').length/ATT_PART)) }))
    };
  }
  async function loadLabsData(keepOnError){
    const empty = ()=>({ labs:[], items:[], work:[], invoices:[], payments:[] });
    if(!memberMode){
      try{ const r = await window.storage.get(K.labs, SHARED); labsData = r ? JSON.parse(r.value) : empty(); }
      catch(e){ if(!keepOnError) labsData = empty(); }
      if(!labsData.invoices) labsData.invoices = [];
      if(!labsData.payments) labsData.payments = [];
      return;
    }
    const role0 = currentUser ? currentUser.role : '';
    if(!['manager','doctor','lab'].includes(role0)){ labsData = empty(); labsSnap = {}; return; }
    const data = empty();
    const snap = {};
    try{
      const role = currentUser ? currentUser.role : '';
      const isLab = role==='lab', isMgr = role==='manager';
      let labDocs = [];
      if(isLab){ const d = await labsCol().doc(currentUser.labId).get(); labDocs = d.exists ? [d] : []; }
      else labDocs = (await labsCol().get()).docs;
      // نجيب أعمال/مدفوعات/فواتير/مرفقات كل معمل بالتوازي بدل واحد ورا التاني
      const perLab = await Promise.all(labDocs.map(async d=>{
        const ld = d.data();
        const atts = isMgr ? (ld.attachments||[]) : [];
        const [ws, ps, is, attList] = await Promise.all([
          d.ref.collection('work').get(),
          isMgr ? d.ref.collection('payments').get() : Promise.resolve(null),
          isMgr ? d.ref.collection('invoices').get() : Promise.resolve(null),
          Promise.all(atts.map(async a=>{
            let dataUrl = attCache[a.id];
            if(!dataUrl){
              const parts = await Promise.all(Array.from({ length:(a.parts||1) }, (_,i)=> d.ref.collection('files').doc(a.id+'__'+i).get()));
              dataUrl = parts.map(pd=> pd.exists ? (pd.data().part||'') : '').join('');
              attCache[a.id] = dataUrl;
            }
            return { id:a.id, name:a.name, mime:a.mime, size:a.size, uploadedAt:a.uploadedAt, dataUrl };
          }))
        ]);
        return { d, ld, ws, ps, is, attList };
      }));
      for(const { d, ld, ws, ps, is, attList } of perLab){
        const lab = { id:d.id, name:ld.name||'', doctorList: ld.doctorList||[], lastActivityAt: ld.lastActivityAt||'', attachments: [] };
        (ld.items||[]).forEach(i=>data.items.push({ id:i.id, labId:d.id, name:i.name, price:i.price }));
        attList.forEach(a=>lab.attachments.push(a));
        data.labs.push(lab);
        ws.docs.forEach(x=>data.work.push(Object.assign({ id:x.id, labId:d.id }, x.data())));
        if(isMgr){
          ps.docs.forEach(x=>data.payments.push(Object.assign({ id:x.id, labId:d.id }, x.data())));
          is.docs.forEach(x=>data.invoices.push(Object.assign({ id:x.id, labId:d.id }, x.data())));
        }
      }
      labsData = data;
      data.labs.forEach(l=>{
        if(!isLab) snap[labsCol().doc(l.id).path] = JSON.stringify(labDocContent(l));
        (l.attachments||[]).forEach(a=>{ const n = Math.max(1, Math.ceil((a.dataUrl||'').length/ATT_PART)); for(let i=0;i<n;i++) snap[labsCol().doc(l.id).collection('files').doc(a.id+'__'+i).path] = 'f'; });
      });
      data.work.forEach(w=>{ snap[labsCol().doc(w.labId).collection('work').doc(w.id).path] = JSON.stringify(cleanJson(w)); });
      data.invoices.forEach(v=>{ snap[labsCol().doc(v.labId).collection('invoices').doc(v.id).path] = JSON.stringify(cleanJson(v)); });
      data.payments.forEach(v=>{ snap[labsCol().doc(v.labId).collection('payments').doc(v.id).path] = JSON.stringify(cleanJson(v)); });
      labsSnap = snap;
    }catch(e){
      console.error(e);
      if(!keepOnError){ toast('تعذر تحميل بيانات المعامل'); labsData = empty(); }
    }
  }

  async function saveLabs(opts){
    opts = (opts && typeof opts==='object' && !opts.target) ? opts : {};
    if(!memberMode){
      try{ await window.storage.set(K.labs, JSON.stringify(labsData), SHARED); return true; }
      catch(e){ console.error(e); toast('تعذر الحفظ — التغيير ما اتسجلش'); if(!opts.noReload){ try{ await loadLabsData(true); }catch(_){} } return false; }
    }
    try{
      const role = currentUser ? currentUser.role : '';
      const isLab = role==='lab';
      const base = labsCol();
      const stamp = new Date().toISOString();
      const ops = [];
      const want = new Set();
      const touched = new Set();

      labsData.work.forEach(w=>{
        const ref = base.doc(w.labId).collection('work').doc(w.id);
        want.add(ref.path);
        const data = cleanJson(w); const j = JSON.stringify(data);
        if(labsSnap[ref.path]!==j){ ops.push({ t:'set', ref, data, path:ref.path, j }); touched.add(w.labId); }
      });
      if(!isLab){
        (labsData.payments||[]).forEach(v=>{
          const ref = base.doc(v.labId).collection('payments').doc(v.id);
          want.add(ref.path);
          const data = cleanJson(v); const j = JSON.stringify(data);
          if(labsSnap[ref.path]!==j){ ops.push({ t:'set', ref, data, path:ref.path, j }); touched.add(v.labId); }
        });
        (labsData.invoices||[]).forEach(v=>{
          const ref = base.doc(v.labId).collection('invoices').doc(v.id);
          want.add(ref.path);
          const data = cleanJson(v); const j = JSON.stringify(data);
          if(labsSnap[ref.path]!==j){ ops.push({ t:'set', ref, data, path:ref.path, j }); touched.add(v.labId); }
        });
        labsData.labs.forEach(lab=>{
          const labRef = base.doc(lab.id);
          want.add(labRef.path);
          if(role==='manager') lab.doctorList = doctorNames();
          (lab.attachments||[]).forEach(a=>{
            const n = Math.max(1, Math.ceil((a.dataUrl||'').length/ATT_PART));
            for(let i=0;i<n;i++){
              const fref = labRef.collection('files').doc(a.id+'__'+i);
              want.add(fref.path);
              if(!labsSnap[fref.path]){ ops.push({ t:'set', ref:fref, data:{ part:(a.dataUrl||'').slice(i*ATT_PART,(i+1)*ATT_PART) }, path:fref.path, j:'f' }); touched.add(lab.id); }
            }
            attCache[a.id] = a.dataUrl;
          });
        });
      }
      // deletions
      Object.keys(labsSnap).forEach(p=>{
        if(want.has(p)) return;
        if(isLab && p.indexOf('/work/')<0) return;
        const m = p.match(/labs\/([^\/]+)\//); if(m) touched.add(m[1]);
        ops.push({ t:'del', ref:__db.doc(p), path:p });
      });
      // lab docs (after touched is known)
      if(!isLab){
        labsData.labs.forEach(lab=>{
          if(touched.has(lab.id)) lab.lastActivityAt = stamp;
          const data = cleanJson(labDocContent(lab)); const j = JSON.stringify(data);
          const ref = base.doc(lab.id);
          if(labsSnap[ref.path]!==j) ops.push({ t:'set', ref, data, path:ref.path, j });
        });
      } else {
        touched.forEach(id=>{ ops.push({ t:'upd', ref: base.doc(id), data:{ lastActivityAt: stamp }, path:null }); });
      }
      // تنفيذ على دفعات
      for(let i=0;i<ops.length;i+=400){
        const batch = __db.batch();
        ops.slice(i,i+400).forEach(o=>{
          if(o.t==='set') batch.set(o.ref, o.data);
          else if(o.t==='upd') batch.update(o.ref, o.data);
          else batch.delete(o.ref);
        });
        await batch.commit(); try{ window.dzQueued && window.dzQueued(); }catch(e){}
      }
      ops.forEach(o=>{
        if(o.t==='set') labsSnap[o.path] = o.j;
        else if(o.t==='del') delete labsSnap[o.path];
      });
      return true;
    }catch(e){
      console.error(e);
      toast('تعذر حفظ بيانات المعامل — التغيير ما اتسجلش. راجع الاتصال أو الصلاحيات');
      if(!opts.noReload){ try{ await loadLabsData(true); }catch(_){} }
      return false;
    }
  }

  // ----- migration of a legacy clinic -----
  // يسجّل مسارات مستندات المعامل الموجودة فعلًا (لو فيه بقايا من محاولة سابقة) عشان الحفظ يمسح الزايد
  async function seedLabsSnapFromServer(){
    const snap = {};
    const labs = await labsCol().get();
    for(const d of labs.docs){
      snap[d.ref.path] = 'stale';
      for(const sub of ['work','invoices']){
        const s = await d.ref.collection(sub).get();
        s.docs.forEach(x=>{ snap[x.ref.path] = 'stale'; });
      }
      const fs = await d.ref.collection('files').get();
      fs.docs.forEach(x=>{ snap[x.ref.path] = ''; });   // فاضي = يتكتب من جديد لو مطلوب، ويتمسح لو مش مطلوب
    }
    return snap;
  }
  // ترتيب الترحيل: (١) مستند العيادة بعلامة labsMigrated=false  (٢) بيانات المعامل  (٣) العلامة تبقى true  (٤) الأعضاء في الآخر
  // مستند العضو بيتكتب أخيرًا، فوجوده معناه إن الترحيل كمل.
  async function migrateClinicToMembers(){
    if(memberMode || !currentUser || currentUser.role!=='manager') return false;
    let stage = 'start';
    try{
      const rootRef = clinicRef();
      const root = await rootRef.get();
      if(!root.exists) await rootRef.set({ ownerUid: currentUser.uid, createdAt: new Date().toISOString(), migrationVersion: 2, labsMigrated: false });
      stage = 'labs';
      memberMode = true; membersSnap = {};
      labsSnap = await seedLabsSnapFromServer();
      const ok = await saveLabs({ noReload:true });
      if(!ok) throw new Error('labs-save-failed');
      stage = 'flag';
      await rootRef.update({ labsMigrated:true, migratedAt: new Date().toISOString() });
      stage = 'members';
      const all = users.length ? users : [currentUser];
      const ordered = [currentUser].concat(all.filter(u=>u.uid!==currentUser.uid));
      const base = rootRef.collection('members');
      for(const u of ordered){ await base.doc(u.uid).set(cleanJson(memberData(u))); }
      ordered.forEach(u=>{ membersSnap[u.uid] = JSON.stringify(cleanJson(memberData(u))); });
      logAction('ترحيل العيادة لنظام العضوية ومستندات المعامل');
      toast('تم تحويل العيادة لنظام الأمان الجديد ✅');
      return true;
    }catch(e){
      console.error('migration failed at stage', stage, e);
      memberMode = false; membersSnap = {}; labsSnap = {};
      toast('تعذر ترحيل العيادة (مرحلة: ' + stage + ') — هتفضل شغالة بالنظام القديم وبياناتك سليمة');
      return false;
    }
  }
  async function syncMissingMembers(){
    if(!memberMode || !currentUser || currentUser.role!=='manager') return 0;
    const legacy = await fetchLegacyUsers();
    const have = new Set(users.map(u=>u.uid));
    const miss = legacy.filter(u=>u.uid && !have.has(u.uid));
    if(!miss.length) return 0;
    miss.forEach(u=>users.push(Object.assign({}, u)));
    return (await saveUsers()) ? miss.length : -1;
  }
  function refreshSecurityStatus(){
    const el = document.getElementById('securityStatus');
    if(!el) return;
    if(!currentUser || currentUser.role!=='manager'){ el.style.display = 'none'; return; }
    el.style.display = 'block';
    if(!memberMode){
      el.innerHTML = `⚠️ العيادة لسه على النظام القديم. <button class="btn-mini gold" id="migrateNowBtn" style="margin-right:8px;">ترحيل الآن</button>`;
      const b = document.getElementById('migrateNowBtn');
      if(b) b.addEventListener('click', async ()=>{
        b.disabled = true;
        const ok = await migrateClinicToMembers();
        if(ok){ users = await fetchUsersFor(); await loadData({ kv:false }); renderAll(); applyRolePermissions(); startRealtimeSync(); }
        refreshSecurityStatus();
      });
      return;
    }
    const approvedMgr = !(currentUser.approved && currentUser.approved!=='approved');
    el.innerHTML = `✅ العيادة على نظام الأمان الجديد (${users.length} عضو).` + (docMode
      ? `<br>✅ البيانات محفوظة في مستندات منفصلة (مفيش فقد تحديثات بين الأجهزة).`
      : (approvedMgr ? `<br>📦 البيانات لسه في الشكل القديم (جهازين ممكن يمسحوا تحديثات بعض). <button class="btn-mini gold" id="migrateDocsBtn" style="margin-right:8px;">ترحيل البيانات الآن</button>` : ''));
    if(docMode && !servicesInDocs && approvedMgr){
      el.innerHTML += `<br>🔒 قائمة الخدمات لسه في الشكل القديم (قاعدة منع تغيير السعر من غير سجل مش مفعّلة). <button class="btn-mini gold" id="migrateSvcBtn" style="margin-right:8px;">ترحيل الخدمات الآن</button>`;
    }
    const msb = document.getElementById('migrateSvcBtn');
    if(msb) msb.addEventListener('click', async ()=>{
      if(!confirm('هيتم نقل قائمة الخدمات لمستندات منفصلة، وبعدها أي تغيير سعر لازم يتسجل في السجل من قاعدة البيانات نفسها. خد نسخة احتياطية الأول. تكمل؟')) return;
      msb.disabled = true;
      const ok = await migrateServicesToDocs();
      if(ok){ rebuildServicesDatalist(); renderServices(); }
      refreshSecurityStatus();
    });
    const mdb = document.getElementById('migrateDocsBtn');
    if(mdb) mdb.addEventListener('click', async ()=>{
      if(!confirm('هيتم نقل الإيصالات والمرضى والمصروفات والمخزن وخطط العلاج لمستندات منفصلة.\n\n• خد نسخة احتياطية JSON الأول.\n• اتأكد إن مفيش حد تاني شغال على التطبيق دلوقتي.\n• بعد الترحيل كل الأجهزة هتتحدّث لوحدها.\n\nتكمل؟')) return;
      mdb.disabled = true;
      const ok = await migrateDocs();
      if(ok){ renderAll(); startRealtimeSync(); }
      refreshSecurityStatus();
    });
    fetchLegacyUsers().then(legacy=>{
      const have = new Set(users.map(u=>u.uid));
      const miss = legacy.filter(u=>u.uid && !have.has(u.uid));
      if(!miss.length) return;
      el.innerHTML += `<br>⚠️ فيه ${miss.length} مستخدم لسه مش مرحّلين (${miss.map(u=>escapeHtml(u.name||'')).join('، ')}) — لازم يترحّلوا قبل القواعد الصارمة. <button class="btn-mini gold" id="syncMembersBtn" style="margin-right:8px;">ترحيلهم الآن</button>`;
      const sb = document.getElementById('syncMembersBtn');
      if(sb) sb.addEventListener('click', async ()=>{
        sb.disabled = true;
        const n = await syncMissingMembers();
        toast(n>0 ? ('تم ترحيل '+n+' مستخدم') : 'تعذر ترحيل المستخدمين');
        renderUsers();
      });
    }).catch(()=>{});
  }

  // ---------- Lab portal (حساب المعمل) ----------
  const LAB_STATUSES = ['جديد','قيد التنفيذ','جاهز','تم التسليم'];
  function pendingLabCount(){ return labsData.work.filter(w=>w.approval==='pending').length; }
  function pendingLabEditCount(){ return labsData.work.filter(w=>w.editPending && w.approval!=='rejected').length; }
  function monthKeyOf(dateStr){ return String(dateStr||'').slice(0,7); }
  function monthLabel(ym){
    const p = String(ym||'').split('-'); const y = Number(p[0]), m = Number(p[1]);
    if(!y || !m || m<1 || m>12) return String(ym||'');
    return MONTHS_AR[m-1] + ' ' + y;
  }
  function monthOptionsHtml(dates, selected){
    const keys = new Set([govToday().slice(0,7)]);
    (dates||[]).forEach(d=>{ if(/^\d{4}-\d{2}/.test(String(d||''))) keys.add(String(d).slice(0,7)); });
    return Array.from(keys).sort().reverse().map(k=>`<option value="${k}" ${k===selected?'selected':''}>${monthLabel(k)}</option>`).join('');
  }
  function labItemForWork(w){ return labsData.items.find(i=>i.id===w.itemId) || labsData.items.find(i=>i.labId===w.labId && normName(i.name)===normName(w.itemName)); }
  function labPendingValue(w){ const it = labItemForWork(w); const q = Number(w.qty)||0; return it && q>0 ? q*(Number(it.price)||0) : 0; }
  function labWorkValueText(w){
    if(isCountedWork(w)) return w.total ? (' · الإجمالي '+fmt(w.total)+' ج.م') : '';
    if(w.approval==='rejected') return '';
    const v = labPendingValue(w);
    return v ? (' · القيمة المتوقعة '+fmt(v)+' ج.م') : '';
  }
  function updateLpPreview(){
    const sel = document.getElementById('lpItem'), el = document.getElementById('lpValuePreview');
    if(!sel || !el) return;
    const qtyEl = document.getElementById('lpQty');
    const qty = parseFloat(qtyEl ? qtyEl.value : 0) || 0;
    const item = labsData.items.find(i=>i.id===sel.value);
    if(!item){ el.textContent = 'اختار الصنف والعدد لعرض قيمة الإجراء'; return; }
    el.textContent = `قيمة الإجراء: ${fmt(item.price)} ج.م × ${qty} = ${fmt((Number(item.price)||0)*qty)} ج.م`;
  }
  let labPortalMonth = '';
  let lpEditingId = null;
  const labViewMonth = {};
  function renderLabPortal(){
    if(!currentUser || currentUser.role!=='lab') return;
    const lab = labsData.labs.find(l=>l.id===currentUser.labId);
    document.getElementById('labPortalTitle').textContent = lab ? ('أعمال معمل: ' + lab.name) : 'المعمل غير موجود';
    const box = document.getElementById('labPortalList');
    if(!lab){ box.innerHTML = '<div class="empty-note">المعمل المرتبط بحسابك مش موجود — كلّم العيادة</div>'; return; }
    const items = labsData.items.filter(i=>i.labId===lab.id);
    const itemSel = document.getElementById('lpItem'), docSel = document.getElementById('lpDoctor');
    const prevItem = itemSel.value, prevDoc = docSel.value;
    itemSel.innerHTML = '<option value="">اختار الصنف</option>' + items.map(i=>`<option value="${i.id}">${escapeHtml(i.name)} (${fmt(i.price)} ج.م)</option>`).join('');
    docSel.innerHTML = '<option value="">الطبيب (اختياري)</option>' + (lab.doctorList||[]).map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    if(prevItem) itemSel.value = prevItem;
    if(prevDoc) docSel.value = prevDoc;
    if(!document.getElementById('lpDate').value) document.getElementById('lpDate').value = govToday();
    const allWorks = labsData.work.filter(w=>w.labId===lab.id).sort((a,b)=>a.date<b.date?1:(a.date>b.date?-1:0));
    const pend = allWorks.filter(w=>w.approval==='pending').length;
    if(!labPortalMonth) labPortalMonth = govToday().slice(0,7);
    const monthSel = document.getElementById('lpMonth');
    if(monthSel){
      monthSel.innerHTML = '<option value="all" '+(labPortalMonth==='all'?'selected':'')+'>كل الشهور</option>' + monthOptionsHtml(allWorks.map(w=>w.date), labPortalMonth);
      monthSel.value = labPortalMonth;
      monthSel.onchange = ()=>{ labPortalMonth = monthSel.value; renderLabPortal(); };
    }
    const works = labPortalMonth==='all' ? allWorks : allWorks.filter(w=>monthKeyOf(w.date)===labPortalMonth || w.approval==='pending' || w.editPending);
    document.getElementById('labPortalSummary').textContent = `${allWorks.length} عمل · بانتظار اعتماد العيادة: ${pend}` + (labPortalMonth==='all' ? '' : ` · معروض: ${works.length} (${monthLabel(labPortalMonth)})`);
    itemSel.onchange = updateLpPreview;
    const lpQtyEl = document.getElementById('lpQty');
    if(lpQtyEl) lpQtyEl.oninput = updateLpPreview;
    updateLpPreview();
    if(!allWorks.length){ box.innerHTML = '<div class="empty-note">لا توجد أعمال بعد</div>'; return; }
    if(!works.length){ box.innerHTML = '<div class="empty-note">لا توجد أعمال في الشهر ده</div>'; return; }
    const apprLabel = w => w.approval==='pending' ? '⏳ بانتظار الاعتماد' : (w.approval==='rejected' ? '❌ مرفوض' : '✅ معتمد');
    box.innerHTML = works.map(w=>`
      <div class="audit-item">
        <div class="a-top"><span class="a-user">${escapeHtml(w.patient||'—')}</span><span>${escapeHtml(w.date||'')}</span></div>
        ${escapeHtml(w.itemName||'')} × ${w.qty}${w.doctor?(' · د. '+escapeHtml(w.doctor)):''}${w.notes?(' · '+escapeHtml(w.notes)):''}
        ${(w.expectedDelivery||w.deliveredAt||w.status==='تم التسليم')?`<div class="stat-sub">${labDeliveryHtml(w).replace(/<br>/g,' · ')}</div>`:''}
        <div class="stat-sub" style="margin:4px 0;">${apprLabel(w)}${w.approval==='rejected'&&w.rejectReason?(' — '+escapeHtml(w.rejectReason)):''}${labWorkValueText(w)}${w.editPending?(' · ✏️ تعديل بانتظار موافقة العيادة'):''}${(!w.editPending && w.editReject)?(' · ❌ آخر تعديل مرفوض'+(w.editReject.reason?(': '+escapeHtml(w.editReject.reason)):'')):''}</div>
        ${w.editPending ? `<div class="stat-sub" style="margin:4px 0;color:var(--gold);">التعديل المطلوب: ${escapeHtml(w.editPending.date||'')} · ${escapeHtml(w.editPending.itemName||'')} × ${w.editPending.qty}${w.editPending.patient?(' · '+escapeHtml(w.editPending.patient)):''}${w.editPending.reason?(' · السبب: '+escapeHtml(w.editPending.reason)):''}</div>` : ''}
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <select class="status-select lp-status" data-id="${w.id}">${LAB_STATUSES.map(s=>`<option ${(w.status||'جديد')===s?'selected':''}>${s}</option>`).join('')}</select>
          ${(w.approval!=='rejected' && !w.editPending) ? `<button class="row-edit lp-edit" data-id="${w.id}">✎ تعديل</button>` : ''}
          ${w.editPending ? `<button class="row-del lp-edit-cancel" data-id="${w.id}">إلغاء طلب التعديل</button>` : ''}
          ${w.approval==='pending' ? `<button class="row-del lp-del" data-id="${w.id}">حذف ✕</button>` : ''}
        </div>
      </div>`).join('');
    box.querySelectorAll('.lp-status').forEach(s=>s.addEventListener('change', async ()=>{
      const w = labsData.work.find(x=>x.id===s.dataset.id); if(!w) return;
      w.status = s.value; w.statusAt = new Date().toISOString(); w.statusBy = currentUser.name;
      if(await saveLabs()) toast('تم تحديث الحالة');
      renderLabPortal();
    }));
    box.querySelectorAll('.lp-del').forEach(b=>b.addEventListener('click', async ()=>{
      if(!confirm('حذف العمل ده؟')) return;
      labsData.work = labsData.work.filter(x=>x.id!==b.dataset.id);
      await saveLabs(); renderLabPortal();
    }));
    box.querySelectorAll('.lp-edit').forEach(b=>b.addEventListener('click', ()=>{
      const w = labsData.work.find(x=>x.id===b.dataset.id); if(!w) return;
      lpEditingId = w.id;
      document.getElementById('lpDate').value = w.date || govToday();
      itemSel.value = w.itemId || '';
      document.getElementById('lpPatient').value = w.patient || '';
      docSel.value = w.doctor || '';
      document.getElementById('lpQty').value = w.qty || 1;
      document.getElementById('lpNotes').value = w.notes || '';
      document.getElementById('lpExpected').value = w.expectedDelivery || '';
      const banner = document.getElementById('lpEditBanner');
      if(banner){
        banner.style.display = 'flex';
        document.getElementById('lpEditBannerText').textContent = w.approval==='pending'
          ? 'وضع التعديل — العمل لسه بانتظار الاعتماد، التعديل هيتحفظ على طول'
          : 'وضع التعديل — التعديل محتاج موافقة العيادة';
        try{ banner.scrollIntoView({behavior:'smooth', block:'center'}); }catch(e){}
      }
      document.getElementById('lpAddBtn').textContent = 'حفظ التعديل';
      updateLpPreview();
    }));
    box.querySelectorAll('.lp-edit-cancel').forEach(b=>b.addEventListener('click', async ()=>{
      const w = labsData.work.find(x=>x.id===b.dataset.id); if(!w || !w.editPending) return;
      if(!confirm('إلغاء طلب التعديل؟')) return;
      delete w.editPending;
      if(await saveLabs()) toast('تم إلغاء طلب التعديل');
      renderLabPortal();
    }));
  }
  function resetLabPortalForm(){
    lpEditingId = null;
    document.getElementById('lpPatient').value=''; document.getElementById('lpNotes').value=''; document.getElementById('lpExpected').value=''; document.getElementById('lpQty').value=1;
    const banner = document.getElementById('lpEditBanner'); if(banner) banner.style.display = 'none';
    const btn = document.getElementById('lpAddBtn'); if(btn) btn.textContent = 'إرسال للعيادة للاعتماد';
    updateLpPreview();
  }
  const lpCancelEditBtn = document.getElementById('lpEditCancel');
  if(lpCancelEditBtn) lpCancelEditBtn.addEventListener('click', ()=>{ resetLabPortalForm(); renderLabPortal(); });
  document.getElementById('lpAddBtn').addEventListener('click', async ()=>{
    if(!currentUser || currentUser.role!=='lab') return;
    const lab = labsData.labs.find(l=>l.id===currentUser.labId); if(!lab) return;
    const item = labsData.items.find(i=>i.id===document.getElementById('lpItem').value);
    const patient = document.getElementById('lpPatient').value.trim();
    const qty = parseFloat(document.getElementById('lpQty').value)||0;
    const notes = document.getElementById('lpNotes').value.trim();
    const date = document.getElementById('lpDate').value || govToday();
    const doctor = document.getElementById('lpDoctor').value || '';
    const expected = document.getElementById('lpExpected').value || '';
    if(!item){ toast('اختار الصنف'); return; }
    if(!patient){ toast('اكتب اسم المريض أو رقم الحالة'); return; }
    if(qty<=0 || qty>1000){ toast('اكتب عدد صحيح (من ١ إلى ١٠٠٠)'); return; }
    if(patient.length>200){ toast('اسم المريض طويل جدًا'); return; }
    if(notes.length>500){ toast('الملاحظات طويلة جدًا'); return; }
    if(lpEditingId){
      const w = labsData.work.find(x=>x.id===lpEditingId);
      if(!w){ resetLabPortalForm(); renderLabPortal(); return; }
      if(w.approval === 'pending'){
        Object.assign(w, { date, patient, doctor, itemId:item.id, itemName:item.name, qty, notes, expectedDelivery:expected });
        if(await saveLabs()){ toast('تم تعديل العمل'); resetLabPortalForm(); }
        renderLabPortal();
        return;
      }
      if(w.editPending){ toast('فيه طلب تعديل لسه بانتظار موافقة العيادة'); return; }
      const labReason = prompt('اكتب سبب التعديل (مطلوب)');
      if(labReason===null) return;
      if(!labReason.trim()){ toast('لازم تكتب سبب التعديل'); return; }
      w.editPending = {
        date, patient, doctor, itemId:item.id, itemName:item.name, qty, notes, expectedDelivery:expected,
        reason: labReason.trim().slice(0,300),
        by: currentUser.name || '', byUid: currentUser.uid || currentUser.id || '', at: new Date().toISOString()
      };
      const ok = await saveLabs();
      if(ok){ toast('اتبعت التعديل للعيادة للموافقة'); resetLabPortalForm(); }
      renderLabPortal();
      return;
    }
    labsData.work.push({
      id: genId(), labId: lab.id, date,
      patient, doctor, itemId: item.id, itemName: item.name, qty,
      notes, status:'جديد', approval:'pending', expectedDelivery: expected,
      unitPrice:0, discPct:0, total:0, createdBy: currentUser.name, createdAt: new Date().toISOString()
    });
    if(await saveLabs()){
      toast('اتبعت للعيادة للاعتماد');
      document.getElementById('lpPatient').value=''; document.getElementById('lpNotes').value=''; document.getElementById('lpExpected').value=''; document.getElementById('lpQty').value=1;
    }
    renderLabPortal();
  });

  // ---------- Manager: approve lab-submitted work ----------
  async function approveLabWork(w){
    const item = labsData.items.find(it=>it.id===w.itemId) || labsData.items.find(it=>it.labId===w.labId && normName(it.name)===normName(w.itemName));
    if(!item){ toast('الصنف "'+w.itemName+'" مش في قائمة أسعار المعمل — أضفه الأول'); return false; }
    const qty = Number(w.qty);
    if(!(qty>0) || !isFinite(qty)){ toast('العدد غير صحيح في العمل ده — ارفضه أو صحّحه'); return false; }
    const doc = doctorNames().find(n=>normName(n)===normName(w.doctor||''));
    Object.assign(w, {
      approval:'approved', itemId:item.id, itemName:item.name, unitPrice:item.price, discPct:0,
      qty, total: qty*item.price, doctor: doc||'',
      approvedBy: currentUser?currentUser.name:'—', approvedAt: new Date().toISOString()
    });
    return true;
  }
  function applyLabEdit(w){
    const e = w && w.editPending;
    if(!e) return false;
    const item = labsData.items.find(it=>it.id===e.itemId) || labsData.items.find(it=>it.labId===w.labId && normName(it.name)===normName(e.itemName));
    if(!item){ toast('الصنف "'+(e.itemName||'')+'" مش في قائمة أسعار المعمل — عدّل السعر أو ارفض التعديل'); return false; }
    const qty = Number(e.qty);
    if(!(qty>0) || !isFinite(qty)){ toast('العدد غير صحيح في طلب التعديل — ارفضه'); return false; }
    const doc = doctorNames().find(n=>normName(n)===normName(e.doctor||''));
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(e.date||'')) ? e.date : w.date;
    const patient = String(e.patient||'').trim() || w.patient;
    Object.assign(w, {
      date, patient, doctor: doc || '', itemId: item.id, itemName: item.name,
      qty: Math.min(1000, qty), unitPrice: item.price, discPct: w.discPct||0,
      notes: String(e.notes||'').trim(),
      expectedDelivery: String(e.expectedDelivery||''),
      editApprovedBy: currentUser?currentUser.name:'—', editApprovedAt: new Date().toISOString()
    });
    w.total = w.qty * item.price * (1 - (w.discPct||0)/100);
    delete w.editPending; delete w.editReject;
    return true;
  }

  // ---------- Realtime sync between devices ----------
  let kvUnsub = null, memberUnsub = null, labsUnsub = null, rootUnsub = null, remoteTimer = null;
  let kvFirst = true, memberFirst = true, labsFirst = true, rootFirst = true;
  const pendingKinds = new Set();
  function stopRealtimeSync(){
    [kvUnsub, memberUnsub, labsUnsub, rootUnsub].forEach(u=>{ if(u){ try{ u(); }catch(e){} } });
    kvUnsub = memberUnsub = labsUnsub = rootUnsub = null;
    if(remoteTimer){ clearTimeout(remoteTimer); remoteTimer = null; }
    pendingKinds.clear();
  }
  function startRealtimeSync(){
    stopRealtimeSync();
    if(!clinicCode || !currentUser) return;
    const isLab = currentUser.role==='lab';
    if(!isLab){
      kvFirst = true;
      kvUnsub = clinicRef().collection('kv').onSnapshot(snap=>{
        if(kvFirst){ kvFirst = false; return; }
        if(snap.docChanges().some(ch => !ch.doc.metadata.hasPendingWrites)) scheduleRemoteRefresh('kv');
      }, err=>console.warn('realtime sync error', err));
    }
    if(memberMode){
      rootFirst = true;
      rootUnsub = clinicRef().onSnapshot(doc=>{
        if(rootFirst){ rootFirst = false; return; }
        if(doc.metadata.hasPendingWrites) return;
        if(doc.exists && doc.data().docsMigrated===true && !docMode){
          toast('العيادة اتحدّثت لنظام تخزين جديد — جاري إعادة التحميل…');
          setTimeout(()=>location.reload(), 1500);
        }
      }, err=>console.warn('root sync error', err));
      memberFirst = true;
      if(!(currentUser && currentUser.supervisorView)){
        memberUnsub = clinicRef().collection('members').doc(currentUser.uid).onSnapshot(doc=>{
          if(memberFirst){ memberFirst = false; return; }
          if(doc.metadata.hasPendingWrites) return;
          if(!doc.exists){ toast('تم إلغاء حسابك من العيادة'); logout(); return; }
          const fresh = Object.assign({ id:doc.id, uid:doc.id }, doc.data());
          if(dzSessionKickIfStale(fresh)) return;
          if(JSON.stringify(cleanJson(memberData(fresh))) !== JSON.stringify(cleanJson(memberData(currentUser)))){
            currentUser = fresh;
            applyRolePermissions();
            toast('اتحدّثت صلاحيات حسابك');
          }
        }, err=>console.warn('member sync error', err));
      }
      labsFirst = true;
      const src = isLab ? labsCol().doc(currentUser.labId) : ((currentUser.role==='manager'||currentUser.role==='doctor') ? labsCol() : null);
      if(src){
        labsUnsub = src.onSnapshot(snap=>{
          if(labsFirst){ labsFirst = false; return; }
          const changed = snap.docChanges ? snap.docChanges().some(ch=>!ch.doc.metadata.hasPendingWrites) : !snap.metadata.hasPendingWrites;
          if(changed) scheduleRemoteRefresh('labs');
        }, err=>console.warn('labs sync error', err));
      }
    }
  }
  function userIsBusy(){
    const a = document.activeElement;
    const typing = a && ['INPUT','TEXTAREA','SELECT'].includes(a.tagName) && a.closest('#app');
    return !!typing || document.getElementById('planModal').classList.contains('open') || document.getElementById('labImportModal').classList.contains('open') || document.getElementById('profileModal').classList.contains('open') || document.getElementById('docTypeModal').classList.contains('open');
  }
  function scheduleRemoteRefresh(kind){
    if(kind) pendingKinds.add(kind);
    if(remoteTimer) clearTimeout(remoteTimer);
    remoteTimer = setTimeout(async ()=>{
      remoteTimer = null;
      if(!currentUser) return;
      if(userIsBusy()){ scheduleRemoteRefresh(); return; }
      await refreshFromRemote();
    }, userIsBusy() ? 4000 : 800);
  }
  async function refreshFromRemote(){
    if(!currentUser) return;
    const kinds = new Set(pendingKinds); pendingKinds.clear();
    if(!kinds.size) kinds.add('kv');
    const prevPending = pendingLabCount();
    const prevEditPending = pendingLabEditCount();
    if(kinds.has('kv') || kinds.has('labs')) await loadData({ kv: kinds.has('kv'), labs: kinds.has('labs') });
    if(kinds.has('kv') && currentUser.role!=='lab'){
      try{
        const fresh = await fetchUsersFor();
        if(fresh.length){
          users = fresh;
          const me = fresh.find(u=>u.uid===currentUser.uid);
          if(me){
            if(dzSessionKickIfStale(me)) return;
            const changed = JSON.stringify(me)!==JSON.stringify(currentUser);
            currentUser = me;
            if(changed) applyRolePermissions();
          }
        }
      }catch(e){ console.warn(e); }
    }
    document.getElementById('topbarSub').textContent = currentUser.role==='lab' ? 'بوابة المعمل' : (entries.length ? ('عدد العمليات المسجلة: ' + entries.length) : 'ابدأ بإضافة أول عملية');
    renderAll();
    try{ dzSyncTomorrowPlan(); }catch(e){}
    if(typeof renderNotifBadge==='function') renderNotifBadge();
    const nowPending = pendingLabCount();
    const nowEditPending = pendingLabEditCount();
    if(currentUser.role==='manager' && nowPending>prevPending) toast(`فيه ${nowPending-prevPending} عمل جديد من المعمل بانتظار اعتمادك`);
    else if(currentUser.role==='manager' && nowEditPending>prevEditPending) toast(`فيه ${nowEditPending-prevEditPending} طلب تعديل من المعمل بانتظار موافقتك`);
    else toast('تم تحديث البيانات من جهاز تاني');
  }

  async function loadData(opts){
    opts = opts || {};
    if(currentUser && currentUser.role==='lab'){
      entries=[]; doctors=[]; patients=[]; settings={ me:'' }; services=[]; adjustments=[]; auditLog=[]; notifications=[]; expenses=[]; inventoryItems=[]; inventoryTx=[]; treatmentPlans=[]; priceHistory=[]; visits=[];
      await loadLabsData();
      return;
    }
    if(opts.kv===false){ if(opts.labs!==false) await loadLabsData(); return; }
    // نجيب كل مستندات الـ kv المطلوبة بالتوازي بدل واحد ورا التاني (أسرع في الدخول)
    const want = { doctors:K.doctors, settings:K.settings, adjustments:K.adjustments };
    if(!servicesInDocs) want.services = K.services;
    if(!docMode) Object.assign(want, {
      entries:K.entries, patients:K.patients, audit:K.audit, notifications:K.notifications,
      expenses:K.expenses, inventoryItems:K.inventoryItems, inventoryTx:K.inventoryTx,
      treatmentPlans:K.treatmentPlans, priceHistory:K.priceHistory, visits:K.visits,
      queue:K.queue, packages:K.packages, instructions:K.instructions, approvalReqs:K.approvalReqs
    });
    const got = {};
    let cachedN = 0;
    const keysOfWant = Object.keys(want);
    const docsP = Promise.all(keysOfWant.map(async name=>{
      // cache: قراءة سريعة من النسخة المحفوظة على الجهاز الأول (من غير شبكة)
      if(opts.cache){
        try{
          const rc = await window.storage.get(want[name], SHARED, { source:'cache' });
          if(rc){ cachedN++; got[name] = JSON.parse(rc.value); return; }
        }catch(e){}
      }
      try{ const r = await window.storage.get(want[name], SHARED); got[name] = r ? JSON.parse(r.value) : null; }
      catch(e){ got[name] = null; }
    }));
    // المعامل والمستندات المنفصلة مش مستنيين الـ kv — نبدأ فيهم بالتوازي
    const extraP = Promise.all([
      (docMode && !docsAttached) ? attachAllDocs() : null,
      (opts.labs!==false) ? loadLabsData() : null
    ]);
    const extraSafe = extraP.catch(function(e){ console.warn('load extra', e); });
    await docsP;
    const arrOf = name => Array.isArray(got[name]) ? got[name] : [];
    if(!docMode) entries = arrOf('entries');
    doctors = arrOf('doctors').map(d => {
      if(typeof d === 'string') return { name: d, splits: defaultSplits() };
      if(d.splits) return { name: d.name, splits: d.splits };
      // migrate old flat "pct" commission field
      const oldPct = Number(d.pct)||0;
      return { name: d.name, splits: {
        checkup: { doctor: oldPct, me: 0, hospital: 100-oldPct },
        crown: { doctor: oldPct, me: 0, hospital: 100-oldPct }
      }};
    });
    settings = (got.settings && typeof got.settings==='object') ? got.settings : { me:'' };
    if(!servicesInDocs) services = arrOf('services');
    adjustments = arrOf('adjustments');
    if(!docMode){
      patients = arrOf('patients'); auditLog = arrOf('audit'); notifications = arrOf('notifications');
      expenses = arrOf('expenses'); inventoryItems = arrOf('inventoryItems'); inventoryTx = arrOf('inventoryTx');
      treatmentPlans = arrOf('treatmentPlans'); priceHistory = arrOf('priceHistory'); visits = arrOf('visits');
      queue = arrOf('queue'); pkgList = arrOf('packages'); instructions = arrOf('instructions'); approvalReqs = arrOf('approvalReqs');
    }
    if(opts) opts.cacheHit = (keysOfWant.length > 0 && cachedN === keysOfWant.length);
    if(opts.bg){
      // فتح التطبيق بالـ kv الأساسي الأول، والمستندات/المعامل يكملوا في الخلفية
      extraSafe.then(function(){ if(typeof opts.onBgDone==='function'){ try{ opts.onBgDone(); }catch(e){ console.warn(e); } } });
    } else {
      await extraSafe;
    }
  }

  async function loadAll(){
    dzMark('loadAll:start');
    document.getElementById('topbarSub').textContent = 'جاري تحميل البيانات…';
    const cd = document.getElementById('clinicCodeDisplay');
    if(cd) cd.textContent = clinicCode;
    let bgDone = false;
    const afterBg = function(){
      dzMark('afterBg');
      if(!currentUser) return;
      const bigReady = !docMode || (!deferredDocNames.length && !coldPrefetchActive);
      try{ recomputeInventoryQty(); }catch(e){}
      document.getElementById('topbarSub').textContent = (currentUser && currentUser.role==='lab') ? 'بوابة المعمل' : (!bigReady ? 'جاري تحميل البيانات…' : (entries.length ? ('عدد العمليات المسجلة: ' + entries.length) : 'ابدأ بإضافة أول عملية'));
      renderAll();
      // النسخ الاحتياطي التلقائي والتذكيرات تستنى ما المجموعات الكبيرة تكتمل (عشان مايتعملش باك أب فاضي)
      if(bigReady){
        try{ if(!currentUser || currentUser.role!=='lab'){ dzAutoBackupDaily(); dzAutoBakInfo(); } }catch(e){}
        try{ dzScheduleNotifCheck(); dzSyncTomorrowPlan(); }catch(e){}
      }
    };
    // أول فتح (مفش كاش محلي): نعرض التطبيق على طول بالبيانات الصغيرة، والمجموعات الكبيرة
    // (entries · patients · audit) تتقرا في الخلفية من نسخة الـ Firebase السريعة وتتعرض أول ما توصل.
    // listeners العادية بتتأجل لبعد ما العرض يخلص.
    let coldOpen = false;
    if(docMode && !docsAttached){
      // الكاش المحلي فيه مستندات العمليات؟ (قراءة كاش سريعة بدون شبكة)
      try{ await __persistenceReady; }catch(e){}
      let hasCache = false;
      try{
        const probe = await clinicRef().collection('entries').limit(1).get({ source:'cache' });
        hasCache = !!(probe && !probe.empty);
      }catch(e){ hasCache = false; }
      if(!hasCache){
        coldOpen = true;
        deferDocsOnNextAttach = true;
        coldPrefetchActive = true;
      }
    }
    onDeferredDocsAttached = afterBg;
    const loadOpts = { bg:true, onBgDone: afterBg, cache:true };
    await loadData(loadOpts);
    dzMark('loadData:done');
    // لو البيانات جات من الكاش المحلي: نعرض التطبيق فورًا، ونجدد من السيرفر في الخلفية
    if(loadOpts.cacheHit){ setTimeout(function(){ try{ loadData({ bg:true, onBgDone: afterBg }); }catch(e){} }, 0); }
    const subTxt = (u)=>{ const t = (u && u.role==='lab') ? 'بوابة المعمل' : (entries.length ? ('عدد العمليات المسجلة: ' + entries.length) : 'ابدأ بإضافة أول عملية'); return t; };
    document.getElementById('topbarSub').textContent = (coldOpen ? 'جاري تحميل البيانات…' : subTxt(currentUser));

    selectedPeriod = currentPeriodKey();
    renderAll();
    dzMark('firstRender');
    startRealtimeSync();
    try{ dzScheduleNotifCheck(); }catch(e){}

    setTimeout(()=>{
      const splash = document.getElementById('splashScreen');
      if(splash) splash.classList.add('hide');
      dzMark('splash');
    }, 300);

    // أول فتح: المجموعات الكبيرة (entries · patients · audit) تتقرا في الخلفية بعد ما التطبيق يظهر
    if(coldOpen){
      setTimeout(async function(){
        try{ await prefetchColdDocs(function(){ try{ renderAll(); }catch(e){} }); }catch(e){ console.warn('prefetchColdDocs', e); }
        coldPrefetchActive = false;
        try{ recomputeInventoryQty(); }catch(e){}
        try{ renderAll(); }catch(e){}
        try{ afterBg(); }catch(e){ console.warn('afterBg', e); }
        if(deferredDocNames.length){
          setTimeout(function(){
            try{ attachDeferredDocsNow(); }catch(e){ console.warn('attachDeferredDocsNow', e); }
          }, 1500);
        }
      }, 60);
    } else if(deferredDocNames.length){
      // بعد أول رسم في الفتح العادي: نربط listeners العادية في الخلفية (التحديثات اللحظية وكاش أوفلاين يرجعوا زي الأول)
      setTimeout(function(){
        try{ attachDeferredDocsNow(); }catch(e){ console.warn('attachDeferredDocsNow', e); }
      }, 1500);
    }
  }

  // كل دوال الحفظ بترجّع true لو نجحت و false لو فشلت (عشان نتراجع ونبلّغ المستخدم بدل ما نقول "تم" غلط)
  async function saveBlob(key, value, quiet){
    if(currentUser && currentUser.supervisorView){ if(!quiet) toast('وضع المتابعة — القراءة فقط'); return false; }
    const __blk = govWriteBlocked(govModuleForKey(key));
    if(__blk){ if(!quiet) toast(__blk); return false; }
    try{ await window.storage.set(key, JSON.stringify(value), SHARED); return true; }
    catch(e){ console.error(e); if(!quiet) toast('تعذر الحفظ — التغيير ما اتسجلش. راجع الاتصال أو الصلاحيات'); return false; }
  }
  async function saveEntries(){ return saveColl('entries'); }
  async function saveDoctors(){ return saveBlob(K.doctors, doctors); }
  async function savePatients(){ return saveColl('patients', true); }
  async function saveSettings(){ return saveBlob(K.settings, settings); }
  async function saveServices(){ return servicesInDocs ? saveCollection('services') : saveBlob(K.services, services); }
  async function saveAdjustments(){ return saveBlob(K.adjustments, adjustments); }
  async function saveNotifications(){ return saveColl('notifications', true); }
  async function saveExpenses(){ return saveColl('expenses'); }
  async function saveInventoryItems(){ return saveColl('invItems'); }
  async function saveInventoryTx(){ return saveColl('invTx'); }
  async function saveTreatmentPlans(){ return saveColl('plans'); }
  async function savePriceHistory(){ return saveColl('priceHistory'); }
  async function saveVisits(){ return saveColl('visits'); }
  // حفظ الصنف والحركة مع تراجع لو أي واحد فشل (مش ذرّي بالكامل — ده في خطة P1)
  async function saveInvPair(snapItemsJson, snapTxJson){
    if(!(await saveInventoryItems())){ inventoryItems = JSON.parse(snapItemsJson); inventoryTx = JSON.parse(snapTxJson); renderInventory(); return false; }
    if(!(await saveInventoryTx())){ inventoryItems = JSON.parse(snapItemsJson); inventoryTx = JSON.parse(snapTxJson); await saveInventoryItems(); renderInventory(); return false; }
    return true;
  }
  async function notifyManagers(message){
    if(currentUser && currentUser.role==='lab') return;
    notifications.unshift({ id: genId(), ts: new Date().toISOString(), message, read:false });
    if(notifications.length>200) notifications = notifications.slice(0,200);
    await saveNotifications();
    if(currentUser && currentUser.role==='manager') renderNotifBadge();
  }

  // ---------- Tabs ----------
  // يختار الصفحة اللي تتعرض: الحالية لو مسموحة، وإلا أول صفحة مسموحة
  function pickTabToShow(allowed, activeName, orderedNames){
    if(activeName && allowed.includes(activeName)) return activeName;
    return orderedNames.find(n=>allowed.includes(n)) || '';
  }
  function switchTab(name){
    if(currentUser && !allowedTabs().includes(name)) return;
    try{ govRefreshShiftBanner(); }catch(e){}   // مفيش دخول لصفحة مش مسموحة لدورك
    document.querySelectorAll('.tab-btn').forEach(b=>b.classList.toggle('active', b.dataset.view===name));
    document.querySelectorAll('.view').forEach(v=>v.classList.toggle('active', v.id==='view-'+name));
    try{ const activeTabEl = document.querySelector('.tab-btn.active'); if(activeTabEl && activeTabEl.scrollIntoView) activeTabEl.scrollIntoView({ block:'nearest', inline:'center' }); }catch(e){}
    if(name==='add'){ try{ dzLoadOcr(); }catch(e){} }
    if(name==='dash') renderDashboard();
    if(name==='records') renderRecords();
    if(name==='expenses'){ renderExpenseFilterPeriod(); renderExpenses(); }
    if(name==='inventory') renderInventory();
    if(name==='patients') renderPatients();
    if(name==='labs') renderLabs();
    if(name==='prices') renderServices();
    if(name==='compare'){ renderCompareRangeOptions(); renderCompareChart(); }
    if(name==='users') renderUsers();
    if(name==='audit') renderAuditLog();
    if(name==='notifications') renderNotifications();
    if(name==='approvals'){ renderApprovals(); try{ govRenderApprovalRequests(); }catch(e){} }
    if(name==='clinics') renderClinics();
    if(name==='queue'){ try{ renderDiary(); }catch(e){} }
    if(name==='packages'){ try{ renderPackages(); }catch(e){} }
    if(name==='labportal') renderLabPortal();
    if(name==='reports') openReportsTab();
    if(name==='doctors'){ initPayrollRangeUi(); renderDoctorsSettings(); }
    if(name==='chat'){ renderChat(); chatMarkSeen(); }
  }
  document.querySelectorAll('.tab-btn').forEach(btn=>btn.addEventListener('click', ()=>switchTab(btn.dataset.view)));

  // ---------- Period select ----------
  function buildPeriodOptionsHtml(){
    const keys = new Set([currentPeriodKey()]);
    entries.forEach(e=>keys.add(periodKeyForDate(e.date)));
    labsData.work.forEach(w=>{ if(w.date) keys.add(periodKeyForDate(w.date)); });
    expenses.forEach(x=>{ if(x.date) keys.add(periodKeyForDate(x.date)); });
    inventoryTx.forEach(t=>{ if(t.date) keys.add(periodKeyForDate(t.date)); });
    const sorted = Array.from(keys).sort().reverse();
    const years = Array.from(new Set(sorted.map(k=>k.split('-')[0]))).sort().reverse();
    const yearOptions = years.map(y=>`<option value="year:${y}">📅 السنة المحاسبية ${y}</option>`).join('');
    return yearOptions + sorted.map(k=>`<option value="${k}">${periodLabel(k)}</option>`).join('');
  }
  function periodDateRange(key){
    if(key==='all') return [null, null];
    if(key.startsWith('year:')){ const y=Number(key.slice(5)); return [`${y}-01-21`, `${y+1}-01-20`]; }
    const [y,m] = key.split('-').map(Number);
    let endY=y, endM=m+1; if(endM>12){ endM=1; endY+=1; }
    const lastDay = new Date(endY, endM-1, 0).getDate();
    const endDay = Math.min(20, lastDay);
    return [`${y}-${String(m).padStart(2,'0')}-21`, `${endY}-${String(endM).padStart(2,'0')}-${String(endDay).padStart(2,'0')}`];
  }
  function renderPeriodSelect(){
    const sel = document.getElementById('periodSelect');
    sel.innerHTML = '<option value="all">كل الفترات</option>' + buildPeriodOptionsHtml();
    sel.value = selectedPeriod;
  }
  document.getElementById('periodSelect').addEventListener('change', function(){ selectedPeriod = this.value; renderDashboard(); });

  // ---------- Doctor selects ----------
  function renderDoctorSelects(){
    const fDoctor = document.getElementById('fDoctor');
    const filterDoctor = document.getElementById('filterDoctor');
    const prevFDoctor = fDoctor.value, prevFilter = filterDoctor.value;
    const names = doctorNames();
    const opts = names.map(name=>{ const n = escapeHtml(name); return `<option value="${n}">${n}</option>`; }).join('');
    fDoctor.innerHTML = (names.length ? '' : '<option value="">أضف طبيبًا أولاً</option>') + opts;
    filterDoctor.innerHTML = '<option value="">كل الأطباء</option>' + opts;
    if(names.includes(prevFDoctor)) fDoctor.value = prevFDoctor;
    if(names.includes(prevFilter)) filterDoctor.value = prevFilter;
  }

  // ---------- Patient datalist + status ----------
  function rebuildPatientDatalist(){
    const dl = document.getElementById('patientsDatalist');
    const act = govActivePatients();
    dl.innerHTML = act.map(p=>`<option value="${escapeHtml(p.name)}">`).join('');
    const ml = document.getElementById('medNumsDatalist');
    if(ml) ml.innerHTML = act.filter(p=>p.medNum).map(p=>`<option value="${escapeHtml(p.medNum)}">${escapeHtml(p.name)}</option>`).join('');
  }

  // ---------- Name similarity helpers ----------
  function normName(s){
    return (s||'').toString().replace(/[\u064B-\u0652\u0640]/g,'').replace(/[أإآٱ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').replace(/ؤ/g,'و').replace(/ئ/g,'ي').toLowerCase().replace(/\s+/g,' ').trim();
  }
  function lev(a,b){
    const m=a.length, n=b.length; if(!m) return n; if(!n) return m;
    let prev = Array.from({length:n+1},(_,i)=>i);
    for(let i=1;i<=m;i++){
      const cur=[i];
      for(let j=1;j<=n;j++){
        cur[j] = Math.min(prev[j]+1, cur[j-1]+1, prev[j-1]+(a[i-1]===b[j-1]?0:1));
      }
      prev=cur;
    }
    return prev[n];
  }
  function nameSimilarity(a,b){
    const x=normName(a), y=normName(b);
    if(!x||!y) return 0;
    if(x===y) return 1;
    const tx=x.split(' ').sort().join(' '), ty=y.split(' ').sort().join(' ');
    if(tx===ty) return 0.98;
    const r1 = 1 - lev(x,y)/Math.max(x.length,y.length);
    const r2 = 1 - lev(tx,ty)/Math.max(tx.length,ty.length);
    return Math.max(r1,r2);
  }
  function findSimilarPatients(name, limit){
    const out = [];
    patients.forEach(p=>{
      if(norm(p.name)===norm(name)) return;
      const s = nameSimilarity(name, p.name);
      if(s>=0.85) out.push({p, s});
    });
    return out.sort((a,b)=>b.s-a.s).slice(0, limit||3);
  }
  function patientByMedNum(med){
    if(!med) return null;
    return patients.find(p=>p.medNum && norm(p.medNum)===norm(med)) || null;
  }
  // يرجّع خطأ لو الرقم الطبي تابع لمريض تاني، أو changeFrom لو المريض له رقم مختلف
  function checkMedNumConflict(name, med){
    if(!med) return {};
    const owner = patientByMedNum(med);
    const p = patients.find(x=>norm(x.name)===norm(name));
    if(owner && (!p || owner.id!==p.id)) return { error: `الرقم الطبي ${med} مسجل للمريض "${owner.name}" — الرقم الطبي ما ينفعش يتكرر`, owner };
    if(p && p.medNum && norm(p.medNum)!==norm(med)) return { changeFrom: p.medNum, patient: p };
    return {};
  }
  function updateMedNumStatus(userTriggered){
    const el = document.getElementById('medNumStatus');
    const medInput = document.getElementById('fMedNum');
    const nameInput = document.getElementById('fPatient');
    const med = medInput.value.trim();
    if(!med){ el.className='patient-status'; el.innerHTML=''; return; }
    const owner = patientByMedNum(med);
    const name = nameInput.value.trim();
    if(!owner){ el.className='patient-status new'; el.textContent='🆕 رقم طبي جديد'; return; }
    if(!name && userTriggered){
      nameInput.value = owner.name;
      updatePatientStatus();
      el.className='patient-status existing'; el.textContent='✅ الرقم ده للمريض: ' + owner.name;
      return;
    }
    if(norm(owner.name)===norm(name)){ el.className='patient-status existing'; el.textContent='✅ الرقم ده للمريض: ' + owner.name; return; }
    el.className='patient-status new';
    el.innerHTML = `⚠️ الرقم ده مسجل للمريض "${escapeHtml(owner.name)}" — <a href="#" id="useOwnerNameLink" style="color:var(--gold);">استخدم الاسم ده</a>`;
    document.getElementById('useOwnerNameLink').addEventListener('click', ev=>{
      ev.preventDefault();
      nameInput.value = owner.name;
      updatePatientStatus(); updateMedNumStatus(false);
    });
  }
  document.getElementById('fMedNum').addEventListener('input', (function(){let t=null;return function(){clearTimeout(t);t=setTimeout(()=>updateMedNumStatus(true),140);};})());
  document.getElementById('fMedNum').addEventListener('change', ()=>updateMedNumStatus(true));
  document.getElementById('fPatient').addEventListener('input', (function(){let t=null;return function(){clearTimeout(t);t=setTimeout(()=>updateMedNumStatus(false),140);};})());
  function updatePatientStatus(){
    const name = document.getElementById('fPatient').value.trim();
    const el = document.getElementById('patientStatus');
    const simBox = document.getElementById('similarList');
    simBox.innerHTML = '';
    if(!name){ el.className = 'patient-status'; el.textContent=''; document.getElementById('outstandingList').innerHTML=''; return; }
    const p = patients.find(p=>norm(p.name)===norm(name));
    if(p){
      const visits = entries.filter(e=>e.patientId===p.id).length;
      el.className = 'patient-status existing';
      el.textContent = `✅ مريض حالي — استكمال إجراءات (${visits} إيصال سابق)`;
      const medNumInput = document.getElementById('fMedNum');
      if(p.medNum && !medNumInput.value.trim() && !editingId){
        medNumInput.value = p.medNum;
      }
      const phoneInput = document.getElementById('fPhone');
      if(p.phone && phoneInput && !phoneInput.value.trim() && !editingId) phoneInput.value = p.phone;
      showOutstandingForPatient(p);
    } else {
      el.className = 'patient-status new';
      el.textContent = '🆕 مريض جديد';
      document.getElementById('outstandingList').innerHTML = '';
      if(name.length>=4 && !editingId){
        const sims = findSimilarPatients(name, 3);
        if(sims.length){
          simBox.innerHTML = `<div class="stat-sub" style="margin:4px 0 6px;">⚠️ فيه مرضى بأسماء مشابهة — لو هو نفس الشخص اختاره بدل ما تعمل مريض جديد:</div>` +
            sims.map(x=>`<button type="button" class="btn-mini similar-pick" data-id="${x.p.id}" style="margin:0 0 6px;width:100%;text-align:right;">${escapeHtml(x.p.name)}${x.p.medNum?(' — رقم طبي '+escapeHtml(x.p.medNum)):''} (${entries.filter(e=>e.patientId===x.p.id).length} إيصال)</button>`).join('');
          simBox.querySelectorAll('.similar-pick').forEach(b=>b.addEventListener('click', ()=>{
            const sp = patients.find(v=>v.id===b.dataset.id); if(!sp) return;
            document.getElementById('fPatient').value = sp.name;
            if(sp.medNum && !document.getElementById('fMedNum').value.trim()) document.getElementById('fMedNum').value = sp.medNum;
            updatePatientStatus(); updateMedNumStatus(false);
          }));
        }
      }
    }
  }
  document.getElementById('fPatient').addEventListener('input', (function(){let t=null;return function(){clearTimeout(t);t=setTimeout(updatePatientStatus,140);};})());

  // ---------- Continue payment on an existing unfinished receipt ----------
  let continuingEntryId = null;
  function groupKeyOf(e){ return e.groupId || e.id; }
  function showOutstandingForPatient(p){
    const box = document.getElementById('outstandingList');
    if(editingId || continuingGroupKey){ box.innerHTML=''; return; }
    const mine = entries.filter(e=>e.patientId===p.id);
    const groups = {};
    mine.forEach(e=>{
      const k = groupKeyOf(e);
      if(!groups[k]) groups[k] = { key:k, members:[], root:null };
      groups[k].members.push(e);
      if(!e.groupId) groups[k].root = e; // صاحب الإجراء الأصلي (اللي مالوش groupId)
    });
    const outstandingGroups = Object.values(groups).map(g=>{
      const remaining = g.members.reduce((s,e)=>s+(e.value-(e.discount||0)-e.paid),0);
      const root = g.root || g.members[0];
      return { key:g.key, remaining, root };
    }).filter(g=>g.remaining>0.009);
    if(!outstandingGroups.length){ box.innerHTML=''; return; }
    box.innerHTML = `<div class="stat-sub" style="margin:4px 0 6px;">عنده إجراءات متبقي منها مبلغ — تقدر تسجّل إيصال جديد مرتبط بيها بدل إجراء منفصل:</div>` +
      outstandingGroups.map(g=>`
        <div class="record" style="margin-bottom:6px;padding:10px 12px;">
          <div class="record-proc">${escapeHtml(g.root.proc)} — متبقي <b>${fmt(g.remaining)}</b> ج.م (${escapeHtml(g.root.date)})</div>
          <button type="button" class="btn-mini gold continue-payment-btn" data-key="${g.key}" style="margin-top:6px;">➕ تسجيل إيصال مرتبط بده</button>
        </div>`).join('');
    box.querySelectorAll('.continue-payment-btn').forEach(b=>{
      b.addEventListener('click', ()=> startContinuePayment(b.dataset.key));
    });
  }
  let continuingGroupKey = null;
  function startContinuePayment(groupKey){
    const members = entries.filter(e=>groupKeyOf(e)===groupKey);
    if(!members.length) return;
    const root = members.find(e=>!e.groupId) || members[0];
    const remaining = members.reduce((s,e)=>s+(e.value-(e.discount||0)-e.paid),0);
    continuingGroupKey = groupKey;
    document.getElementById('fPatient').value = root.patient;
    document.getElementById('fMedNum').value = root.medNum||'';
    document.getElementById('fDoctor').value = root.doctor;
    document.getElementById('fType').value = root.type;
    document.getElementById('fProc').value = 'دفعة إضافية — ' + root.proc;
    fValue.value = 0;
    document.getElementById('fQty').value = 1;
    fDiscount.value = '';
    fPaid.value = '';
    document.getElementById('fReceipt').value = '';
    updateRemaining();
    document.getElementById('continuePaymentInfo').textContent = `بتسجل إيصال مرتبط بـ: ${root.proc} — المتبقي قبل الإيصال ده: ${fmt(remaining)} ج.م`;
    document.getElementById('continuePaymentBanner').style.display = 'flex';
    document.getElementById('outstandingList').innerHTML = '';
    switchTab('add');
    document.getElementById('fPaid').focus();
  }
  document.getElementById('cancelContinuePayment').addEventListener('click', ()=>{
    continuingGroupKey = null;
    document.getElementById('continuePaymentBanner').style.display = 'none';
    updatePatientStatus();
  });

  // ---------- Price editing with history ----------
  // تعديل السعر: بيتسجّل في سجل أسعار للإضافة فقط (القديم والجديد والمستخدم والوقت)، ومبيأثرش على الإيصالات والخطط وأعمال المعمل السابقة
  // (الإيصال بيخزّن قيمته، والخطة بتنسخ السعر، وعمل المعمل بيخزّن سعر وحدته).
  function canEditPrices(){ return !!currentUser && currentUser.role==='manager' && !(currentUser.approved && currentUser.approved!=='approved'); }
  async function applyPriceChange(kind, obj, newPrice, extra){
    if(!canEditPrices()){ toast('تعديل الأسعار للمدير المعتمد فقط'); return false; }
    const np = Number(newPrice);
    if(newPrice==='' || !isFinite(np) || np<0 || np>10000000){ toast('اكتب سعر صحيح'); return false; }
    const old = Number(obj.price)||0;
    if(Math.abs(np-old)<1e-9){ toast('السعر لم يتغير'); return false; }
    const snapH = JSON.stringify(priceHistory);
    const rec = { id: genId(), ts: new Date().toISOString(), kind, refId: obj.id, name: obj.name, oldPrice: old, newPrice: np, by: currentUser.name, byUid: currentUser.uid || currentUser.id || '' };
    if(extra) Object.assign(rec, extra);
    if(kind==='service' && servicesInDocs){
      // الخدمة وسجل التغيير بيتكتبوا في عملية واحدة؛ قاعدة Firestore بتتحقق من وجود السجل المطابق قبل ما تسمح بتغيير السعر
      const oldLast = obj.lastPriceChangeId;
      obj.price = np; obj.lastPriceChangeId = rec.id; if(!obj._c) obj._c = Date.now();
      try{
        const sspec = DOC_COLLECTIONS.services, hspec = DOC_COLLECTIONS.priceHistory;
        const sdata = docOut(sspec, obj), hdata = docOut(hspec, rec);
        const batch = __db.batch();
        batch.set(clinicRef().collection('services').doc(obj.id), sdata);
        batch.set(clinicRef().collection('priceHistory').doc(rec.id), hdata);
        await batch.commit(); try{ window.dzQueued && window.dzQueued(); }catch(e){}
        (docSnap.services = docSnap.services || {})[obj.id] = JSON.stringify(sdata);
        (docSnap.priceHistory = docSnap.priceHistory || {})[rec.id] = JSON.stringify(hdata);
        priceHistory.unshift(rec);
      }catch(e){
        console.error('price change batch failed', e);
        obj.price = old; obj.lastPriceChangeId = oldLast;
        toast('تعذر حفظ تعديل السعر — ما اتغيّرش');
        return false;
      }
      logAction(`تعديل سعر خدمة "${obj.name}": ${fmt(old)} → ${fmt(np)}`);
      toast('تم تعديل السعر وتسجيله في السجل');
      return true;
    }
    obj.price = np;
    const savedOk = kind==='service' ? await saveServices() : await saveLabs();
    if(!savedOk){ obj.price = old; return false; }
    priceHistory.unshift(rec);
    if(!(await savePriceHistory())){
      priceHistory = JSON.parse(snapH); obj.price = old;
      if(kind==='service') await saveServices(); else await saveLabs();
      toast('تعذر تسجيل التغيير في سجل الأسعار — اتلغى التعديل');
      return false;
    }
    logAction(`تعديل سعر ${kind==='service'?'خدمة':'صنف معمل'} "${obj.name}": ${fmt(old)} → ${fmt(np)}`);
    toast('تم تعديل السعر وتسجيله في السجل');
    return true;
  }
  function startInlinePriceEdit(td, obj, kind, extra, afterRender){
    td.innerHTML = `<input type="number" step="0.01" min="0" class="price-inline" value="${Number(obj.price)||0}" style="width:96px;padding:6px 8px;border:1px solid var(--gold);border-radius:8px;background:var(--card);color:var(--ink);font-family:inherit;"> <button type="button" class="row-edit price-ok" aria-label="حفظ">✓</button> <button type="button" class="row-del price-cancel" aria-label="إلغاء">✕</button>`;
    const inp = td.querySelector('.price-inline'); inp.focus(); inp.select();
    const commit = async ()=>{ await applyPriceChange(kind, obj, inp.value, extra); afterRender(); };
    td.querySelector('.price-ok').addEventListener('click', commit);
    td.querySelector('.price-cancel').addEventListener('click', afterRender);
    inp.addEventListener('keydown', e=>{ if(e.key==='Enter') commit(); if(e.key==='Escape') afterRender(); });
  }
  function renderPriceHistory(){
    const box = document.getElementById('priceHistoryList'); if(!box) return;
    if(!canEditPrices()){ box.innerHTML = ''; return; }
    const list = priceHistory.slice().sort((a,b)=> (b.ts||'')>(a.ts||'')?1:-1).slice(0,100);
    box.innerHTML = '<h3 class="sub-title">سجل تغييرات الأسعار</h3>' + (list.map(h=>`
      <div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(h.name||'')} <span class="stat-sub">${h.kind==='lab'?('· معمل '+escapeHtml(h.labName||'')):'· خدمة'}</span></span><span>${escapeHtml((h.ts||'').slice(0,16).replace('T',' '))}</span></div>
      ${fmt(h.oldPrice)} ← <b>${fmt(h.newPrice)}</b> ج.م · ${escapeHtml(h.by||'')}</div>`).join('') || '<div class="empty-note">لا توجد تغييرات أسعار مسجلة بعد</div>');
  }

  // ---------- Services datalist + autofill ----------
  function rebuildServicesDatalist(){
    const dl = document.getElementById('servicesDatalist');
    dl.innerHTML = services.map(s=>`<option value="${escapeHtml(s.name)}">`).join('');
  }
  document.getElementById('fProc').addEventListener('input', function(){
    const s = services.find(s=>norm(s.name)===norm(this.value));
    if(s){
      document.getElementById('fValue').value = s.price;
      document.getElementById('fType').value = s.type;
      updateRemaining();
    }
  });

  // ---------- Patient matching ----------
  function findOrCreatePatient(name, medNum){
    const key = norm(name);
    let p = patients.find(p => norm(p.name) === key);
    if(!p){
      p = { id: genId(), name: name.trim(), medNum: (medNum||'').trim(), createdAt: new Date().toISOString() };
      patients.push(p);
    } else if(medNum && medNum.trim() && !p.medNum){
      p.medNum = medNum.trim();
    }
    return p;
  }

  // ---------- Add / edit entry form ----------
  const fValue = document.getElementById('fValue');
  const fDiscount = document.getElementById('fDiscount');
  const fPaid = document.getElementById('fPaid');
  function renderCartList(){
    const box = document.getElementById('cartList');
    if(!cartItems.length){ box.innerHTML = ''; return; }
    const total = cartItems.reduce((s,i)=>s+i.value,0);
    box.innerHTML = cartItems.map((it,i)=>`
      <div class="cart-item">
        <span class="ci-name">${escapeHtml(it.name)}</span>
        <span class="ci-value">${fmt(it.value)}</span>
        <button type="button" class="ci-del" data-i="${i}">✕</button>
      </div>
    `).join('') + `<div class="cart-total"><span>إجمالي البنود المضافة</span><span>${fmt(total)} ج.م</span></div>`;
    box.querySelectorAll('.ci-del').forEach(b=>{
      b.addEventListener('click', ()=>{ cartItems.splice(Number(b.dataset.i),1); renderCartList(); });
    });
  }
  document.getElementById('addCartItemBtn').addEventListener('click', ()=>{
    const name = document.getElementById('fProc').value.trim();
    const value = currentUnitTotal();
    if(!name || !value){ toast('اكتب اسم البند وقيمته الأول'); return; }
    cartItems.push({ name, value, qty: parseFloat(document.getElementById('fQty').value)||1, unitPrice: parseFloat(fValue.value)||0 });
    document.getElementById('fProc').value = '';
    fValue.value = '';
    document.getElementById('fQty').value = 1;
    updateRemaining();
    renderCartList();
    document.getElementById('fProc').focus();
    toast('تمت إضافة البند — اكتب البند التالي');
  });
  function currentUnitTotal(){
    const qty = parseFloat(document.getElementById('fQty').value)||1;
    return (parseFloat(fValue.value)||0) * qty;
  }
  function updateRemaining(){
    const unitTotal = currentUnitTotal();
    const cartTotal = cartItems.reduce((s,i)=>s+i.value,0);
    const v = unitTotal + cartTotal, disc = parseFloat(fDiscount.value)||0, p = parseFloat(fPaid.value)||0;
    const r = v - disc - p;
    document.getElementById('unitTotalDisplay').textContent = fmt(unitTotal) + ' ج.م';
    const el = document.getElementById('remainingDisplay');
    el.textContent = fmt(r) + ' ج.م';
    el.classList.toggle('owing', r>0);
  }
  fValue.addEventListener('input', updateRemaining);
  document.getElementById('fQty').addEventListener('input', updateRemaining);
  fDiscount.addEventListener('input', updateRemaining);
  fPaid.addEventListener('input', updateRemaining);
  document.getElementById('fDate').value = govToday();

  function checkReceiptDuplicate(){
    const receipt = document.getElementById('fReceipt').value.trim();
    const errEl = document.getElementById('receiptError');
    const inputEl = document.getElementById('fReceipt');
    if(!receipt){ errEl.classList.remove('show'); inputEl.classList.remove('err'); return true; }
    const dup = entries.find(e => norm(e.receipt)===norm(receipt) && e.id!==editingId);
    if(dup){
      errEl.textContent = `رقم الايصال ده مسجل قبل كده لـ ${dup.patient} بتاريخ ${dup.date}`;
      errEl.classList.add('show');
      inputEl.classList.add('err');
      return false;
    }
    errEl.classList.remove('show');
    inputEl.classList.remove('err');
    return true;
  }
  document.getElementById('fReceipt').addEventListener('input', (function(){let t=null;return function(){clearTimeout(t);t=setTimeout(checkReceiptDuplicate,140);};})());

  function resetForm(){
    document.getElementById('entryForm').reset();
    document.getElementById('fDate').value = govToday();
    document.getElementById('fType').value = 'اجراءات';
    if(currentUser && currentUser.role==='doctor' && currentUser.linkedDoctor){
      document.getElementById('fDoctor').value = currentUser.linkedDoctor;
    }
    cartItems = [];
    renderCartList();
    updateRemaining();
    editingId = null;
    continuingGroupKey = null;
    document.getElementById('editBanner').style.display = 'none';
    document.getElementById('continuePaymentBanner').style.display = 'none';
    document.getElementById('submitBtn').textContent = 'حفظ العملية';
    updatePatientStatus();
    updateMedNumStatus(false);
    checkReceiptDuplicate();
    if(!ocrState.applying){ clearOcrState(); clearPhotoState(); }
  }
  document.getElementById('cancelEditBtn').addEventListener('click', resetForm);

  document.getElementById('entryForm').addEventListener('submit', async function(e){
    e.preventDefault();
    if(currentUser){
      const __blk3 = govWriteBlocked('records');
      if(__blk3){ toast(__blk3); return; }
    }
    if(!doctors.length){ toast('أضف طبيبًا من تبويب "الأطباء" أولاً'); return; }
    const patientName = document.getElementById('fPatient').value.trim();
    const medNum = document.getElementById('fMedNum').value.trim();
    const phoneVal = document.getElementById('fPhone').value.trim();
    if(!patientName){ toast('اكتب اسم المريض'); return; }
    if(phoneVal && !/^[0-9+\-\s()]{5,20}$/.test(phoneVal)){ toast('رقم الهاتف غير صحيح'); return; }
    if(ocrState.active && !(document.getElementById('ocrConfirm')||{}).checked){ toast('لازم تأكد إنك راجعت البيانات المقروءة من الإيصال الأول'); return; }
    if(!checkReceiptDuplicate()){ toast('رقم الايصال مكرر، عدّله'); return; }
    const medCheck = checkMedNumConflict(patientName, medNum);
    if(medCheck.error){ toast(medCheck.error); return; }
    let medChangeApproved = false;
    if(medCheck.changeFrom){
      if(!currentUser || currentUser.role!=='manager'){ toast('تغيير الرقم الطبي لمريض موجود من صلاحية المدير بس'); return; }
      if(!confirm(`المريض "${medCheck.patient.name}" رقمه الطبي المسجل ${medCheck.changeFrom}. تغيّره إلى ${medNum} في كل إيصالاته؟`)) return;
      medChangeApproved = true;
    }

    const currentName = document.getElementById('fProc').value.trim();
    const currentValue = currentUnitTotal();
    let finalProc, finalValue, finalItems;
    const curQty = parseFloat(document.getElementById('fQty').value)||1, curUnit = parseFloat(fValue.value)||0;
    const mkItem = (name, qty, unitPrice, value)=>{
      const svc = services.find(s=>normName(s.name)===normName(name));
      return { name, qty, unitPrice, value, serviceId: svc?svc.id:'', category: svc?(svc.category||''):'' };
    };
    if(cartItems.length){
      const allItems = currentName ? [...cartItems, { name: currentName, value: currentValue, qty: curQty, unitPrice: curUnit }] : cartItems;
      finalProc = allItems.map(i=>i.name).join('، ');
      finalValue = allItems.reduce((s,i)=>s+i.value,0);
      finalItems = allItems.map(i=>mkItem(i.name, i.qty||1, i.unitPrice!==undefined ? i.unitPrice : i.value, i.value));
    } else {
      if(!currentName){ toast('اكتب اسم الاجراء'); return; }
      finalProc = currentName;
      finalValue = currentValue;
      finalItems = [mkItem(currentName, curQty, curUnit, currentValue)];
    }

    const snapEntries = JSON.stringify(entries), snapPatients = JSON.stringify(patients);
    const p = findOrCreatePatient(patientName, medNum);
    if(medChangeApproved){
      p.medNum = medNum;
      entries.forEach(en=>{ if(en.patientId===p.id) en.medNum = medNum; });
    }
    const data = {
      date: document.getElementById('fDate').value,
      patient: patientName,
      patientId: p.id,
      medNum: medNum,
      receipt: document.getElementById('fReceipt').value.trim(),
      doctor: document.getElementById('fDoctor').value,
      type: document.getElementById('fType').value,
      proc: finalProc,
      value: finalValue,
      discount: parseFloat(fDiscount.value)||0,
      paid: parseFloat(fPaid.value)||0,
    };
    data.items = finalItems;
    // صورة الإيصال: بتترفع الأول، ولو فشلت الإيصال بيتحفظ من غيرها
    if(photoState.dataUrl){
      const photoMeta = await uploadReceiptPhoto();
      if(photoMeta) data.photo = photoMeta;
      else toast('الصورة ما اترفعتش (النت؟) — الإيصال هيتحفظ من غير صورة');
    } else if(editingId){
      const oldPh = entries.find(x=>x.id===editingId);
      if(oldPh && oldPh.photo && !photoState.removed) data.photo = oldPh.photo;
    }
    const wasContinuation = !editingId && !!continuingGroupKey;
    if(wasContinuation){ data.groupId = continuingGroupKey; delete data.items; }
    if(editingId){
      const oldE = entries.find(x=>x.id===editingId);
      if(oldE){
        if(isContinuationEntry(oldE)) delete data.items;
        else if(oldE.proc===finalProc && Number(oldE.value)===Number(finalValue)){ if(oldE.items) data.items = oldE.items; else delete data.items; }
      }
    }

    let wasEdit = false;
    const __beforeEntry = editingId ? JSON.parse(JSON.stringify(entries.find(x=>x.id===editingId)||null)) : null;
    if(editingId && currentUser && currentUser.needApproval && currentUser.role!=='manager'){
      const __r = askReason('تعديل إيصال ' + (data.patient||''));
      if(__r===null || !__r) return;
      await govQueueApproval('entry-edit', { entityId:editingId, before:__beforeEntry, after:Object.assign({ id: editingId }, data), reason:__r, label:'إيصال ' + (data.receipt||'') + ' · ' + data.patient });
      toast('طلب التعديل اترفع لاعتماد المدير — الإيصال زي ما هو لحد الموافقة');
      clearPhotoState();
      return;
    }
    if(editingId){
      const idx = entries.findIndex(x=>x.id===editingId);
      if(idx>-1) entries[idx] = Object.assign({ id: editingId }, applyEntryAudit(data, entries[idx]));
      wasEdit = true;
    } else {
      entries.unshift(Object.assign({ id: genId() }, applyEntryAudit(data, null)));
    }

    if(!(await saveEntries())){
      entries = JSON.parse(snapEntries); patients = JSON.parse(snapPatients);
      rebuildPatientDatalist();
      toast('الإيصال ما اتسجلش — تعذر الحفظ. راجع الاتصال وحاول تاني');
      return;
    }
    const newPhone = phoneVal || ((ocrState.active && ocrState.phone) ? ocrState.phone : '');
    if(p && newPhone && p.phone !== newPhone){
      p.phone = newPhone;
      p.profileUpdatedBy = currentUser ? currentUser.name : '—';
      p.profileUpdatedAt = new Date().toISOString();
    }
    await savePatients();
    clearOcrState();
    clearPhotoState();
    continuingGroupKey = null;
    document.getElementById('continuePaymentBanner').style.display = 'none';
    toast(wasEdit ? 'تم تعديل العملية' : (wasContinuation ? 'تم تسجيل الإيصال وربطه بالإجراء السابق' : 'تم حفظ العملية'));
    resetForm();
    rebuildPatientDatalist();
    renderPeriodSelect(); renderFilterPeriodSelect();
    renderDashboard();
    renderRecords();
    renderPatients();
    renderCompareRangeOptions();
    renderCompareChart();
    document.getElementById('topbarSub').textContent = 'عدد العمليات المسجلة: ' + entries.length;
    logAction(`${wasEdit?'تعديل':(wasContinuation?'إيصال مرتبط':'إضافة')} إيصال: ${data.patient} · ${data.proc} · ${fmt(data.paid)} ج.م`, wasEdit ? { module:'records', entity:{type:'entry', id:editingId}, before:__beforeEntry, after:Object.assign({id:editingId}, data) } : { module:'records' });
    if(wasContinuation){
      const who = currentUser ? currentUser.name : '—';
      notifyManagers(`${who} سجّل إيصال مرتبط بـ "${data.proc}" للمريض ${data.patient} · ${fmt(data.paid)} ج.م`);
    }
    if(wasEdit){
      const who = currentUser ? currentUser.name : '—';
      notifyManagers(`${who} عدّل إيصال: ${data.patient} · ${data.proc} · ${fmt(data.paid)} ج.م بتاريخ ${data.date}`);
    }
  });

  function startEdit(id){
    const en = entries.find(x=>x.id===id);
    if(!en) return;
    cartItems = [];
    renderCartList();
    continuingGroupKey = null;
    document.getElementById('continuePaymentBanner').style.display = 'none';
    document.getElementById('fQty').value = 1;
    document.getElementById('fPatient').value = en.patient;
    document.getElementById('fMedNum').value = en.medNum||'';
    const enPat = patients.find(x=> x.id===en.patientId || norm(x.name)===norm(en.patient||''));
    document.getElementById('fPhone').value = (enPat && enPat.phone) || '';
    document.getElementById('fReceipt').value = en.receipt||'';
    document.getElementById('fDate').value = en.date;
    document.getElementById('fDoctor').value = en.doctor;
    document.getElementById('fType').value = en.type;
    document.getElementById('fProc').value = en.proc;
    fValue.value = en.value; fDiscount.value = en.discount||0; fPaid.value = en.paid;
    updateRemaining();
    updatePatientStatus();
    editingId = id;
    checkReceiptDuplicate();
    document.getElementById('editBanner').style.display = 'flex';
    document.getElementById('submitBtn').textContent = 'حفظ التعديل';
    clearOcrState();
    clearPhotoState();
    if(en.photo && en.photo.id){
      const token = ++photoLoadToken;
      loadReceiptPhoto(en.photo.id).then(d=>{
        if(token !== photoLoadToken || editingId !== id) return;
        if(d) showPhotoPreview(d, 'صورة محفوظة مع العملية — لو مسحتها هتتشال من الإيصال');
      });
    }
    switchTab('add');
  }

  async function deleteEntry(id){
    const removed = entries.find(x=>x.id===id);
    if(currentUser && currentUser.needApproval && currentUser.role!=='manager'){
      await govQueueApproval('entry-delete', { entityId:id, before:removed, after:null, label:'إيصال ' + (removed?removed.receipt:'') + ' · ' + (removed?removed.patient:'') });
      toast('طلب الحذف اترفع لاعتماد المدير');
      return;
    }
    const linkedCount = removed ? entries.filter(x=>x.groupId===removed.id).length : 0;
    if(removed && !confirm(`تأكيد حذف إيصال ${removed.patient} · ${removed.proc} · ${fmt(removed.paid)} ج.م؟ الحذف نهائي.` + (linkedCount ? `\n\nتنبيه: فيه ${linkedCount} إيصال مرتبط بالإجراء ده، وهيفضلوا بدون أصل (المتبقي هيتأثر).` : ''))) return;
    const snapDel = JSON.stringify(entries);
    entries = entries.filter(x=>x.id!==id);
    if(!(await saveEntries())){ entries = JSON.parse(snapDel); renderRecords(); renderPatients(); return; }
    renderPeriodSelect(); renderFilterPeriodSelect();
    renderDashboard();
    renderRecords();
    renderPatients();
    renderCompareRangeOptions();
    renderCompareChart();
    document.getElementById('topbarSub').textContent = 'عدد العمليات المسجلة: ' + entries.length;
    if(removed){
      logAction(`حذف إيصال: ${removed.patient} · ${removed.proc} · ${fmt(removed.paid)} ج.م`, { module:'records', entity:{type:'entry', id:id}, before:removed });
      const who = currentUser ? currentUser.name : '—';
      notifyManagers(`${who} حذف إيصال: ${removed.patient} · ${removed.proc} · ${fmt(removed.paid)} ج.م بتاريخ ${removed.date}`);
    }
  }

  document.addEventListener('click', function(e){
    const photoBtn = e.target.closest('.photo-btn');
    if(photoBtn){ openEntryPhoto(photoBtn.dataset.id); return; }
    const editBtn = e.target.closest('.edit-btn');
    if(editBtn){ startEdit(editBtn.dataset.id); return; }
    const delBtn = e.target.closest('.del-btn');
    if(delBtn){ deleteEntry(delBtn.dataset.id); return; }
    const printBtn = e.target.closest('.print-btn');
    if(printBtn){ printEntry(printBtn.dataset.id); return; }
  });

  function printHeaderHtml(subtitle){
    return `
      <div class="print-app-name">Dental Zone</div>
      <div class="receipt-clinic">${escapeHtml(settings.clinicName || 'عيادة الأسنان')}</div>
      <div class="receipt-sub">${escapeHtml(subtitle)}</div>
    `;
  }
  function printFooterHtml(extra){
    return `
      ${extra ? `<div class="receipt-footer">${extra}</div>` : ''}
      <div class="print-dev-credit">Developer: Dr. Ahmed Abdallah</div>
    `;
  }

  function buildReceiptHtml(e){
    const remaining = e.value - (e.discount||0) - e.paid;
    return `
      ${printHeaderHtml('إيصال دفع')}
      <div class="receipt-row"><span>التاريخ</span><b>${escapeHtml(e.date)}</b></div>
      <div class="receipt-row"><span>اسم المريض</span><b>${escapeHtml(e.patient)}</b></div>
      ${e.medNum ? `<div class="receipt-row"><span>الرقم الطبي الموحد</span><b>${escapeHtml(e.medNum)}</b></div>` : ''}
      ${e.receipt ? `<div class="receipt-row"><span>رقم الايصال</span><b>${escapeHtml(e.receipt)}</b></div>` : ''}
      <div class="receipt-row"><span>الطبيب</span><b>${escapeHtml(e.doctor)}</b></div>
      <div class="receipt-row"><span>نوع الخدمة</span><b>${escapeHtml(e.type)}</b></div>
      <div class="receipt-row"><span>الاجراء</span><b>${escapeHtml(e.proc)}</b></div>
      <div class="receipt-divider"></div>
      <div class="receipt-row"><span>القيمة</span><b>${fmt(e.value)} ج.م</b></div>
      ${e.discount ? `<div class="receipt-row"><span>الخصم</span><b>${fmt(e.discount)} ج.م</b></div>` : ''}
      <div class="receipt-row"><span>المدفوع</span><b>${fmt(e.paid)} ج.م</b></div>
      <div class="receipt-row total"><span>المتبقي</span><b>${fmt(remaining)} ج.م</b></div>
      ${printFooterHtml('شكرًا لزيارتكم')}
    `;
  }
  function printEntry(id){
    const e = entries.find(x=>x.id===id);
    if(!e) return;
    const html = buildReceiptHtml(e);
    document.getElementById('printReceiptContent').innerHTML = html;
    govShowPrintPreview(html);   // معاينة الأول — الطباعة نفسها من زرار «طباعة»
  }

  // ---------- حساب المعمل: المستحق والمدفوع للمعمل ----------
  // التسليم: المتوقع، والفعلي (يدوي، أو من حالة "تم التسليم" اللي المعمل بيسجّلها)، والتأخير
  function labDeliveryInfo(w){
    const actual = w.deliveredAt || ((w.status==='تم التسليم' && w.statusAt) ? w.statusAt.slice(0,10) : '');
    const exp = w.expectedDelivery || '';
    const today = govToday();
    return { actual, exp, late: !actual && !!exp && exp < today };
  }
  function labDeliveryHtml(w){
    const d = labDeliveryInfo(w);
    if(!d.exp && !d.actual) return '—';
    return `${d.exp?('متوقع '+escapeHtml(d.exp)):''}${d.actual?(`<br>سُلّم ${escapeHtml(d.actual)}`):''}${d.late?'<br><b style="color:var(--rose);">⚠️ متأخر</b>':''}`;
  }
  function labDue(labId){ return labsData.work.filter(w=>w.labId===labId && isCountedWork(w)).reduce((s,w)=>s+w.total,0); }
  function labPaidTotal(labId){ return (labsData.payments||[]).filter(p=>p.labId===labId).reduce((s,p)=>s+p.amount,0); }
  function labCasePaid(workId){ return (labsData.payments||[]).filter(p=>p.workId===workId).reduce((s,p)=>s+p.amount,0); }
  function labAccountHtml(lab, monthKey){
    const due = labDue(lab.id), paid = labPaidTotal(lab.id);
    const today = govToday();
    const paysAll = (labsData.payments||[]).filter(p=>p.labId===lab.id).sort((a,b)=> (b.date||'')>(a.date||'')?1:((b.date||'')<(a.date||'')?-1:0));
    const pays = (monthKey && monthKey!=='all') ? paysAll.filter(p=>monthKeyOf(p.date)===monthKey) : paysAll;
    const cases = labsData.work.filter(w=>w.labId===lab.id && isCountedWork(w) && (w.total - labCasePaid(w.id)) > 0.005).sort((a,b)=>a.date<b.date?1:-1);
    return `
      <h3 class="sub-title">حساب المعمل (المستحق والمدفوع)</h3>
      <div class="fin-table">
        <div class="fin-row"><span>إجمالي المستحق للمعمل (أعمال معتمدة)</span><b>${fmt(due)}</b></div>
        <div class="fin-row"><span>المدفوع للمعمل</span><b>${fmt(paid)}</b></div>
        <div class="fin-row total"><span>المتبقي للمعمل</span><b>${fmt(due-paid)}</b></div>
      </div>
      <div class="row2" style="margin-top:8px;">
        <div class="field" style="margin-bottom:8px;"><input type="date" class="lab-pay-date" value="${today}"></div>
        <div class="field" style="margin-bottom:8px;"><input type="number" step="0.01" min="0" class="lab-pay-amount" placeholder="المبلغ المدفوع للمعمل"></div>
      </div>
      <div class="row2">
        <div class="field" style="margin-bottom:8px;"><select class="lab-pay-case"><option value="">دفعة عامة على الحساب</option>${cases.map(w=>`<option value="${w.id}">${escapeHtml(w.patient||'—')} — ${escapeHtml(w.itemName||'')} (متبقي ${fmt(w.total-labCasePaid(w.id))})</option>`).join('')}</select></div>
        <div class="field" style="margin-bottom:8px;"><input type="text" class="lab-pay-note" maxlength="200" placeholder="ملاحظة (اختياري)"></div>
      </div>
      <button class="btn-mini gold lab-pay-add" data-lid="${lab.id}" style="width:100%;margin-bottom:8px;">💵 تسجيل دفعة للمعمل</button>
      ${pays.slice(0,30).map(p=>{ const w = p.workId ? labsData.work.find(x=>x.id===p.workId) : null; return `<div class="audit-item"><div class="a-top"><span class="a-user">${fmt(p.amount)} ج.م</span><span>${escapeHtml(p.date||'')}</span></div>${w?('على حالة: '+escapeHtml(w.patient||'')+' — '+escapeHtml(w.itemName||'')):'دفعة عامة على الحساب'}${p.note?(' · '+escapeHtml(p.note)):''}<span class="stat-sub"> · ${escapeHtml(p.by||'')}</span><button class="row-del lab-pay-del" data-id="${p.id}" style="float:left;">✕</button></div>`; }).join('')}`;
  }
  function wireLabAccount(box){
    box.querySelectorAll('.lab-pay-add').forEach(btn=>btn.addEventListener('click', async ()=>{
      const wrap = btn.parentElement;
      const lid = btn.dataset.lid;
      const amount = parseFloat(wrap.querySelector('.lab-pay-amount').value);
      const date = wrap.querySelector('.lab-pay-date').value;
      const workId = wrap.querySelector('.lab-pay-case').value;
      const note = wrap.querySelector('.lab-pay-note').value.trim();
      if(!amount || amount<=0 || !isFinite(amount)){ toast('اكتب مبلغ صحيح'); return; }
      if(!date){ toast('اختار التاريخ'); return; }
      if(workId){
        const w = labsData.work.find(x=>x.id===workId);
        const rest = w ? (w.total - labCasePaid(workId)) : 0;
        if(amount > rest + 0.005 && !confirm(`المبلغ أكبر من المتبقي على الحالة (${fmt(rest)}). تكمل؟`)) return;
      }
      const lab = labsData.labs.find(l=>l.id===lid); if(!lab) return;
      labsData.payments = labsData.payments || [];
      labsData.payments.unshift({ id: genId(), labId: lid, date, amount, workId: workId||'', note, by: currentUser?currentUser.name:'—', byUid: currentUser?(currentUser.uid||currentUser.id||''):'', ts: new Date().toISOString() });
      if(!(await saveLabs())){ renderLabs(); return; }
      logAction(`دفعة للمعمل ${lab.name}: ${fmt(amount)} ج.م`);
      toast('تم تسجيل الدفعة');
      renderLabs(); renderDashboard();
    }));
    box.querySelectorAll('.lab-pay-del').forEach(btn=>btn.addEventListener('click', async ()=>{
      const p = (labsData.payments||[]).find(x=>x.id===btn.dataset.id); if(!p) return;
      if(!confirm('حذف الدفعة دي؟')) return;
      labsData.payments = labsData.payments.filter(x=>x.id!==p.id);
      if(!(await saveLabs())){ renderLabs(); return; }
      logAction(`حذف دفعة معمل ${fmt(p.amount)} ج.م`);
      renderLabs();
    }));
  }

  function printLabInvoice(labId, periodKey, doctorFilter){
    periodKey = periodKey || 'all';
    doctorFilter = doctorFilter || '__all__';
    const lab = labsData.labs.find(l=>l.id===labId);
    if(!lab) return;
    const inPeriod = w => {
      if(periodKey==='all') return true;
      if(periodKey.startsWith('year:')) return periodKeyForDate(w.date).startsWith(periodKey.slice(5)+'-');
      return periodKeyForDate(w.date)===periodKey;
    };
    const matchesDoctor = w => doctorFilter==='__all__' ? true : (doctorFilter==='__none__' ? !w.doctor : w.doctor===doctorFilter);
    const work = labsData.work.filter(w=>w.labId===labId && isCountedWork(w) && inPeriod(w) && matchesDoctor(w)).sort((a,b)=>a.date<b.date?1:-1);
    const doctorText = doctorFilter==='__all__' ? 'كل الأطباء' : (doctorFilter==='__none__' ? 'بدون طبيب محدد' : doctorFilter);
    const total = work.reduce((s,w)=>s+w.total,0);
    const periodText = periodKey==='all' ? 'كل الفترات' : periodLabel(periodKey);
    const rows = work.map(w=>`
      <div class="receipt-row"><span>${escapeHtml(w.date)} — ${escapeHtml(w.itemName)}${w.patient?(' ('+escapeHtml(w.patient)+')'):''}${(doctorFilter==='__all__' && w.doctor)?(' — د. '+escapeHtml(w.doctor)):''}</span><b>${w.qty} × ${fmt(w.unitPrice)} = ${fmt(w.total)}</b></div>
    `).join('');
    const html = `
      ${printHeaderHtml('فاتورة معمل: ' + lab.name)}
      <div class="receipt-row"><span>الفترة</span><b>${escapeHtml(periodText)}</b></div>
      <div class="receipt-row"><span>الطبيب</span><b>${escapeHtml(doctorText)}</b></div>
      <div class="receipt-divider"></div>
      ${rows || '<div class="receipt-row"><span>لا يوجد شغل مسجل في هذه الفترة</span></div>'}
      <div class="receipt-divider"></div>
      <div class="receipt-row total"><span>الإجمالي المستحق للمعمل</span><b>${fmt(total)} ج.م</b></div>
      ${doctorFilter==='__all__' ? `
        <div class="receipt-row"><span>المدفوع للمعمل في الفترة</span><b>- ${fmt((labsData.payments||[]).filter(p=>p.labId===labId && (periodKey==='all' || (periodKey.startsWith('year:') ? periodKeyForDate(p.date).startsWith(periodKey.slice(5)+'-') : periodKeyForDate(p.date)===periodKey))).reduce((s,p)=>s+p.amount,0))} ج.م</b></div>
        <div class="receipt-row total"><span>الرصيد المتبقي للمعمل (تراكمي)</span><b>${fmt(labDue(labId)-labPaidTotal(labId))} ج.م</b></div>` : ''}
      ${printFooterHtml('تاريخ الطباعة: ' + govToday())}
    `;
    govShowPrintPreview(html, { zoom:true });   // معاينة بزووم الأول — الطباعة من زرار «طباعة»
  }

  // ---------- Doctor payroll ----------
  // نطاق كشف الطبيب: مفتاح فترة (all / year:YYYY / YYYY-MM) أو نطاق تواريخ { from, to }
  function doctorPayrollData(scope){
    if(scope && typeof scope==='object'){
      const inR = d => (!scope.from || d>=scope.from) && (!scope.to || d<=scope.to);
      return {
        scopedAll: entries.filter(e=>inR(e.date)),
        labAll: labWorkInPeriod('all').filter(w=>inR(w.date)),
        adjAll: adjustments.filter(a=>inR(a.date))
      };
    }
    return { scopedAll: entriesInPeriod(scope), labAll: labWorkInPeriod(scope), adjAll: adjustmentsInPeriod(scope) };
  }
  function computeDoctorPayroll(doctorName, scope){
    const pd = doctorPayrollData(scope);
    const scopedAll = pd.scopedAll;
    const scoped = scopedAll.filter(e=>e.doctor===doctorName);
    const sp = getSplits(doctorName);

    const totalCrownsGrossAll = scopedAll.filter(e=>e.type==='تركيبات').reduce((s,e)=>s+e.paid,0);
    const totalLabCost = pd.labAll.reduce((s,w)=>s+w.total,0);
    const netCrownsAll = totalCrownsGrossAll - totalLabCost;

    const scopedLabWork = pd.labAll;
    const attributedForDoctor = scopedLabWork.filter(w=>w.doctor===doctorName).reduce((s,w)=>s+w.total,0);
    const attributedAll = scopedLabWork.filter(w=>w.doctor && doctorNames().includes(w.doctor)).reduce((s,w)=>s+w.total,0);
    const unattributed = totalLabCost - attributedAll;

    const crownGrossForDoctor = scoped.filter(e=>e.type==='تركيبات').reduce((s,e)=>s+e.paid,0);
    const docLabCost = attributedForDoctor + (totalCrownsGrossAll>0 ? (crownGrossForDoctor/totalCrownsGrossAll)*unattributed : 0);
    const crownNetShareForDoctor = crownGrossForDoctor - docLabCost;
    const netRatio = crownGrossForDoctor>0 ? (crownNetShareForDoctor/crownGrossForDoctor) : 0;

    const rows = scoped.slice().sort((a,b)=>a.date<b.date?-1:1).map(e=>{
      let payout, pct;
      if(e.type==='تركيبات'){ payout = e.paid*netRatio*(sp.crown.doctor/100); pct = sp.crown.doctor; }
      else { payout = e.paid*(sp.checkup.doctor/100); pct = sp.checkup.doctor; }
      return { date:e.date, patient:e.patient, medNum:e.medNum, proc:e.proc, type:e.type, value:e.paid, pct, payout };
    });
    const grossRevenue = scoped.reduce((s,e)=>s+e.paid,0);
    const totalPayout = rows.reduce((s,r)=>s+r.payout,0);
    const adjList = pd.adjAll.filter(a=>a.doctorName===doctorName);
    const totalAdj = adjList.reduce((s,a)=>s+a.amount,0);
    return { rows, adjList, grossRevenue, totalPayout, totalAdj, net: totalPayout+totalAdj };
  }

  // ----- اختيار مدة كشف الطبيب من تبويب الأطباء -----
  function payrollScope(){
    const type = document.getElementById('payrollRangeType').value;
    const today = govToday();
    if(type==='day'){
      const d = document.getElementById('payrollDay').value || today;
      return { type, from:d, to:d, label:'يوم ' + d };
    }
    if(type==='period'){
      const k = document.getElementById('payrollPeriod').value || currentPeriodKey();
      const [a,b] = periodDateRange(k);
      return { type, from:a, to:b, label: periodLabel(k) };
    }
    if(type==='months'){
      let n = parseInt(document.getElementById('payrollMonths').value, 10);
      if(!n || n < 1) n = 1;
      if(n > 120) n = 120;
      const [a] = periodDateRange(shiftPeriodKey(currentPeriodKey(), -(n-1)));
      return { type, from:a, to:today, label:'آخر ' + n + (n===1?' شهر':' شهور') + ' (' + a + ' → ' + today + ')' };
    }
    if(type==='range'){
      const a = document.getElementById('payrollFrom').value || '';
      const b = document.getElementById('payrollTo').value || '';
      if(!a && !b) return { type, from:'', to:'', label:'كل اللي متسجل' };
      return { type, from:a, to:b, label:(a||'—') + ' → ' + (b||'—') };
    }
    return { type:'all', from:'', to:'', label:'كل اللي متسجل' };
  }
  function syncPayrollRangeUi(){
    const type = document.getElementById('payrollRangeType').value;
    const show = (id, on)=>{ const el = document.getElementById(id); if(el) el.style.display = on ? '' : 'none'; };
    show('payrollDayWrap', type==='day');
    show('payrollPeriodWrap', type==='period');
    show('payrollMonthsWrap', type==='months');
    show('payrollFromWrap', type==='range');
    show('payrollToWrap', type==='range');
    const note = document.getElementById('payrollRangeNote');
    if(note){
      const sc = payrollScope();
      note.textContent = (sc.type==='all' || (sc.type==='range' && !sc.from && !sc.to)) ? 'هيتطبع كل اللي متسجل للطبيب.' : ('هيتطبع الكشف عن: ' + sc.label);
    }
  }
  function initPayrollRangeUi(){
    const psel = document.getElementById('payrollPeriod');
    if(psel){
      const prev = psel.value;
      psel.innerHTML = buildPeriodOptionsHtml();
      psel.value = (prev && Array.from(psel.options).some(o=>o.value===prev)) ? prev : currentPeriodKey();
    }
    const day = document.getElementById('payrollDay');
    if(day && !day.value) day.value = govToday();
    syncPayrollRangeUi();
  }
  ['payrollRangeType','payrollDay','payrollPeriod','payrollMonths','payrollFrom','payrollTo'].forEach(id=>{
    const el = document.getElementById(id);
    if(el){ el.addEventListener('change', syncPayrollRangeUi); el.addEventListener('input', syncPayrollRangeUi); }
  });

  function printDoctorPayroll(doctorName, mode){
    const scope = payrollScope();
    const data = computeDoctorPayroll(doctorName, scope);
    const periodText = scope.label;
    let body = '';
    if(mode==='detailed'){
      body = data.rows.map(r=>`
        <div class="receipt-row"><span>${escapeHtml(r.date)} — ${escapeHtml(r.patient)} — ${escapeHtml(r.proc)}</span><b>${fmt(r.value)} × ${r.pct}٪ = ${fmt(r.payout)}</b></div>
      `).join('') || '<div class="receipt-row"><span>لا توجد عمليات في هذه الفترة</span></div>';
      body += `<div class="receipt-divider"></div>`;
      body += `<div class="receipt-row"><span>إجمالي مستحق الإجراءات</span><b>${fmt(data.totalPayout)} ج.م</b></div>`;
    } else {
      body = `
        <div class="receipt-row"><span>إجمالي إيرادات الطبيب</span><b>${fmt(data.grossRevenue)} ج.م</b></div>
        <div class="receipt-row"><span>إجمالي مستحق الطبيب</span><b>${fmt(data.totalPayout)} ج.م</b></div>
      `;
    }
    if(data.adjList.length){
      body += data.adjList.map(a=>`<div class="receipt-row"><span>${escapeHtml(a.date)} — تسوية (${escapeHtml(a.kind||'أخرى')})${a.note?(' — '+escapeHtml(a.note)):''}</span><b class="${a.amount<0?'':''}">${a.amount<0?'':'+'}${fmt(a.amount)} ج.م</b></div>`).join('');
    }
    const html = `
      ${printHeaderHtml((mode==='detailed'?'كشف مفصل — ':'كشف مختصر — ') + 'راتب الطبيب: ' + doctorName)}
      <div class="receipt-row"><span>المدة</span><b>${escapeHtml(periodText)}</b></div>
      <div class="receipt-divider"></div>
      ${body}
      <div class="receipt-row total"><span>صافي مستحق الطبيب</span><b>${fmt(data.net)} ج.م</b></div>
      ${printFooterHtml('تاريخ الطباعة: ' + govToday())}
    `;
    document.getElementById('printReceiptContent').innerHTML = html;
    govShowPrintPreview(html, { zoom:true });
  }

  // ----- تعديل نوع الخدمة لإيصالات الطبيب من تبويب الأطباء -----
  const ENTRY_TYPE_OPTS = ['كشف','اجراءات','تركيبات'];
  let docTypeDoctor = null;
  function openDocTypeModal(name){
    if(currentUser && currentUser.supervisorView){ toast('وضع المتابعة للقراءة فقط'); return; }
    docTypeDoctor = name;
    document.getElementById('docTypeTitle').textContent = 'تعديل نوع الخدمة — ' + name;
    document.getElementById('docTypeSearch').value = '';
    renderDocTypeList();
    document.getElementById('docTypeModal').classList.add('open');
  }
  function closeDocTypeModal(){
    document.getElementById('docTypeModal').classList.remove('open');
    docTypeDoctor = null;
  }
  function renderDocTypeList(){
    const box = document.getElementById('docTypeList');
    if(!box || !docTypeDoctor) return;
    const q = norm(document.getElementById('docTypeSearch').value || '');
    const list = entries.filter(e=>e.doctor===docTypeDoctor)
      .filter(e=>!q || [e.patient, e.proc, e.receipt, e.medNum, e.date, e.type].some(v=>norm(v).includes(q)))
      .sort((a,b)=> a.date<b.date ? 1 : (a.date>b.date ? -1 : 0));
    document.getElementById('docTypeCount').textContent = list.length + ' إيصال' + (q ? ' مطابق للبحث' : ' للطبيب');
    if(!list.length){ box.innerHTML = '<div class="empty-note">مفيش إيصالات مسجلة للطبيب ده</div>'; return; }
    const table = document.createElement('table');
    table.className = 'mini-table responsive';
    table.innerHTML = `<thead><tr><th>التاريخ</th><th>المريض</th><th>الإجراء</th><th>نوع الخدمة</th><th>المدفوع</th></tr></thead><tbody>
      ${list.map(e=>{
        const cur = e.type || '';
        const opts = (cur && !ENTRY_TYPE_OPTS.includes(cur) ? [cur] : []).concat(ENTRY_TYPE_OPTS);
        return `<tr>
          <td data-label="التاريخ">${escapeHtml(e.date||'')}</td>
          <td data-label="المريض">${escapeHtml(e.patient||'')}</td>
          <td data-label="الإجراء">${escapeHtml(e.proc||'')}</td>
          <td data-label="نوع الخدمة"><select class="doc-type-sel" data-id="${e.id}" style="width:100%;min-height:38px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink);font-family:inherit;">${opts.map(t=>`<option value="${escapeHtml(t)}" ${t===cur?'selected':''}>${escapeHtml(t)}</option>`).join('')}</select></td>
          <td data-label="المدفوع">${fmt(e.paid)}</td>
        </tr>`;
      }).join('')}
    </tbody>`;
    box.innerHTML = '';
    box.appendChild(table);
    box.querySelectorAll('.doc-type-sel').forEach(sel=>{
      sel.addEventListener('change', async ()=>{
        const e = entries.find(x=>x.id===sel.dataset.id); if(!e) return;
        const oldType = e.type || '';
        const newType = sel.value;
        if(newType===oldType) return;
        e.type = newType;
        const ok = await saveEntries();
        if(!ok){ e.type = oldType; sel.value = oldType; toast('التعديل ما اتحفظش — جرّب تاني'); return; }
        logAction(`تعديل نوع الخدمة للإيصال: ${e.patient} · ${e.proc} من ${oldType||'—'} إلى ${newType}`, { module:'records', entity:{type:'entry', id:e.id}, before:{type:oldType}, after:{type:newType} });
        toast('تم تعديل نوع الخدمة');
        renderPeriodSelect(); renderFilterPeriodSelect();
        renderDashboard(); renderRecords(); renderPatients();
        try{ renderCompareRangeOptions(); renderCompareChart(); }catch(err){}
      });
    });
  }
  document.getElementById('closeDocTypeBtn').addEventListener('click', closeDocTypeModal);
  document.getElementById('docTypeModal').addEventListener('click', ev=>{ if(ev.target===ev.currentTarget) closeDocTypeModal(); });
  document.getElementById('docTypeSearch').addEventListener('input', renderDocTypeList);

  // ---------- «اليوم في لمحة» (لوحة الرئيسية) ----------
  function renderGlance(){
    const host = document.getElementById('todayGlance');
    if(!host) return;
    if(currentUser && currentUser.role==='lab'){ host.style.display = 'none'; return; }
    host.style.display = '';
    const today = govToday();
    const gd = document.getElementById('glanceDate');
    if(gd) gd.textContent = bkDayLabel(today);
    const tabs = currentUser ? allowedTabs() : ['queue','add','expenses','patients'];
    const canQueue = tabs.includes('queue');
    const canExp = tabs.includes('expenses');
    const dayList = (queue||[]).filter(q=>q && q.date===today);
    const cnt = { booked:0, arrived:0, done:0, cancelled:0 };
    dayList.forEach(q=>{ const st0 = bkNormStatus(q.status); cnt[st0] = (cnt[st0]||0) + 1; });
    const todayEntries = (entries||[]).filter(e=>e && e.date===today);
    const paidToday = todayEntries.reduce((s,e)=> s + (Number(e.paid)||0), 0);
    const expToday = (expenses||[]).filter(x=>x && x.date===today).reduce((s,x)=> s + (Number(x.amount)||0), 0);
    const netToday = paidToday - expToday;
    const st = document.getElementById('glanceStats');
    if(st){
      st.innerHTML = `
        <div class="glance-stat"><div class="gs-label">حجوزات النهاردة</div><div class="gs-val">${dayList.length}</div><div class="gs-sub">${cnt.booked} محجوز · ${cnt.arrived} وصل · ${cnt.done} تم${cnt.cancelled ? (' · ' + cnt.cancelled + ' ملغي') : ''}</div></div>
        <div class="glance-stat"><div class="gs-label">في العيادة الآن</div><div class="gs-val">${cnt.arrived}</div><div class="gs-sub">${cnt.booked ? (cnt.booked + ' حجز لسه جاي') : 'مفيش حجوزات منتظرة'}</div></div>
        <div class="glance-stat"><div class="gs-label">إيراد النهاردة (المحصّل)</div><div class="gs-val">${fmt(paidToday)} <small>ج.م</small></div><div class="gs-sub">${todayEntries.length} إيصال</div></div>
        <div class="glance-stat"><div class="gs-label">صافي النهاردة</div><div class="gs-val${netToday < 0 ? ' neg' : ''}">${fmt(netToday)} <small>ج.م</small></div><div class="gs-sub">${canExp ? ('بعد مصروفات ' + fmt(expToday) + ' ج.م') : 'المصروفات مش متاحة لدورك'}</div></div>`;
    }
    const listBox = document.getElementById('glanceList');
    if(listBox){
      if(!canQueue){
        listBox.innerHTML = '<div class="empty-note">حجوزات العيادة اليومية مش متاحة لدورك الحالي</div>';
      } else {
        const list = bkSorted(today);
        listBox.innerHTML = list.length ? list.slice(0, 12).map(q=>{
          const S = BK_STATUS[bkNormStatus(q.status)];
          return `<div class="glance-row"><span class="glance-time">${escapeHtml(bkTime(q) || '—')}</span><span class="glance-name">${escapeHtml(q.patientName || '—')}${q.procedure ? `<small>${escapeHtml(q.procedure)}</small>` : ''}</span><span class="bk-badge ${S.cls}">${S.label}</span></div>`;
        }).join('') + (list.length > 12 ? `<div class="stat-sub" style="margin-top:6px;">+ ${list.length - 12} حجز كمان — افتح الحجوزات</div>` : '')
          : '<div class="empty-note">مفيش حجوزات النهاردة — اضغط «حجز جديد»</div>';
      }
    }
    const bBook = document.getElementById('glanceNewBooking');
    if(bBook) bBook.style.display = canQueue ? '' : 'none';
    const bExp = document.getElementById('glanceNewExpense');
    if(bExp) bExp.style.display = canExp ? '' : 'none';
  }
  (function wireGlance(){
    const on2 = (id, ev, fn)=>{ const el = document.getElementById(id); if(el) el.addEventListener(ev, fn); };
    on2('glanceOpenQueue','click', ()=> switchTab('queue'));
    on2('glanceNewEntry','click', ()=> switchTab('add'));
    on2('glanceNewExpense','click', ()=> switchTab('expenses'));
    on2('glanceNewPatient','click', ()=> switchTab('patients'));
    on2('glanceNewBooking','click', ()=>{
      switchTab('queue');
      const f = document.getElementById('bkForm');
      if(!f) return;
      if(f.style.display === 'none'){ try{ bkStopEdit(); }catch(e){} const t = document.getElementById('bkAddToggle'); if(t) t.click(); }
      const dIn = document.getElementById('bkDateIn'); if(dIn) dIn.value = govToday();
      const n = document.getElementById('bkName'); if(n){ try{ n.focus(); }catch(e){} }
    });
  })();

  // ---------- Dashboard ----------
  function renderDashboard(){
    try{ govRenderInstructions(); }catch(e){}
    try{ renderGlance(); }catch(e){ console.warn('glance', e); }
    const scoped = entriesInPeriod(selectedPeriod);
    const totalIncome = scoped.reduce((s,e)=>s+e.paid,0);
    const totalOutstanding = scoped.reduce((s,e)=>s+(e.value-(e.discount||0)-e.paid),0);
    const totalCheckup = scoped.filter(e=>e.type==='كشف').reduce((s,e)=>s+e.paid,0);
    const totalProcedures = scoped.filter(e=>e.type==='اجراءات').reduce((s,e)=>s+e.paid,0);
    const totalCrownsGross = scoped.filter(e=>e.type==='تركيبات').reduce((s,e)=>s+e.paid,0);
    const totalCheckupProc = totalCheckup + totalProcedures;
    const totalLabCost = labWorkInPeriod(selectedPeriod).reduce((s,w)=>s+w.total,0);
    const netCrowns = totalCrownsGross - totalLabCost;
    const grandTotal = netCrowns + totalCheckupProc;
    const crownSharePct = grandTotal>0 ? (netCrowns/grandTotal*100) : 0;
    const checkupProcSharePct = grandTotal>0 ? (totalCheckupProc/grandTotal*100) : 0;

    document.getElementById('statTotalIncome').textContent = fmt(totalIncome) + ' ج.م';
    document.getElementById('statTotalOutstanding').textContent = totalOutstanding>0 ? ('متبقي غير محصّل: ' + fmt(totalOutstanding) + ' ج.م') : '';
    document.getElementById('statProcedures').textContent = fmt(totalCheckupProc) + ' ج.م';
    document.getElementById('statCrowns').textContent = fmt(totalCrownsGross) + ' ج.م';

    const scopedExpenses = expensesInPeriod(selectedPeriod);
    const totalExpenses = scopedExpenses.reduce((s,x)=>s+x.amount,0);
    const netAfterExpenses = grandTotal - totalExpenses;

    document.getElementById('finTable').innerHTML = `
      <div class="fin-row"><span>إجمالي التركيبات (قبل خصم المعمل)</span><b>${fmt(totalCrownsGross)}</b></div>
      <div class="fin-row"><span>تكلفة المعامل</span><b class="neg">- ${fmt(totalLabCost)}</b></div>
      <div class="fin-row total"><span>صافي دخل التركيبات</span><b>${fmt(netCrowns)}</b></div>
      <div class="fin-row"><span>إجمالي الكشف والتدخلات</span><b>${fmt(totalCheckupProc)}</b></div>
      <div class="fin-row total grand"><span>الإجمالي النهائي (قبل المصروفات)</span><b>${fmt(grandTotal)}</b></div>
      <div class="fin-row pct"><span>نسبة التركيبات الصافية من الإجمالي</span><b>${crownSharePct.toFixed(1)}٪</b></div>
      <div class="fin-row pct"><span>نسبة الكشف والتدخلات من الإجمالي</span><b>${checkupProcSharePct.toFixed(1)}٪</b></div>
      <div class="fin-row"><span>إجمالي المصروفات</span><b class="neg">- ${fmt(totalExpenses)}</b></div>
      <div class="fin-row total grand"><span>صافي الإيراد النهائي (بعد المصروفات)</span><b>${fmt(netAfterExpenses)}</b></div>
    `;

    // per-doctor gross amounts by bucket
    const byDocCheckupProc = {};
    const byDocCrownGross = {};
    const byDocTotal = {};
    doctorNames().forEach(name=>{ byDocCheckupProc[name]=0; byDocCrownGross[name]=0; byDocTotal[name]=0; });
    scoped.forEach(e=>{
      if(!(e.doctor in byDocTotal)) return;
      byDocTotal[e.doctor] += e.paid;
      if(e.type==='كشف' || e.type==='اجراءات') byDocCheckupProc[e.doctor] += e.paid;
      else if(e.type==='تركيبات') byDocCrownGross[e.doctor] += e.paid;
    });

    // lab cost attributed directly to a doctor vs unattributed (distributed proportionally)
    const scopedLabWork = labWorkInPeriod(selectedPeriod);
    const attributedLabCost = {};
    doctorNames().forEach(name=>{ attributedLabCost[name]=0; });
    let attributedLabTotal = 0;
    scopedLabWork.forEach(w=>{
      if(w.doctor && (w.doctor in attributedLabCost)){ attributedLabCost[w.doctor]+=w.total; attributedLabTotal+=w.total; }
    });
    const unattributedLabCost = totalLabCost - attributedLabTotal;

    let totalDoctorsShare = 0, totalMeShare = 0, totalHospitalShare = 0;
    const scopedAdjustments = adjustmentsInPeriod(selectedPeriod);
    const doctorCalc = {};
    doctorNames().forEach(name=>{
      const sp = getSplits(name);
      const checkupAmt = byDocCheckupProc[name]||0;
      const crownGross = byDocCrownGross[name]||0;
      const docLabCost = attributedLabCost[name] + (totalCrownsGross>0 ? (crownGross/totalCrownsGross)*unattributedLabCost : 0);
      const crownNetShare = crownGross - docLabCost;

      const docFromCheckup = checkupAmt * (sp.checkup.doctor/100);
      const meFromCheckup = checkupAmt * (sp.checkup.me/100);
      const hospFromCheckup = checkupAmt * (sp.checkup.hospital/100);

      const docFromCrown = crownNetShare * (sp.crown.doctor/100);
      const meFromCrown = crownNetShare * (sp.crown.me/100);
      const hospFromCrown = crownNetShare * (sp.crown.hospital/100);

      const adjTotal = scopedAdjustments.filter(a=>a.doctorName===name).reduce((s,a)=>s+a.amount,0);

      const docPayout = docFromCheckup + docFromCrown + adjTotal;
      const mePayout = meFromCheckup + meFromCrown;
      const hospPayout = hospFromCheckup + hospFromCrown;

      doctorCalc[name] = { checkupAmt, crownGross, crownNetShare, docPayout, mePayout, hospPayout, adjTotal };
      totalDoctorsShare += docPayout; totalMeShare += mePayout; totalHospitalShare += hospPayout;
    });

    document.getElementById('statDoctorsShare').textContent = fmt(totalDoctorsShare) + ' ج.م';
    document.getElementById('statMeShare').textContent = fmt(totalMeShare) + ' ج.م';
    document.getElementById('statHospitalShare').textContent = fmt(totalHospitalShare) + ' ج.م';

    const wrap = document.getElementById('doctorBreakdown');
    let names = Object.keys(byDocTotal);
    const isRestrictedDoctor = currentUser && currentUser.role==='doctor';
    if(isRestrictedDoctor){
      names = names.filter(n=>n===currentUser.linkedDoctor);
    }
    if(!names.length){
      wrap.innerHTML = isRestrictedDoctor
        ? '<div class="empty-note">حسابك مش مرتبط باسم طبيب بعد — كلم المدير يربطك من تبويب "المستخدمون"</div>'
        : '<div class="empty-note">لا يوجد أطباء بعد. أضف طبيبًا من تبويب "الأطباء"</div>';
    } else {
      wrap.innerHTML = '<div class="stat-card" style="padding:4px 14px;"></div>';
      const card = wrap.querySelector('.stat-card');
      names.sort((a,b)=>byDocTotal[b]-byDocTotal[a]).forEach(name=>{
        const pct = totalIncome>0 ? (byDocTotal[name]/totalIncome*100) : 0;
        const c = doctorCalc[name];
        const row = document.createElement('div');
        row.className = 'doc-row';
        row.innerHTML = `
          <div class="doc-row-top">
            <div class="doc-name">${escapeHtml(name)}</div>
            <div class="doc-bar-track"><div class="doc-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
            <div class="doc-pct">${pct.toFixed(1)}٪</div>
          </div>
          <div class="doc-sub">نصيبه <b>${fmt(c.docPayout)}</b> · نصيب الإدارة <b>${fmt(c.mePayout)}</b> · نصيب العيادة <b>${fmt(c.hospPayout)}</b>${c.adjTotal ? ` · تسويات <b class="${c.adjTotal<0?'adj-neg':'adj-pos'}">${c.adjTotal<0?'':'+'}${fmt(c.adjTotal)}</b>` : ''}</div>
        `;
        card.appendChild(row);
      });
    }
  }

  // ---------- Records ----------
  // ---------- Audit fields on receipts ----------
  const ENTRY_AUDIT_FIELDS = ['date','patient','medNum','receipt','doctor','type','proc','value','discount','paid'];
  const ENTRY_FIELD_LABELS = { date:'التاريخ', patient:'المريض', medNum:'الرقم الطبي', receipt:'الإيصال', doctor:'الطبيب', type:'النوع', proc:'الإجراء', value:'القيمة', discount:'الخصم', paid:'المدفوع' };
  function actorInfo(){ return { name: currentUser ? currentUser.name : '—', uid: currentUser ? (currentUser.uid || currentUser.id || '') : '' }; }
  // يضيف منفّذ العملية تلقائيًا، ولو تعديل يحتفظ بالقيم السابقة (آخر ١٠ تعديلات) ويحافظ على الربط بالإجراء السابق
  function applyEntryAudit(newData, oldEntry){
    const who = actorInfo(), now = new Date().toISOString();
    if(!oldEntry) return Object.assign({}, newData, { createdBy: who.name, createdByUid: who.uid, createdAt: now });
    const out = Object.assign({}, newData, { createdBy: oldEntry.createdBy, createdByUid: oldEntry.createdByUid, createdAt: oldEntry.createdAt });
    if(oldEntry.groupId && !out.groupId) out.groupId = oldEntry.groupId;
    const changed = ENTRY_AUDIT_FIELDS.filter(f => String(oldEntry[f] ?? '') !== String(newData[f] ?? ''));
    if(changed.length){
      const before = {}; changed.forEach(f=>{ before[f] = oldEntry[f]; });
      out.updatedBy = who.name; out.updatedByUid = who.uid; out.updatedAt = now;
      out.history = (oldEntry.history || []).concat([{ at: now, by: who.name, byUid: who.uid, before }]).slice(-10);
    } else {
      if(oldEntry.updatedBy){ out.updatedBy = oldEntry.updatedBy; out.updatedByUid = oldEntry.updatedByUid; out.updatedAt = oldEntry.updatedAt; }
      if(oldEntry.history) out.history = oldEntry.history;
    }
    return out;
  }

  function buildRecordCard(e){
    const remaining = e.value - (e.discount||0) - e.paid;
    const div = document.createElement('div');
    div.className = 'record';
    div.innerHTML = `
      <div class="record-top">
        <div>
          <div class="record-name ${e.patientId?'patient-link':''}" ${e.patientId?('data-pid="'+e.patientId+'"'):''}>${escapeHtml(e.patient||'—')}</div>
          <div class="record-date">${escapeHtml(e.date||'')}${e.medNum?' · رقم طبي '+escapeHtml(e.medNum):''}${e.receipt?' · ايصال '+escapeHtml(e.receipt):''}${e.groupId?' · 🔗 مرتبط بإجراء سابق':''}</div>
        </div>
        <div class="record-badge badge-${e.type}">${e.type}</div>
      </div>
      <div class="record-proc">${escapeHtml(e.proc||'')}</div>
      <div class="record-nums">
        <span>القيمة <b>${fmt(e.value)}</b></span>
        ${e.discount ? `<span>الخصم <b>${fmt(e.discount)}</b></span>` : ''}
        <span>المدفوع <b>${fmt(e.paid)}</b></span>
        <span>المتبقي <b>${fmt(remaining)}</b></span>
      </div>
      ${(e.createdBy||e.updatedBy) ? `<div class="stat-sub" style="margin-top:6px;">${e.createdBy?('سجّله: '+escapeHtml(e.createdBy)):''}${e.updatedBy?(' · آخر تعديل: '+escapeHtml(e.updatedBy)+' '+escapeHtml((e.updatedAt||'').slice(0,10))):''}</div>` : ''}
      ${(e.history && e.history.length) ? `<details style="margin-top:4px;"><summary class="stat-sub" style="cursor:pointer;">سجل التعديلات (${e.history.length})</summary>${e.history.slice().reverse().map(h=>`<div class="stat-sub">${escapeHtml((h.at||'').slice(0,16).replace('T',' '))} — ${escapeHtml(h.by||'')}: ${Object.keys(h.before||{}).map(k=>escapeHtml(ENTRY_FIELD_LABELS[k]||k)+' كان '+escapeHtml(String(h.before[k]))).join('، ')}</div>`).join('')}</details>` : ''}
      <div class="record-foot">
        <div class="record-doc">${escapeHtml(e.doctor||'')}</div>
        <div class="record-actions">
          ${(e.photo && e.photo.id) ? `<button class="photo-btn" data-id="${e.id}">📷 الصورة</button>` : ''}
          <button class="print-btn" data-id="${e.id}">طباعة</button>
          ${canManageEntry(e) ? `<button class="edit-btn" data-id="${e.id}">تعديل</button><button class="del-btn" data-id="${e.id}">حذف</button>` : ''}
        </div>
      </div>
    `;
    return div;
  }

  function renderRecords(){
    const fd = document.getElementById('filterDoctor').value;
    const ft = document.getElementById('filterType').value;
    const fromVal = document.getElementById('filterFrom').value;
    const toVal = document.getElementById('filterTo').value;
    const q = norm(document.getElementById('recordSearch').value);
    const list = entries.filter(e =>
      (!fd || e.doctor===fd) &&
      (!ft || e.type===ft) &&
      (!fromVal || e.date>=fromVal) &&
      (!toVal || e.date<=toVal) &&
      (!q || norm(e.patient).includes(q) || norm(e.doctor).includes(q) || norm(e.receipt).includes(q) || norm(e.medNum).includes(q))
    ).sort((a,b)=> a.date===b.date ? 0 : (a.date<b.date?1:-1));
    const listPaidTotal = list.reduce((s,e)=>s+e.paid,0);
    document.getElementById('entriesCount').textContent = `${list.length} إيصال معروض · إجمالي المدفوع ${fmt(listPaidTotal)} ج.م` + (list.length!==entries.length ? ` (من أصل ${entries.length})` : '');
    const box = document.getElementById('recordsList');
    box.innerHTML = '';
    if(!list.length){ box.innerHTML = '<div class="empty-note">لا توجد عمليات مطابقة</div>'; return; }
    list.forEach(e=>box.appendChild(buildRecordCard(e)));
  }
  function renderFilterPeriodSelect(){
    const sel = document.getElementById('filterPeriod');
    const prev = sel.value || 'all';
    sel.innerHTML = '<option value="all">كل التواريخ</option>' + buildPeriodOptionsHtml();
    sel.value = prev;
  }
  document.getElementById('filterPeriod').addEventListener('change', function(){
    const [from, to] = periodDateRange(this.value);
    document.getElementById('filterFrom').value = from || '';
    document.getElementById('filterTo').value = to || '';
    renderRecords();
  });
  document.getElementById('filterDoctor').addEventListener('change', renderRecords);
  document.getElementById('filterType').addEventListener('change', renderRecords);
  document.getElementById('filterFrom').addEventListener('change', renderRecords);
  document.getElementById('filterTo').addEventListener('change', renderRecords);
  document.getElementById('recordSearch').addEventListener('input', (function(){let t=null;return function(){clearTimeout(t);t=setTimeout(renderRecords,140);};})());

  // ---------- Expenses ----------
  let editingExpenseId = null;
  document.getElementById('expDate').value = govToday();

  function resetExpenseForm(){
    document.getElementById('expDate').value = govToday();
    document.getElementById('expAmount').value = '';
    document.getElementById('expCategory').value = 'مستلزمات طبية';
    document.getElementById('expDesc').value = '';
    editingExpenseId = null;
    document.getElementById('expenseEditBanner').style.display = 'none';
    document.getElementById('expenseFormTitle').textContent = 'إضافة مصروف';
    document.getElementById('addExpenseBtn').textContent = 'حفظ المصروف';
  }
  document.getElementById('cancelExpenseEditBtn').addEventListener('click', resetExpenseForm);

  document.getElementById('addExpenseBtn').addEventListener('click', async ()=>{
    const date = document.getElementById('expDate').value || govToday();
    const amount = parseFloat(document.getElementById('expAmount').value);
    const category = document.getElementById('expCategory').value;
    const description = document.getElementById('expDesc').value.trim();
    if(!amount || amount<=0){ toast('اكتب قيمة المصروف'); return; }
    const snapExp = JSON.stringify(expenses);
    if(editingExpenseId){
      const idx = expenses.findIndex(x=>x.id===editingExpenseId);
      if(idx>-1 && currentUser && currentUser.role!=='manager'){
        const before0 = JSON.parse(JSON.stringify(expenses[idx]));
        const after0 = Object.assign({}, before0, { date, amount, category, description });
        const r = askReason('تعديل مصروف: ' + category);
        if(r===null || !r) return;
        await govQueueApproval('expense-edit', { entityId:before0.id, before:before0, after:after0, reason:r, label:category + ' · ' + fmt(amount) + ' ج.م' });
        toast('طلب التعديل اترفع لاعتماد المدير — المصروف زي ما هو لحد الموافقة');
        resetExpenseForm(); renderExpenses(); return;
      }
      if(idx>-1){
        expenses[idx] = Object.assign({}, expenses[idx], { date, amount, category, description, editedBy: currentUser?currentUser.name:'—', editedAt: new Date().toISOString() });
      }
      toast('تم تعديل المصروف');
      logAction(`تعديل مصروف: ${category} · ${fmt(amount)} ج.م`);
    } else {
      expenses.unshift({ id: genId(), date, amount, category, description, recordedBy: currentUser?currentUser.name:'—', createdAt: new Date().toISOString() });
      toast('تم حفظ المصروف');
      logAction(`إضافة مصروف: ${category} · ${fmt(amount)} ج.م`);
    }
    if(!(await saveExpenses())){ expenses = JSON.parse(snapExp); renderExpenses(); toast('المصروف ما اتسجلش — تعذر الحفظ'); return; }
    resetExpenseForm();
    renderExpenses();
    renderDashboard();
    renderExpenseFilterPeriod();
  });

  function canManageExpense(){ return currentUser && govPerm(currentUser, 'expenses')==='edit'; }

  function buildExpenseCard(x){
    const div = document.createElement('div');
    div.className = 'record';
    div.innerHTML = `
      <div class="record-top">
        <div>
          <div class="record-name">${escapeHtml(x.category)}</div>
          <div class="record-date">${escapeHtml(x.date)} · سجّله ${escapeHtml(x.recordedBy||'—')}${x.editedBy?(' · آخر تعديل: '+escapeHtml(x.editedBy)):''}</div>
        </div>
        <div class="record-badge badge-تركيبات">${fmt(x.amount)} ج.م</div>
      </div>
      ${x.description ? `<div class="record-proc">${escapeHtml(x.description)}</div>` : ''}
      ${canManageExpense() ? `
        <div class="record-foot">
          <div></div>
          <div class="record-actions">
            <button class="edit-expense-btn" data-id="${x.id}">تعديل</button>
            <button class="del-expense-btn" data-id="${x.id}">حذف</button>
          </div>
        </div>
      ` : ''}
    `;
    return div;
  }

  function renderExpenses(){
    try{ renderGlance(); }catch(e){}
    const q = norm(document.getElementById('expenseSearch').value);
    const periodVal = document.getElementById('expenseFilterPeriod').value;
    const list = expensesInPeriod(periodVal).filter(x =>
      !q || norm(x.category).includes(q) || norm(x.description).includes(q)
    ).sort((a,b)=> a.date===b.date ? 0 : (a.date<b.date?1:-1));
    const total = list.reduce((s,x)=>s+x.amount,0);
    document.getElementById('expensesCount').textContent = expenses.length + ' مصروف' + (fmt(total)?(' · إجمالي المعروض ' + fmt(total) + ' ج.م'):'');
    const box = document.getElementById('expensesList');
    box.innerHTML = '';
    if(!list.length){ box.innerHTML = '<div class="empty-note">لا توجد مصروفات مطابقة</div>'; return; }
    list.forEach(x=>box.appendChild(buildExpenseCard(x)));
  }
  function renderExpenseFilterPeriod(){
    const sel = document.getElementById('expenseFilterPeriod');
    const prev = sel.value || 'all';
    sel.innerHTML = '<option value="all">كل التواريخ</option>' + buildPeriodOptionsHtml();
    sel.value = prev;
  }
  document.getElementById('expenseFilterPeriod').addEventListener('change', renderExpenses);
  document.getElementById('expenseSearch').addEventListener('input', (function(){let t=null;return function(){clearTimeout(t);t=setTimeout(renderExpenses,140);};})());

  document.addEventListener('click', function(e){
    const editBtn = e.target.closest('.edit-expense-btn');
    if(editBtn){
      const x = expenses.find(v=>v.id===editBtn.dataset.id);
      if(!x) return;
      document.getElementById('expDate').value = x.date;
      document.getElementById('expAmount').value = x.amount;
      document.getElementById('expCategory').value = x.category;
      document.getElementById('expDesc').value = x.description||'';
      editingExpenseId = x.id;
      document.getElementById('expenseEditBanner').style.display = 'flex';
      document.getElementById('expenseFormTitle').textContent = 'تعديل مصروف';
      document.getElementById('addExpenseBtn').textContent = 'حفظ التعديل';
      switchTab('expenses');
      return;
    }
    const delBtn = e.target.closest('.del-expense-btn');
    if(delBtn){
      const x = expenses.find(v=>v.id===delBtn.dataset.id);
      if(!x) return;
      if(currentUser && currentUser.role!=='manager'){
        const r0 = prompt('سبب إلغاء المصروف (مطلوب)؟');
        if(r0===null) return;
        if(!r0.trim()){ toast('لازم تكتب سبب الإلغاء'); return; }
        govQueueApproval('expense-delete', { entityId:x.id, before:x, after:null, reason:r0.trim(), label:x.category + ' · ' + fmt(x.amount) + ' ج.م' })
          .then(()=>toast('طلب الإلغاء اترفع لاعتماد المدير'));
        return;
      }
      const expReason = prompt(`سبب إلغاء المصروف ${x.category} · ${fmt(x.amount)} ج.م؟ (مطلوب — بيتسجل في سجل المراجعة)`);
      if(expReason===null) return;
      if(!expReason.trim()){ toast('لازم تكتب سبب الإلغاء'); return; }
      const snapExpDel = JSON.stringify(expenses);
      expenses = expenses.filter(v=>v.id!==delBtn.dataset.id);
      saveExpenses().then(ok=>{
        if(!ok) expenses = JSON.parse(snapExpDel);
        else logAction(`إلغاء مصروف: ${x.category} · ${fmt(x.amount)} ج.م`, { module:'expenses', entity:{type:'expense', id:x.id}, before:x, reason:expReason.trim() });
        renderExpenses(); renderDashboard();
      });
      return;
    }
  });

  // ---------- Patients ----------

  document.addEventListener('click', function(ev){
    const t = ev.target;
    if(!t || !t.id) return;
    if(t.id==='npAddBtn'){ try{ govAddPatient(); }catch(e){ console.error(e); } }
    if(t.id==='govImportTplBtn'){ try{ govDownloadImportTemplate(); }catch(e){ console.error(e); } }
    if(t.id==='govTermsBtn'){ try{ openTerms(); }catch(e){ console.error(e); } }
  });
  document.addEventListener('change', function(ev){
    if(ev.target && ev.target.id==='showArchivedToggle'){ renderPatients(); }
  });
  function renderPatients(){
    const q = norm(document.getElementById('patientSearch').value);
    const debtOnly = document.getElementById('debtOnlyToggle').checked;
    document.getElementById('patientsCount').textContent = patients.length + ' مريض';
    const box = document.getElementById('patientsList');
    const showArchived = !!(document.getElementById('showArchivedToggle')||{}).checked;
    let list = patients
      .filter(p => showArchived ? true : !p.archived)
      .filter(p => !q || norm(p.name).includes(q) || norm(p.medNum).includes(q))
      .map(p=>{
        const pEntries = entries.filter(e=>e.patientId===p.id);
        const totalPaid = pEntries.reduce((s,e)=>s+e.paid,0);
        const totalRemaining = pEntries.reduce((s,e)=>s+(e.value-(e.discount||0)-e.paid),0);
        return { p, pEntries, totalPaid, totalRemaining };
      });
    if(debtOnly) list = list.filter(x=>x.totalRemaining>0);
    list.sort((a,b)=> debtOnly ? (b.totalRemaining-a.totalRemaining) : a.p.name.localeCompare(b.p.name,'ar'));
    box.innerHTML = '';
    if(!list.length){
      box.innerHTML = debtOnly
        ? '<div class="empty-note">مفيش مديونيات مطابقة — كل المرضى مسددين بالكامل 🎉</div>'
        : '<div class="empty-note">لا يوجد مرضى مطابقون. المرضى يُضافون تلقائيًا عند تسجيل أول ايصال لهم</div>';
      return;
    }
    list.forEach(({p, pEntries, totalPaid, totalRemaining})=>{
      const isOpen = expandedPatients.has(p.id);
      const card = document.createElement('div');
      card.className = 'patient-card';
      card.innerHTML = `
        <div class="patient-head" data-pid="${p.id}">
          <div>
            <div class="patient-name patient-link" data-pid="${p.id}">${escapeHtml(p.name)}</div>
            <div class="patient-meta">${p.medNum?('رقم طبي '+escapeHtml(p.medNum)+' · '):''}${pEntries.length} إيصال</div>
          </div>
                      <div style="display:flex;align-items:center;gap:8px;">
            ${p.phone?`<a href="${patientWaHref(p,'مرحبًا '+(p.name||'')+' 👋')}" target="_blank" rel="noopener" class="btn-mini" style="text-decoration:none;padding:2px 8px;" title="واتساب">📱</a>`:''}
            <div class="patient-totals">
              <div class="pv">${fmt(totalPaid)}</div>
              <div class="pl">${totalRemaining>0 ? 'متبقي '+fmt(totalRemaining) : 'مسدد بالكامل'}</div>
            </div>
            <div class="chev ${isOpen?'open':''}">▾</div>
          </div>
        </div>
        <div class="patient-body ${isOpen?'open':''}" id="pbody-${p.id}"></div>
      `;
      box.appendChild(card);
      if(isOpen){
        const bodyEl = card.querySelector('.patient-body');
        const planBtn = document.createElement('button');
        planBtn.className = 'btn-mini gold';
        planBtn.style.cssText = 'width:100%;margin:10px 0;';
        planBtn.textContent = '📋 خطة العلاج';
        planBtn.addEventListener('click', (ev)=>{ ev.stopPropagation(); openPatientPlansModal(p.id, p.name); });
        bodyEl.appendChild(planBtn);
        if(!pEntries.length){ bodyEl.innerHTML += '<div class="empty-note">لا توجد عمليات مسجلة</div>'; }
        else pEntries.slice().sort((a,b)=>a.date<b.date?1:-1).forEach(e=>bodyEl.appendChild(buildRecordCard(e)));
      }
    });
    box.querySelectorAll('.patient-head').forEach(h=>{
      h.addEventListener('click', ()=>{
        const pid = h.dataset.pid;
        if(expandedPatients.has(pid)) expandedPatients.delete(pid); else expandedPatients.add(pid);
        renderPatients();
      });
    });
  }
  document.getElementById('patientSearch').addEventListener('input', (function(){let t=null;return function(){clearTimeout(t);t=setTimeout(renderPatients,140);};})());

  // ---------- إرسال رسالة / إضافة مريض لواتساب ----------
  function patientPhoneDigits(p){ return bkPhoneDigits((p&&p.phone)||''); }
  function patientWaHref(p, text){
    const d = patientPhoneDigits(p); if(!d) return '';
    return 'https://wa.me/' + d + '?text=' + encodeURIComponent(text || '');
  }
  function patientTgHref(p){
    const d = patientPhoneDigits(p); if(!d) return '';
    return 'tg://resolve?phone=' + d;
  }
  function patientSmsHref(p, text){
    const d = (p&&p.phone)?String(p.phone).trim():''; if(!d) return '';
    return 'sms:' + d + (text?('?body='+encodeURIComponent(text)):'');
  }
  function displayedPatients(){
    const q = norm(document.getElementById('patientSearch').value);
    const debtOnly = !!(document.getElementById('debtOnlyToggle')||{}).checked;
    const showArchived = !!(document.getElementById('showArchivedToggle')||{}).checked;
    let list = patients
      .filter(p => showArchived ? true : !p.archived)
      .filter(p => !q || norm(p.name).includes(q) || norm(p.medNum).includes(q));
    if(debtOnly) list = list.filter(p => {
      const pe = entries.filter(e=>e.patientId===p.id);
      const rem = pe.reduce((s,e)=>s+(e.value-(e.discount||0)-e.paid),0);
      return rem>0;
    });
    return list;
  }
  async function copyDisplayedPatientPhones(){
    const list = displayedPatients().filter(p=>p.phone);
    if(!list.length){ toast('مفيش أرقام هاتف للمرضى المعروضين'); return; }
    const txt = list.map(p=> (p.name||'') + ' — ' + p.phone).join('\n');
    try{ await navigator.clipboard.writeText(txt); toast('نسخ ' + list.length + ' رقم'); }
    catch(e){ prompt('نسخ الأرقام:', txt); }
  }
  async function shareDisplayedPatientPhones(){
    const list = displayedPatients().filter(p=>p.phone);
    if(!list.length){ toast('مفيش أرقام هاتف للمرضى المعروضين'); return; }
    const txt = list.map(p=> (p.name||'') + ' — ' + p.phone).join('\n');
    if(navigator.share){
      try{ await navigator.share({ title:'أرقام مرضى العيادة', text: txt }); return; }catch(e){}
    }
    const wa = 'https://wa.me/?text=' + encodeURIComponent(txt);
    window.open(wa, '_blank');
  }
  function patientContactButtonsHtml(p){
    if(!p || !p.phone) return '';
    const wa = patientWaHref(p, 'مرحبًا ' + (p.name||'') + ' 👋\nنحن من ' + bkClinicName() + '. ');
    const tg = patientTgHref(p);
    const sms = patientSmsHref(p, '');
    return `
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin:8px 0;">
        <a class="btn-mini gold" href="${wa}" target="_blank" rel="noopener" style="text-decoration:none;">📱 واتساب</a>
        <a class="btn-mini" href="${tg}" style="text-decoration:none;">💬 تليجرام</a>
        <a class="btn-mini" href="${sms}" style="text-decoration:none;">✉️ رسالة</a>
        <button class="btn-mini" type="button" data-copyphone="${escapeHtml(p.phone)}">📋 نسخ الرقم</button>
        <button class="btn-mini" type="button" data-sharephone="${escapeHtml(p.phone)}" data-sharename="${escapeHtml(p.name||'')}">🔗 مشاركة</button>
      </div>
      <div class="stat-sub">لإضافة المريض لمجموعة واتساب: انسخ رقمه (📋) ثم الصقه في «إضافة مشارك» داخل المجموعة. واتساب لا يسمح للتطبيقات بإضافة أعضاء لوحدها.</div>
    `;
  }
  // delegated copy/share handlers
  document.addEventListener('click', function(ev){
    const t = ev.target && ev.target.closest ? ev.target.closest('[data-copyphone]') : null;
    if(t){
      const v = t.getAttribute('data-copyphone');
      navigator.clipboard && navigator.clipboard.writeText(v).then(()=>toast('نسخ الرقم')).catch(()=>prompt('نسخ:',v));
      if(!navigator.clipboard) prompt('نسخ:',v);
      return;
    }
    const s = ev.target && ev.target.closest ? ev.target.closest('[data-sharephone]') : null;
    if(s){
      const ph = s.getAttribute('data-sharephone'); const nm = s.getAttribute('data-sharename')||'';
      const txt = nm + ' — ' + ph;
      if(navigator.share){ navigator.share({title:'رقم المريض',text:txt}).catch(()=>{}); }
      else { try{ navigator.clipboard.writeText(txt); toast('نسخ'); }catch(e){ prompt('نسخ:',txt); } }
    }
  });

  // ---------- Merge duplicate / similar patients ----------
  function dupIgnoredKey(){ return `dz-${clinicCode}-dupIgnored`; }
  function getDupIgnored(){ try{ return JSON.parse(localStorage.getItem(dupIgnoredKey())||'[]'); }catch(e){ return []; } }
  function findDuplicatePairs(){
    const ignored = new Set(getDupIgnored());
    const pairs = new Map();
    const add = (a,b,why,sim)=>{
      if(a.id===b.id) return;
      const k = a.id<b.id ? a.id+'|'+b.id : b.id+'|'+a.id;
      if(ignored.has(k)) return;
      const ex = pairs.get(k);
      if(!ex || why==='med') pairs.set(k, { key:k, a, b, why: ex&&ex.why==='med'?'med':why, sim });
    };
    const idx = {};
    patients.forEach(p=>{ normName(p.name).split(' ').filter(t=>t.length>=3).forEach(t=>{ (idx[t]=idx[t]||[]).push(p); }); });
    Object.values(idx).forEach(list=>{
      if(list.length>60) return;
      for(let i=0;i<list.length;i++) for(let j=i+1;j<list.length;j++){
        const s = nameSimilarity(list[i].name, list[j].name);
        if(s>=0.85) add(list[i], list[j], 'name', s);
      }
    });
    const byMed = {};
    patients.forEach(p=>{ if(p.medNum){ const k=norm(p.medNum); (byMed[k]=byMed[k]||[]).push(p); } });
    Object.values(byMed).forEach(list=>{ for(let i=0;i<list.length;i++) for(let j=i+1;j<list.length;j++) add(list[i], list[j], 'med', 1); });
    return Array.from(pairs.values()).sort((x,y)=> (y.why==='med')-(x.why==='med') || y.sim-x.sim);
  }
  function renderDupPanel(){
    const box = document.getElementById('dupPanel');
    const pairs = findDuplicatePairs();
    if(!pairs.length){ box.innerHTML = '<div class="empty-note">مفيش أسماء متشابهة أو أرقام طبية مكررة 👍</div>'; return; }
    const info = p => `${escapeHtml(p.name)}<br><span class="stat-sub">${p.medNum?('رقم طبي '+escapeHtml(p.medNum)+' · '):''}${entries.filter(e=>e.patientId===p.id).length} إيصال</span>`;
    box.innerHTML = `<div class="stat-sub" style="margin-bottom:8px;">${pairs.length} حالة محتاجة مراجعة. الدمج بينقل كل إيصالات وخطط المريض المحذوف للمريض اللي بتختاره.</div>` + pairs.slice(0,30).map(x=>`
      <div class="approval-card">
        <div class="stat-sub">${x.why==='med'?'⚠️ نفس الرقم الطبي':'أسماء متشابهة ('+Math.round(x.sim*100)+'٪)'}</div>
        <div class="row2" style="margin:8px 0;"><div>${info(x.a)}</div><div>${info(x.b)}</div></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn-mini gold dup-merge" data-keep="${x.a.id}" data-drop="${x.b.id}">دمج الثاني في الأول</button>
          <button class="btn-mini gold dup-merge" data-keep="${x.b.id}" data-drop="${x.a.id}">دمج الأول في الثاني</button>
          <button class="btn-mini dup-ignore" data-key="${x.key}">مش نفس الشخص</button>
        </div>
      </div>`).join('') + (pairs.length>30?`<div class="stat-sub">معروض أول 30 حالة</div>`:'');
    box.querySelectorAll('.dup-merge').forEach(b=>b.addEventListener('click', ()=>mergePatients(b.dataset.keep, b.dataset.drop)));
    box.querySelectorAll('.dup-ignore').forEach(b=>b.addEventListener('click', ()=>{
      const ig = getDupIgnored(); ig.push(b.dataset.key);
      try{ localStorage.setItem(dupIgnoredKey(), JSON.stringify(ig)); }catch(e){}
      renderDupPanel();
    }));
  }
  async function mergePatients(keepId, dropId){
    const keep = patients.find(p=>p.id===keepId), drop = patients.find(p=>p.id===dropId);
    if(!keep || !drop) return;
    const nKeep = entries.filter(e=>e.patientId===keep.id).length, nDrop = entries.filter(e=>e.patientId===drop.id).length;
    let msg = `هتدمج "${drop.name}" (${nDrop} إيصال) داخل "${keep.name}" (${nKeep} إيصال). الاسم "${drop.name}" هيتحذف وكل إيصالاته هتتنقل. تكمل؟`;
    if(keep.medNum && drop.medNum && norm(keep.medNum)!==norm(drop.medNum)) msg += `\n\nتنبيه: الرقم الطبي هيفضل ${keep.medNum} (بدل ${drop.medNum}).`;
    if(!confirm(msg)) return;
    const finalMed = keep.medNum || drop.medNum || '';
    entries.forEach(e=>{
      if(e.patientId===drop.id){ e.patientId = keep.id; e.patient = keep.name; e.medNum = finalMed || e.medNum || ''; }
      else if(e.patientId===keep.id && finalMed && !e.medNum){ e.medNum = finalMed; }
    });
    treatmentPlans.forEach(pl=>{ if(pl.patientId===drop.id){ pl.patientId = keep.id; pl.patientName = keep.name; } });
    keep.medNum = finalMed;
    ['phone','birthDate','age'].forEach(f=>{ if(!keep[f] && drop[f]) keep[f] = drop[f]; });
    ['notes','medicalHistory'].forEach(f=>{ if(drop[f]) keep[f] = keep[f] ? (keep[f] + '\n' + drop[f]) : drop[f]; });
    patients = patients.filter(p=>p.id!==drop.id);
    visits.forEach(v=>{ if(v.patientId===drop.id) v.patientId = keep.id; });
    await saveEntries(); await savePatients(); await saveTreatmentPlans(); await saveVisits();
    const who = currentUser ? currentUser.name : '—';
    logAction(`دمج مريض "${drop.name}" في "${keep.name}" (${nDrop} إيصال)`);
    notifyManagers(`${who} دمج المريض "${drop.name}" في "${keep.name}" (${nDrop} إيصال اتنقلوا)`);
    toast('تم الدمج');
    rebuildPatientDatalist(); renderPatients(); renderRecords(); renderDashboard(); renderDupPanel();
  }
  document.getElementById('scanDupBtn').addEventListener('click', renderDupPanel);
  document.getElementById('debtOnlyToggle').addEventListener('change', renderPatients);
  document.getElementById('patientsCopyPhones').addEventListener('click', copyDisplayedPatientPhones);
  document.getElementById('patientsShareList').addEventListener('click', shareDisplayedPatientPhones);

  // ---------- Doctors settings ----------
  document.getElementById('addDoctorBtn').addEventListener('click', async ()=>{
    const input = document.getElementById('newDoctorName');
    const name = input.value.trim();
    if(!name) return;
    if(doctorNames().includes(name)){ toast('الطبيب موجود بالفعل'); return; }
    doctors.push({ name, splits: defaultSplits() });
    await saveDoctors();
    input.value='';
    renderDoctorSelects();
    renderDoctorsSettings();
    renderDashboard();
    toast('تمت إضافة الطبيب');
  });

  function splitGroupHtml(name, bucket, sp, title){
    const sum = (Number(sp.doctor)||0) + (Number(sp.me)||0) + (Number(sp.hospital)||0);
    return `
      <div class="split-group">
        <div class="split-title"><span>${title}</span><span class="split-sum ${sum!==100?'warn':''}" data-sumfor="${escapeHtml(name)}|${bucket}">${sum}٪</span></div>
        <div class="split-inputs">
          <div class="split-item"><label>الطبيب</label><div class="split-input-wrap"><input type="number" class="split-input" data-name="${escapeHtml(name)}" data-bucket="${bucket}" data-role="doctor" min="0" max="100" value="${sp.doctor}"><span>٪</span></div></div>
          <div class="split-item"><label>الإدارة</label><div class="split-input-wrap"><input type="number" class="split-input" data-name="${escapeHtml(name)}" data-bucket="${bucket}" data-role="me" min="0" max="100" value="${sp.me}"><span>٪</span></div></div>
          <div class="split-item"><label>العيادة</label><div class="split-input-wrap"><input type="number" class="split-input" data-name="${escapeHtml(name)}" data-bucket="${bucket}" data-role="hospital" min="0" max="100" value="${sp.hospital}"><span>٪</span></div></div>
        </div>
      </div>
    `;
  }

  function adjustmentsHtml(name){
    const list = adjustments.filter(a=>a.doctorName===name).sort((a,b)=>a.date<b.date?1:-1);
    const rows = list.map(a=>`
      <tr>
        <td>${escapeHtml(a.date)}</td>
        <td>${escapeHtml(a.kind||'أخرى')}</td>
        <td class="${a.amount<0?'adj-neg':'adj-pos'}">${a.amount<0?'':'+'}${fmt(a.amount)}</td>
        <td>${escapeHtml(a.note||'')}</td>
        <td><button class="row-del adj-del" data-id="${a.id}">✕</button></td>
      </tr>`).join('');
    return `
      <div class="split-group">
        <div class="split-title"><span>تسويات / سلف (تُخصم أو تُضاف لنصيب الطبيب)</span></div>
        <div class="row3">
          <div class="field" style="margin-bottom:8px;"><input type="date" class="adj-date" data-name="${escapeHtml(name)}" value="${govToday()}"></div>
          <div class="field" style="margin-bottom:8px;">
            <select class="adj-kind" data-name="${escapeHtml(name)}">
              <option value="سلفة">سلفة</option>
              <option value="معمل">معمل</option>
              <option value="أخرى">أخرى</option>
            </select>
          </div>
          <div class="field" style="margin-bottom:8px;"><input type="number" step="0.01" class="adj-amount" data-name="${escapeHtml(name)}" placeholder="القيمة (سالب للخصم)"></div>
        </div>
        <div class="row2">
          <div class="field" style="margin-bottom:8px;"><input type="text" class="adj-note" data-name="${escapeHtml(name)}" placeholder="ملاحظة (اختياري)"></div>
          <button class="btn-mini adj-add" data-name="${escapeHtml(name)}">إضافة</button>
        </div>
        ${list.length ? `<table class="mini-table"><thead><tr><th>التاريخ</th><th>النوع</th><th>القيمة</th><th>ملاحظة</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : ''}
      </div>
    `;
  }

  function renderDoctorsSettings(){
    document.getElementById('doctorsCount').textContent = doctors.length + ' طبيب';
    const box = document.getElementById('doctorsList');
    box.innerHTML = '';
    if(!doctors.length){ box.innerHTML = '<div class="empty-note">لا يوجد أطباء مضافون بعد</div>'; return; }
    doctors.forEach(d=>{
      const name = d.name;
      const sp = getSplits(name);
      const row = document.createElement('div');
      row.className = 'doc-list-row';
      row.innerHTML = `
        <div class="doc-list-top">
          <div class="doc-list-name">${escapeHtml(name)}</div>
          <div style="display:flex;gap:10px;">
            ${(currentUser && currentUser.supervisorView) ? '' : `<button class="doc-type-btn" data-name="${escapeHtml(name)}" style="border:none;background:none;color:var(--gold);font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;">نوع الخدمة</button>`}
            <button class="rename-doc-btn" data-name="${escapeHtml(name)}" style="border:none;background:none;color:var(--gold);font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;">تعديل الاسم</button>
            <button class="rm-btn" data-name="${escapeHtml(name)}">✕</button>
          </div>
        </div>
        ${splitGroupHtml(name, 'checkup', sp.checkup, 'الكشف والتدخلات')}
        ${splitGroupHtml(name, 'crown', sp.crown, 'التركيبات (بعد خصم المعمل)')}
        ${adjustmentsHtml(name)}
        <div class="row2" style="margin-top:10px;">
          <button class="btn-mini gold print-payroll-detailed" data-name="${escapeHtml(name)}">🖨 كشف مفصل</button>
          <button class="btn-mini print-payroll-summary" data-name="${escapeHtml(name)}">🖨 كشف مختصر</button>
        </div>
      `;
      box.appendChild(row);
    });
    box.querySelectorAll('.print-payroll-detailed').forEach(b=>{
      b.addEventListener('click', ()=> printDoctorPayroll(b.dataset.name, 'detailed'));
    });
    box.querySelectorAll('.print-payroll-summary').forEach(b=>{
      b.addEventListener('click', ()=> printDoctorPayroll(b.dataset.name, 'summary'));
    });
    box.querySelectorAll('.doc-type-btn').forEach(b=>{
      b.addEventListener('click', ()=> openDocTypeModal(b.dataset.name));
    });
    box.querySelectorAll('.rm-btn').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const name = b.dataset.name;
        const hasEntries = entries.some(e=>e.doctor===name);
        if(hasEntries){
          toast('مينفعش تحذف طبيب عنده إيصالات مسجلة — لازم تعدّل أو تحذف إيصالاته الأول');
          return;
        }
        doctors = doctors.filter(d=>d.name!==name);
        await saveDoctors();
        renderDoctorSelects(); renderDoctorsSettings(); renderDashboard();
        logAction(`حذف طبيب: ${name}`);
      });
    });
    box.querySelectorAll('.rename-doc-btn').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const oldName = b.dataset.name;
        const newName = prompt('الاسم الجديد للطبيب:', oldName);
        if(newName===null) return;
        const trimmed = newName.trim();
        if(!trimmed || trimmed===oldName) return;
        if(doctorNames().includes(trimmed)){ toast('في طبيب تاني بنفس الاسم ده بالفعل'); return; }
        const d = doctors.find(d=>d.name===oldName);
        if(!d) return;
        d.name = trimmed;
        entries.forEach(e=>{ if(e.doctor===oldName) e.doctor = trimmed; });
        adjustments.forEach(a=>{ if(a.doctorName===oldName) a.doctorName = trimmed; });
        users.forEach(u=>{ if(u.linkedDoctor===oldName) u.linkedDoctor = trimmed; });
        await saveDoctors();
        await saveEntries();
        await saveAdjustments();
        await saveUsers();
        renderDoctorSelects();
        renderDoctorsSettings();
        renderDashboard();
        renderRecords();
        toast('تم تعديل اسم الطبيب في كل السجلات');
        logAction(`تعديل اسم طبيب: ${oldName} إلى ${trimmed}`);
      });
    });
    box.querySelectorAll('.split-input').forEach(inp=>{
      inp.addEventListener('change', async ()=>{
        let v = parseFloat(inp.value); if(isNaN(v)) v = 0; v = Math.max(0, Math.min(100, v)); inp.value = v;
        const d = doctors.find(d=>d.name===inp.dataset.name);
        if(!d) return;
        if(!d.splits) d.splits = defaultSplits();
        d.splits[inp.dataset.bucket][inp.dataset.role] = v;
        await saveDoctors();
        renderDoctorsSettings();
        renderDashboard();
        toast('تم تحديث نسب التوزيع');
        logAction(`تعديل نسبة توزيع (${inp.dataset.bucket}/${inp.dataset.role}) للطبيب ${inp.dataset.name} إلى ${v}٪`);
      });
    });
    box.querySelectorAll('.adj-add').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        const name = btn.dataset.name;
        const dateInp = box.querySelector(`.adj-date[data-name="${name}"]`);
        const kindSel = box.querySelector(`.adj-kind[data-name="${name}"]`);
        const amountInp = box.querySelector(`.adj-amount[data-name="${name}"]`);
        const noteInp = box.querySelector(`.adj-note[data-name="${name}"]`);
        const amount = parseFloat(amountInp.value);
        if(!amount){ toast('اكتب قيمة التسوية'); return; }
        adjustments.push({ id: genId(), doctorName: name, date: dateInp.value || govToday(), kind: kindSel.value, amount, note: noteInp.value.trim() });
        await saveAdjustments();
        renderDoctorsSettings();
        renderDashboard();
        toast('تمت إضافة التسوية');
        logAction(`إضافة تسوية (${kindSel.value}) ${fmt(amount)} ج.م للطبيب ${name}${noteInp.value.trim()?(' - '+noteInp.value.trim()):''}`);
      });
    });
    box.querySelectorAll('.adj-del').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        if(!confirm('حذف التسوية دي نهائي، متأكد؟')) return;
        adjustments = adjustments.filter(a=>a.id!==btn.dataset.id);
        await saveAdjustments();
        renderDoctorsSettings();
        renderDashboard();
      });
    });
  }

  // ---------- Labs ----------
  document.getElementById('addLabBtn').addEventListener('click', async ()=>{
    const input = document.getElementById('newLabName');
    const name = input.value.trim();
    if(!name) return;
    labsData.labs.push({ id: genId(), name });
    await saveLabs();
    input.value = '';
    renderLabs();
    toast('تمت إضافة المعمل');
  });

  function labTotal(labId){ return labsData.work.filter(w=>w.labId===labId && isCountedWork(w)).reduce((s,w)=>s+w.total,0); }
  let editingLabWorkId = {}; // { [labId]: workEntryId } — تعديل صف شغل معمل
  function updateLabWorkPreview(lid){
    const box = document.getElementById('labsList'); if(!box) return;
    const el = box.querySelector(`.lab-work-preview[data-lid="${lid}"]`); if(!el) return;
    const itemSel = box.querySelector(`.lab-work-item[data-lid="${lid}"]`);
    const qtyInp = box.querySelector(`.lab-work-qty[data-lid="${lid}"]`);
    const discInp = box.querySelector(`.lab-work-disc[data-lid="${lid}"]`);
    const item = itemSel ? labsData.items.find(it=>it.id===itemSel.value) : null;
    const qty = parseFloat(qtyInp ? qtyInp.value : 0) || 0;
    const disc = Math.max(0, Math.min(100, parseFloat(discInp ? discInp.value : 0) || 0));
    if(!item || qty<=0){ el.textContent = 'اختار الصنف والعدد لعرض قيمة الإجراء'; return; }
    el.textContent = `قيمة الإجراء: ${fmt(item.price)} ج.م × ${qty}${disc?(' - خصم '+disc+'٪'):''} = ${fmt(qty*(Number(item.price)||0)*(1-disc/100))} ج.م`;
  }
  function resetLabWorkForm(lid){
    delete editingLabWorkId[lid];
    const box = document.getElementById('labsList');
    const dateInp = box.querySelector(`.lab-work-date[data-lid="${lid}"]`);
    if(dateInp) dateInp.value = govToday();
    const patientInp = box.querySelector(`.lab-work-patient[data-lid="${lid}"]`);
    if(patientInp) patientInp.value = '';
    const doctorSel = box.querySelector(`.lab-work-doctor[data-lid="${lid}"]`);
    if(doctorSel) doctorSel.value = '';
    const itemSel = box.querySelector(`.lab-work-item[data-lid="${lid}"]`);
    if(itemSel) itemSel.value = '';
    const qtyInp = box.querySelector(`.lab-work-qty[data-lid="${lid}"]`);
    if(qtyInp) qtyInp.value = 1;
    const discInp = box.querySelector(`.lab-work-disc[data-lid="${lid}"]`);
    if(discInp) discInp.value = '';
    ['expected','delivered'].forEach(k=>{ const el = box.querySelector(`.lab-work-${k}[data-lid="${lid}"]`); if(el) el.value = ''; });
    const banner = box.querySelector(`.lab-work-edit-banner[data-lid="${lid}"]`);
    if(banner) banner.style.display = 'none';
    const addBtn = box.querySelector(`.lab-add-work[data-lid="${lid}"]`);
    if(addBtn) addBtn.textContent = 'إضافة';
    updateLabWorkPreview(lid);
  }

  function renderLabs(){
    document.getElementById('labsCount').textContent = labsData.labs.length + ' معمل · ' + labsData.work.filter(isCountedWork).length + ' حالة' + (pendingLabCount() ? (' · ⏳ ' + pendingLabCount() + ' بانتظار الاعتماد') : '') + (pendingLabEditCount() ? (' · ✏️ ' + pendingLabEditCount() + ' تعديل بانتظار اعتمادك') : '');
    const box = document.getElementById('labsList');
    box.innerHTML = '';
    if(!labsData.labs.length){ box.innerHTML = '<div class="empty-note">لا يوجد معامل مضافة بعد</div>'; return; }

    labsData.labs.forEach(lab=>{
      const isOpen = expandedLabs.has(lab.id);
      const items = labsData.items.filter(it=>it.labId===lab.id);
      const workAll = labsData.work.filter(w=>w.labId===lab.id && isCountedWork(w)).sort((a,b)=>a.date<b.date?1:-1);
      const selMonth = labViewMonth[lab.id] || (labViewMonth[lab.id] = govToday().slice(0,7));
      const work = selMonth==='all' ? workAll : workAll.filter(w=>monthKeyOf(w.date)===selMonth);
      const monthTotal = work.reduce((s,w)=>s+w.total,0);
      const pendingWork = labsData.work.filter(w=>w.labId===lab.id && w.approval==='pending');
      const pendingEdits = labsData.work.filter(w=>w.labId===lab.id && w.editPending && w.approval!=='rejected');
      const labInvoices = (labsData.invoices||[]).filter(inv=>inv.labId===lab.id && (selMonth==='all' || monthKeyOf(inv.importedAt)===selMonth));
      const total = labTotal(lab.id);

      const card = document.createElement('div');
      card.className = 'lab-card';
      card.innerHTML = `
        <div class="lab-head" data-lid="${lab.id}">
          <div>
            <div class="lab-name">${escapeHtml(lab.name)}</div>
            <div class="lab-total">إجمالي التكلفة: ${fmt(total)} ج.م</div>
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            <button class="rm-btn" data-remove-lab="${lab.id}">✕</button>
            <div class="chev ${isOpen?'open':''}">▾</div>
          </div>
        </div>
        <div class="lab-body ${isOpen?'open':''}" id="labbody-${lab.id}"></div>
      `;
      box.appendChild(card);

      if(isOpen){
        const body = card.querySelector('.lab-body');
        body.innerHTML = `
          <h3 class="sub-title">قائمة أسعار المعمل</h3>
          <div class="row3">
            <div class="field" style="margin-bottom:8px;"><input type="text" class="lab-item-name" data-lid="${lab.id}" placeholder="اسم الصنف"></div>
            <div class="field" style="margin-bottom:8px;"><input type="number" step="0.01" min="0" class="lab-item-price" data-lid="${lab.id}" placeholder="السعر"></div>
            <button class="btn-mini lab-add-item" data-lid="${lab.id}">إضافة</button>
          </div>
          <table class="mini-table">
            <thead><tr><th>الصنف</th><th>السعر</th><th></th></tr></thead>
            <tbody>
              ${items.map(it=>`<tr><td>${escapeHtml(it.name)}</td><td>${fmt(it.price)}${canEditPrices()?` <button type="button" class="row-edit lab-price-edit" data-id="${it.id}" aria-label="تعديل السعر">✎</button>`:''}</td><td><button class="row-del lab-item-del" data-id="${it.id}">✕</button></td></tr>`).join('') || '<tr><td colspan="3" style="text-align:center;color:var(--ink-soft);">لا توجد أصناف بعد</td></tr>'}
            </tbody>
          </table>
          <div class="stat-sub" style="margin-top:8px;">أو استورد قائمة أسعار كاملة من ملف Excel (عمودين: اسم الصنف والسعر)</div>
          <input type="file" class="lab-price-import" data-lid="${lab.id}" accept=".xlsx,.xls">

          ${pendingWork.length ? `
            <h3 class="sub-title" style="color:var(--rose);">⏳ أعمال بانتظار اعتمادك (${pendingWork.length})</h3>
            ${pendingWork.map(w=>`
              <div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(w.patient||'—')}</span><span>${escapeHtml(w.date||'')}</span></div>
                ${escapeHtml(w.itemName||'')} × ${w.qty}${w.doctor?(' · د. '+escapeHtml(w.doctor)):''}${w.notes?(' · '+escapeHtml(w.notes)):''}${(labPendingValue(w)?(' · القيمة المتوقعة '+fmt(labPendingValue(w))+' ج.م'):'')}<span class="stat-sub"> · من ${escapeHtml(w.createdBy||'المعمل')}</span>
                <div style="display:flex;gap:8px;margin-top:6px;">
                  <button class="btn-mini gold lab-approve" data-id="${w.id}">✓ اعتماد</button>
                  <button class="btn-mini lab-reject" data-id="${w.id}">✕ رفض</button>
                </div></div>`).join('')}
            <button class="btn-mini gold lab-approve-all" data-lid="${lab.id}" style="width:100%;margin-bottom:10px;">اعتماد الكل</button>` : ''}
          ${pendingEdits.length ? `
            <h3 class="sub-title" style="color:var(--rose);">✏️ تعديلات بانتظار اعتمادك (${pendingEdits.length})</h3>
            ${pendingEdits.map(w=>{ const e = w.editPending; return `
              <div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(w.patient||'—')}</span><span>${escapeHtml((e.at||'').slice(0,10))}</span></div>
                <div class="stat-sub">طلب تعديل من ${escapeHtml(e.by||'المعمل')}</div>
                ${e.reason?`<div class="stat-sub">السبب: ${escapeHtml(e.reason)}</div>`:''}
                <div style="font-size:13px;">قبل: ${escapeHtml(w.date||'')} · ${escapeHtml(w.itemName||'')} × ${w.qty} · ${escapeHtml(w.patient||'—')}${w.doctor?(' · د. '+escapeHtml(w.doctor)):''}${w.notes?(' · '+escapeHtml(w.notes)):''}</div>
                <div style="font-size:13px;color:var(--gold);">بعد: ${escapeHtml(e.date||'')} · ${escapeHtml(e.itemName||'')} × ${e.qty} · ${escapeHtml(e.patient||'—')}${e.doctor?(' · د. '+escapeHtml(e.doctor)):''}${e.notes?(' · '+escapeHtml(e.notes)):''}</div>
                <div style="display:flex;gap:8px;margin-top:6px;">
                  <button class="btn-mini gold lab-edit-approve" data-id="${w.id}">✓ موافقة على التعديل</button>
                  <button class="btn-mini lab-edit-reject" data-id="${w.id}">✕ رفض التعديل</button>
                </div></div>`; }).join('')}` : ''}
          <div style="display:flex;align-items:center;gap:8px;margin:8px 0;">
            <h3 class="sub-title" style="margin:0;flex:1;">سجل شغل المعمل</h3>
            <select class="lab-work-month" data-lid="${lab.id}" style="max-width:170px;">
              <option value="all" ${selMonth==='all'?'selected':''}>كل الشهور</option>
              ${monthOptionsHtml(workAll.map(w=>w.date), selMonth)}
            </select>
          </div>
          <div class="row3">
            <div class="field" style="margin-bottom:8px;"><input type="date" class="lab-work-date" data-lid="${lab.id}" value="${govToday()}"></div>
            <div class="field" style="margin-bottom:8px;"><input type="text" class="lab-work-patient" data-lid="${lab.id}" placeholder="اسم المريض" list="patientsDatalist"></div>
            <div class="field" style="margin-bottom:8px;">
              <select class="lab-work-doctor" data-lid="${lab.id}">
                <option value="">بدون تحديد طبيب</option>
                ${doctorNames().map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="row3">
            <div class="field" style="margin-bottom:8px;">
              <select class="lab-work-item" data-lid="${lab.id}">
                <option value="">اختر الصنف</option>
                ${items.map(it=>`<option value="${it.id}" data-price="${it.price}">${escapeHtml(it.name)} (${fmt(it.price)})</option>`).join('')}
              </select>
            </div>
            <div class="field" style="margin-bottom:8px;"><input type="number" class="lab-work-qty" data-lid="${lab.id}" placeholder="العدد" value="1" min="1"></div>
            <div class="field" style="margin-bottom:8px;"><input type="number" class="lab-work-disc" data-lid="${lab.id}" placeholder="خصم% (اختياري)" min="0" max="100"></div>
            <button class="btn-mini lab-add-work" data-lid="${lab.id}">إضافة</button>
          </div>
          <div class="stat-sub lab-work-preview" data-lid="${lab.id}" style="margin-bottom:8px;font-weight:700;"></div>
          <div class="row2">
            <div class="field" style="margin-bottom:8px;"><label>التسليم المتوقع</label><input type="date" class="lab-work-expected" data-lid="${lab.id}"></div>
            <div class="field" style="margin-bottom:8px;"><label>التسليم الفعلي</label><input type="date" class="lab-work-delivered" data-lid="${lab.id}"></div>
          </div>
          <div class="edit-banner lab-work-edit-banner" data-lid="${lab.id}" style="display:none;">
            <span>وضع التعديل: بتعدل صف موجود</span>
            <button type="button" class="cancel-lab-work-edit" data-lid="${lab.id}">إلغاء</button>
          </div>
          <table class="mini-table responsive">
            <thead><tr><th>التاريخ</th><th>المريض</th><th>الطبيب</th><th>الصنف</th><th>العدد</th><th>خصم%</th><th>الإجمالي</th><th>التسليم</th><th></th></tr></thead>
            <tbody>
              ${work.map(w=>`<tr><td data-label="التاريخ">${escapeHtml(w.date)}</td><td data-label="المريض">${escapeHtml(w.patient||'')}</td><td data-label="الطبيب">${escapeHtml(w.doctor||'—')}</td><td data-label="الصنف">${escapeHtml(w.itemName)}</td><td data-label="العدد">${w.qty}</td><td data-label="خصم%">${w.discPct?w.discPct+'٪':'—'}</td><td data-label="الإجمالي">${fmt(w.total)}</td><td data-label="التسليم">${labDeliveryHtml(w)}</td><td data-label="">${w.editPending ? '<span class="stat-sub">✏️ بانتظار موافقة التعديل</span>' : '<button class="row-edit lab-work-edit" data-id="'+w.id+'" data-lid="'+lab.id+'" aria-label="تعديل">✎ تعديل</button>'} <button class="row-del lab-work-del" data-id="${w.id}" aria-label="حذف">✕ حذف</button></td></tr>`).join('') || '<tr><td colspan="9" data-label="" style="text-align:center;color:var(--ink-soft);">لا يوجد شغل مسجل في الشهر ده</td></tr>'}
            </tbody>
            <tfoot><tr><td colspan="7" class="sum-label" data-label="">الإجمالي (${selMonth==='all' ? 'كل الشهور' : escapeHtml(monthLabel(selMonth))})</td><td colspan="2" class="sum-value" data-label="">${fmt(monthTotal)}</td></tr></tfoot>
          </table>
          <div class="row2" style="margin-top:8px;">
            <select class="lab-invoice-period" data-lid="${lab.id}"><option value="all">كل الفترات</option>${buildPeriodOptionsHtml()}</select>
            <select class="lab-invoice-doctor" data-lid="${lab.id}">
              <option value="__all__">كل الأطباء</option>
              ${doctorNames().map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('')}
              <option value="__none__">بدون طبيب محدد</option>
            </select>
          </div>
          <button class="btn-mini gold print-lab-invoice" data-lid="${lab.id}" style="width:100%;margin-top:8px;">🖨 طباعة فاتورة المعمل</button>
          <div class="row2" style="margin-top:8px;">
            <button class="btn-mini lab-import-work" data-lid="${lab.id}">📥 استيراد أعمال من Excel</button>
            <button class="btn-mini lab-import-invoice" data-lid="${lab.id}">🧾 مطابقة فاتورة المعمل</button>
          </div>
          ${labAccountHtml(lab, selMonth)}
          ${labInvoices.length ? `
            <h3 class="sub-title">فواتير معتمدة${selMonth==='all' ? '' : ' — ' + escapeHtml(monthLabel(selMonth))} (${labInvoices.length})</h3>
            ${labInvoices.map(inv=>`
              <div class="audit-item"><div class="a-top"><span class="a-user">${fmt(inv.total)} ج.م</span><span>${escapeHtml((inv.importedAt||'').slice(0,10))} · ${escapeHtml(inv.importedBy||'')}</span></div>
              مطابق ${inv.counts.matched} · فرق سعر ${inv.counts.diff} · غير مسجل ${inv.counts.unmatched}${inv.counts.added?(' (أضفنا '+inv.counts.added+')'):''} · ناقص من الفاتورة ${inv.counts.missing}
              <button class="row-del lab-invoice-del" data-id="${inv.id}" style="float:left;">✕</button></div>`).join('')}` : ''}

          <h3 class="sub-title">مرفقات (فواتير / قوائم أسعار)</h3>
          <div class="stat-sub" style="margin-bottom:4px;">ارفع صورة أو PDF لفاتورة المعمل أو قائمة أسعاره عشان تكون محفوظة عندك (حد أقصى تقريبًا 1.5 ميجا للملف)</div>
          <input type="file" class="lab-attach-file" data-lid="${lab.id}" accept="image/*,application/pdf">
          <div class="attach-list">
            ${(lab.attachments||[]).map(a=>`
              <div class="attach-item">
                ${a.mime && a.mime.startsWith('image/') ? `<img src="${a.dataUrl}" class="attach-thumb" loading="lazy" decoding="async">` : `<div class="attach-icon">📄</div>`}
                <div class="attach-name">${escapeHtml(a.name)}</div>
                ${a.mime && a.mime.startsWith('image/') ? `<a href="${a.dataUrl}" class="attach-view" data-img="1" data-name="${escapeHtml(a.name||'')}">عرض</a>` : `<a href="${a.dataUrl}" target="_blank" class="attach-view">عرض</a>`}
                <button class="row-del attach-del" data-lid="${lab.id}" data-id="${a.id}">✕</button>
              </div>
            `).join('') || '<div class="empty-note">لا يوجد مرفقات بعد</div>'}
          </div>
        `;
      }
    });

    box.querySelectorAll('a.attach-view[data-img="1"]').forEach(a=>a.addEventListener('click', ev=>{
      ev.preventDefault();
      openDzImageViewer(a.getAttribute('href'), a.dataset.name || 'فاتورة المعمل');
    }));
    box.querySelectorAll('.lab-work-month').forEach(sel=>sel.addEventListener('change', ()=>{
      labViewMonth[sel.dataset.lid] = sel.value;
      renderLabs();
    }));
    box.querySelectorAll('.lab-work-item,.lab-work-qty,.lab-work-disc').forEach(el=>{
      el.addEventListener(el.tagName==='SELECT' ? 'change' : 'input', ()=> updateLabWorkPreview(el.dataset.lid));
    });
    labsData.labs.forEach(l=>{ if(expandedLabs.has(l.id)) updateLabWorkPreview(l.id); });
    box.querySelectorAll('.lab-head').forEach(h=>{
      h.addEventListener('click', (ev)=>{
        if(ev.target.closest('[data-remove-lab]')) return;
        const lid = h.dataset.lid;
        if(expandedLabs.has(lid)) expandedLabs.delete(lid); else expandedLabs.add(lid);
        renderLabs();
      });
    });
    box.querySelectorAll('[data-remove-lab]').forEach(b=>{
      b.addEventListener('click', async (ev)=>{
        ev.stopPropagation();
        const lid = b.dataset.removeLab;
        const lab = labsData.labs.find(l=>l.id===lid);
        const hasWork = labsData.work.some(w=>w.labId===lid);
        if(hasWork){
          const ok = confirm(`المعمل "${lab.name}" عنده سجل شغل وتكاليف مسجلة. حذفه هيمسح كل السجل ده نهائيًا، وهيغيّر أرقام صافي التركيبات للفترات اللي فاتت لو رجعت تصدّرها تاني. متأكد إنك عايز تحذفه؟`);
          if(!ok) return;
        }
        labsData.labs = labsData.labs.filter(l=>l.id!==lid);
        labsData.items = labsData.items.filter(it=>it.labId!==lid);
        labsData.work = labsData.work.filter(w=>w.labId!==lid);
        await saveLabs();
        renderLabs(); renderDashboard();
        logAction(`حذف معمل: ${lab?lab.name:lid}${hasWork?' (كان عنده سجل شغل بتكلفة مسجلة)':''}`);
      });
    });
    box.querySelectorAll('.lab-add-item').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        const lid = btn.dataset.lid;
        const nameInp = box.querySelector(`.lab-item-name[data-lid="${lid}"]`);
        const priceInp = box.querySelector(`.lab-item-price[data-lid="${lid}"]`);
        const name = nameInp.value.trim(); const price = parseFloat(priceInp.value)||0;
        if(!name) return;
        labsData.items.push({ id: genId(), labId: lid, name, price });
        await saveLabs();
        renderLabs();
      });
    });
    box.querySelectorAll('.lab-price-edit').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        const it = labsData.items.find(x=>x.id===btn.dataset.id); if(!it) return;
        const lab = labsData.labs.find(l=>l.id===it.labId);
        startInlinePriceEdit(btn.closest('td'), it, 'lab', { labId: it.labId, labName: lab?lab.name:'' }, ()=>{ renderLabs(); renderPriceHistory(); });
      });
    });
    box.querySelectorAll('.lab-item-del').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        labsData.items = labsData.items.filter(it=>it.id!==btn.dataset.id);
        await saveLabs();
        renderLabs();
      });
    });
    box.querySelectorAll('.lab-price-import').forEach(inp=>{
      inp.addEventListener('change', async function(){
        const file = this.files[0];
        if(!file) return;
        const lid = this.dataset.lid;
        const inputEl = this;
        try{ await dzLoadXlsx(); }catch(e){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); inputEl.value=''; return; }
        const reader = new FileReader();
        reader.onload = async function(ev){
          try{
            const wb = XLSX.read(new Uint8Array(ev.target.result), { type:'array' });
            let best = null, bestScore = -1;
            wb.SheetNames.forEach(sn=>{
              const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], {header:1, raw:true, defval:''});
              const score = rows.filter(r=>r.some(c=>norm(c).includes('صنف')||norm(c).includes('اسم')) && r.some(c=>norm(c).includes('سعر'))).length;
              if(score>bestScore){ bestScore=score; best=rows; }
            });
            if(!best) best = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header:1, raw:true, defval:''});
            let headerIdx = best.findIndex(r=>r.some(c=>norm(c).includes('صنف')||norm(c).includes('اسم')));
            if(headerIdx===-1) headerIdx = 0;
            const header = (best[headerIdx]||[]).map(h=>String(h||''));
            const nameIdx = guessCol(header, ['صنف','اسم','خدمة']);
            const priceIdx = guessCol(header, ['سعر','قيمة']);
            if(nameIdx===-1 || priceIdx===-1){ toast('تعذر التعرف على عمودي الاسم والسعر في الملف'); inputEl.value=''; return; }
            const dataRows = best.slice(headerIdx+1).filter(r=>String(r[nameIdx]||'').trim()!=='');
            let added=0, skipped=0;
            dataRows.forEach(r=>{
              const nm = String(r[nameIdx]||'').trim();
              const pr = parseFloat(r[priceIdx])||0;
              if(!nm) return;
              if(labsData.items.some(it=>it.labId===lid && norm(it.name)===norm(nm))){ skipped++; return; }
              labsData.items.push({ id: genId(), labId: lid, name: nm, price: pr });
              added++;
            });
            await saveLabs();
            renderLabs();
            toast(`تم استيراد ${added} صنف${skipped?(' · تم تجاهل '+skipped+' مكرر'):''}`);
          }catch(err){ console.error(err); toast('تعذر قراءة الملف'); }
          inputEl.value = '';
        };
        reader.readAsArrayBuffer(file);
      });
    });
    box.querySelectorAll('.lab-add-work').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        const lid = btn.dataset.lid;
        const dateInp = box.querySelector(`.lab-work-date[data-lid="${lid}"]`);
        const patientInp = box.querySelector(`.lab-work-patient[data-lid="${lid}"]`);
        const doctorSel = box.querySelector(`.lab-work-doctor[data-lid="${lid}"]`);
        const itemSel = box.querySelector(`.lab-work-item[data-lid="${lid}"]`);
        const qtyInp = box.querySelector(`.lab-work-qty[data-lid="${lid}"]`);
        const discInp = box.querySelector(`.lab-work-disc[data-lid="${lid}"]`);
        const expectedVal = box.querySelector(`.lab-work-expected[data-lid="${lid}"]`).value || '';
        const deliveredVal = box.querySelector(`.lab-work-delivered[data-lid="${lid}"]`).value || '';
        const itemId = itemSel.value;
        if(!itemId){ toast('اختر صنف من القائمة'); return; }
        const item = labsData.items.find(it=>it.id===itemId);
        const qty = parseFloat(qtyInp.value)||1;
        const discPct = Math.max(0, Math.min(100, parseFloat(discInp.value)||0));
        const total = qty*item.price*(1-discPct/100);
        const editId = editingLabWorkId[lid];
        if(editId){
          const idx = labsData.work.findIndex(w=>w.id===editId);
          if(idx>-1){
            labsData.work[idx] = Object.assign({}, labsData.work[idx], {
              date: dateInp.value || govToday(),
              patient: patientInp.value.trim(), doctor: doctorSel.value||'', itemId: item.id, itemName: item.name,
              qty, unitPrice: item.price, discPct, total, expectedDelivery: expectedVal, deliveredAt: deliveredVal,
              editedBy: currentUser?currentUser.name:'—', editedAt: new Date().toISOString()
            });
          }
          delete editingLabWorkId[lid];
          resetLabWorkForm(lid);
          toast('تم تعديل الصف');
          const labObj = labsData.labs.find(l=>l.id===lid);
          logAction(`تعديل صف معمل: ${labObj?labObj.name:lid} · ${item.name}`);
        } else {
          labsData.work.push({
            id: genId(), labId: lid, date: dateInp.value || govToday(),
            patient: patientInp.value.trim(), doctor: doctorSel.value||'', itemId: item.id, itemName: item.name, qty, unitPrice: item.price, discPct, total, expectedDelivery: expectedVal, deliveredAt: deliveredVal
          });
          toast('تمت إضافة الصنف لسجل المعمل');
        }
        await saveLabs();
        renderLabs();
        renderDashboard();
      });
    });
    box.querySelectorAll('.lab-work-edit').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        const lid = btn.dataset.lid;
        const w = labsData.work.find(x=>x.id===btn.dataset.id);
        if(!w) return;
        box.querySelector(`.lab-work-date[data-lid="${lid}"]`).value = w.date;
        box.querySelector(`.lab-work-patient[data-lid="${lid}"]`).value = w.patient||'';
        box.querySelector(`.lab-work-doctor[data-lid="${lid}"]`).value = w.doctor||'';
        box.querySelector(`.lab-work-item[data-lid="${lid}"]`).value = w.itemId;
        box.querySelector(`.lab-work-qty[data-lid="${lid}"]`).value = w.qty;
        box.querySelector(`.lab-work-disc[data-lid="${lid}"]`).value = w.discPct||'';
        box.querySelector(`.lab-work-expected[data-lid="${lid}"]`).value = w.expectedDelivery||'';
        box.querySelector(`.lab-work-delivered[data-lid="${lid}"]`).value = w.deliveredAt||'';
        editingLabWorkId[lid] = w.id;
        const banner = box.querySelector(`.lab-work-edit-banner[data-lid="${lid}"]`);
        if(banner) banner.style.display = 'flex';
        const addBtn = box.querySelector(`.lab-add-work[data-lid="${lid}"]`);
        if(addBtn) addBtn.textContent = 'حفظ التعديل';
        updateLabWorkPreview(lid);
      });
    });
    box.querySelectorAll('.cancel-lab-work-edit').forEach(btn=>{
      btn.addEventListener('click', ()=> resetLabWorkForm(btn.dataset.lid));
    });
    wireLabAccount(box);
    box.querySelectorAll('.lab-approve').forEach(b=>b.addEventListener('click', async ()=>{
      const w = labsData.work.find(x=>x.id===b.dataset.id); if(!w) return;
      if(!(await approveLabWork(w))) return;
      if(!(await saveLabs())){ renderLabs(); renderDashboard(); return; }
      logAction(`اعتماد عمل معمل: ${w.patient} · ${w.itemName}`);
      renderLabs(); renderDashboard();
    }));
    box.querySelectorAll('.lab-approve-all').forEach(b=>b.addEventListener('click', async ()=>{
      const list = labsData.work.filter(w=>w.labId===b.dataset.lid && w.approval==='pending');
      let n = 0; for(const w of list){ if(await approveLabWork(w)) n++; }
      if(n){ if(await saveLabs()){ logAction(`اعتماد ${n} عمل معمل`); toast(`تم اعتماد ${n} عمل`); } }
      renderLabs(); renderDashboard();
    }));
    box.querySelectorAll('.lab-reject').forEach(b=>b.addEventListener('click', async ()=>{
      const w = labsData.work.find(x=>x.id===b.dataset.id); if(!w) return;
      const reason = prompt('سبب الرفض (اختياري):', '');
      if(reason===null) return;
      w.approval = 'rejected'; w.rejectReason = reason.trim(); w.rejectedBy = currentUser?currentUser.name:'—'; w.rejectedAt = new Date().toISOString();
      if(!(await saveLabs())){ renderLabs(); return; }
      logAction(`رفض عمل معمل: ${w.patient} · ${w.itemName}`);
      renderLabs();
    }));
    box.querySelectorAll('.lab-edit-approve').forEach(b=>b.addEventListener('click', async ()=>{
      const w = labsData.work.find(x=>x.id===b.dataset.id); if(!w || !w.editPending) return;
      if(!applyLabEdit(w)) return;
      if(!(await saveLabs())){ renderLabs(); renderDashboard(); return; }
      logAction(`اعتماد تعديل عمل معمل: ${w.patient} · ${w.itemName}`);
      toast('تم اعتماد التعديل');
      renderLabs(); renderDashboard();
    }));
    box.querySelectorAll('.lab-edit-reject').forEach(b=>b.addEventListener('click', async ()=>{
      const w = labsData.work.find(x=>x.id===b.dataset.id); if(!w || !w.editPending) return;
      const reason = prompt('سبب رفض التعديل (اختياري):', '');
      if(reason===null) return;
      w.editReject = { reason: reason.trim(), by: currentUser?currentUser.name:'—', at: new Date().toISOString() };
      delete w.editPending;
      if(!(await saveLabs())){ renderLabs(); return; }
      logAction(`رفض تعديل عمل معمل: ${w.patient} · ${w.itemName}`);
      toast('تم رفض التعديل');
      renderLabs();
    }));
    box.querySelectorAll('.lab-import-work').forEach(b=>b.addEventListener('click', ()=>openLabImport(b.dataset.lid,'work')));
    box.querySelectorAll('.lab-import-invoice').forEach(b=>b.addEventListener('click', ()=>openLabImport(b.dataset.lid,'invoice')));
    box.querySelectorAll('.lab-invoice-del').forEach(b=>b.addEventListener('click', async ()=>{
      const inv = (labsData.invoices||[]).find(v=>v.id===b.dataset.id); if(!inv) return;
      if(!confirm('تأكيد حذف سجل الفاتورة دي؟ الأعمال المرتبطة بيها هتفضل موجودة وتتفك عن الفاتورة.')) return;
      labsData.invoices = labsData.invoices.filter(v=>v.id!==inv.id);
      labsData.work.forEach(w=>{ if(w.invoiceId===inv.id) delete w.invoiceId; });
      await saveLabs();
      logAction('حذف سجل فاتورة معمل');
      renderLabs();
    }));
    box.querySelectorAll('.print-lab-invoice').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        const lid = btn.dataset.lid;
        const sel = box.querySelector(`.lab-invoice-period[data-lid="${lid}"]`);
        const docSel = box.querySelector(`.lab-invoice-doctor[data-lid="${lid}"]`);
        printLabInvoice(lid, sel ? sel.value : 'all', docSel ? docSel.value : '__all__');
      });
    });
    box.querySelectorAll('.lab-work-del').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        if(!confirm('حذف صف التكلفة ده نهائي، متأكد؟')) return;
        labsData.work = labsData.work.filter(w=>w.id!==btn.dataset.id);
        await saveLabs();
        renderLabs();
        renderDashboard();
      });
    });
    box.querySelectorAll('.lab-attach-file').forEach(inp=>{
      inp.addEventListener('change', function(){
        const file = this.files[0];
        if(!file) return;
        if(file.size > 1.6*1024*1024){ toast('الملف كبير، اختار ملف أصغر من 1.5 ميجا'); this.value=''; return; }
        const lid = this.dataset.lid;
        const fileInputEl = this;
        const reader = new FileReader();
        reader.onload = async function(ev){
          const lab = labsData.labs.find(l=>l.id===lid);
          if(!lab) return;
          if(!lab.attachments) lab.attachments = [];
          const newAtt = { id: genId(), name: file.name, mime: file.type||'application/octet-stream', dataUrl: ev.target.result, size: file.size, uploadedAt: new Date().toISOString() };
          lab.attachments.push(newAtt);
          const ok = await saveLabs();
          if(!ok) lab.attachments = lab.attachments.filter(a=>a.id!==newAtt.id);
          fileInputEl.value = '';
          renderLabs();
          if(ok) toast('تم رفع الملف');
        };
        reader.onerror = function(){ toast('تعذر قراءة الملف'); };
        reader.readAsDataURL(file);
      });
    });
    box.querySelectorAll('.attach-del').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        const lab = labsData.labs.find(l=>l.id===btn.dataset.lid);
        if(!lab) return;
        lab.attachments = (lab.attachments||[]).filter(a=>a.id!==btn.dataset.id);
        await saveLabs();
        renderLabs();
      });
    });
  }

  // ---------- Services price list ----------
  document.getElementById('addServiceBtn').addEventListener('click', async ()=>{
    const name = document.getElementById('newServiceName').value.trim();
    const type = document.getElementById('newServiceType').value;
    const price = parseFloat(document.getElementById('newServicePrice').value)||0;
    if(!name){ toast('اكتب اسم الخدمة'); return; }
    services.push({ id: genId(), name, type, price, category: document.getElementById('newServiceCategory').value.trim() });
    await saveServices();
    document.getElementById('newServiceName').value = '';
    document.getElementById('newServiceCategory').value = '';
    document.getElementById('newServicePrice').value = '';
    rebuildServicesDatalist();
    renderServices();
    toast('تمت إضافة الخدمة');
  });

  document.getElementById('servicesImportFile').addEventListener('change', async function(){
    const file = this.files[0];
    if(!file) return;
    const defaultType = document.getElementById('servicesImportDefaultType').value;
    const inputEl = this;
    try{ await dzLoadXlsx(); }catch(e){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); inputEl.value=''; return; }
    const reader = new FileReader();
    reader.onload = async function(ev){
      try{
        const wb = XLSX.read(new Uint8Array(ev.target.result), { type:'array' });
        let best = null, bestScore = -1;
        wb.SheetNames.forEach(sn=>{
          const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], {header:1, raw:true, defval:''});
          const score = rows.filter(r=>r.some(c=>norm(c).includes('صنف')||norm(c).includes('اسم')||norm(c).includes('خدمة')) && r.some(c=>norm(c).includes('سعر')||norm(c).includes('قيمة'))).length;
          if(score>bestScore){ bestScore=score; best=rows; }
        });
        if(!best) best = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header:1, raw:true, defval:''});
        let headerIdx = best.findIndex(r=>r.some(c=>norm(c).includes('صنف')||norm(c).includes('اسم')||norm(c).includes('خدمة')));
        if(headerIdx===-1) headerIdx = 0;
        const header = (best[headerIdx]||[]).map(h=>String(h||''));
        const nameIdx = guessCol(header, ['صنف','اسم','خدمة']);
        const priceIdx = guessCol(header, ['سعر','قيمة']);
        const typeIdx = guessCol(header, ['نوع']);
        if(nameIdx===-1 || priceIdx===-1){ toast('تعذر التعرف على عمودي الاسم والسعر في الملف'); inputEl.value=''; return; }
        const dataRows = best.slice(headerIdx+1).filter(r=>String(r[nameIdx]||'').trim()!=='');
        let added=0, skipped=0;
        dataRows.forEach(r=>{
          const nm = String(r[nameIdx]||'').trim();
          const pr = parseFloat(r[priceIdx])||0;
          if(!nm) return;
          let type = defaultType;
          if(typeIdx>=0){
            const raw = norm(r[typeIdx]);
            if(raw.includes('كشف')) type = 'كشف';
            else if(raw.includes('تركيب')) type = 'تركيبات';
            else if(raw.includes('اجراء')) type = 'اجراءات';
          }
          if(services.some(s=>norm(s.name)===norm(nm))){ skipped++; return; }
          services.push({ id: genId(), name: nm, type, price: pr });
          added++;
        });
        await saveServices();
        rebuildServicesDatalist();
        renderServices();
        toast(`تم استيراد ${added} خدمة${skipped?(' · تم تجاهل '+skipped+' مكرر'):''}`);
      }catch(err){ console.error(err); toast('تعذر قراءة الملف'); }
      inputEl.value = '';
    };
    reader.readAsArrayBuffer(file);
  });

  function renderServices(){
    document.getElementById('servicesCount').textContent = services.length + ' صنف';
    const box = document.getElementById('servicesList');
    box.innerHTML = '';
    if(!services.length){ box.innerHTML = '<div class="empty-note">لا توجد خدمات في القائمة بعد</div>'; return; }
    const table = document.createElement('table');
    table.className = 'mini-table responsive';
    const cats = Array.from(new Set(services.map(s=>s.category).filter(Boolean)));
    document.getElementById('svcCatList').innerHTML = cats.map(x=>`<option value="${escapeHtml(x)}"></option>`).join('');
    table.innerHTML = `<thead><tr><th>الخدمة</th><th>النوع</th><th>التصنيف</th><th>السعر</th><th></th></tr></thead><tbody>
      ${services.map(s=>`<tr><td data-label="الخدمة">${escapeHtml(s.name)}</td><td data-label="النوع">${escapeHtml(s.type)}</td><td data-label="التصنيف"><input type="text" class="svc-cat" data-id="${s.id}" list="svcCatList" value="${escapeHtml(s.category||'')}" placeholder="—" style="width:100%;min-width:90px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink);font-family:inherit;"></td><td data-label="السعر"><span class="svc-price-cell">${fmt(s.price)}</span>${canEditPrices()?` <button type="button" class="row-edit svc-price-edit" data-id="${s.id}" aria-label="تعديل السعر">✎ سعر</button>`:''}</td><td data-label=""><button class="row-del svc-del" data-id="${s.id}">✕ حذف</button></td></tr>`).join('')}
    </tbody>`;
    box.appendChild(table);
    renderPriceHistory();
    box.querySelectorAll('.svc-price-edit').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        const s = services.find(x=>x.id===btn.dataset.id); if(!s) return;
        startInlinePriceEdit(btn.closest('td'), s, 'service', null, ()=>{ rebuildServicesDatalist(); renderServices(); });
      });
    });
    box.querySelectorAll('.svc-cat').forEach(inp=>{
      inp.addEventListener('change', async ()=>{
        const s = services.find(x=>x.id===inp.dataset.id); if(!s) return;
        const prev = s.category || '';
        s.category = inp.value.trim();
        if(!(await saveServices())){ s.category = prev; inp.value = prev; return; }
        toast('تم حفظ التصنيف');
      });
    });
    box.querySelectorAll('.svc-del').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        services = services.filter(s=>s.id!==btn.dataset.id);
        await saveServices();
        rebuildServicesDatalist();
        renderServices();
      });
    });
  }

  // ---------- Inventory ----------
  const INV_DEFAULT_UNITS = ['Piece','Box','Pack','Bottle','Vial','Set','Carton'];
  let editingInvId = null;
  let editingMvId = null;
  const invSelected = new Set();
  let invImportRaw = null;      // {headers:[], rows:[[]]}
  let invImportParsed = null;   // {rows:[], sig:''}

  function canManageInventory(){ return currentUser && ['manager','inventory','purchasing'].includes(currentUser.role); }
  function itemStockValue(item){ return (item.qty||0) * (item.unitPrice||0); }
  function invItemLabel(x){ return (x.code ? x.code + ' — ' : '') + x.name; }
  function invFindItem(text){
    const t = norm(text); if(!t) return null;
    return inventoryItems.find(x=>norm(invItemLabel(x))===t)
        || inventoryItems.find(x=>x.code && norm(x.code)===t)
        || inventoryItems.find(x=>norm(x.name)===t) || null;
  }
  function invInPeriod(date, key){
    if(!key || key==='all') return true;
    if(key.startsWith('year:')) return periodKeyForDate(date).startsWith(key.slice(5)+'-');
    return periodKeyForDate(date)===key;
  }
  function invQtyText(x){
    const f = Number(x.factor)||1;
    let s = `${fmt(x.qty)} ${escapeHtml(x.unit||'')}`;
    if(x.purchaseUnit && f>1) s += ` (≈ ${(x.qty/f).toFixed(1)} ${escapeHtml(x.purchaseUnit)})`;
    return s;
  }

  function refreshInvDatalists(){
    document.getElementById('invItemsList').innerHTML = inventoryItems.map(x=>`<option value="${escapeHtml(invItemLabel(x))}"></option>`).join('');
    const units = new Set(INV_DEFAULT_UNITS);
    inventoryItems.forEach(x=>{ if(x.unit) units.add(x.unit); if(x.purchaseUnit) units.add(x.purchaseUnit); });
    document.getElementById('invUnitsList').innerHTML = Array.from(units).map(u=>`<option value="${escapeHtml(u)}"></option>`).join('');
    const cats = Array.from(new Set(inventoryItems.map(x=>x.category).filter(Boolean)));
    document.getElementById('invCatList').innerHTML = cats.map(c=>`<option value="${escapeHtml(c)}"></option>`).join('');
    const sel = document.getElementById('invFilterCat'); const prev = sel.value;
    sel.innerHTML = '<option value="">كل التصنيفات</option>' + cats.map(c=>`<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    sel.value = cats.includes(prev) ? prev : '';
    const ps = document.getElementById('invMovePeriod'); const pp = ps.value || 'all';
    ps.innerHTML = '<option value="all">كل الفترات</option>' + buildPeriodOptionsHtml();
    ps.value = pp;
  }

  // ----- item form -----
  const INV_FIELDS = ['invName','invCode','invCategory','invQty','invUnit','invPurchaseUnit','invFactor','invMinQty','invSupplier','invUnitPrice','invSalePrice','invNotes'];
  function resetInvForm(){
    INV_FIELDS.forEach(id=>{ document.getElementById(id).value = ''; });
    document.getElementById('invQty').disabled = false;
    editingInvId = null;
    document.getElementById('invEditBanner').style.display = 'none';
    document.getElementById('invFormTitle').textContent = 'إضافة صنف جديد';
    document.getElementById('addInvBtn').textContent = 'حفظ الصنف';
  }
  document.getElementById('cancelInvEditBtn').addEventListener('click', resetInvForm);

  document.getElementById('addInvBtn').addEventListener('click', async ()=>{
    const v = id => document.getElementById(id).value.trim();
    const n = id => parseFloat(document.getElementById(id).value)||0;
    const name = v('invName'), code = v('invCode');
    if(!name){ toast('اكتب اسم الصنف'); return; }
    if(code && inventoryItems.some(x=>x.id!==editingInvId && x.code && norm(x.code)===norm(code))){ toast('الكود ده مستخدم لصنف تاني'); return; }
    if(inventoryItems.some(x=>x.id!==editingInvId && norm(x.name)===norm(name))){ toast('فيه صنف بنفس الاسم'); return; }
    const factor = n('invFactor')>0 ? n('invFactor') : 1;
    const fields = {
      name, code, category: v('invCategory'), unit: v('invUnit'), purchaseUnit: v('invPurchaseUnit'), factor,
      minQty: n('invMinQty'), supplier: v('invSupplier'), unitPrice: n('invUnitPrice'), salePrice: n('invSalePrice'), notes: v('invNotes')
    };
    const snapI = JSON.stringify(inventoryItems), snapT = JSON.stringify(inventoryTx);
    if(editingInvId){
      const idx = inventoryItems.findIndex(x=>x.id===editingInvId);
      if(idx<0){ resetInvForm(); return; }
      if(currentUser && currentUser.needApproval && currentUser.role!=='manager'){
        const before0 = JSON.parse(JSON.stringify(inventoryItems[idx]));
        const r = askReason('تعديل صنف مخزن: ' + name);
        if(r===null || !r) return;
        await govQueueApproval('inv-edit', { entityId:before0.id, before:before0, after:Object.assign({}, fields), reason:r, label:name });
        toast('طلب التعديل اترفع لاعتماد المدير — الصنف زي ما هو لحد الموافقة');
        resetInvForm(); renderInventory(); return;
      }
      inventoryItems[idx] = Object.assign({}, inventoryItems[idx], fields, { editedBy: currentUser?currentUser.name:'—', editedAt: new Date().toISOString() });
      toast('تم تعديل الصنف');
      logAction(`تعديل صنف مخزن: ${name}`);
    } else {
      const qty = n('invQty');
      const item = Object.assign({ id: genId(), qty, addedDate: govToday(), addedBy: currentUser?currentUser.name:'—' }, fields);
      inventoryItems.unshift(item);
      if(qty>0) inventoryTx.unshift({ id: genId(), itemId: item.id, type:'in', qty, date: item.addedDate, note:'رصيد افتتاحي', recordedBy: item.addedBy });
      toast('تم إضافة الصنف');
      logAction(`إضافة صنف مخزن: ${name}`);
    }
    if(!(await saveInvPair(snapI, snapT))){ toast('الصنف ما اتسجلش — تعذر الحفظ'); return; }
    resetInvForm();
    renderInventory();
    try{ dzStockLowAfterChange(); }catch(e){}
  });

  // ----- stock movement form -----
  document.getElementById('mvDate').value = govToday();
  function resetMvForm(){
    editingMvId = null;
    const q = document.getElementById('mvQty'); if(q) q.value = '';
    const nt = document.getElementById('mvNote'); if(nt) nt.value = '';
    const b = document.getElementById('mvEditBanner'); if(b) b.style.display = 'none';
    const btn = document.getElementById('mvAddBtn'); if(btn) btn.textContent = 'تسجيل الحركة';
  }
  const cancelMvEditBtn = document.getElementById('cancelMvEditBtn');
  if(cancelMvEditBtn) cancelMvEditBtn.addEventListener('click', ()=>{ resetMvForm(); renderInventory(); });
  function refreshMvUnitOptions(){
    const item = invFindItem(document.getElementById('mvItem').value);
    const sel = document.getElementById('mvUnit');
    const info = document.getElementById('mvItemInfo');
    if(!item){ sel.innerHTML = '<option value="base">الوحدة</option>'; info.textContent = document.getElementById('mvItem').value.trim() ? '⚠️ الصنف ده مش مسجل — اختار من القائمة' : ''; return; }
    const f = Number(item.factor)||1;
    let opts = `<option value="base">${escapeHtml(item.unit||'وحدة')}</option>`;
    if(item.purchaseUnit && f>1) opts += `<option value="purchase">${escapeHtml(item.purchaseUnit)} (= ${f} ${escapeHtml(item.unit||'وحدة')})</option>`;
    sel.innerHTML = opts;
    info.textContent = `الرصيد الحالي: ${fmt(item.qty)} ${item.unit||''}`;
  }
  document.getElementById('mvItem').addEventListener('input', refreshMvUnitOptions);
  document.getElementById('mvAddBtn').addEventListener('click', async ()=>{
    const item = invFindItem(document.getElementById('mvItem').value);
    if(!item){ toast('اختار صنف مسجل من القائمة'); return; }
    const type = document.getElementById('mvType').value;
    const enteredQty = parseFloat(document.getElementById('mvQty').value);
    if(!enteredQty || enteredQty<=0){ toast('اكتب كمية صحيحة'); return; }
    const unitSel = document.getElementById('mvUnit').value;
    const factor = unitSel==='purchase' ? (Number(item.factor)||1) : 1;
    const qty = enteredQty * factor;
    const dateVal = document.getElementById('mvDate').value || govToday();
    const noteVal = document.getElementById('mvNote').value.trim();
    const enteredUnit = unitSel==='purchase' ? item.purchaseUnit : item.unit;
    if(editingMvId){
      const t = inventoryTx.find(x=>x.id===editingMvId);
      if(!t){ resetMvForm(); return; }
      const before0 = JSON.parse(JSON.stringify(t));
      const after0 = Object.assign({}, before0, { itemId:item.id, type, qty, enteredQty, enteredUnit: enteredUnit||'', date:dateVal, note:noteVal, editedBy: currentUser?currentUser.name:'—', editedAt:new Date().toISOString() });
      const lbl0 = (type==='in'?'وارد':'منصرف')+' · '+item.name+' × '+fmt(qty);
      if(currentUser && currentUser.needApproval && currentUser.role!=='manager'){
        const r = askReason('تعديل حركة مخزن: ' + item.name);
        if(r===null || !r) return;
        await govQueueApproval('inv-move-edit', { entityId:t.id, before:before0, after:after0, reason:r, label:lbl0 });
        toast('طلب التعديل اترفع لاعتماد المدير — الحركة زي ما هي لحد الموافقة');
        resetMvForm(); renderInventory(); return;
      }
      const snapMI0 = JSON.stringify(inventoryItems), snapMT0 = JSON.stringify(inventoryTx);
      invApplyMoveDelta(before0, -1);
      Object.assign(t, after0, { id:t.id });
      invApplyMoveDelta(t, +1);
      if(!(await saveInvPair(snapMI0, snapMT0))){ toast('الحركة ما اتعدلتش — تعذر الحفظ'); return; }
      logAction('تعديل حركة مخزن: ' + lbl0, { module:'inventory', entity:{type:'invTx', id:t.id}, before:before0, after:after0 });
      toast('تم تعديل الحركة');
      resetMvForm();
      renderInventory();
      try{ dzStockLowAfterChange(); }catch(e){}
      return;
    }
    if(type==='out' && qty>item.qty+1e-9){ toast('الكمية المتاحة أقل من كده'); return; }
    const snapMI = JSON.stringify(inventoryItems), snapMT = JSON.stringify(inventoryTx);
    item.qty = type==='in' ? item.qty+qty : item.qty-qty;
    inventoryTx.unshift({
      id: genId(), itemId: item.id, type, qty,
      enteredQty, enteredUnit: enteredUnit||'',
      date: dateVal,
      note: noteVal, recordedBy: currentUser?currentUser.name:'—'
    });
    if(!(await saveInvPair(snapMI, snapMT))){ toast('الحركة ما اتسجلتش — تعذر الحفظ'); return; }
    logAction(`${type==='in'?'وارد':'منصرف'} مخزن: ${item.name} × ${fmt(qty)}`);
    toast('تم تسجيل الحركة');
    document.getElementById('mvQty').value = ''; document.getElementById('mvNote').value = '';
    refreshMvUnitOptions();
    renderInventory();
    try{ dzStockLowAfterChange(); }catch(e){}
  });
  function startMovement(itemId, type){
    const x = inventoryItems.find(v=>v.id===itemId); if(!x) return;
    document.getElementById('mvItem').value = invItemLabel(x);
    document.getElementById('mvType').value = type;
    refreshMvUnitOptions();
    document.getElementById('mvQty').focus();
    document.getElementById('mvItem').scrollIntoView({behavior:'smooth', block:'center'});
  }
  function startEditMove(id){
    const t = inventoryTx.find(x=>x.id===id); if(!t) return;
    const it = inventoryItems.find(x=>x.id===t.itemId);
    if(!it){ toast('الصنف بتاع الحركة مش موجود'); return; }
    document.getElementById('mvItem').value = invItemLabel(it);
    document.getElementById('mvType').value = t.type;
    refreshMvUnitOptions();
    const f = Number(it.factor)||1;
    const isPurch = !!(t.enteredQty && t.enteredUnit && t.enteredUnit===it.purchaseUnit && f>1);
    document.getElementById('mvUnit').value = isPurch ? 'purchase' : 'base';
    document.getElementById('mvQty').value = t.enteredQty ? t.enteredQty : t.qty;
    document.getElementById('mvDate').value = t.date || govToday();
    document.getElementById('mvNote').value = t.note || '';
    editingMvId = id;
    document.getElementById('mvEditBanner').style.display = 'flex';
    document.getElementById('mvAddBtn').textContent = 'حفظ التعديل';
    document.getElementById('mvQty').scrollIntoView({behavior:'smooth', block:'center'});
  }

  // ----- list / filters -----
  function invFilteredItems(){
    const q = norm(document.getElementById('invSearch').value);
    const cat = document.getElementById('invFilterCat').value;
    return inventoryItems.filter(x => (!cat || x.category===cat) && (!q || norm(x.name).includes(q) || norm(x.code).includes(q) || norm(x.supplier).includes(q)));
  }
  function invReportItems(){
    const list = invFilteredItems();
    const picked = list.filter(x=>invSelected.has(x.id));
    return picked.length ? picked : list;
  }

  function renderInventory(){
    refreshInvDatalists();
    const list = invFilteredItems();
    const totalValue = inventoryItems.reduce((s,x)=>s+itemStockValue(x),0);
    const lowStock = inventoryItems.filter(x=>x.minQty>0 && x.qty<=x.minQty);
    document.getElementById('inventoryCount').textContent = inventoryItems.length + ' صنف';
    document.getElementById('inventoryTotalValue').textContent = fmt(totalValue) + ' ج.م';
    document.getElementById('inventoryLowCount').textContent = lowStock.length;
    const box = document.getElementById('inventoryList');
    box.innerHTML = '';
    if(!list.length){ box.innerHTML = '<div class="empty-note">لا توجد أصناف مطابقة</div>'; }
    list.forEach(x=>{
      const isLow = x.minQty>0 && x.qty<=x.minQty;
      const card = document.createElement('div');
      card.className = 'inv-card' + (isLow?' low-stock':'');
      card.innerHTML = `
        <div class="inv-top">
          <label style="display:flex;gap:8px;align-items:flex-start;flex:1;cursor:pointer;">
            <input type="checkbox" class="inv-sel" data-id="${x.id}" ${invSelected.has(x.id)?'checked':''} style="margin-top:4px;">
            <div>
              <div class="inv-name">${escapeHtml(x.name)}${x.code?(' <span style="color:var(--ink-soft);font-weight:400;font-size:11px;">('+escapeHtml(x.code)+')</span>'):''}</div>
              <div class="inv-meta">${x.category?('التصنيف: '+escapeHtml(x.category)+' · '):''}${x.supplier?('المورد: '+escapeHtml(x.supplier)+' · '):''}شراء ${fmt(x.unitPrice)}${x.salePrice?(' · بيع '+fmt(x.salePrice)):''} ج.م${isLow?' · ⚠️ تحت الحد الأدنى':''}</div>
              ${x.notes?`<div class="inv-meta">${escapeHtml(x.notes)}</div>`:''}
            </div>
          </label>
          <div style="text-align:left;">
            <div class="inv-qty">${invQtyText(x)}</div>
            <div class="inv-meta">القيمة: ${fmt(itemStockValue(x))} ج.م</div>
          </div>
        </div>
        <div class="inv-actions">
          <button class="inv-in-btn" data-id="${x.id}">+ وارد</button>
          <button class="inv-out-btn" data-id="${x.id}">- منصرف</button>
          ${canManageInventory() ? `<button class="inv-edit-btn" data-id="${x.id}">تعديل</button><button class="inv-del-btn" data-id="${x.id}">حذف</button>` : ''}
        </div>
      `;
      box.appendChild(card);
    });
    box.querySelectorAll('.inv-sel').forEach(c=>c.addEventListener('change', ()=>{ if(c.checked) invSelected.add(c.dataset.id); else invSelected.delete(c.dataset.id); }));
    box.querySelectorAll('.inv-in-btn').forEach(b=>b.addEventListener('click', ()=>startMovement(b.dataset.id,'in')));
    box.querySelectorAll('.inv-out-btn').forEach(b=>b.addEventListener('click', ()=>startMovement(b.dataset.id,'out')));
    box.querySelectorAll('.inv-edit-btn').forEach(b=>{
      b.addEventListener('click', ()=>{
        const x = inventoryItems.find(v=>v.id===b.dataset.id); if(!x) return;
        const set = (id,val)=>{ document.getElementById(id).value = (val===undefined||val===null) ? '' : val; };
        set('invName',x.name); set('invCode',x.code); set('invCategory',x.category); set('invQty',x.qty);
        document.getElementById('invQty').disabled = true;
        set('invUnit',x.unit); set('invPurchaseUnit',x.purchaseUnit); set('invFactor',(Number(x.factor)||1)>1?x.factor:'');
        set('invMinQty',x.minQty||''); set('invSupplier',x.supplier); set('invUnitPrice',x.unitPrice||''); set('invSalePrice',x.salePrice||''); set('invNotes',x.notes);
        editingInvId = x.id;
        document.getElementById('invEditBanner').style.display = 'flex';
        document.getElementById('invFormTitle').textContent = 'تعديل صنف (الكمية تتغيّر من الحركات بس)';
        document.getElementById('addInvBtn').textContent = 'حفظ التعديل';
        document.getElementById('invName').scrollIntoView({behavior:'smooth', block:'center'});
      });
    });
    box.querySelectorAll('.inv-del-btn').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const x = inventoryItems.find(v=>v.id===b.dataset.id); if(!x) return;
        if(currentUser && currentUser.needApproval && currentUser.role!=='manager'){
          const r = askReason('حذف صنف مخزن: ' + x.name);
          if(r===null || !r) return;
          await govQueueApproval('inv-del', { entityId:x.id, before:JSON.parse(JSON.stringify(x)), after:null, reason:r, label:x.name + ' · ' + fmt(x.qty) + ' ' + (x.unit||'') });
          toast('طلب الحذف اترفع لاعتماد المدير');
          return;
        }
        if(!confirm(`تأكيد حذف صنف "${x.name}" نهائيًا مع كل حركاته؟`)) return;
        const snapDI = JSON.stringify(inventoryItems), snapDT = JSON.stringify(inventoryTx);
        inventoryItems = inventoryItems.filter(v=>v.id!==b.dataset.id);
        inventoryTx = inventoryTx.filter(t=>t.itemId!==b.dataset.id);
        invSelected.delete(b.dataset.id);
        if(!(await saveInvPair(snapDI, snapDT))) return;
        logAction(`حذف صنف مخزن: ${x.name}`);
        renderInventory();
      });
    });
    renderInventoryMoves();
  }

  function invFilteredMoves(){
    const type = document.getElementById('invMoveType').value;
    const period = document.getElementById('invMovePeriod').value || 'all';
    const ids = new Set(invReportItems().map(x=>x.id));
    return inventoryTx.filter(t => ids.has(t.itemId) && (!type || t.type===type) && invInPeriod(t.date, period))
                      .sort((a,b)=> a.date<b.date?1:(a.date>b.date?-1:0));
  }
  function renderInventoryMoves(){
    const moves = invFilteredMoves();
    const byId = {}; inventoryItems.forEach(x=>byId[x.id]=x);
    const inQ = moves.filter(t=>t.type==='in').length, outQ = moves.filter(t=>t.type==='out').length;
    document.getElementById('invMoveSummary').textContent = `${moves.length} حركة · وارد ${inQ} · منصرف ${outQ}`;
    const box = document.getElementById('inventoryMovesList');
    if(!moves.length){ box.innerHTML = '<div class="empty-note">لا توجد حركات مطابقة</div>'; return; }
    box.innerHTML = moves.slice(0,100).map(t=>{
      const it = byId[t.itemId];
      return `<div class="audit-item"><div class="a-top"><span class="a-user">${t.type==='in'?'⬆ وارد':'⬇ منصرف'} — ${escapeHtml(it?it.name:'—')}</span><span>${escapeHtml(t.date)}</span></div>${fmt(t.qty)} ${escapeHtml(it?it.unit||'':'')}${(t.enteredUnit && t.enteredQty && t.enteredUnit!==(it&&it.unit))?(' ('+fmt(t.enteredQty)+' '+escapeHtml(t.enteredUnit)+')'):''}${t.note?(' · '+escapeHtml(t.note)):''} · ${escapeHtml(t.recordedBy||'')}${canManageInventory()?`<div style="display:flex;gap:8px;margin-top:6px;"><button class="btn-mini inv-move-edit" data-id="${t.id}">✎ تعديل</button><button class="btn-mini inv-move-del" data-id="${t.id}">✕ إلغاء</button></div>`:''}</div>`;
    }).join('') + (moves.length>100 ? `<div class="empty-note">معروض آخر 100 حركة من ${moves.length}</div>` : '');
    box.querySelectorAll('.inv-move-edit').forEach(b=> b.addEventListener('click', ()=> startEditMove(b.dataset.id)));
    box.querySelectorAll('.inv-move-del').forEach(b=> b.addEventListener('click', async ()=>{
      const t = inventoryTx.find(x=>x.id===b.dataset.id); if(!t) return;
      const it = inventoryItems.find(x=>x.id===t.itemId);
      const lbl = (t.type==='in'?'وارد':'منصرف')+' · '+(it?it.name:'—')+' × '+fmt(t.qty);
      if(currentUser && currentUser.needApproval && currentUser.role!=='manager'){
        const r = askReason('إلغاء حركة مخزن: ' + (it?it.name:'—'));
        if(r===null || !r) return;
        await govQueueApproval('inv-move-delete', { entityId:t.id, before:JSON.parse(JSON.stringify(t)), after:null, reason:r, label:lbl });
        toast('طلب الإلغاء اترفع لاعتماد المدير');
        return;
      }
      if(!confirm('تأكيد إلغاء الحركة: ' + lbl + '؟')) return;
      const snapI = JSON.stringify(inventoryItems), snapT = JSON.stringify(inventoryTx);
      invApplyMoveDelta(t, -1);
      inventoryTx = inventoryTx.filter(x=>x.id!==b.dataset.id);
      if(!(await saveInvPair(snapI, snapT))) return;
      logAction('إلغاء حركة مخزن: ' + lbl, { module:'inventory', entity:{type:'invTx', id:t.id}, before:t });
      renderInventory();
    }));
  }
  ['invSearch','invFilterCat','invMoveType','invMovePeriod'].forEach(id=>{
    const el = document.getElementById(id);
    el.addEventListener(el.tagName==='INPUT'?'input':'change', ()=> renderInventory());
  });

  // ----- export & print -----
  document.getElementById('exportInventoryBtn').addEventListener('click', async ()=>{
    const items = invReportItems();
    if(!items.length){ toast('لا توجد أصناف للتصدير'); return; }
    const period = document.getElementById('invMovePeriod').value || 'all';
    try{
      const { ExcelJS, wb } = await xlNewWorkbook();
      const meta = { periodText: xlPeriodText(period) };
      const bal = items.map(x=>({
        'الكود': x.code||'', 'الصنف': x.name, 'التصنيف': x.category||'', 'الكمية': Number(x.qty)||0,
        'وحدة الصرف': x.unit||'', 'وحدة الشراء': x.purchaseUnit||'', 'عامل التحويل': Number(x.factor)||1,
        'سعر الشراء': Number(x.unitPrice)||0, 'سعر البيع': Number(x.salePrice)||0, 'القيمة': xlRound2(itemStockValue(x)),
        'الحد الأدنى': Number(x.minQty)||0, 'المورد': x.supplier||''
      }));
      bal.push({ '__total':true, 'الصنف':'الإجمالي', 'القيمة': xlRound2(items.reduce((s,x)=>s+itemStockValue(x),0)) });
      xlAddSheet(ExcelJS, wb, 'الأرصدة', meta, [
        { key:'الكود', header:'الكود', width:10 }, { key:'الصنف', header:'الصنف', width:26 }, { key:'التصنيف', header:'التصنيف', width:14 },
        { key:'الكمية', header:'الكمية', numFmt:'#,##0.##' }, { key:'وحدة الصرف', header:'وحدة الصرف', width:10 },
        { key:'وحدة الشراء', header:'وحدة الشراء', width:10 }, { key:'عامل التحويل', header:'عامل التحويل', width:9, numFmt:'#,##0.##' },
        { key:'سعر الشراء', header:'سعر الشراء', numFmt:'#,##0.00' }, { key:'سعر البيع', header:'سعر البيع', numFmt:'#,##0.00' },
        { key:'القيمة', header:'القيمة', numFmt:'#,##0.00' }, { key:'الحد الأدنى', header:'الحد الأدنى', width:9, numFmt:'#,##0.##' },
        { key:'المورد', header:'المورد', width:18 }
      ], bal, 'C77C1E');
      const byId = {}; inventoryItems.forEach(x=>byId[x.id]=x);
      const mv = invFilteredMoves().map(t=>({
        'التاريخ': t.date, 'الصنف': (byId[t.itemId]||{}).name||'', 'الحركة': t.type==='in'?'وارد':'منصرف',
        'الكمية (وحدة الصرف)': Number(t.qty)||0, 'المُدخل': t.enteredQty?(t.enteredQty+' '+(t.enteredUnit||'')):'',
        'ملاحظة': t.note||'', 'سجّلها': t.recordedBy||''
      }));
      xlAddSheet(ExcelJS, wb, 'الحركة', meta, [
        { key:'التاريخ', header:'التاريخ', width:12 }, { key:'الصنف', header:'الصنف', width:24 }, { key:'الحركة', header:'الحركة', width:10 },
        { key:'الكمية (وحدة الصرف)', header:'الكمية (وحدة الصرف)', width:15, numFmt:'#,##0.##' }, { key:'المُدخل', header:'المُدخل', width:16 },
        { key:'ملاحظة', header:'ملاحظة', width:30 }, { key:'سجّلها', header:'سجّلها', width:16 }
      ], mv, 'C77C1E');
      await xlWriteWorkbook(wb, `Dental-Zone-مخزن-${govToday()}.xlsx`);
      logAction('تصدير تقرير المخزن Excel');
      toast('تم تجهيز ملف Excel');
    }catch(err){ xlErrorMessage(err); }
  });

  document.getElementById('printInventoryBtn').addEventListener('click', ()=>{
    const items = invReportItems();
    const rows = items.map(x=>`
      <div class="receipt-row"><span>${escapeHtml(invItemLabel(x))}${x.category?(' · '+escapeHtml(x.category)):''} — ${fmt(x.qty)} ${escapeHtml(x.unit||'')}</span><b>${fmt(itemStockValue(x))} ج.م</b></div>
    `).join('');
    const totalValue = items.reduce((s,x)=>s+itemStockValue(x),0);
    const byId = {}; inventoryItems.forEach(x=>byId[x.id]=x);
    const moves = invFilteredMoves().slice(0,60);
    const mrows = moves.map(t=>`
      <div class="receipt-row"><span>${escapeHtml(t.date)} — ${t.type==='in'?'وارد':'منصرف'} — ${escapeHtml((byId[t.itemId]||{}).name||'')}</span><b>${fmt(t.qty)}</b></div>
    `).join('');
    const periodSel = document.getElementById('invMovePeriod').value || 'all';
    document.getElementById('printReceiptContent').innerHTML = `
      ${printHeaderHtml('تقرير المخزون')}
      <div class="receipt-row"><span>فترة الحركة</span><b>${escapeHtml(periodSel==='all'?'كل الفترات':periodLabel(periodSel))}</b></div>
      <div class="receipt-divider"></div>
      ${rows || '<div class="receipt-row"><span>لا توجد أصناف</span></div>'}
      <div class="receipt-row total"><span>قيمة المخزون</span><b>${fmt(totalValue)} ج.م</b></div>
      ${mrows ? '<div class="receipt-divider"></div><div class="receipt-sub">حركة المخزن</div>'+mrows : ''}
      ${printFooterHtml('تاريخ الطباعة: ' + govToday())}
    `;
    window.print();
  });

  // ----- Excel import -----
  const INV_IMPORT_FIELDS = [
    { key:'code', label:'الكود', syn:['code','كود','الكود','رقم الصنف','sku'] },
    { key:'name', label:'اسم الصنف *', syn:['name','اسم','الصنف','اسم الصنف','item','الاسم'] },
    { key:'qty', label:'الكمية', syn:['qty','quantity','الكمية','كمية','رصيد','الرصيد'] },
    { key:'unitPrice', label:'سعر الشراء', syn:['سعر الشراء','شراء','cost','purchase','السعر','price'] },
    { key:'salePrice', label:'سعر البيع', syn:['سعر البيع','بيع','sale','sell'] },
    { key:'unit', label:'الوحدة', syn:['unit','الوحدة','وحدة'] },
    { key:'category', label:'التصنيف', syn:['category','التصنيف','تصنيف','الفئة','فئة'] }
  ];
  async function invImportReadFile(file){
    try{ await dzLoadXlsx(); }catch(e){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); return; }
    const reader = new FileReader();
    reader.onload = ev=>{
      try{
        const wb = XLSX.read(new Uint8Array(ev.target.result), {type:'array'});
        const ws = wb.Sheets[wb.SheetNames[0]];
        const aoa = XLSX.utils.sheet_to_json(ws, {header:1, defval:''}).filter(r=>r.some(c=>String(c).trim()!==''));
        if(aoa.length<2){ toast('الملف فاضي أو مفيهوش بيانات'); return; }
        invImportRaw = { headers: aoa[0].map(h=>String(h).trim()), rows: aoa.slice(1) };
        const box = document.getElementById('invImportMapFields');
        box.innerHTML = INV_IMPORT_FIELDS.map(f=>{
          const guess = invImportRaw.headers.findIndex(h=>f.syn.some(s=>norm(h)===norm(s)) );
          const opts = '<option value="-1">— بدون —</option>' + invImportRaw.headers.map((h,i)=>`<option value="${i}" ${i===guess?'selected':''}>${escapeHtml(h||('عمود '+(i+1)))}</option>`).join('');
          return `<div class="row2" style="margin-bottom:6px;align-items:center;"><span style="font-size:12.5px;">${f.label}</span><select class="inv-map" data-key="${f.key}">${opts}</select></div>`;
        }).join('');
        document.getElementById('invImportMap').style.display = 'block';
        document.getElementById('invImportPreview').innerHTML = `<div class="stat-sub">اتقرأ ${invImportRaw.rows.length} صف. راجع الربط واضغط "معاينة".</div>`;
        invImportParsed = null;
      }catch(err){ console.error(err); toast('تعذر قراءة الملف'); }
    };
    reader.readAsArrayBuffer(file);
  }
  document.getElementById('invImportFile').addEventListener('change', e=>{ if(e.target.files[0]) invImportReadFile(e.target.files[0]); });

  function invSignature(rows){
    let s = JSON.stringify(rows.map(r=>[r.data.code,r.data.name,r.data.qty,r.data.unitPrice]));
    let h = 0; for(let i=0;i<s.length;i++){ h = ((h<<5)-h + s.charCodeAt(i))|0; }
    return String(h);
  }
  document.getElementById('invPreviewBtn').addEventListener('click', ()=>{
    if(!invImportRaw) return;
    const map = {}; document.querySelectorAll('.inv-map').forEach(s=>{ map[s.dataset.key] = Number(s.value); });
    if(map.name<0){ toast('لازم تربط عمود اسم الصنف'); return; }
    const mode = document.getElementById('invImportMode').value;
    const get = (r,k)=> map[k]>=0 ? String(r[map[k]]).trim() : '';
    const seen = new Set();
    const rows = invImportRaw.rows.map((r,i)=>{
      const data = { code:get(r,'code'), name:get(r,'name'), qty:get(r,'qty'), unitPrice:get(r,'unitPrice'), salePrice:get(r,'salePrice'), unit:get(r,'unit'), category:get(r,'category') };
      const errors = [];
      if(!data.name) errors.push('اسم الصنف فاضي');
      ['qty','unitPrice','salePrice'].forEach(k=>{ if(data[k]!=='' && (isNaN(Number(data[k])) || Number(data[k])<0)) errors.push('قيمة غير صحيحة في '+INV_IMPORT_FIELDS.find(f=>f.key===k).label); });
      const key = data.code ? 'c:'+norm(data.code) : 'n:'+norm(data.name);
      if(data.name){ if(seen.has(key)) errors.push('مكرر داخل الملف'); seen.add(key); }
      const existing = data.name ? (inventoryItems.find(x=> data.code && x.code && norm(x.code)===norm(data.code)) || inventoryItems.find(x=>norm(x.name)===norm(data.name))) : null;
      let status = errors.length ? 'error' : (existing ? (mode==='update'?'update':'skip') : 'new');
      return { line:i+2, data, errors, status, existingId: existing?existing.id:null };
    });
    invImportParsed = { rows, sig: invSignature(rows) };
    const cnt = s=>rows.filter(r=>r.status===s).length;
    const bad = cnt('error');
    const labels = { new:'جديد', update:'تحديث', skip:'تخطي', error:'خطأ' };
    document.getElementById('invImportPreview').innerHTML = `
      <div class="stat-sub" style="margin:10px 0;">صحيح: <b>${rows.length-bad}</b> (جديد ${cnt('new')} · تحديث ${cnt('update')} · تخطي ${cnt('skip')}) — خاطئ: <b style="color:var(--rose);">${bad}</b></div>
      <div style="overflow-x:auto;"><table class="mini-table"><thead><tr><th>صف</th><th>الصنف</th><th>الكمية</th><th>الحالة</th></tr></thead><tbody>
      ${rows.slice(0,40).map(r=>`<tr><td>${r.line}</td><td>${escapeHtml(r.data.name)}</td><td>${escapeHtml(String(r.data.qty))}</td><td>${labels[r.status]}${r.errors.length?(' — '+escapeHtml(r.errors.join('، '))):''}</td></tr>`).join('')}
      </tbody></table></div>
      ${rows.length>40?`<div class="stat-sub">معروض أول 40 صف من ${rows.length}</div>`:''}
      <div class="row2" style="margin-top:10px;">
        ${bad?'<button class="btn-mini" id="invErrReportBtn">تحميل تقرير الأخطاء</button>':'<span></span>'}
        <button class="btn-mini gold" id="invConfirmImportBtn" ${(rows.length-bad)?'':'disabled'}>اعتماد الاستيراد</button>
      </div>`;
    const eb = document.getElementById('invErrReportBtn');
    if(eb) eb.addEventListener('click', async ()=>{
      const errRows = rows.filter(r=>r.status==='error').map(r=>({ 'رقم الصف':r.line, 'الكود':r.data.code, 'الصنف':r.data.name, 'الكمية':r.data.qty, 'الخطأ':r.errors.join('، ') }));
      try{ await dzLoadXlsx(); }catch(e){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); return; }
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(errRows), 'الأخطاء');
      XLSX.writeFile(wb, 'Dental-Zone-أخطاء-استيراد-المخزن.xlsx');
    });
    document.getElementById('invConfirmImportBtn').addEventListener('click', confirmInvImport);
  });

  async function confirmInvImport(){
    if(!invImportParsed) return;
    const sigKey = `dz-${clinicCode}-invImports`;
    let sigs = []; try{ sigs = JSON.parse(localStorage.getItem(sigKey)||'[]'); }catch(e){ sigs = []; }
    if(sigs.includes(invImportParsed.sig) && !confirm('البيانات دي شبه اتستوردت قبل كده. تكمل الاستيراد برضه؟')) return;
    const who = currentUser ? currentUser.name : '—';
    const today = govToday();
    const snapII = JSON.stringify(inventoryItems), snapIT = JSON.stringify(inventoryTx);
    let added=0, updated=0;
    invImportParsed.rows.forEach(r=>{
      const d = r.data;
      if(r.status==='new'){
        const qty = d.qty!=='' ? Number(d.qty) : 0;
        const item = { id: genId(), name:d.name, code:d.code, category:d.category, qty, unit:d.unit, purchaseUnit:'', factor:1, minQty:0, supplier:'', unitPrice:Number(d.unitPrice)||0, salePrice:Number(d.salePrice)||0, notes:'', addedDate:today, addedBy:who };
        inventoryItems.unshift(item);
        if(qty>0) inventoryTx.unshift({ id: genId(), itemId:item.id, type:'in', qty, date:today, note:'استيراد Excel', recordedBy:who });
        added++;
      } else if(r.status==='update'){
        const it = inventoryItems.find(x=>x.id===r.existingId); if(!it) return;
        if(d.code) it.code = d.code;
        if(d.category) it.category = d.category;
        if(d.unit) it.unit = d.unit;
        if(d.unitPrice!=='') it.unitPrice = Number(d.unitPrice);
        if(d.salePrice!=='') it.salePrice = Number(d.salePrice);
        if(d.qty!==''){
          const diff = Number(d.qty) - it.qty;
          if(Math.abs(diff)>1e-9){
            inventoryTx.unshift({ id: genId(), itemId:it.id, type: diff>0?'in':'out', qty: Math.abs(diff), date:today, note:'تسوية من استيراد Excel', recordedBy:who });
            it.qty = Number(d.qty);
          }
        }
        it.editedBy = who; it.editedAt = new Date().toISOString();
        updated++;
      }
    });
    if(!(await saveInvPair(snapII, snapIT))){ toast('الاستيراد ما اتحفظش — تعذر الحفظ'); return; }
    sigs.push(invImportParsed.sig); try{ localStorage.setItem(sigKey, JSON.stringify(sigs.slice(-30))); }catch(e){}
    logAction(`استيراد مخزن من Excel: ${added} جديد، ${updated} تحديث`);
    toast(`تم الاستيراد: ${added} جديد، ${updated} تحديث`);
    invImportParsed = null; invImportRaw = null;
    document.getElementById('invImportFile').value = '';
    document.getElementById('invImportMap').style.display = 'none';
    document.getElementById('invImportPreview').innerHTML = `<div class="stat-sub">تم الاستيراد: ${added} صنف جديد، ${updated} تحديث.</div>`;
    renderInventory();
  }

  // ---------- Lab Excel imports (work log + lab invoice reconciliation) ----------
  const labImport = { lid:null, mode:null, raw:null, parsed:null, fileName:'' };
  function closeLabImport(){
    document.getElementById('labImportModal').classList.remove('open');
    labImport.raw = null; labImport.parsed = null;
  }
  document.getElementById('closeLabImportBtn').addEventListener('click', closeLabImport);

  function toEnDigits(s){
    return String(s).replace(/[٠-٩]/g, d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
  }
  function parseNumCell(v){
    if(v===''||v===null||v===undefined) return null;
    if(typeof v==='number') return v;
    const n = Number(toEnDigits(v).replace(/[,٬\s]/g,'').replace('٫','.'));
    return isNaN(n) ? NaN : n;
  }
  function makeIsoDate(y,mo,d){
    y=+y; mo=+mo; d=+d;
    if(mo<1||mo>12||d<1||d>31) return '';
    return y+'-'+String(mo).padStart(2,'0')+'-'+String(d).padStart(2,'0');
  }
  function parseDateCell(v){
    if(v===''||v===null||v===undefined) return '';
    if(typeof v==='number'){
      if(v>20000 && v<80000) return new Date(Math.round((v-25569)*86400000)).toISOString().slice(0,10);
      return '';
    }
    const s = toEnDigits(v).trim();
    let m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
    if(m) return makeIsoDate(m[1],m[2],m[3]);
    m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/);
    if(m) return makeIsoDate(m[3],m[2],m[1]);
    return '';
  }

  const LAB_WORK_FIELDS = [
    { key:'date', label:'التاريخ *', syn:['date','التاريخ','تاريخ'] },
    { key:'patient', label:'المريض *', syn:['patient','المريض','اسم المريض','الحاله','الحالة'] },
    { key:'item', label:'الصنف *', syn:['item','الصنف','اسم الصنف','العمل','نوع العمل','البند'] },
    { key:'qty', label:'العدد', syn:['qty','العدد','الكمية','عدد'] },
    { key:'discPct', label:'خصم %', syn:['خصم','الخصم','discount','خصم%'] },
    { key:'doctor', label:'الطبيب', syn:['doctor','الطبيب','دكتور','د.'] },
    { key:'ref', label:'رقم العملية/الإيصال', syn:['ref','رقم العملية','رقم الايصال','رقم الإيصال','رقم'] }
  ];
  const LAB_INV_FIELDS = [
    { key:'date', label:'التاريخ', syn:['date','التاريخ','تاريخ'] },
    { key:'patient', label:'المريض *', syn:['patient','المريض','اسم المريض','الحاله','الحالة'] },
    { key:'item', label:'الصنف *', syn:['item','الصنف','اسم الصنف','العمل','نوع العمل','البند'] },
    { key:'qty', label:'العدد', syn:['qty','العدد','الكمية','عدد'] },
    { key:'unitPrice', label:'سعر الوحدة', syn:['سعر','سعر الوحدة','price','unit price'] },
    { key:'total', label:'الإجمالي', syn:['الإجمالي','الاجمالي','total','القيمة','المبلغ'] },
    { key:'ref', label:'رقم العملية', syn:['ref','رقم العملية','رقم الايصال','رقم الإيصال','رقم'] }
  ];

  function openLabImport(lid, mode){
    const lab = labsData.labs.find(l=>l.id===lid); if(!lab) return;
    labImport.lid = lid; labImport.mode = mode; labImport.raw = null; labImport.parsed = null;
    document.getElementById('labImportTitle').textContent = (mode==='work' ? 'استيراد أعمال: ' : 'مطابقة فاتورة: ') + lab.name;
    document.getElementById('labImportBody').innerHTML = `
      <div class="stat-sub" style="margin-bottom:8px;">${mode==='work'
        ? 'ارفع ملف Excel بأعمال المعمل. الصنف لازم يكون موجود في قائمة أسعار المعمل ده، والطبيب (لو موجود) لازم يكون مسجل.'
        : 'ارفع فاتورة المعمل (Excel). هنطابق بنودها مع الأعمال المسجلة عندنا لنفس المعمل، وتراجع الفروق قبل الاعتماد.'}</div>
      <div class="field" style="margin-bottom:8px;"><input type="file" id="liFile" accept=".xlsx,.xls,.csv"></div>
      <div id="liMap"></div>
      <div id="liPreview"></div>`;
    document.getElementById('liFile').addEventListener('change', e=>{ if(e.target.files[0]) readLabImportFile(e.target.files[0]); });
    document.getElementById('labImportModal').classList.add('open');
  }

  async function readLabImportFile(file){
    try{ await dzLoadXlsx(); }catch(e){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); return; }
    const reader = new FileReader();
    reader.onload = ev=>{
      try{
        const wb = XLSX.read(new Uint8Array(ev.target.result), {type:'array'});
        const ws = wb.Sheets[wb.SheetNames[0]];
        const aoa = XLSX.utils.sheet_to_json(ws, {header:1, defval:''}).filter(r=>r.some(c=>String(c).trim()!==''));
        if(aoa.length<2){ toast('الملف فاضي أو مفيهوش بيانات'); return; }
        labImport.raw = { headers: aoa[0].map(h=>String(h).trim()), rows: aoa.slice(1) };
        labImport.fileName = file.name;
        const fields = labImport.mode==='work' ? LAB_WORK_FIELDS : LAB_INV_FIELDS;
        document.getElementById('liMap').innerHTML = `
          <div class="stat-sub" style="margin:6px 0;">اتقرأ ${labImport.raw.rows.length} صف. اربط الأعمدة (* مطلوب):</div>` +
          fields.map(f=>{
            const guess = labImport.raw.headers.findIndex(h=>f.syn.some(s=>norm(h)===norm(s)));
            const opts = '<option value="-1">— بدون —</option>' + labImport.raw.headers.map((h,i)=>`<option value="${i}" ${i===guess?'selected':''}>${escapeHtml(h||('عمود '+(i+1)))}</option>`).join('');
            return `<div class="row2" style="margin-bottom:6px;align-items:center;"><span style="font-size:12.5px;">${f.label}</span><select class="li-map" data-key="${f.key}">${opts}</select></div>`;
          }).join('') + (labImport.mode==='work'
            ? `<div class="field" style="margin:8px 0;"><select id="liDupMode"><option value="skip">الأعمال المكررة: اتخطّاها</option><option value="import">الأعمال المكررة: استوردها برضه</option></select></div>`
            : `<div class="field" style="margin:8px 0;"><select id="liAddMissing"><option value="no">البنود غير المسجلة: سجّلها في الفاتورة بس</option><option value="yes">البنود غير المسجلة: أضفها كأعمال جديدة للمعمل</option></select></div>`) +
          `<button class="btn-mini" id="liPreviewBtn" style="width:100%;">معاينة</button>`;
        document.getElementById('liPreview').innerHTML = '';
        document.getElementById('liPreviewBtn').addEventListener('click', ()=> labImport.mode==='work' ? previewLabWork() : previewLabInvoice());
      }catch(err){ console.error(err); toast('تعذر قراءة الملف'); }
    };
    reader.readAsArrayBuffer(file);
  }
  function liMapping(){ const m = {}; document.querySelectorAll('.li-map').forEach(s=>{ m[s.dataset.key] = Number(s.value); }); return m; }
  function liSignature(rows){
    const s = JSON.stringify(rows);
    let h = 0; for(let i=0;i<s.length;i++){ h = ((h<<5)-h + s.charCodeAt(i))|0; }
    return String(h);
  }
  async function downloadLabErrors(rows, name){
    try{ await dzLoadXlsx(); }catch(e){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); return; }
    const data = rows.filter(r=>r.status==='error'||r.status==='dup').map(r=>({ 'رقم الصف':r.line, 'المريض':r.patient||'', 'الصنف':r.itemName||'', 'التاريخ':r.date||'', 'المشكلة':r.errors.join('، ') }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), 'المشاكل');
    XLSX.writeFile(wb, name);
  }

  // ----- work import -----
  function previewLabWork(){
    const raw = labImport.raw; if(!raw) return;
    const lid = labImport.lid;
    const map = liMapping();
    if(map.date<0 || map.patient<0 || map.item<0){ toast('اربط التاريخ والمريض والصنف'); return; }
    const items = labsData.items.filter(i=>i.labId===lid);
    const docs = doctorNames();
    const get = (r,k)=> map[k]>=0 ? r[map[k]] : '';
    const seen = new Set();
    const rows = raw.rows.map((r,i)=>{
      const errors = [];
      const date = parseDateCell(get(r,'date')); if(!date) errors.push('تاريخ غير صحيح');
      const patient = String(get(r,'patient')).trim(); if(!patient) errors.push('اسم المريض فاضي');
      const itemName = String(get(r,'item')).trim();
      const item = itemName ? (items.find(it=>norm(it.name)===norm(itemName)) || items.find(it=>normName(it.name)===normName(itemName))) : null;
      if(!itemName) errors.push('الصنف فاضي'); else if(!item) errors.push('الصنف مش في قائمة أسعار المعمل');
      let qty = parseNumCell(get(r,'qty')); if(qty===null) qty = 1;
      if(isNaN(qty)||qty<=0) errors.push('عدد غير صحيح');
      let disc = parseNumCell(get(r,'discPct')); if(disc===null) disc = 0;
      if(isNaN(disc)||disc<0||disc>100) errors.push('خصم غير صحيح');
      const doctorRaw = String(get(r,'doctor')).trim();
      let doctor = '';
      if(doctorRaw){ doctor = docs.find(n=>normName(n)===normName(doctorRaw)) || ''; if(!doctor) errors.push('الطبيب مش مسجل'); }
      const ref = String(get(r,'ref')).trim();
      let status = errors.length ? 'error' : 'new';
      if(status==='new'){
        const key = [date, normName(patient), item.id, qty].join('|');
        if(seen.has(key)){ status='dup'; errors.push('مكرر داخل الملف'); }
        else if(labsData.work.some(w=>w.labId===lid && w.date===date && normName(w.patient)===normName(patient) && w.itemId===item.id && Number(w.qty)===qty)){ status='dup'; errors.push('مسجل قبل كده'); }
        seen.add(key);
      }
      return { line:i+2, status, errors, date, patient, doctor, item, itemName, qty, disc, ref };
    });
    labImport.parsed = { rows, sig: liSignature(rows.map(r=>[r.date,r.patient,r.itemName,r.qty])) };
    const cnt = s=>rows.filter(r=>r.status===s).length;
    const labels = { new:'جديد', dup:'مكرر', error:'خطأ' };
    document.getElementById('liPreview').innerHTML = `
      <div class="stat-sub" style="margin:10px 0;">صحيح وجديد: <b>${cnt('new')}</b> · مكرر: <b>${cnt('dup')}</b> · خاطئ: <b style="color:var(--rose);">${cnt('error')}</b></div>
      <div style="overflow-x:auto;"><table class="mini-table"><thead><tr><th>صف</th><th>التاريخ</th><th>المريض</th><th>الصنف</th><th>الحالة</th></tr></thead><tbody>
      ${rows.slice(0,40).map(r=>`<tr><td>${r.line}</td><td>${escapeHtml(r.date)}</td><td>${escapeHtml(r.patient)}</td><td>${escapeHtml(r.itemName)}</td><td>${labels[r.status]}${r.errors.length?(' — '+escapeHtml(r.errors.join('، '))):''}</td></tr>`).join('')}
      </tbody></table></div>
      ${rows.length>40?`<div class="stat-sub">معروض أول 40 صف من ${rows.length}</div>`:''}
      <div class="row2" style="margin-top:10px;">
        ${(cnt('error')||cnt('dup'))?'<button class="btn-mini" id="liErrBtn">تحميل تقرير المشاكل</button>':'<span></span>'}
        <button class="btn-mini gold" id="liConfirmBtn">اعتماد الاستيراد</button>
      </div>`;
    const eb = document.getElementById('liErrBtn');
    if(eb) eb.addEventListener('click', ()=>downloadLabErrors(rows, 'Dental-Zone-مشاكل-استيراد-المعمل.xlsx'));
    document.getElementById('liConfirmBtn').addEventListener('click', confirmLabWorkImport);
  }
  async function confirmLabWorkImport(){
    const parsed = labImport.parsed; if(!parsed) return;
    const lid = labImport.lid;
    const allowDup = document.getElementById('liDupMode') && document.getElementById('liDupMode').value==='import';
    const toImport = parsed.rows.filter(r=>r.status==='new' || (allowDup && r.status==='dup'));
    if(!toImport.length){ toast('مفيش صفوف صالحة للاستيراد'); return; }
    const sigKey = `dz-${clinicCode}-labImports`;
    let sigs = []; try{ sigs = JSON.parse(localStorage.getItem(sigKey)||'[]'); }catch(e){ sigs = []; }
    const sig = lid+':'+parsed.sig;
    if(sigs.includes(sig) && !confirm('الملف ده شبه حاجة اتستوردت قبل كده للمعمل ده. تكمل برضه؟')) return;
    const who = currentUser ? currentUser.name : '—';
    const stamp = new Date().toISOString();
    const batch = genId();
    toImport.forEach(r=>{
      labsData.work.push({
        id: genId(), labId: lid, date: r.date, patient: r.patient, doctor: r.doctor,
        itemId: r.item.id, itemName: r.item.name, qty: r.qty, unitPrice: r.item.price, discPct: r.disc,
        total: r.qty*r.item.price*(1-r.disc/100), ref: r.ref, importedBy: who, importedAt: stamp, importBatch: batch
      });
    });
    if(!(await saveLabs())) return;
    sigs.push(sig); try{ localStorage.setItem(sigKey, JSON.stringify(sigs.slice(-30))); }catch(e){}
    const lab = labsData.labs.find(l=>l.id===lid);
    logAction(`استيراد ${toImport.length} عمل من Excel للمعمل ${lab?lab.name:''}`);
    toast(`تم استيراد ${toImport.length} عمل`);
    closeLabImport();
    renderLabs(); renderDashboard();
  }

  // ----- invoice reconciliation -----
  function previewLabInvoice(){
    const raw = labImport.raw; if(!raw) return;
    const lid = labImport.lid;
    const map = liMapping();
    if(map.patient<0 || map.item<0){ toast('اربط المريض والصنف'); return; }
    if(map.total<0 && map.unitPrice<0){ toast('اربط عمود الإجمالي أو سعر الوحدة'); return; }
    const get = (r,k)=> map[k]>=0 ? r[map[k]] : '';
    const pool = labsData.work.filter(w=>w.labId===lid && isCountedWork(w));
    const used = new Set();
    const rows = raw.rows.map((r,i)=>{
      const errors = [];
      const patient = String(get(r,'patient')).trim(); if(!patient) errors.push('اسم المريض فاضي');
      const itemName = String(get(r,'item')).trim(); if(!itemName) errors.push('الصنف فاضي');
      const date = map.date>=0 ? parseDateCell(get(r,'date')) : '';
      if(map.date>=0 && String(get(r,'date')).trim()!=='' && !date) errors.push('تاريخ غير صحيح');
      let qty = parseNumCell(get(r,'qty')); if(qty===null) qty = 1;
      if(isNaN(qty)||qty<=0) errors.push('عدد غير صحيح');
      const unitPrice = parseNumCell(get(r,'unitPrice'));
      const totalCell = parseNumCell(get(r,'total'));
      if((unitPrice!==null && isNaN(unitPrice)) || (totalCell!==null && isNaN(totalCell))) errors.push('رقم غير صحيح في السعر/الإجمالي');
      let lineTotal = (totalCell!==null && !isNaN(totalCell)) ? totalCell : ((unitPrice!==null && !isNaN(unitPrice) && !isNaN(qty)) ? qty*unitPrice : null);
      if(lineTotal===null && !errors.length) errors.push('مفيش سعر ولا إجمالي للبند');
      const ref = String(get(r,'ref')).trim();
      return { line:i+2, patient, itemName, date, qty, lineTotal, ref, errors, status: errors.length?'error':'', work:null };
    });
    rows.forEach(r=>{
      if(r.status==='error') return;
      let cands = pool.filter(w=>!used.has(w.id) && normName(w.itemName)===normName(r.itemName) && Number(w.qty)===r.qty && nameSimilarity(w.patient, r.patient)>=0.9);
      if(r.ref){ const byRef = cands.filter(w=>w.ref && norm(w.ref)===norm(r.ref)); if(byRef.length) cands = byRef; }
      if(r.date) cands.sort((a,b)=>Math.abs(new Date(a.date)-new Date(r.date)) - Math.abs(new Date(b.date)-new Date(r.date)));
      if(cands.length){
        const w = cands[0]; used.add(w.id); r.work = w;
        if(w.invoiceId) r.status = 'already';
        else r.status = Math.abs(w.total - r.lineTotal) > 0.01 ? 'diff' : 'matched';
      } else r.status = 'unmatched';
    });
    const dates = rows.map(r=>r.date).filter(Boolean).sort();
    const minD = dates[0], maxD = dates[dates.length-1];
    const missing = pool.filter(w=>!used.has(w.id) && !w.invoiceId && (!minD || (w.date>=minD && w.date<=maxD)));
    const good = rows.filter(r=>r.status!=='error');
    const invoiceTotal = good.reduce((s,r)=>s+r.lineTotal,0);
    const matchedRegistered = good.filter(r=>r.work).reduce((s,r)=>s+r.work.total,0);
    labImport.parsed = { rows, missing, invoiceTotal, sig: liSignature(rows.map(r=>[r.patient,r.itemName,r.qty,r.lineTotal])) };
    const cnt = s=>rows.filter(r=>r.status===s).length;
    const labels = { matched:'✅ مطابق', diff:'⚠️ فرق سعر', already:'سبق تفويته', unmatched:'❓ غير مسجل عندنا', error:'❌ خطأ' };
    document.getElementById('liPreview').innerHTML = `
      <div class="fin-table" style="margin:10px 0;">
        <div class="fin-row"><span>إجمالي الفاتورة (البنود الصحيحة)</span><b>${fmt(invoiceTotal)}</b></div>
        <div class="fin-row"><span>المقابل المسجل عندنا للبنود المطابقة</span><b>${fmt(matchedRegistered)}</b></div>
        <div class="fin-row total"><span>الفرق</span><b>${fmt(invoiceTotal - matchedRegistered)}</b></div>
      </div>
      <div class="stat-sub" style="margin-bottom:8px;">مطابق ${cnt('matched')} · فرق سعر ${cnt('diff')} · سبق تفويته ${cnt('already')} · غير مسجل ${cnt('unmatched')} · خطأ ${cnt('error')} — مسجل عندنا وغير موجود بالفاتورة: ${missing.length}</div>
      <div style="overflow-x:auto;"><table class="mini-table"><thead><tr><th>صف</th><th>المريض</th><th>الصنف</th><th>الإجمالي</th><th>الحالة</th></tr></thead><tbody>
      ${rows.slice(0,50).map(r=>`<tr><td>${r.line}</td><td>${escapeHtml(r.patient)}</td><td>${escapeHtml(r.itemName)}</td><td>${r.lineTotal===null?'—':fmt(r.lineTotal)}</td><td>${labels[r.status]}${r.status==='diff'?(' (عندنا '+fmt(r.work.total)+')'):''}${r.errors.length?(' — '+escapeHtml(r.errors.join('، '))):''}</td></tr>`).join('')}
      </tbody></table></div>
      ${rows.length>50?`<div class="stat-sub">معروض أول 50 بند من ${rows.length}</div>`:''}
      ${missing.length?`<div class="stat-sub" style="margin-top:10px;"><b>مسجلة عندنا وغير موجودة بالفاتورة:</b><br>${missing.slice(0,25).map(w=>escapeHtml(w.date+' — '+w.patient+' — '+w.itemName)).join('<br>')}${missing.length>25?'<br>…':''}</div>`:''}
      <div class="row2" style="margin-top:10px;">
        ${cnt('error')?'<button class="btn-mini" id="liErrBtn">تحميل تقرير الأخطاء</button>':'<span></span>'}
        <button class="btn-mini gold" id="liConfirmBtn">اعتماد الفاتورة</button>
      </div>`;
    const eb = document.getElementById('liErrBtn');
    if(eb) eb.addEventListener('click', ()=>downloadLabErrors(rows, 'Dental-Zone-أخطاء-فاتورة-المعمل.xlsx'));
    document.getElementById('liConfirmBtn').addEventListener('click', confirmLabInvoice);
  }
  async function confirmLabInvoice(){
    const parsed = labImport.parsed; if(!parsed) return;
    const lid = labImport.lid;
    const lab = labsData.labs.find(l=>l.id===lid); if(!lab) return;
    labsData.invoices = labsData.invoices || [];
    const sig = parsed.sig;
    if(labsData.invoices.some(inv=>inv.labId===lid && inv.sig===sig) && !confirm('فاتورة بنفس البنود اتعتمدت قبل كده لنفس المعمل. تكمل برضه؟')) return;
    const addMissing = document.getElementById('liAddMissing') && document.getElementById('liAddMissing').value==='yes';
    const who = currentUser ? currentUser.name : '—';
    const stamp = new Date().toISOString();
    const today = stamp.slice(0,10);
    const invId = genId();
    const items = labsData.items.filter(i=>i.labId===lid);
    let added = 0;
    parsed.rows.forEach(r=>{
      if((r.status==='matched'||r.status==='diff') && r.work){ r.work.invoiceId = invId; }
      else if(r.status==='unmatched' && addMissing){
        const li = items.find(it=>normName(it.name)===normName(r.itemName));
        labsData.work.push({
          id: genId(), labId: lid, date: r.date||today, patient: r.patient, doctor:'',
          itemId: li?li.id:'', itemName: r.itemName, qty: r.qty, unitPrice: r.lineTotal/r.qty, discPct:0, total: r.lineTotal,
          ref: r.ref, invoiceId: invId, fromInvoice:true, importedBy: who, importedAt: stamp
        });
        added++;
      }
    });
    const cnt = s=>parsed.rows.filter(r=>r.status===s).length;
    labsData.invoices.unshift({
      id: invId, labId: lid, importedAt: stamp, importedBy: who, fileName: labImport.fileName, sig,
      total: parsed.invoiceTotal,
      counts: { matched:cnt('matched'), diff:cnt('diff'), already:cnt('already'), unmatched:cnt('unmatched'), error:cnt('error'), missing: parsed.missing.length, added },
      lines: parsed.rows.slice(0,300).map(r=>({ line:r.line, patient:r.patient, item:r.itemName, qty:r.qty, total:r.lineTotal, status:r.status }))
    });
    if(!(await saveLabs())) return;
    logAction(`اعتماد فاتورة المعمل ${lab.name} بإجمالي ${fmt(parsed.invoiceTotal)} ج.م (${cnt('matched')} مطابق، ${cnt('diff')} فرق، ${cnt('unmatched')} غير مسجل)`);
    toast('تم اعتماد الفاتورة');
    closeLabImport();
    renderLabs(); renderDashboard();
  }

  // ---------- Financial reports (detailed + summary) ----------
  // المصدر الوحيد للأرقام: الإيصالات (المدفوع بتاريخ الإيصال) + شغل المعمل المعتمد + التسويات + المصروفات — نفس منطق اللوحة.
  const CONT_PREFIX = 'دفعة إضافية — ';
  function isContinuationEntry(e){ return !!e.groupId && Number(e.value)===0; }
  // بنود الإيصال (للتوزيع والعدّ). إيصال الاستكمال بيتوزّع على بنود الإيصال الأصلي ومش بيتعدّ كتنفيذ جديد.
  function reportLinesFor(e){
    const cont = isContinuationEntry(e);
    const root = cont ? entries.find(x=>x.id===e.groupId) : null;
    const base = root || e;
    if(base.items && base.items.length){
      const tot = base.items.reduce((s,i)=>s+(Number(i.value)||0),0);
      return base.items.map(i=>({ name:i.name, qty:Number(i.qty)||1, w: tot>0 ? (Number(i.value)||0)/tot : 1/base.items.length, category:i.category||'' }));
    }
    const nm = (cont && !root) ? String(e.proc||'').replace(CONT_PREFIX,'') : (base.proc || '—');
    return [{ name:nm, qty:1, w:1, category:'' }];
  }
  function computeFinancialReport(f){
    f = f || {};
    const inRange = d => (!f.from || d>=f.from) && (!f.to || d<=f.to);
    const names = doctorNames();
    const scoped = entries.filter(e=>inRange(e.date));
    const labWork = labsData.work.filter(w=>isCountedWork(w) && inRange(w.date));
    const adjs = adjustments.filter(a=>inRange(a.date));
    const exps = expenses.filter(x=>inRange(x.date));
    const labPays = (labsData.payments||[]).filter(p=>inRange(p.date));
    const isClinicType = t => t==='كشف' || t==='اجراءات';

    const totalCrownsGrossAll = scoped.filter(e=>e.type==='تركيبات').reduce((s,e)=>s+e.paid,0);
    const totalLabCostAll = labWork.reduce((s,w)=>s+w.total,0);
    const perDoc = {};
    names.forEach(n=>{ perDoc[n] = { checkupAmt:0, crownGross:0, attributedLab:0, sp:getSplits(n) }; });
    scoped.forEach(e=>{
      const d = perDoc[e.doctor]; if(!d) return;
      if(isClinicType(e.type)) d.checkupAmt += e.paid; else if(e.type==='تركيبات') d.crownGross += e.paid;
    });
    let attributedTotal = 0;
    labWork.forEach(w=>{ if(w.doctor && perDoc[w.doctor]){ perDoc[w.doctor].attributedLab += w.total; attributedTotal += w.total; } });
    const unattributed = totalLabCostAll - attributedTotal;
    names.forEach(n=>{
      const d = perDoc[n];
      d.labCost = d.attributedLab + (totalCrownsGrossAll>0 ? (d.crownGross/totalCrownsGrossAll)*unattributed : 0);
      d.crownNet = d.crownGross - d.labCost;
      d.netRatio = d.crownGross>0 ? d.crownNet/d.crownGross : 0;
      d.docFromCheckup = d.checkupAmt * d.sp.checkup.doctor/100;
      d.docFromCrown = d.crownNet * d.sp.crown.doctor/100;
      d.adj = adjs.filter(a=>a.doctorName===n).reduce((s,a)=>s+a.amount,0);
    });
    const docSel = f.doctor ? names.filter(n=>n===f.doctor) : names;
    const docEntries = scoped.filter(e=>!f.doctor || e.doctor===f.doctor);

    // ---- التقرير المختصر (بدون فلتر نوع/تصنيف) ----
    const incomeClinic = docEntries.filter(e=>isClinicType(e.type)).reduce((s,e)=>s+e.paid,0);
    const incomeCrowns = docEntries.filter(e=>e.type==='تركيبات').reduce((s,e)=>s+e.paid,0);
    const labCost = f.doctor ? docSel.reduce((s,n)=>s+perDoc[n].labCost,0) : totalLabCostAll;
    const netCrowns = incomeCrowns - labCost;
    const sum = {
      incomeClinic, incomeCrowns, labCost, netCrowns,
      totalIncome: incomeClinic + incomeCrowns,
      netIncomeAfterLab: incomeClinic + netCrowns,
      docShareClinic: docSel.reduce((s,n)=>s+perDoc[n].docFromCheckup,0),
      docShareCrown: docSel.reduce((s,n)=>s+perDoc[n].docFromCrown,0),
      adjTotal: docSel.reduce((s,n)=>s+perDoc[n].adj,0),
      expensesTotal: f.doctor ? null : exps.reduce((s,x)=>s+x.amount,0),
      labPaid: f.doctor ? null : labPays.reduce((s,p)=>s+p.amount,0),
      receiptsCount: docEntries.length
    };
    sum.dues = sum.docShareClinic + sum.docShareCrown + sum.adjTotal;
    sum.netProfit = sum.totalIncome - sum.labCost - (sum.expensesTotal || 0) - sum.dues;

    // ---- التقرير المفصل (فلتر: طبيب، تاريخ، نوع، تصنيف) ----
    const catMap = {}; services.forEach(s=>{ if(s.category) catMap[normName(s.name)] = s.category; });
    const rowsMap = {};
    scoped.forEach(e=>{
      if(f.doctor && e.doctor!==f.doctor) return;
      if(f.type && e.type!==f.type) return;
      const cont = isContinuationEntry(e);
      const d = perDoc[e.doctor];
      const isCrown = e.type==='تركيبات';
      reportLinesFor(e).forEach(L=>{
        const category = L.category || catMap[normName(L.name)] || 'غير مصنّف';
        if(f.service && L.name!==f.service) return;
        const key = L.name + '|' + e.type;
        const r = rowsMap[key] || (rowsMap[key] = { name:L.name, type:e.type, category, count:0, revenue:0, share:0, pct:null });
        const alloc = e.paid * L.w;
        r.revenue += alloc;
        if(!cont) r.count += L.qty;
        if(d){
          r.share += isCrown ? alloc * d.netRatio * d.sp.crown.doctor/100 : alloc * d.sp.checkup.doctor/100;
          if(f.doctor) r.pct = isCrown ? d.sp.crown.doctor : d.sp.checkup.doctor;
        }
      });
    });
    const rows = Object.values(rowsMap).sort((a,b)=>b.revenue-a.revenue);
    const det = {
      count: rows.reduce((s,r)=>s+r.count,0),
      revenue: rows.reduce((s,r)=>s+r.revenue,0),
      share: rows.reduce((s,r)=>s+r.share,0)
    };
    const adjApplies = !f.type && !f.category;
    det.adj = adjApplies ? sum.adjTotal : 0;
    det.dues = det.share + det.adj;
    return { filters:f, sum, rows, det, perDoc };
  }

  // ----- واجهة التقارير -----
  let lastReport = null;
  const REP_TYPE_OPTS = '<option value="">كل الأنواع</option><option value="كشف">كشف</option><option value="اجراءات">اجراءات</option><option value="تركيبات">تركيبات</option>';
  function repFilters(){
    return {
      kind: document.getElementById('repKind').value,
      from: document.getElementById('repFrom').value || '',
      to: document.getElementById('repTo').value || '',
      doctor: document.getElementById('repDoctor').value || '',
      type: document.getElementById('repType').value || '',
      service: document.getElementById('repService').value || ''
    };
  }
  function populateReportFilters(){
    const dsel = document.getElementById('repDoctor'); const dprev = dsel.value;
    dsel.innerHTML = '<option value="">كل الأطباء</option>' + doctorNames().map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    dsel.value = doctorNames().includes(dprev) ? dprev : '';
    const ssel = document.getElementById('repService'); const sprev = ssel.value;
    const svcNames = Array.from(new Set([
      ...services.map(s=>s.name),
      ...entries.flatMap(e=>reportLinesFor(e).map(L=>L.name))
    ].filter(Boolean))).sort((a,b)=>a.localeCompare(b,'ar'));
    ssel.innerHTML = '<option value="">كل الخدمات</option>' + svcNames.map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    ssel.value = svcNames.includes(sprev) ? sprev : '';
    const psel = document.getElementById('repPeriod'); const pprev = psel.value;
    psel.innerHTML = '<option value="">فترة مخصصة</option>' + buildPeriodOptionsHtml();
    psel.value = pprev;
    document.getElementById('repType').innerHTML = REP_TYPE_OPTS;
    if(!document.getElementById('repFrom').value && !document.getElementById('repTo').value){
      const [a,b] = periodDateRange(currentPeriodKey());
      document.getElementById('repFrom').value = a||''; document.getElementById('repTo').value = b||'';
    }
  }
  function repPeriodLabel(f){ return (f.from||'—') + ' → ' + (f.to||'—'); }
  function repFilterText(f){
    const parts = [ 'الفترة: ' + repPeriodLabel(f), 'الطبيب: ' + (f.doctor || 'كل الأطباء') ];
    if(f.kind==='detailed'){ parts.push('النوع: ' + (f.type || 'الكل')); parts.push('الخدمة: ' + (f.service || 'الكل')); }
    return parts.join(' · ');
  }
  function renderReport(){
    const f = repFilters();
    const rep = computeFinancialReport(f);
    lastReport = rep;
    const out = document.getElementById('repOutput');
    ['repTypeWrap','repServiceWrap'].forEach(id=>{ document.getElementById(id).style.display = f.kind==='detailed' ? '' : 'none'; });
    const s = rep.sum;
    if(f.kind==='summary'){
      out.innerHTML = `
        <div class="stat-sub" style="margin:8px 0;">${escapeHtml(repFilterText(f))} · ${s.receiptsCount} إيصال</div>
        <h3 class="sub-title">الإيرادات</h3>
        <div class="fin-table">
          <div class="fin-row"><span>١) إجمالي دخل العيادات (الكشف والإجراءات)</span><b>${fmt(s.incomeClinic)}</b></div>
          <div class="fin-row"><span>٣) إجمالي دخل التركيبات (قبل المعمل)</span><b>${fmt(s.incomeCrowns)}</b></div>
          <div class="fin-row total"><span>٦) إجمالي الدخل المحصّل</span><b>${fmt(s.totalIncome)}</b></div>
        </div>
        <h3 class="sub-title">المصروفات</h3>
        <div class="fin-table">
          <div class="fin-row"><span>٤) تكلفة / مدفوعات المعمل</span><b class="neg">- ${fmt(s.labCost)}</b></div>
          ${s.expensesTotal===null ? '' : `<div class="fin-row"><span>المصروفات التشغيلية (من شاشة المصروفات)</span><b class="neg">- ${fmt(s.expensesTotal)}</b></div>`}
          ${(s.labPaid===null || !s.labPaid) ? '' : `<div class="fin-row"><span>المدفوع فعليًا للمعامل في الفترة (للعلم، التكلفة محسوبة بالأعمال)</span><b>${fmt(s.labPaid)}</b></div>`}
          <div class="fin-row total"><span>صافي الدخل بعد خصم المعمل</span><b>${fmt(s.netIncomeAfterLab)}</b></div>
        </div>
        <h3 class="sub-title">مستحقات الأطباء</h3>
        <div class="fin-table">
          <div class="fin-row"><span>٢) نسبة الطبيب من إجراءات العيادات</span><b>${fmt(s.docShareClinic)}</b></div>
          <div class="fin-row"><span>٥) نسبة الطبيب من التركيبات (بعد المعمل)</span><b>${fmt(s.docShareCrown)}</b></div>
          ${s.adjTotal ? `<div class="fin-row"><span>تسويات / سلف</span><b class="${s.adjTotal<0?'neg':''}">${s.adjTotal<0?'':'+'}${fmt(s.adjTotal)}</b></div>` : ''}
          <div class="fin-row total grand"><span>٧) إجمالي مستحقات الطبيب</span><b>${fmt(s.dues)}</b></div>
        </div>
        <h3 class="sub-title">صافي ربح العيادة</h3>
        <div class="fin-table">
          <div class="fin-row"><span>إجمالي الدخل المحصّل</span><b>${fmt(s.totalIncome)}</b></div>
          <div class="fin-row"><span>− تكلفة / مدفوعات المعمل</span><b class="neg">- ${fmt(s.labCost)}</b></div>
          ${s.expensesTotal===null ? '' : `<div class="fin-row"><span>− المصروفات التشغيلية</span><b class="neg">- ${fmt(s.expensesTotal)}</b></div>`}
          <div class="fin-row"><span>− مستحقات الأطباء</span><b class="neg">- ${fmt(s.dues)}</b></div>
          <div class="fin-row total grand"><span>صافي ربح العيادة</span><b class="${s.netProfit<0?'neg':''}">${fmt(s.netProfit)}</b></div>
        </div>
        <div class="stat-sub" style="margin-top:8px;">${s.expensesTotal===null ? 'فلتر الطبيب مفعّل: المصروفات التشغيلية مش محسوبة هنا، ومستحقات الأطباء للطبيب المختار بس.' : 'صافي الربح = الدخل المحصّل − المعمل − المصروفات التشغيلية − مستحقات الأطباء.'}</div>
        <div class="stat-sub" style="margin-top:8px;">الحساب على المدفوع الفعلي بتاريخ الإيصال، وبنفس منطق الرئيسية. المصروفات التشغيلية والتسويات منفصلة عن الإيرادات ومستحقات الأطباء.</div>`;
    } else {
      const d = rep.det;
      const head = ['الإجراء','النوع','التصنيف','العدد','الإيراد','نسبة الطبيب','مستحق الطبيب'];
      const body = rep.rows.map(r=>`<tr><td data-label="الإجراء">${escapeHtml(r.name)}</td><td data-label="النوع">${escapeHtml(r.type)}</td><td data-label="التصنيف">${escapeHtml(r.category)}</td><td data-label="العدد">${fmt(r.count)}</td><td data-label="الإيراد">${fmt(r.revenue)}</td><td data-label="نسبة الطبيب">${r.pct===null?'—':r.pct+'٪'}</td><td data-label="مستحق الطبيب">${fmt(r.share)}</td></tr>`).join('')
        || '<tr><td colspan="7" data-label="" style="text-align:center;color:var(--ink-soft);">لا توجد عمليات مطابقة</td></tr>';
      out.innerHTML = `
        <div class="stat-sub" style="margin:8px 0;">${escapeHtml(repFilterText(f))}</div>
        <table class="mini-table responsive">
          <thead><tr>${head.map(h=>`<th>${h}</th>`).join('')}</tr></thead>
          <tbody>${body}</tbody>
          <tfoot><tr><td colspan="4" class="sum-label" data-label="">الإجمالي (${fmt(d.count)} تنفيذ)</td><td class="sum-value" data-label="">${fmt(d.revenue)}</td><td class="sum-value" data-label=""></td><td class="sum-value" data-label="">${fmt(d.share)}</td></tr></tfoot>
        </table>
        <div class="fin-table" style="margin-top:10px;">
          <div class="fin-row"><span>إجمالي دخل العيادات (الفترة والفلاتر)</span><b>${fmt(d.revenue)}</b></div>
          <div class="fin-row"><span>مستحقات الطبيب من الإجراءات</span><b>${fmt(d.share)}</b></div>
          ${d.adj ? `<div class="fin-row"><span>تسويات / سلف</span><b class="${d.adj<0?'neg':''}">${d.adj<0?'':'+'}${fmt(d.adj)}</b></div>` : ''}
          <div class="fin-row total grand"><span>إجمالي مستحقات الطبيب</span><b>${fmt(d.dues)}</b></div>
        </div>
        <div class="stat-sub" style="margin-top:8px;">الإيراد = المدفوع الفعلي بتاريخ الإيصال، موزّع على بنود الإيصال. دفعات الاستكمال بتتحسب على إجراء الإيصال الأصلي ومش بتتعدّ تنفيذ جديد. الإيصالات القديمة اللي بنودها مجمّعة بتظهر كبند واحد.</div>`;
    }
  }
  function reportPrintHtml(rep){
    const f = rep.filters, s = rep.sum;
    const title = f.kind==='summary' ? 'التقرير المالي المختصر' : 'التقرير المالي المفصل';
    let body;
    if(f.kind==='summary'){
      const row = (a,b,cls)=>`<div class="receipt-row ${cls||''}"><span>${a}</span><b>${b}</b></div>`;
      body = `
        <div class="receipt-sub">الإيرادات</div>
        ${row('١) إجمالي دخل العيادات (الكشف والإجراءات)', fmt(s.incomeClinic))}
        ${row('٣) إجمالي دخل التركيبات (قبل المعمل)', fmt(s.incomeCrowns))}
        ${row('٦) إجمالي الدخل المحصّل', fmt(s.totalIncome), 'total')}
        <div class="receipt-sub" style="margin-top:14px;">المصروفات</div>
        ${row('٤) تكلفة / مدفوعات المعمل', '- '+fmt(s.labCost))}
        ${s.expensesTotal===null ? '' : row('المصروفات التشغيلية', '- '+fmt(s.expensesTotal))}
        ${row('صافي الدخل بعد خصم المعمل', fmt(s.netIncomeAfterLab), 'total')}
        <div class="receipt-sub" style="margin-top:14px;">مستحقات الأطباء</div>
        ${row('٢) نسبة الطبيب من إجراءات العيادات', fmt(s.docShareClinic))}
        ${row('٥) نسبة الطبيب من التركيبات (بعد المعمل)', fmt(s.docShareCrown))}
        ${s.adjTotal ? row('تسويات / سلف', (s.adjTotal<0?'':'+')+fmt(s.adjTotal)) : ''}
        ${row('٧) إجمالي مستحقات الطبيب', fmt(s.dues), 'total')}
        <div class="receipt-sub" style="margin-top:14px;">صافي ربح العيادة</div>
        ${row('إجمالي الدخل المحصّل', fmt(s.totalIncome))}
        ${row('− تكلفة / مدفوعات المعمل', '- '+fmt(s.labCost))}
        ${s.expensesTotal===null ? '' : row('− المصروفات التشغيلية', '- '+fmt(s.expensesTotal))}
        ${row('− مستحقات الأطباء', '- '+fmt(s.dues))}
        ${row('صافي ربح العيادة', fmt(s.netProfit), 'total')}`;
    } else {
      const d = rep.det;
      body = `
        <table class="print-table">
          <thead><tr><th>الإجراء</th><th>النوع</th><th>التصنيف</th><th>العدد</th><th>الإيراد</th><th>نسبة الطبيب</th><th>مستحق الطبيب</th></tr></thead>
          <tbody>${rep.rows.map(r=>`<tr><td>${escapeHtml(r.name)}</td><td>${escapeHtml(r.type)}</td><td>${escapeHtml(r.category)}</td><td>${fmt(r.count)}</td><td>${fmt(r.revenue)}</td><td>${r.pct===null?'—':r.pct+'٪'}</td><td>${fmt(r.share)}</td></tr>`).join('') || '<tr><td colspan="7">لا توجد عمليات</td></tr>'}</tbody>
          <tfoot><tr><th colspan="3">الإجمالي</th><th>${fmt(d.count)}</th><th>${fmt(d.revenue)}</th><th></th><th>${fmt(d.share)}</th></tr></tfoot>
        </table>
        <div class="receipt-row"><span>إجمالي دخل العيادات</span><b>${fmt(d.revenue)}</b></div>
        ${d.adj ? `<div class="receipt-row"><span>تسويات / سلف</span><b>${d.adj<0?'':'+'}${fmt(d.adj)}</b></div>` : ''}
        <div class="receipt-row total"><span>إجمالي مستحقات الطبيب</span><b>${fmt(d.dues)}</b></div>`;
    }
    return `${printHeaderHtml(title)}<div class="receipt-sub">${escapeHtml(repFilterText(f))}</div>${body}${printFooterHtml('تاريخ الطباعة: ' + govToday())}`;
  }
  function printHtmlDoc(html, landscape){
    const box = document.getElementById('printReceipt');
    document.getElementById('printReceiptContent').innerHTML = html;
    box.classList.toggle('landscape', !!landscape);
    window.addEventListener('afterprint', ()=>box.classList.remove('landscape'), { once:true });
    window.print();
  }
  async function exportReportExcel(rep){
    const f = rep.filters, s = rep.sum;
    try{
      const { ExcelJS, wb } = await xlNewWorkbook();
      const meta = { periodText: repFilterText(f) };
      let cols, rows, sheetName, accent;
      if(f.kind==='summary'){
        sheetName = 'التقرير المختصر'; accent = 'D4AF37';
        cols = [
          { key:'البند', header:'البند', width:52 },
          { key:'القيمة', header:'القيمة', width:18, numFmt:'#,##0.00' }
        ];
        rows = [
          { 'البند':'١) إجمالي دخل العيادات (الكشف والإجراءات)', 'القيمة': s.incomeClinic },
          { 'البند':'٢) نسبة الطبيب من إجراءات العيادات', 'القيمة': s.docShareClinic },
          { 'البند':'٣) إجمالي دخل التركيبات (قبل المعمل)', 'القيمة': s.incomeCrowns },
          { 'البند':'٤) تكلفة / مدفوعات المعمل', 'القيمة': s.labCost },
          { 'البند':'٥) نسبة الطبيب من التركيبات (بعد المعمل)', 'القيمة': s.docShareCrown },
          { '__total':true, 'البند':'٦) إجمالي الدخل المحصّل', 'القيمة': s.totalIncome },
          { 'البند':'صافي الدخل بعد خصم المعمل', 'القيمة': s.netIncomeAfterLab },
          { 'البند':'تسويات / سلف', 'القيمة': s.adjTotal },
          { '__total':true, 'البند':'٧) إجمالي مستحقات الطبيب', 'القيمة': s.dues },
          { '__total':true, 'البند':'صافي ربح العيادة (بعد المصروفات ومستحقات الأطباء)', 'القيمة': s.netProfit }
        ];
        if(s.expensesTotal!==null) rows.splice(5, 0, { 'البند':'المصروفات التشغيلية', 'القيمة': s.expensesTotal });
      } else {
        sheetName = 'التقرير المفصل'; accent = '2F6FB2';
        cols = [
          { key:'الإجراء', header:'الإجراء', width:30 }, { key:'النوع', header:'النوع', width:12 }, { key:'التصنيف', header:'التصنيف', width:16 },
          { key:'العدد', header:'العدد', width:10, numFmt:'#,##0.##' }, { key:'الإيراد', header:'الإيراد', numFmt:'#,##0.00' },
          { key:'نسبة الطبيب %', header:'نسبة الطبيب %', width:13, numFmt:'0.0"%"' }, { key:'مستحق الطبيب', header:'مستحق الطبيب', numFmt:'#,##0.00' }
        ];
        rows = rep.rows.map(r=>({ 'الإجراء':r.name, 'النوع':r.type, 'التصنيف':r.category, 'العدد':r.count, 'الإيراد':r.revenue, 'نسبة الطبيب %': r.pct===null?'':r.pct, 'مستحق الطبيب':r.share }));
        rows.push({ '__total':true, 'الإجراء':'الإجمالي', 'العدد':rep.det.count, 'الإيراد':rep.det.revenue, 'مستحق الطبيب':rep.det.share });
        if(rep.det.adj) rows.push({ 'الإجراء':'تسويات / سلف', 'مستحق الطبيب':rep.det.adj });
        rows.push({ '__total':true, 'الإجراء':'إجمالي مستحقات الطبيب', 'مستحق الطبيب':rep.det.dues });
      }
      xlAddSheet(ExcelJS, wb, sheetName, meta, cols, rows, accent);
      await xlWriteWorkbook(wb, `dental-${f.kind==='summary'?'summary':'detailed'}-${(f.from||'')}_${(f.to||'')}.xlsx`);
      logAction('تصدير ' + (f.kind==='summary'?'التقرير المالي المختصر':'التقرير المالي المفصل') + ' Excel');
      toast('تم تجهيز ملف Excel');
    }catch(err){ xlErrorMessage(err); }
  }
  ['repKind','repFrom','repTo','repDoctor','repType','repService'].forEach(id=>{
    document.getElementById(id).addEventListener('change', ()=>{ if(id==='repFrom'||id==='repTo') document.getElementById('repPeriod').value=''; renderReport(); });
  });
  document.getElementById('repPeriod').addEventListener('change', function(){
    if(!this.value) return;
    const [a,b] = periodDateRange(this.value);
    document.getElementById('repFrom').value = a||''; document.getElementById('repTo').value = b||'';
    renderReport();
  });
  document.getElementById('repPrintBtn').addEventListener('click', ()=>{
    renderReport(); if(!lastReport) return;
    printHtmlDoc(reportPrintHtml(lastReport), lastReport.filters.kind==='detailed');
  });
  document.getElementById('repExcelBtn').addEventListener('click', ()=>{ renderReport(); if(lastReport) exportReportExcel(lastReport); });
  function openReportsTab(){ populateReportFilters(); renderReport(); }
  // ---------- /Financial reports ----------

  // ---------- Patient profile (نافذة ملف المريض) ----------
  // بتجمع كل الموجود عن المريض في مكان واحد: بياناته، خطة العلاج، الجلسات، الماليات، المعمل، والسجل الزمني.
  let profilePid = null, profileTab = 'basic';
  const docLabel = n => { n = String(n||'').trim(); return /^د[\s.]/.test(n) ? n : ('د. ' + n); };
  const PROFILE_TABS = [['overview','نظرة عامة'],['diagnoses','التشخيصات'],['plan','الخطة العلاجية'],['payments','الوصولات'],['visits','الزيارات'],['lab','المعمل'],['timeline','السجل الزمني']];
  const PROC_STATUS_LABEL = { 'مخطط':'مخطط له', 'جارٍ':'جارٍ تنفيذه', 'تم':'مكتمل', 'مؤجل':'مؤجل', 'ملغي':'ملغي' };
  const TOOTH_STATUS_LABEL = { 'Pending':'مخطط له', 'In Progress':'جارٍ تنفيذه', 'Completed':'مكتمل' };
  // أرقام الأسنان بترقيم FDI: دائمة 11–18/21–28/31–38/41–48، ولبنية 51–55/61–65/71–75/81–85. بترجّع مصفوفة، أو null لو فيه رقم غلط.
  function parseTeethInput(s){
    const t = String(s||'').trim(); if(!t) return [];
    const valid = n => (n>=11&&n<=18)||(n>=21&&n<=28)||(n>=31&&n<=38)||(n>=41&&n<=48)||(n>=51&&n<=55)||(n>=61&&n<=65)||(n>=71&&n<=75)||(n>=81&&n<=85);
    const out = [];
    for(const tok of toEnDigits(t).split(/[\s,،;؛]+/).filter(Boolean)){
      if(!/^\d{2}$/.test(tok) || !valid(Number(tok))) return null;
      if(!out.includes(Number(tok))) out.push(Number(tok));
    }
    return out.sort((a,b)=>a-b);
  }
  function patientAge(p){
    if(p.birthDate){
      const b = new Date(p.birthDate);
      if(!isNaN(b)){
        const n = new Date(); let a = n.getFullYear()-b.getFullYear();
        const m = n.getMonth()-b.getMonth(); if(m<0 || (m===0 && n.getDate()<b.getDate())) a--;
        if(a>=0) return a;
      }
    }
    return p.age ? Number(p.age) : null;
  }

  // ---------- تشخيصات المريض (أكتر من تشخيص) ----------
  function patientDiagnoses(p){
    if(!Array.isArray(p.diagnoses)) p.diagnoses = [];
    return p.diagnoses.slice().sort((a,b)=> (b.date||'')>(a.date||'')?1:((b.date||'')<(a.date||'')?-1:0));
  }
  // ترحيل لمرة واحدة: تشخيص الخطة القديمة يتحول لتشخيص في الملف (من غير ما يتشال من الخطة)
  async function migrateLegacyDiagnoses(p){
    if(p.migratedDiagnoses) return false;
    if(Array.isArray(p.diagnoses) && p.diagnoses.length){ p.migratedDiagnoses = true; return false; }
    const legacy = treatmentPlans.filter(pl=>pl.patientId===p.id && (pl.diagnosis||'').trim());
    if(!legacy.length) return false;
    const now = new Date().toISOString();
    p.diagnoses = legacy.map(pl=>({
      id: genId(), date: pl.date||'', tooth:'', text: (pl.diagnosis||'').trim(),
      doctor: pl.doctor||'', status:'active', notes:'مرحّل من خطة علاج سابقة', createdAt: now
    }));
    p.migratedDiagnoses = true;
    await savePatients();
    return true;
  }

  function buildPatientProfile(p){
    const pEntries = entries.filter(e=>e.patientId===p.id).sort((a,b)=> a.date<b.date?1:(a.date>b.date?-1:0));
    const plans = treatmentPlans.filter(pl=>pl.patientId===p.id).sort((a,b)=> (b.date||'')>(a.date||'')?1:-1);
    const key = normName(p.name);
    const labWork = labsData.work.filter(w=>normName(w.patient)===key && w.approval!=='rejected').sort((a,b)=> a.date<b.date?1:-1);
    const value = pEntries.reduce((s,e)=>s+e.value,0), discount = pEntries.reduce((s,e)=>s+(e.discount||0),0), paid = pEntries.reduce((s,e)=>s+e.paid,0);
    const planTotals = plans.map(pl=>{
      const total = pl.procedures.filter(x=>x.status!=='ملغي').reduce((s,x)=>s+x.total,0);
      return { plan:pl, total, paid: pl.paid||0, remaining: total-(pl.paid||0),
               done: pl.procedures.filter(x=>x.status==='تم').length, open: pl.procedures.filter(x=>x.status!=='تم' && x.status!=='ملغي').length };
    });
    const today = govToday();
    const sessions = [];
    plans.forEach(pl=>(pl.sessions||[]).forEach(s=>sessions.push(Object.assign({ planDate: pl.date }, s))));
    sessions.sort((a,b)=> (a.date+(a.time||''))>(b.date+(b.time||''))?1:-1);
    const pVisits = visits.filter(v=>v.patientId===p.id).sort((a,b)=> (b.date+(b.time||''))>(a.date+(a.time||''))?1:-1);
    const visitsByDate = {};
    pEntries.filter(e=>!isContinuationEntry(e)).forEach(e=>{ (visitsByDate[e.date] = visitsByDate[e.date] || []).push(e); });
    const first = pEntries.length ? pEntries[pEntries.length-1].date : '';
    const registered = (p.createdAt || (p._c ? new Date(p._c).toISOString() : '') || first || '').slice(0,10);
    const ev = [];
    if(registered) ev.push({ at: registered+'T00:00', icon:'🆕', title:'تسجيل المريض', detail:'' });
    pEntries.forEach(e=>{
      const cont = isContinuationEntry(e);
      ev.push({ at: (e.createdAt || (e.date+'T12:00')), icon: cont?'💵':'🧾', title: (cont?'دفعة استكمال: ':'إيصال: ')+(e.proc||''), detail: `${e.receipt?('إيصال '+e.receipt+' · '):''}القيمة ${fmt(e.value)} · المدفوع ${fmt(e.paid)}${e.createdBy?(' · سجّله '+e.createdBy):''}` });
      (e.history||[]).forEach(h=>ev.push({ at:h.at, icon:'✏️', title:'تعديل إيصال: '+(e.proc||''), detail:`${h.by||''}: ${Object.keys(h.before||{}).map(k=>(ENTRY_FIELD_LABELS[k]||k)+' كان '+h.before[k]).join('، ')}` }));
    });
    plans.forEach(pl=>{
      ev.push({ at:(pl.createdAt||(pl.date+'T08:00')), icon:'📋', title:'خطة علاج'+(pl.diagnosis?(': '+pl.diagnosis):''), detail:`${(pl.procedures||[]).length} إجراء${pl.createdBy?(' · '+pl.createdBy):''}` });
    });
    sessions.forEach(s=>ev.push({ at: s.date+'T'+(s.time||'09:00'), icon:'📅', title:'جلسة: '+(s.proc||''), detail:`${s.doctor?(docLabel(s.doctor)+' · '):''}${s.status||''}` }));
    labWork.forEach(w=>{
      const lab = labsData.labs.find(l=>l.id===w.labId);
      ev.push({ at: w.date+'T10:00', icon:'🦷', title:'طلب معمل: '+(w.itemName||'')+' × '+w.qty, detail:`${lab?lab.name:''}${w.approval==='pending'?' · بانتظار الاعتماد':''}` });
      if(w.statusAt) ev.push({ at:w.statusAt, icon:'🔔', title:'حالة المعمل: '+(w.status||''), detail:`${w.itemName||''}${w.statusBy?(' · '+w.statusBy):''}` });
      const dl = labDeliveryInfo(w); if(dl.actual) ev.push({ at: dl.actual+'T16:00', icon:'📦', title:'تسليم من المعمل: '+(w.itemName||''), detail: lab?lab.name:'' });
    });
    ev.sort((a,b)=> (b.at||'')>(a.at||'')?1:((b.at||'')<(a.at||'')?-1:0));
    pVisits.forEach(v=>ev.push({ at: v.date+'T'+(v.time||'12:00'), icon:'🩺', title:'زيارة'+(v.procedures?(': '+v.procedures):''), detail: `${v.doctor?(docLabel(v.doctor)+' · '):''}${v.notes||''}` }));
    ev.sort((a,b)=> (b.at||'')>(a.at||'')?1:((b.at||'')<(a.at||'')?-1:0));
    return { p, pEntries, pVisits, plans, planTotals, sessions, today, visitsByDate, labWork, registered, ev,
             finance:{ value, discount, paid, remaining: value-discount-paid } };
  }

  function openPatientProfile(pid){
    if(!currentUser || !['manager','doctor','reception'].includes(currentUser.role)) return;
    const p = patients.find(x=>x.id===pid); if(!p) return;
    profilePid = pid; profileTab = 'overview';
    document.getElementById('profileModal').classList.add('open');
    renderProfile();
    migrateLegacyDiagnoses(p).then(changed=>{ if(changed && profilePid===pid && profileTab==='diagnoses') renderProfile(); });
  }
  function closeProfile(){ document.getElementById('profileModal').classList.remove('open'); profilePid = null; }
  document.getElementById('closeProfileBtn').addEventListener('click', closeProfile);
  // اسم المريض (في السجل وقائمة المرضى) بيفتح الملف
  document.addEventListener('click', ev=>{
    const a = ev.target.closest && ev.target.closest('.patient-link');
    if(!a || !a.dataset.pid) return;
    ev.stopPropagation(); ev.preventDefault();
    openPatientProfile(a.dataset.pid);
  }, true);

  function renderProfile(){
    const p = patients.find(x=>x.id===profilePid);
    if(!p){ closeProfile(); return; }
    const P = buildPatientProfile(p);
    document.getElementById('profileTitle').textContent = 'ملف المريض: ' + p.name;
    document.getElementById('profileTabs').innerHTML = PROFILE_TABS.map(([k,l])=>`<button type="button" class="profile-tab ${k===profileTab?'active':''}" data-tab="${k}">${l}</button>`).join('');
    document.querySelectorAll('#profileTabs .profile-tab').forEach(b=>b.addEventListener('click', ()=>{ profileTab = b.dataset.tab; renderProfile(); }));
    try{
      const __act = document.querySelector('#profileTabs .profile-tab.active');
      if(__act && __act.scrollIntoView) __act.scrollIntoView({ block:'nearest', inline:'center' });
    }catch(e){}
    const body = document.getElementById('profileBody');
    const sec = (t,h)=>`<h3 class="sub-title">${t}</h3>${h}`;
    const row = (a,b,cls)=>`<div class="fin-row ${cls||''}"><span>${a}</span><b>${b}</b></div>`;
    if(profileTab==='overview'){
      const age = patientAge(p);
      body.innerHTML = `
        ${(p.archived && currentUser && currentUser.role==='manager')?`<div class="stat-sub" style="margin-bottom:8px;color:var(--gold);">🗄 ملف مؤرشف${p.archiveReason?(' — '+escapeHtml(p.archiveReason)):''}${p.archivedBy?(' · '+escapeHtml(p.archivedBy)):''}</div>`:''}
        ${(currentUser && currentUser.role==='manager')?`<button class="btn-mini" id="govArchiveBtn" style="width:100%;margin-bottom:10px;">${p.archived?'↩ إرجاع للقائمة النشطة':'🗄 أرشفة الملف'}</button>`:''}
        <div class="fin-table" style="margin-bottom:12px;">
          ${row('الاسم', escapeHtml(p.name))}
          ${row('الرقم الطبي الموحد', escapeHtml(p.medNum||'—'))}
          ${row('تاريخ التسجيل', escapeHtml(P.registered||'—'))}
          ${row('عدد الإيصالات', P.pEntries.length)}
          ${row('عدد الزيارات (أيام فيها إيصالات)', Object.keys(P.visitsByDate).length)}
          ${row('الزيارات المسجلة بالتفصيل', P.pVisits.length)}
        </div>
        <div class="row2">
          <div class="field" style="margin-bottom:8px;"><label>رقم الهاتف</label><input type="tel" id="pfPhone" maxlength="20" value="${escapeHtml(p.phone||'')}" placeholder="01xxxxxxxxx"></div>
          <div class="field" style="margin-bottom:8px;"><label>تاريخ الميلاد</label><input type="date" id="pfBirth" value="${escapeHtml(p.birthDate||'')}"></div>
        </div>
        <div class="row2">
          <div class="field" style="margin-bottom:8px;"><label>العمر ${age!==null?('(الحالي: '+age+')'):''}</label><input type="number" min="0" max="120" id="pfAge" value="${p.birthDate?'':escapeHtml(p.age||'')}" placeholder="لو مفيش تاريخ ميلاد"></div>
          <div></div>
        </div>
        ${patientContactButtonsHtml(p)}
        <div class="field" style="margin-bottom:8px;"><label>التاريخ الطبي</label><textarea id="pfMedical" rows="3" maxlength="2000" style="width:100%;font-family:inherit;font-size:14px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink);">${escapeHtml(p.medicalHistory||'')}</textarea></div>
        <div class="field" style="margin-bottom:10px;"><label>ملاحظات</label><textarea id="pfNotes" rows="3" maxlength="2000" style="width:100%;font-family:inherit;font-size:14px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink);">${escapeHtml(p.notes||'')}</textarea></div>
        <button class="btn-primary" id="pfSaveBtn">حفظ بيانات المريض</button>
        ${p.profileUpdatedBy?`<div class="stat-sub" style="margin-top:6px;">آخر تعديل: ${escapeHtml(p.profileUpdatedBy)} ${escapeHtml((p.profileUpdatedAt||'').slice(0,10))}</div>`:''}`;
      document.getElementById('pfSaveBtn').addEventListener('click', saveProfileFields);
    const __archBtn = document.getElementById('govArchiveBtn');
    if(__archBtn) __archBtn.addEventListener('click', ()=> govArchivePatient(p.id));
    }

    else if(profileTab==='diagnoses'){
      const list = patientDiagnoses(p);
      const ST = { active:'نشط', resolved:'اتحل' };
      body.innerHTML = `
        <div class="approval-card">
          <div style="font-weight:900;margin-bottom:6px;" id="dgFormTitle">إضافة تشخيص</div>
          <div class="row2">
            <div class="field" style="margin-bottom:8px;"><label>التاريخ</label><input type="date" id="dgDate" value="${P.today}"></div>
            <div class="field" style="margin-bottom:8px;"><label>السن (اختياري)</label><input type="text" id="dgTooth" maxlength="40" placeholder="مثال: 16، 24"></div>
          </div>
          <div class="field" style="margin-bottom:8px;"><label>التشخيص</label><input type="text" id="dgText" maxlength="200" placeholder="مثال: تسوس عميق في الضرس 16"></div>
          <div class="row2">
            <div class="field" style="margin-bottom:8px;"><label>الطبيب</label><select id="dgDoctor"><option value="">—</option>${doctorNames().map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('')}</select></div>
            <div class="field" style="margin-bottom:8px;"><label>الحالة</label><select id="dgStatus"><option value="active">نشط</option><option value="resolved">اتحل</option></select></div>
          </div>
          <div class="field" style="margin-bottom:8px;"><label>ملاحظات</label><textarea id="dgNotes" rows="2" maxlength="1000" style="width:100%;font-family:inherit;font-size:14px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink);"></textarea></div>
          <button class="btn-mini gold" id="dgSaveBtn" style="width:100%;">💾 حفظ التشخيص</button>
          <button class="btn-mini" id="dgCancelBtn" style="width:100%;margin-top:6px;display:none;">إلغاء التعديل</button>
        </div>
        <h3 class="sub-title">التشخيصات المسجلة (${list.length})</h3>
        ${list.map(d=>`
          <div class="approval-card">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
              <div style="font-weight:900;">${escapeHtml(d.text||'')}</div>
              <span class="proc-status ${d.status==='resolved'?'st-تم':'st-جارٍ'}">${ST[d.status]||ST.active}</span>
            </div>
            <div class="stat-sub">${escapeHtml(d.date||'—')}${d.tooth?(' · سن '+escapeHtml(d.tooth)):''}${d.doctor?(' · '+escapeHtml(docLabel(d.doctor))):''}</div>
            ${d.notes?`<div class="stat-sub">${escapeHtml(d.notes)}</div>`:''}
            <div style="display:flex;gap:10px;margin-top:4px;">
              <button class="row-edit dg-edit" data-id="${d.id}">✎ تعديل</button>
              <button class="row-del dg-del" data-id="${d.id}">✕ حذف</button>
            </div>
          </div>`).join('') || '<div class="empty-note">مفيش تشخيصات مسجلة لسه</div>'}
      `;
      let editingDg = null;
      const resetDg = ()=>{ editingDg = null; document.getElementById('dgFormTitle').textContent='إضافة تشخيص';
        document.getElementById('dgText').value=''; document.getElementById('dgTooth').value='';
        document.getElementById('dgNotes').value=''; document.getElementById('dgDate').value=P.today;
        document.getElementById('dgStatus').value='active'; document.getElementById('dgDoctor').value='';
        document.getElementById('dgCancelBtn').style.display='none'; };
      document.getElementById('dgCancelBtn').addEventListener('click', resetDg);
      document.getElementById('dgSaveBtn').addEventListener('click', async ()=>{
        const text = document.getElementById('dgText').value.trim();
        if(!text){ toast('اكتب التشخيص'); return; }
        if(!Array.isArray(p.diagnoses)) p.diagnoses = [];
        const snap = JSON.stringify(patients);
        const who = actorInfo();
        const fields = { date: document.getElementById('dgDate').value||'', tooth: document.getElementById('dgTooth').value.trim(),
          text, doctor: document.getElementById('dgDoctor').value||'', status: document.getElementById('dgStatus').value||'active',
          notes: document.getElementById('dgNotes').value.trim() };
        if(editingDg){
          const d = p.diagnoses.find(x=>x.id===editingDg); if(!d) return;
          Object.assign(d, fields, { updatedBy: who.name, updatedAt: new Date().toISOString() });
        } else {
          p.diagnoses.unshift(Object.assign({ id: genId() }, fields, { createdBy: who.name, createdAt: new Date().toISOString() }));
        }
        if(!(await savePatients())){ patients = JSON.parse(snap); toast('التشخيص ما اتحفظش — تعذر الحفظ'); renderProfile(); return; }
        logAction(`${editingDg?'تعديل':'إضافة'} تشخيص للمريض ${p.name}`);
        toast('تم حفظ التشخيص');
        renderProfile();
      });
      body.querySelectorAll('.dg-edit').forEach(b=>b.addEventListener('click', ()=>{
        const d = (p.diagnoses||[]).find(x=>x.id===b.dataset.id); if(!d) return;
        editingDg = d.id;
        document.getElementById('dgFormTitle').textContent='تعديل تشخيص';
        document.getElementById('dgDate').value = d.date||''; document.getElementById('dgTooth').value = d.tooth||'';
        document.getElementById('dgText').value = d.text||''; document.getElementById('dgDoctor').value = d.doctor||'';
        document.getElementById('dgStatus').value = d.status||'active'; document.getElementById('dgNotes').value = d.notes||'';
        document.getElementById('dgCancelBtn').style.display='block';
      }));
      body.querySelectorAll('.dg-del').forEach(b=>b.addEventListener('click', async ()=>{
        if(!confirm('تأكيد حذف التشخيص؟')) return;
        const snap = JSON.stringify(patients);
        p.diagnoses = (p.diagnoses||[]).filter(x=>x.id!==b.dataset.id);
        if(!(await savePatients())){ patients = JSON.parse(snap); toast('ماحصلش حذف — تعذر الحفظ'); }
        else { logAction(`حذف تشخيص للمريض ${p.name}`); toast('تم حذف التشخيص'); }
        renderProfile();
      }));
    }
    else if(profileTab==='plan'){
      const parts = P.planTotals.map(({plan:pl,total,paid,remaining,done,open})=>`
        <div class="approval-card">
          <div style="font-weight:900;">${escapeHtml(pl.date||'')} ${pl.doctor?('· '+escapeHtml(docLabel(pl.doctor))):''}</div>
          ${pl.diagnosis?`<div class="stat-sub">التشخيص: ${escapeHtml(pl.diagnosis)}</div>`:''}
          ${pl.notes?`<div class="stat-sub">${escapeHtml(pl.notes)}</div>`:''}
          <div style="margin-top:6px;">
            ${(pl.procedures||[]).map(x=>`<div class="proc-line"><div><b>${escapeHtml(x.name)}</b><div class="stat-sub">${x.qty} × ${fmt(x.price)} = ${fmt(x.total)}${(x.teethNums&&x.teethNums.length)?(' · سن '+x.teethNums.join('، ')):''}</div></div><span class="proc-status st-${escapeHtml(x.status||'')}">${escapeHtml(PROC_STATUS_LABEL[x.status]||x.status||'')}</span></div>`).join('') || '<div class="empty-note">لا توجد إجراءات</div>'}
          </div>
          ${(pl.teeth&&pl.teeth.length)?`<div class="stat-sub" style="margin-top:8px;"><b>الأسنان:</b></div>${pl.teeth.slice().sort((a,b)=>a.tooth-b.tooth).map(t=>`<div class="stat-sub">سن ${t.tooth} — ${escapeHtml(t.procedure)} — ${escapeHtml(TOOTH_STATUS_LABEL[t.status]||t.status)}</div>`).join('')}`:''}
          <div class="fin-table" style="margin-top:8px;">
            ${row('إجمالي تكلفة الخطة (بدون الملغي)', fmt(total))}
            ${row('المدفوع (المسجّل في الخطة)', fmt(paid))}
            ${row('المتبقي من الخطة', fmt(remaining), 'total')}
            ${row('منفّذة / متبقية', done+' / '+open)}
          </div>
        </div>`).join('');
      body.innerHTML = (parts || '<div class="empty-note">لا توجد خطة علاج لهذا المريض</div>') +
        `<button class="btn-mini gold" id="pfOpenPlanBtn" style="width:100%;margin-top:8px;">📋 فتح / تعديل خطط العلاج</button>`;
      document.getElementById('pfOpenPlanBtn').addEventListener('click', ()=>{ const nm = p.name, id = p.id; closeProfile(); openPatientPlansModal(id, nm); });
    }
    else if(profileTab==='visits'){
      const up = P.sessions.filter(s=>s.date>=P.today), past = P.sessions.filter(s=>s.date<P.today).reverse();
      const sLine = s=>`<div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(s.date)} ${escapeHtml(s.time||'')}</span><span>${escapeHtml(s.status||'')}</span></div>${escapeHtml(s.proc||'')}${s.doctor?(' · '+escapeHtml(docLabel(s.doctor))):''}</div>`;
      const visitDates = Object.keys(P.visitsByDate).sort().reverse();
      const canEditVisit = v => currentUser && (currentUser.role==='manager' || (v.createdByUid && v.createdByUid===(currentUser.uid||currentUser.id)));
      const isDoc = currentUser && currentUser.role==='doctor';
      const defDoc = isDoc ? (currentUser.linkedDoctor||'') : '';
      const visitsHtml = `
        <div class="approval-card">
          <div style="font-weight:900;margin-bottom:6px;" id="pvFormTitle">تسجيل زيارة</div>
          <div class="row2">
            <div class="field" style="margin-bottom:8px;"><label>التاريخ</label><input type="date" id="pvDate" value="${P.today}"></div>
            <div class="field" style="margin-bottom:8px;"><label>الوقت (اختياري)</label><input type="time" id="pvTime"></div>
          </div>
          <div class="field" style="margin-bottom:8px;"><label>الطبيب</label><select id="pvDoctor" ${isDoc&&defDoc?'disabled':''}><option value="">—</option>${doctorNames().map(n=>`<option value="${escapeHtml(n)}" ${n===defDoc?'selected':''}>${escapeHtml(n)}</option>`).join('')}</select></div>
          <div class="field" style="margin-bottom:8px;"><label>الإجراءات اللي اتعملت</label><input type="text" id="pvProcs" maxlength="300" placeholder="مثال: حشو سن 16 + تنظيف"></div>
          <div class="field" style="margin-bottom:8px;"><label>ملاحظات الجلسة</label><textarea id="pvNotes" rows="3" maxlength="2000" style="width:100%;font-family:inherit;font-size:14px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink);"></textarea></div>
          <button class="btn-mini gold" id="pvSaveBtn" style="width:100%;">💾 حفظ الزيارة</button>
          <button class="btn-mini" id="pvCancelBtn" style="width:100%;margin-top:6px;display:none;">إلغاء التعديل</button>
        </div>
        ${P.pVisits.map(v=>`<div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(v.date)} ${escapeHtml(v.time||'')}</span><span>${v.doctor?escapeHtml(docLabel(v.doctor)):''}</span></div>${escapeHtml(v.procedures||'')}${v.notes?`<div class="stat-sub">${escapeHtml(v.notes)}</div>`:''}<div class="stat-sub">سجّلها ${escapeHtml(v.createdBy||'')}${v.updatedBy?(' · عدّلها '+escapeHtml(v.updatedBy)):''}</div>${canEditVisit(v)?`<div style="display:flex;gap:10px;"><button class="row-edit pv-edit" data-id="${v.id}">✎ تعديل</button><button class="row-del pv-del" data-id="${v.id}">✕ حذف</button></div>`:''}</div>`).join('') || '<div class="empty-note">لا توجد زيارات مسجلة بالتفصيل</div>'}`;
      body.innerHTML =
        sec('سجل الزيارات (بملاحظات كل جلسة)', visitsHtml) +
        sec('المواعيد القادمة', up.map(sLine).join('') || '<div class="empty-note">لا توجد مواعيد قادمة</div>') +
        sec('الجلسات السابقة (من الخطط)', past.map(sLine).join('') || '<div class="empty-note">لا توجد جلسات سابقة مسجلة</div>') +
        sec('الزيارات (من الإيصالات)', visitDates.map(d=>`<div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(d)}</span><span>${P.visitsByDate[d].length} إيصال</span></div>${P.visitsByDate[d].map(e=>escapeHtml(e.proc||'')+(e.doctor?(' ('+escapeHtml(e.doctor)+')'):'')).join(' · ')}</div>`).join('') || '<div class="empty-note">لا توجد زيارات</div>') +
        `<div class="stat-sub">"الزيارات (من الإيصالات)" مشتقة تلقائيًا من الإيصالات. سجل الزيارات اللي فوق للتفاصيل والملاحظات.</div>`;
      let editingVisit = null;
      const resetVisitForm = ()=>{ editingVisit = null; document.getElementById('pvFormTitle').textContent = 'تسجيل زيارة'; document.getElementById('pvProcs').value=''; document.getElementById('pvNotes').value=''; document.getElementById('pvTime').value=''; document.getElementById('pvDate').value = P.today; document.getElementById('pvCancelBtn').style.display='none'; };
      document.getElementById('pvCancelBtn').addEventListener('click', resetVisitForm);
      document.getElementById('pvSaveBtn').addEventListener('click', async ()=>{
        const date = document.getElementById('pvDate').value;
        const procs = document.getElementById('pvProcs').value.trim(), notes = document.getElementById('pvNotes').value.trim();
        if(!date){ toast('اختار التاريخ'); return; }
        if(!procs && !notes){ toast('اكتب الإجراءات أو الملاحظات'); return; }
        const snap = JSON.stringify(visits);
        const who = actorInfo(); const now = new Date().toISOString();
        const fields = { date, time: document.getElementById('pvTime').value||'', doctor: document.getElementById('pvDoctor').value||defDoc, procedures: procs, notes };
        if(editingVisit){
          const v = visits.find(x=>x.id===editingVisit); if(!v) return;
          Object.assign(v, fields, { updatedBy: who.name, updatedByUid: who.uid, updatedAt: now });
        } else {
          visits.unshift(Object.assign({ id: genId(), patientId: p.id }, fields, { createdBy: who.name, createdByUid: who.uid, createdAt: now }));
        }
        if(!(await saveVisits())){ visits = JSON.parse(snap); toast('الزيارة ما اتحفظتش — تعذر الحفظ'); renderProfile(); return; }
        logAction(`${editingVisit?'تعديل':'تسجيل'} زيارة للمريض ${p.name}`);
        toast('تم حفظ الزيارة');
        renderProfile();
      });
      body.querySelectorAll('.pv-edit').forEach(b=>b.addEventListener('click', ()=>{
        const v = visits.find(x=>x.id===b.dataset.id); if(!v) return;
        editingVisit = v.id; document.getElementById('pvFormTitle').textContent = 'تعديل زيارة';
        document.getElementById('pvDate').value = v.date; document.getElementById('pvTime').value = v.time||''; document.getElementById('pvDoctor').value = v.doctor||'';
        document.getElementById('pvProcs').value = v.procedures||''; document.getElementById('pvNotes').value = v.notes||'';
        document.getElementById('pvCancelBtn').style.display = 'block'; document.getElementById('pvDate').scrollIntoView({ behavior:'smooth', block:'center' });
      }));
      body.querySelectorAll('.pv-del').forEach(b=>b.addEventListener('click', async ()=>{
        const v = visits.find(x=>x.id===b.dataset.id); if(!v || !confirm('حذف الزيارة دي؟')) return;
        const snap = JSON.stringify(visits); visits = visits.filter(x=>x.id!==v.id);
        if(!(await saveVisits())){ visits = JSON.parse(snap); toast('تعذر الحذف'); return; }
        logAction(`حذف زيارة للمريض ${p.name}`); renderProfile();
      }));
    }
    else if(profileTab==='payments'){
      const receipts = P.pEntries.slice().sort((a,b)=> (b.date||'')>(a.date||'')?1:-1);
      const receiptsHtml = `
        <h3 class="sub-title">الوصولات المدفوعة (${receipts.length})</h3>
        ${receipts.map(e=>`
          <div class="record">
            <div class="record-top">
              <div>
                <div class="record-name">إيصال ${escapeHtml(e.receipt||'—')}</div>
                <div class="record-date">${escapeHtml(e.date||'')}${e.doctor?(' · '+escapeHtml(docLabel(e.doctor))):''}</div>
              </div>
              <span class="record-badge badge-${escapeHtml(e.type||'كشف')}">${escapeHtml(e.type||'')}</span>
            </div>
            <div class="record-proc">${escapeHtml(e.proc||'')}</div>
            <div class="record-nums">
              <span>القيمة <b>${fmt(e.value)}</b></span>
              <span>المدفوع <b>${fmt(e.paid)}</b></span>
              <span>المتبقي <b>${fmt(Math.max(0,(e.value||0)-(e.discount||0)-(e.paid||0)))}</b></span>
            </div>
          </div>`).join('') || '<div class="empty-note">مفيش وصولات مسجلة للمريض</div>'}`;

      const F = P.finance;
      const payments = P.pEntries.filter(e=>e.paid>0).map(e=>({ d:e.date, amt:e.paid, r:e.receipt, proc:e.proc }));
      body.innerHTML =
        sec('ملخص الإيصالات', `<div class="fin-table">${row('إجمالي قيمة الإيصالات', fmt(F.value))}${row('الخصومات', '- '+fmt(F.discount))}${row('إجمالي المدفوع', fmt(F.paid))}${row('إجمالي المتبقي', fmt(F.remaining), 'total grand')}</div>`) +
        (P.planTotals.length ? sec('الخطط العلاجية', `<div class="fin-table">${row('إجمالي تكلفة الخطط', fmt(P.planTotals.reduce((s,x)=>s+x.total,0)))}${row('المدفوع المسجّل في الخطط', fmt(P.planTotals.reduce((s,x)=>s+x.paid,0)))}${row('المتبقي من الخطط', fmt(P.planTotals.reduce((s,x)=>s+x.remaining,0)), 'total')}</div><div class="stat-sub">مدفوع الخطة بيتسجّل يدويًا داخل الخطة، ومش بيتحسب تلقائيًا من الإيصالات.</div>`) : '') +
        sec('الإيصالات', P.pEntries.map(e=>`<div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(e.date)}${e.receipt?(' · ايصال '+escapeHtml(e.receipt)):''}</span><span>${isContinuationEntry(e)?'دفعة استكمال':escapeHtml(e.type||'')}</span></div>${escapeHtml(e.proc||'')}<div class="stat-sub">القيمة ${fmt(e.value)} · الخصم ${fmt(e.discount||0)} · المدفوع ${fmt(e.paid)}</div></div>`).join('') || '<div class="empty-note">لا توجد إيصالات</div>') +
        sec('سجل المدفوعات', payments.length ? `<div class="fin-table">${payments.map(x=>`<div class="fin-row"><span>${escapeHtml(x.d)} — ${escapeHtml(x.proc||'')}${x.r?(' (ايصال '+escapeHtml(x.r)+')'):''}</span><b>${fmt(x.amt)}</b></div>`).join('')}</div>` : '<div class="empty-note">لا توجد مدفوعات</div>');
    }
    else if(profileTab==='lab'){
      const total = P.labWork.filter(isCountedWork).reduce((s,w)=>s+w.total,0);
      body.innerHTML = (P.labWork.map(w=>{
        const lab = labsData.labs.find(l=>l.id===w.labId);
        return `<div class="audit-item"><div class="a-top"><span class="a-user">${escapeHtml(lab?lab.name:'معمل')}</span><span>${escapeHtml(w.date||'')}</span></div>${escapeHtml(w.itemName||'')} × ${w.qty}${w.doctor?(' · '+escapeHtml(docLabel(w.doctor))):''}<div class="stat-sub">${w.approval==='pending'?'⏳ بانتظار الاعتماد':('التكلفة '+fmt(w.total)+' ج.م · مدفوع للمعمل '+fmt(labCasePaid(w.id))+' · متبقي '+fmt(w.total-labCasePaid(w.id)))} · حالة التنفيذ: ${escapeHtml(w.status||'—')}</div>${(w.expectedDelivery||w.deliveredAt||w.status==='تم التسليم')?`<div class="stat-sub">التسليم: ${labDeliveryHtml(w).replace(/<br>/g,' · ')}</div>`:''}</div>`;
      }).join('') || '<div class="empty-note">لا توجد حالات معمل مرتبطة بالمريض</div>') +
        (P.labWork.length ? `<div class="fin-table" style="margin-top:8px;">${row('إجمالي تكلفة المعمل لهذا المريض', fmt(total), 'total')}</div>` : '') +
        `<div class="stat-sub" style="margin-top:8px;">الربط بين المريض والمعمل بالاسم. تواريخ التسليم المتوقع والفعلي هتتسجّل في مرحلة لاحقة.</div>`;
    }
    else {
      body.innerHTML = P.ev.map(x=>`<div class="audit-item"><div class="a-top"><span class="a-user">${x.icon} ${escapeHtml(x.title)}</span><span>${escapeHtml((x.at||'').slice(0,16).replace('T',' '))}</span></div>${escapeHtml(x.detail||'')}</div>`).join('') || '<div class="empty-note">لا توجد أحداث</div>';
    }
  }

  async function saveProfileFields(){
    const p = patients.find(x=>x.id===profilePid); if(!p) return;
    const phone = document.getElementById('pfPhone').value.trim();
    const birth = document.getElementById('pfBirth').value;
    const ageRaw = document.getElementById('pfAge').value.trim();
    if(phone && !/^[0-9+\-\s()]{5,20}$/.test(phone)){ toast('رقم الهاتف غير صحيح'); return; }
    if(birth && birth > govToday()){ toast('تاريخ الميلاد في المستقبل'); return; }
    if(ageRaw && (!/^\d{1,3}$/.test(ageRaw) || Number(ageRaw)>120)){ toast('العمر غير صحيح'); return; }
    const snap = JSON.stringify(patients);
    p.phone = phone; p.birthDate = birth; p.age = birth ? '' : ageRaw;
    p.medicalHistory = document.getElementById('pfMedical').value.trim();
    p.notes = document.getElementById('pfNotes').value.trim();
    p.profileUpdatedBy = currentUser ? currentUser.name : '—'; p.profileUpdatedAt = new Date().toISOString();
    if(!(await savePatients())){ patients = JSON.parse(snap); toast('بيانات المريض ما اتحفظتش — تعذر الحفظ'); renderProfile(); return; }
    logAction(`تعديل بيانات المريض: ${p.name}`);
    toast('تم حفظ بيانات المريض');
    renderProfile();
  }
  // ---------- /Patient profile ----------

  // ---------- Treatment plans ----------
  let currentPlanPatientId = null;
  let currentPlanDraft = null;

  function closePlanModal(){ document.getElementById('planModal').classList.remove('open'); currentPlanDraft = null; }
  document.getElementById('closePlanModalBtn').addEventListener('click', closePlanModal);

  function openPatientPlansModal(patientId, patientName){
    currentPlanPatientId = patientId;
    document.getElementById('planModalTitle').textContent = 'خطط علاج: ' + patientName;
    const plans = treatmentPlans.filter(pl=>pl.patientId===patientId).sort((a,b)=>b.date<a.date?-1:1);
    const body = document.getElementById('planModalBody');
    body.innerHTML = `
      <button class="btn-mini" id="newPlanBtn" style="width:100%;margin-bottom:12px;">➕ إنشاء خطة علاج جديدة</button>
      <div id="plansListArea"></div>
    `;
    const listArea = document.getElementById('plansListArea');
    if(!plans.length){ listArea.innerHTML = '<div class="empty-note">لا توجد خطط علاج مسجلة لهذا المريض</div>'; }
    else{
      plans.forEach(pl=>{
        const total = pl.procedures.reduce((s,x)=>s+x.total,0);
        const done = pl.procedures.filter(x=>x.status==='تم').length;
        const card = document.createElement('div');
        card.className = 'plan-card';
        card.innerHTML = `
          <div class="p-date">${escapeHtml(pl.date)} · د. ${escapeHtml(pl.doctor||'—')}</div>
          <div class="p-diag">${escapeHtml(pl.diagnosis||'بدون تشخيص مسجل')}</div>
          <div class="p-sum">الإجمالي ${fmt(total)} ج.م · المنفذ ${done}/${pl.procedures.length} إجراء${(pl.teeth&&pl.teeth.length)?(' · أسنان '+pl.teeth.filter(x=>x.status==='Completed').length+'/'+pl.teeth.length):''}</div>
        `;
        card.addEventListener('click', ()=> openPlanEditor(pl));
        listArea.appendChild(card);
      });
    }
    document.getElementById('newPlanBtn').addEventListener('click', ()=>{
      const patient = patients.find(p=>p.id===patientId);
      openPlanEditor({
        id: null, patientId, patientName: patient?patient.name:patientName,
        date: govToday(), doctor:'', diagnosis:'', notes:'',
        procedures: [], medications: [], sessions: [], paid: 0
      });
    });
    document.getElementById('planModal').classList.add('open');
  }

  function planServiceOptionsHtml(){
    return '<option value="">اختر من قائمة الأسعار</option>' + services.map(s=>`<option value="${s.id}">${escapeHtml(s.name)} (${fmt(s.price)})</option>`).join('');
  }
  function planDoctorOptionsHtml(selected){
    return doctorNames().map(n=>`<option value="${escapeHtml(n)}" ${n===selected?'selected':''}>${escapeHtml(n)}</option>`).join('');
  }

  function openPlanEditor(plan){
    currentPlanDraft = JSON.parse(JSON.stringify(plan)); // نسخة مستقلة للتعديل
    renderPlanEditor();
  }

  function renderPlanEditor(){
    const d = currentPlanDraft;
    const totalPlan = d.procedures.reduce((s,x)=>s+x.total,0);
    const remaining = totalPlan - (d.paid||0);
    const doneCount = d.procedures.filter(x=>x.status==='تم').length;
    const remainCount = d.procedures.filter(x=>x.status!=='تم' && x.status!=='ملغي').length;

    document.getElementById('planModalTitle').textContent = 'خطة علاج: ' + d.patientName;
    const body = document.getElementById('planModalBody');
    body.innerHTML = `
      <button class="btn-mini" id="backToPlansListBtn" style="margin-bottom:12px;">◀ رجوع للقائمة</button>
      ${govPlanVersionsHtml(d)}
      <div class="row2">
        <div class="field" style="margin-bottom:8px;"><input type="date" id="planDate" value="${d.date}"></div>
        <div class="field" style="margin-bottom:8px;"><select id="planDoctor"><option value="">اختر الطبيب</option>${planDoctorOptionsHtml(d.doctor)}</select></div>
      </div>
      <div class="field" style="margin-bottom:8px;"><input type="text" id="planDiagnosis" placeholder="التشخيص" value="${escapeHtml(d.diagnosis||'')}"></div>
      <div class="field" style="margin-bottom:8px;"><input type="text" id="planNotes" placeholder="ملاحظات الطبيب" value="${escapeHtml(d.notes||'')}"></div>

      <h3 class="sub-title">مخطط الأسنان</h3>
      <div id="toothChartArea"></div>

      <h3 class="sub-title">الإجراءات العلاجية</h3>
      <div class="row3">
        <div class="field" style="margin-bottom:8px;"><select id="planProcSelect">${planServiceOptionsHtml()}</select></div>
        <div class="field" style="margin-bottom:8px;"><input type="number" min="1" id="planProcQty" placeholder="العدد" value="1"></div>
        <button class="btn-mini" id="addPlanProcBtn">إضافة</button>
      </div>
      <div class="field" style="margin-bottom:8px;"><input type="text" id="planProcTeeth" placeholder="أرقام الأسنان للإجراء (اختياري) مثال: 16، 26 — أو حدّدهم من المخطط فوق"></div>
      <div class="plan-sub-list" id="planProcList"></div>

      <h3 class="sub-title">العلاج الدوائي</h3>
      <div class="row2">
        <div class="field" style="margin-bottom:8px;"><input type="text" id="planMedName" placeholder="اسم الدواء"></div>
        <div class="field" style="margin-bottom:8px;"><input type="text" id="planMedDosage" placeholder="الجرعة"></div>
      </div>
      <div class="row3">
        <div class="field" style="margin-bottom:8px;"><input type="text" id="planMedFreq" placeholder="عدد المرات"></div>
        <div class="field" style="margin-bottom:8px;"><input type="text" id="planMedDuration" placeholder="المدة"></div>
        <button class="btn-mini" id="addPlanMedBtn">إضافة</button>
      </div>
      <div class="plan-sub-list" id="planMedList"></div>

      <h3 class="sub-title">حجز الجلسات</h3>
      <div class="row2">
        <div class="field" style="margin-bottom:8px;"><input type="date" id="planSessDate"></div>
        <div class="field" style="margin-bottom:8px;"><input type="time" id="planSessTime"></div>
      </div>
      <div class="row2">
        <div class="field" style="margin-bottom:8px;"><input type="text" id="planSessProc" placeholder="الإجراء المخطط للجلسة"></div>
        <div class="field" style="margin-bottom:8px;"><select id="planSessDoctor"><option value="">الطبيب</option>${planDoctorOptionsHtml('')}</select></div>
      </div>
      <button class="btn-mini" id="addPlanSessBtn" style="width:100%;margin-bottom:8px;">إضافة جلسة</button>
      <div class="plan-sub-list" id="planSessList"></div>

      <h3 class="sub-title">ملخص الخطة</h3>
      <div class="fin-table" id="planSummary" style="margin-bottom:14px;"></div>
      <div class="field" style="margin-bottom:10px;"><label>المدفوع من قيمة الخطة</label><input type="number" min="0" step="0.01" id="planPaid" value="${d.paid||0}"></div>
      <button class="btn-primary" id="savePlanBtn">حفظ الخطة</button>
      ${d.id ? '<button class="btn-mini" id="deletePlanBtn" style="width:100%;margin-top:8px;color:var(--rose);border-color:var(--rose);">حذف الخطة</button>' : ''}
    `;

    function refreshSubLists(){
      document.getElementById('planProcList').innerHTML = currentPlanDraft.procedures.map((p,i)=>`
        <div class="plan-sub-item">
          <span class="psi-main">${escapeHtml(p.name)}${(p.teethNums&&p.teethNums.length)?(' (سن '+p.teethNums.join('، ')+')'):''} — ${p.qty} × ${fmt(p.price)} = <b>${fmt(p.total)}</b></span>
          <select class="status-select" data-i="${i}">
            ${['مخطط','جارٍ','تم','مؤجل','ملغي'].map(s=>`<option ${p.status===s?'selected':''}>${s}</option>`).join('')}
          </select>
          <button class="psi-del" data-kind="proc" data-i="${i}">✕</button>
        </div>
      `).join('') || '<div class="empty-note">لا توجد إجراءات مضافة</div>';
      document.getElementById('planMedList').innerHTML = currentPlanDraft.medications.map((m,i)=>`
        <div class="plan-sub-item"><span class="psi-main">${escapeHtml(m.name)} — ${escapeHtml(m.dosage)} — ${escapeHtml(m.frequency)} لمدة ${escapeHtml(m.duration)}</span><button class="psi-del" data-kind="med" data-i="${i}">✕</button></div>
      `).join('') || '<div class="empty-note">لا توجد أدوية مضافة</div>';
      document.getElementById('planSessList').innerHTML = currentPlanDraft.sessions.map((s,i)=>`
        <div class="plan-sub-item"><span class="psi-main">${escapeHtml(s.date)} ${escapeHtml(s.time||'')} — ${escapeHtml(s.proc)} — د.${escapeHtml(s.doctor||'')}</span><button class="psi-del" data-kind="sess" data-i="${i}">✕</button></div>
      `).join('') || '<div class="empty-note">لا توجد جلسات محجوزة</div>';

      body.querySelectorAll('.status-select').forEach(sel=>{
        sel.addEventListener('change', ()=>{ currentPlanDraft.procedures[Number(sel.dataset.i)].status = sel.value; refreshSummary(); });
      });
      body.querySelectorAll('.psi-del').forEach(btn=>{
        btn.addEventListener('click', ()=>{
          const i = Number(btn.dataset.i);
          if(btn.dataset.kind==='proc') currentPlanDraft.procedures.splice(i,1);
          if(btn.dataset.kind==='med') currentPlanDraft.medications.splice(i,1);
          if(btn.dataset.kind==='sess') currentPlanDraft.sessions.splice(i,1);
          refreshSubLists(); refreshSummary();
        });
      });
    }
    function refreshSummary(){
      const total = currentPlanDraft.procedures.reduce((s,x)=>s+x.total,0);
      const paid = parseFloat(document.getElementById('planPaid').value)||0;
      const done = currentPlanDraft.procedures.filter(x=>x.status==='تم').length;
      const remain = currentPlanDraft.procedures.filter(x=>x.status!=='تم' && x.status!=='ملغي').length;
      document.getElementById('planSummary').innerHTML = `
        <div class="fin-row"><span>إجمالي الخطة</span><b>${fmt(total)} ج.م</b></div>
        <div class="fin-row"><span>المدفوع</span><b>${fmt(paid)} ج.م</b></div>
        <div class="fin-row total grand"><span>المتبقي</span><b>${fmt(total-paid)} ج.م</b></div>
        <div class="fin-row"><span>الإجراءات المنفذة</span><b>${done}</b></div>
        <div class="fin-row"><span>الإجراءات المتبقية</span><b>${remain}</b></div>
        <div class="fin-row"><span>إجراءات الأسنان (مكتمل / الكل)</span><b>${(currentPlanDraft.teeth||[]).filter(x=>x.status==='Completed').length} / ${(currentPlanDraft.teeth||[]).length}</b></div>
      `;
    }
    const PLAN_PROCS = ['Examination','Scaling & Polishing','Filling','Root Canal Treatment','Extraction','Crown','Bridge','Implant','Denture','Other'];
    const TOOTH_STATUS = ['Pending','In Progress','Completed'];
    const TOOTH_SETS = {
      adult: { upper:[18,17,16,15,14,13,12,11,21,22,23,24,25,26,27,28], lower:[48,47,46,45,44,43,42,41,31,32,33,34,35,36,37,38] },
      primary: { upper:[55,54,53,52,51,61,62,63,64,65], lower:[85,84,83,82,81,71,72,73,74,75] }
    };
    let dentition = 'adult', chosenProc = PLAN_PROCS[0], chosenStatus = TOOTH_STATUS[0];
    const selectedTeeth = new Set();
    body.querySelectorAll('.gov-ver-restore').forEach(b=>{
      b.addEventListener('click', ()=> govRestorePlanVersion(Number(b.dataset.i)));
    });
    if(!currentPlanDraft.teeth) currentPlanDraft.teeth = [];
    function toothGridHtml(list){
      return `<div class="tooth-grid" style="grid-template-columns:repeat(${list.length},1fr);">` + list.map(t=>{
        const has = currentPlanDraft.teeth.some(x=>x.tooth===t);
        return `<button type="button" class="tooth-btn ${selectedTeeth.has(t)?'sel':''} ${has?'has-work':''}" data-t="${t}">${t}</button>`;
      }).join('') + '</div>';
    }
    function renderTeeth(){
      const area = document.getElementById('toothChartArea');
      const set = TOOTH_SETS[dentition];
      const items = currentPlanDraft.teeth.slice().sort((a,b)=>a.tooth-b.tooth);
      area.innerHTML = `
        <div class="row2" style="margin-bottom:6px;">
          <button type="button" class="btn-mini ${dentition==='adult'?'gold':''}" id="dentAdultBtn">أسنان دائمة</button>
          <button type="button" class="btn-mini ${dentition==='primary'?'gold':''}" id="dentPrimaryBtn">أسنان لبنية</button>
        </div>
        <div class="jaw-label">الفك العلوي</div>
        ${toothGridHtml(set.upper)}
        ${toothGridHtml(set.lower)}
        <div class="jaw-label">الفك السفلي</div>
        <div class="stat-sub" style="margin:6px 0;">المحدد: ${selectedTeeth.size ? Array.from(selectedTeeth).sort((a,b)=>a-b).join('، ') : 'لا يوجد — اضغط على الأسنان لتحديدها'}</div>
        <div class="row2">
          <select id="toothProcSelect">${PLAN_PROCS.map(p=>`<option ${p===chosenProc?'selected':''}>${p}</option>`).join('')}</select>
          <select id="toothStatusSelect">${TOOTH_STATUS.map(s=>`<option ${s===chosenStatus?'selected':''}>${s}</option>`).join('')}</select>
        </div>
        <button type="button" class="btn-mini" id="addToothWorkBtn" style="width:100%;margin:6px 0;">إضافة الإجراء للأسنان المحددة</button>
        <div class="plan-sub-list">${items.map(x=>`
          <div class="plan-sub-item">
            <span class="psi-main"><b>سن ${x.tooth}</b></span>
            <select class="status-select tooth-proc-edit" data-id="${x.id}">${PLAN_PROCS.map(p=>`<option ${p===x.procedure?'selected':''}>${p}</option>`).join('')}</select>
            <select class="status-select tooth-status-edit" data-id="${x.id}">${TOOTH_STATUS.map(s=>`<option ${s===x.status?'selected':''}>${s}</option>`).join('')}</select>
            <button type="button" class="psi-del tooth-del" data-id="${x.id}">✕</button>
          </div>`).join('') || '<div class="empty-note">لا توجد إجراءات على الأسنان</div>'}</div>
      `;
      document.getElementById('dentAdultBtn').addEventListener('click', ()=>{ dentition='adult'; renderTeeth(); });
      document.getElementById('dentPrimaryBtn').addEventListener('click', ()=>{ dentition='primary'; renderTeeth(); });
      area.querySelectorAll('.tooth-btn').forEach(b=>b.addEventListener('click', ()=>{
        const t = Number(b.dataset.t);
        if(selectedTeeth.has(t)) selectedTeeth.delete(t); else selectedTeeth.add(t);
        renderTeeth();
      }));
      document.getElementById('toothProcSelect').addEventListener('change', e=>{ chosenProc = e.target.value; });
      document.getElementById('toothStatusSelect').addEventListener('change', e=>{ chosenStatus = e.target.value; });
      document.getElementById('addToothWorkBtn').addEventListener('click', ()=>{
        if(!selectedTeeth.size){ toast('حدد سن أو أكتر الأول'); return; }
        selectedTeeth.forEach(t=> currentPlanDraft.teeth.push({ id: genId(), tooth:t, procedure:chosenProc, status:chosenStatus }));
        selectedTeeth.clear();
        renderTeeth(); refreshSummary();
      });
      area.querySelectorAll('.tooth-proc-edit').forEach(s=>s.addEventListener('change', ()=>{
        const x = currentPlanDraft.teeth.find(v=>v.id===s.dataset.id); if(x) x.procedure = s.value;
      }));
      area.querySelectorAll('.tooth-status-edit').forEach(s=>s.addEventListener('change', ()=>{
        const x = currentPlanDraft.teeth.find(v=>v.id===s.dataset.id); if(x) x.status = s.value; refreshSummary();
      }));
      area.querySelectorAll('.tooth-del').forEach(b=>b.addEventListener('click', ()=>{
        currentPlanDraft.teeth = currentPlanDraft.teeth.filter(v=>v.id!==b.dataset.id);
        renderTeeth(); refreshSummary();
      }));
    }
    refreshSubLists();
    refreshSummary();
    renderTeeth();

    document.getElementById('backToPlansListBtn').addEventListener('click', ()=>{
      currentPlanDraft = null;
      openPatientPlansModal(currentPlanPatientId, d.patientName);
    });
    document.getElementById('addPlanProcBtn').addEventListener('click', ()=>{
      const sel = document.getElementById('planProcSelect');
      const svc = services.find(s=>s.id===sel.value);
      if(!svc){ toast('اختر إجراء من القائمة'); return; }
      const qty = parseFloat(document.getElementById('planProcQty').value)||1;
      let teethNums = parseTeethInput(document.getElementById('planProcTeeth').value);
      if(teethNums===null){ toast('أرقام الأسنان غير صحيحة (مثال: 16، 26)'); return; }
      if(!teethNums.length && selectedTeeth.size){ teethNums = Array.from(selectedTeeth).sort((a,b)=>a-b); selectedTeeth.clear(); renderTeeth(); }
      currentPlanDraft.procedures.push({ id: genId(), name: svc.name, price: svc.price, qty, total: svc.price*qty, status:'مخطط', teethNums });
      sel.value=''; document.getElementById('planProcQty').value=1; document.getElementById('planProcTeeth').value='';
      refreshSubLists(); refreshSummary();
    });
    document.getElementById('addPlanMedBtn').addEventListener('click', ()=>{
      const name = document.getElementById('planMedName').value.trim();
      if(!name){ toast('اكتب اسم الدواء'); return; }
      currentPlanDraft.medications.push({
        id: genId(), name, dosage: document.getElementById('planMedDosage').value.trim(),
        frequency: document.getElementById('planMedFreq').value.trim(), duration: document.getElementById('planMedDuration').value.trim(), notes:''
      });
      ['planMedName','planMedDosage','planMedFreq','planMedDuration'].forEach(id=>document.getElementById(id).value='');
      refreshSubLists();
    });
    document.getElementById('addPlanSessBtn').addEventListener('click', ()=>{
      const date = document.getElementById('planSessDate').value;
      const proc = document.getElementById('planSessProc').value.trim();
      if(!date || !proc){ toast('اكتب تاريخ الجلسة والإجراء'); return; }
      currentPlanDraft.sessions.push({
        id: genId(), date, time: document.getElementById('planSessTime').value,
        proc, doctor: document.getElementById('planSessDoctor').value, status:'محجوزة'
      });
      ['planSessDate','planSessTime','planSessProc'].forEach(id=>document.getElementById(id).value='');
      refreshSubLists();
    });
    document.getElementById('planPaid').addEventListener('input', refreshSummary);

    document.getElementById('savePlanBtn').addEventListener('click', async ()=>{
      currentPlanDraft.date = document.getElementById('planDate').value;
      currentPlanDraft.doctor = document.getElementById('planDoctor').value;
      currentPlanDraft.diagnosis = document.getElementById('planDiagnosis').value.trim();
      currentPlanDraft.notes = document.getElementById('planNotes').value.trim();
      currentPlanDraft.paid = parseFloat(document.getElementById('planPaid').value)||0;
      const snapPlans = JSON.stringify(treatmentPlans), wasNewPlan = !currentPlanDraft.id;
      if(currentPlanDraft.id && currentUser && currentUser.needApproval && currentUser.role!=='manager'){
        const before0 = JSON.parse(JSON.stringify(treatmentPlans.find(p=>p.id===currentPlanDraft.id)||null));
        await govQueueApproval('plan-edit', { entityId:currentPlanDraft.id, before:before0, after:JSON.parse(JSON.stringify(currentPlanDraft)), label:'خطة ' + currentPlanDraft.patientName });
        toast('طلب تعديل الخطة اترفع لاعتماد المدير');
        closePlanModal();
        return;
      }
      if(currentPlanDraft.id){
        const idx = treatmentPlans.findIndex(p=>p.id===currentPlanDraft.id);
        const beforePlan = idx>-1 ? JSON.parse(JSON.stringify(treatmentPlans[idx])) : null;
        if(beforePlan){
          const vers = (beforePlan.versions||[]).slice();
          const snap = JSON.parse(JSON.stringify(beforePlan)); delete snap.versions;
          vers.unshift({ v: vers.length+1, ts: new Date().toISOString(), by: currentUser?currentUser.name:'—', snapshot: snap });
          currentPlanDraft.versions = vers.slice(0,30);
        }
        if(idx>-1) treatmentPlans[idx] = currentPlanDraft;
        logAction(`تعديل خطة علاج: ${currentPlanDraft.patientName}`, { module:'patients', entity:{type:'plan', id:currentPlanDraft.id}, before:beforePlan, after:currentPlanDraft });
      } else {
        currentPlanDraft.id = genId();
        currentPlanDraft.createdBy = currentUser?currentUser.name:'—';
        currentPlanDraft.createdAt = new Date().toISOString();
        treatmentPlans.unshift(currentPlanDraft);
        logAction(`إنشاء خطة علاج جديدة: ${currentPlanDraft.patientName}`);
      }
      if(!(await saveTreatmentPlans())){ treatmentPlans = JSON.parse(snapPlans); if(wasNewPlan) currentPlanDraft.id = null; toast('الخطة ما اتحفظتش — تعذر الحفظ'); return; }
      toast('تم حفظ خطة العلاج');
      closePlanModal();
    });
    const delBtn = document.getElementById('deletePlanBtn');
    if(delBtn){
      delBtn.addEventListener('click', async ()=>{
        if(!confirm('تأكيد حذف خطة العلاج دي نهائيًا؟')) return;
        const snapPD = JSON.stringify(treatmentPlans);
        treatmentPlans = treatmentPlans.filter(p=>p.id!==currentPlanDraft.id);
        if(!(await saveTreatmentPlans())){ treatmentPlans = JSON.parse(snapPD); return; }
        logAction(`حذف خطة علاج: ${currentPlanDraft.patientName}`);
        toast('تم حذف الخطة');
        closePlanModal();
      });
    }
  }

  // ---------- Compare chart ----------
  function renderCompareRangeOptions(){
    const sel = document.getElementById('compareCustom');
    const keys = new Set([currentPeriodKey()]);
    entries.forEach(e=>keys.add(periodKeyForDate(e.date)));
    const sorted = Array.from(keys).sort().reverse();
    sel.innerHTML = sorted.map(k=>`<option value="${k}">${periodLabel(k)}</option>`).join('');
  }
  document.getElementById('compareRange').addEventListener('change', function(){
    document.getElementById('compareCustom').style.display = this.value==='custom' ? 'block' : 'none';
    renderCompareChart();
  });
  document.getElementById('compareCustom').addEventListener('change', renderCompareChart);

  function periodStats(key){
    const scoped = entriesInPeriod(key);
    const checkupProc = scoped.filter(e=>e.type==='كشف'||e.type==='اجراءات').reduce((s,e)=>s+e.paid,0);
    const crownsGross = scoped.filter(e=>e.type==='تركيبات').reduce((s,e)=>s+e.paid,0);
    const labCost = labWorkInPeriod(key).reduce((s,w)=>s+w.total,0);
    const totalIncome = scoped.reduce((s,e)=>s+e.paid,0);
    const net = (crownsGross - labCost) + checkupProc;
    return { totalIncome, net };
  }

  let dzChartLoading = false;
  function dzEnsureChart(){
    if(typeof Chart !== 'undefined'){ renderCompareChart(); return; }
    if(dzChartLoading) return;
    dzChartLoading = true;
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.0/chart.umd.min.js';
    s.onload = ()=>{ dzChartLoading = false; try{ renderCompareChart(); }catch(e){} };
    s.onerror = ()=>{ dzChartLoading = false; try{ toast('تعذر تحميل مكتبة الرسم'); }catch(e){} };
    document.head.appendChild(s);
  }
  function renderCompareChart(){
    if(typeof Chart === 'undefined'){ dzEnsureChart(); return; }
    const mode = document.getElementById('compareRange').value;
    let keys = [];
    if(mode==='custom'){
      const cur = currentPeriodKey();
      const chosen = document.getElementById('compareCustom').value || cur;
      keys = [chosen, cur].filter((v,i,a)=>a.indexOf(v)===i);
    } else {
      const n = parseInt(mode);
      const cur = currentPeriodKey();
      for(let i=n-1;i>=0;i--) keys.push(shiftPeriodKey(cur, -i));
    }
    const labels = keys.map(k=>{ const [y,m]=k.split('-'); return m+'/'+y; });
    const incomeData = keys.map(k=>periodStats(k).totalIncome);
    const netData = keys.map(k=>periodStats(k).net);

    const ctx = document.getElementById('compareChart').getContext('2d');
    if(compareChartObj) compareChartObj.destroy();
    compareChartObj = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: labels,
        datasets: [
          { label: 'إجمالي الدخل المحصّل', data: incomeData, backgroundColor: '#d4af37' },
          { label: 'صافي دخل العيادة', data: netData, backgroundColor: '#f2ecd9' }
        ]
      },
      options: {
        responsive: true,
        plugins: { legend: { position:'bottom', labels:{ color:'#f2ecd9', font:{ family:'Tajawal' } } } },
        scales: {
          y: { beginAtZero:true, ticks:{ color:'#a9986b' }, grid:{ color:'#2b2619' } },
          x: { ticks:{ color:'#a9986b' }, grid:{ color:'#2b2619' } }
        }
      }
    });
  }

  // ---------- Import from Excel ----------
  let importWB = null;
  let importHeaderRow = [];
  let importDataRows = [];
  const TYPE_KEYWORDS_CROWN = ['تركيب','كراون','تلبيسة','زيركون','زركون','بورسلين','طقم','تقويم','سنة متحركة','سنة مرنة','حافظ مكان','فينير'];
  const TYPE_KEYWORDS_CHECKUP = ['كشف','متابعة'];

  function guessType(procText){
    const t = norm(procText);
    if(TYPE_KEYWORDS_CHECKUP.some(k=>t.includes(k))) return 'كشف';
    if(TYPE_KEYWORDS_CROWN.some(k=>t.includes(k))) return 'تركيبات';
    return 'اجراءات';
  }
  function parseImportDate(v){
    if(v==null || v==='') return '';
    if(typeof v === 'number'){
      // تحويل رقم تاريخ Excel (نظام 1900) من غير ما نحتاج مكتبة XLSX
      try{
        if(v > 20000 && v < 80000){
          const d = new Date(Math.round((v - 25569) * 86400000));
          if(!isNaN(d.getTime())) return d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0')+'-'+String(d.getUTCDate()).padStart(2,'0');
        }
      }catch(e){}
    }
    const s = String(v).trim();
    let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if(m) return m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0');
    m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
    if(m) return m[1]+'-'+m[2].padStart(2,'0')+'-'+m[3].padStart(2,'0');
    return '';
  }
  // توحيد الحروف العربية في عناوين ملفات Excel: «إيصال» و«ايصال» و«أيصل» كلهم يبقوا نفس الشكل
  function arNormCol(s){
    return norm(s).replace(/[\u064B-\u0652\u0640]/g,'').replace(/[أإآٱ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي');
  }
  function guessCol(headers, keywords){
    for(let i=0;i<headers.length;i++){ const h = arNormCol(headers[i]); if(keywords.some(k=>h.includes(arNormCol(k)))) return i; }
    return -1;
  }
  function fillColSelect(sel, headers, preselectIdx, allowNone){
    sel.innerHTML = (allowNone ? '<option value="-1">- بدون -</option>' : '') + headers.map((h,i)=>`<option value="${i}">${escapeHtml(h||('عمود '+(i+1)))}</option>`).join('');
    if(preselectIdx!=null && preselectIdx>=0) sel.value = String(preselectIdx);
    else if(allowNone) sel.value = '-1';
  }

  document.getElementById('importFile').addEventListener('change', async function(e){
    const file = e.target.files[0];
    if(!file) return;
    try{ await dzLoadXlsx(); }catch(err){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); e.target.value=''; return; }
    const reader = new FileReader();
    reader.onload = function(ev){
      try{
        const data = new Uint8Array(ev.target.result);
        importWB = XLSX.read(data, { type:'array', cellDates:false });
        const sheetSel = document.getElementById('importSheet');
        sheetSel.innerHTML = importWB.SheetNames.map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
        let bestSheet = importWB.SheetNames[0], bestScore = -1;
        importWB.SheetNames.forEach(name=>{
          const rows = XLSX.utils.sheet_to_json(importWB.Sheets[name], {header:1, raw:true, defval:''});
          const score = rows.filter(r=>r.some(c=>norm(c).includes('مريض'))).length;
          if(score>bestScore){ bestScore = score; bestSheet = name; }
        });
        sheetSel.value = bestSheet;
        document.getElementById('importMapArea').style.display = 'block';
        loadImportSheet(bestSheet);
      }catch(err){ console.error(err); toast('تعذر قراءة الملف'); }
    };
    reader.readAsArrayBuffer(file);
  });
  document.getElementById('importSheet').addEventListener('change', function(){ loadImportSheet(this.value); });

  function loadImportSheet(sheetName){
    const rows = XLSX.utils.sheet_to_json(importWB.Sheets[sheetName], {header:1, raw:true, defval:''});
    let headerIdx = rows.findIndex(r=>r.some(c=>norm(c).includes('مريض')));
    if(headerIdx===-1) headerIdx = 0;
    importHeaderRow = (rows[headerIdx]||[]).map(h=>String(h||'').trim());
    importDataRows = rows.slice(headerIdx+1).filter(r=>r.some(c=>String(c||'').trim()!==''));

    const dateIdx = guessCol(importHeaderRow, ['تاريخ']);
    const patientIdx = guessCol(importHeaderRow, ['مريض']);
    const receiptIdx = guessCol(importHeaderRow, ['ايصال']);
    const procIdx = guessCol(importHeaderRow, ['نوع','خدمة','اجراء']);
    const valueIdx = guessCol(importHeaderRow, ['قيمة','اجمالي']);
    const paidIdx = guessCol(importHeaderRow, ['مدفوع']);
    const remainingIdx = guessCol(importHeaderRow, ['متبقي']);

    fillColSelect(document.getElementById('mapDate'), importHeaderRow, dateIdx, false);
    fillColSelect(document.getElementById('mapPatient'), importHeaderRow, patientIdx, false);
    fillColSelect(document.getElementById('mapReceipt'), importHeaderRow, receiptIdx, true);
    fillColSelect(document.getElementById('mapProc'), importHeaderRow, procIdx, true);
    fillColSelect(document.getElementById('mapValue'), importHeaderRow, valueIdx, true);
    fillColSelect(document.getElementById('mapPaid'), importHeaderRow, paidIdx, true);
    fillColSelect(document.getElementById('mapRemaining'), importHeaderRow, remainingIdx, true);

    const docSel = document.getElementById('mapDoctor');
    docSel.innerHTML = '<option value="__none__">بدون تحديد (غير محدد)</option>' + doctorNames().map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');

    renderImportPreview();
    document.getElementById('importCount').textContent = importDataRows.length + ' صف تم العثور عليه في هذه الورقة';
  }

  ['mapDate','mapPatient','mapReceipt','mapProc','mapValue','mapPaid','mapRemaining'].forEach(id=>{
    document.getElementById(id).addEventListener('change', renderImportPreview);
  });

  function renderImportPreview(){
    const dI = parseInt(document.getElementById('mapDate').value);
    const pI = parseInt(document.getElementById('mapPatient').value);
    const rI = parseInt(document.getElementById('mapReceipt').value);
    const prI = parseInt(document.getElementById('mapProc').value);
    const vI = parseInt(document.getElementById('mapValue').value);
    const paI = parseInt(document.getElementById('mapPaid').value);
    const reI = parseInt(document.getElementById('mapRemaining').value);
    const sample = importDataRows.slice(0,6);
    let html = '<table><tr><th>التاريخ</th><th>المريض</th><th>الاجراء</th><th>القيمة</th><th>المدفوع</th><th>المتبقي</th><th>الايصال</th></tr>';
    sample.forEach(r=>{
      const paid = paI>=0 ? (parseFloat(r[paI])||0) : 0;
      const remaining = reI>=0 ? (parseFloat(r[reI])||0) : 0;
      const value = vI>=0 ? (parseFloat(r[vI])||0) : (paid+remaining);
      html += `<tr><td>${escapeHtml(parseImportDate(r[dI]))}</td><td>${escapeHtml(r[pI])}</td><td>${escapeHtml(prI>=0?r[prI]:'')}</td><td>${fmt(value)}</td><td>${fmt(paid)}</td><td>${fmt(remaining)}</td><td>${escapeHtml(rI>=0?r[rI]:'')}</td></tr>`;
    });
    html += '</table>';
    document.getElementById('importPreview').innerHTML = html;
  }

  document.getElementById('importDoBtn').addEventListener('click', async function(){
    if(!importDataRows.length){ toast('لا توجد بيانات للاستيراد'); return; }
    const dI = parseInt(document.getElementById('mapDate').value);
    const pI = parseInt(document.getElementById('mapPatient').value);
    const rI = parseInt(document.getElementById('mapReceipt').value);
    const prI = parseInt(document.getElementById('mapProc').value);
    const vI = parseInt(document.getElementById('mapValue').value);
    const paI = parseInt(document.getElementById('mapPaid').value);
    const reI = parseInt(document.getElementById('mapRemaining').value);
    let doctorChoice = document.getElementById('mapDoctor').value;

    if(doctorChoice === '__none__'){
      if(!doctorNames().includes('غير محدد')){ doctors.push({name:'غير محدد', splits: defaultSplits()}); await saveDoctors(); }
      doctorChoice = 'غير محدد';
    }

    const existingKeys = new Set(entries.map(e => norm(e.patient)+'|'+e.date+'|'+norm(e.receipt)+'|'+e.paid));
    let imported = 0, skippedDup = 0, skippedInvalid = 0, skippedDupReceipt = 0;

    importDataRows.forEach(r=>{
      const patientName = String(r[pI]||'').trim();
      const dateStr = parseImportDate(r[dI]);
      if(!patientName || !dateStr){ skippedInvalid++; return; }

      const receipt = rI>=0 ? String(r[rI]||'').trim() : '';
      const proc = prI>=0 ? String(r[prI]||'').trim() : '';
      const paid = paI>=0 ? (parseFloat(r[paI])||0) : 0;
      const remaining = reI>=0 ? (parseFloat(r[reI])||0) : 0;
      const value = vI>=0 ? (parseFloat(r[vI])||0) : (paid+remaining);

      if(receipt && entries.some(e=>norm(e.receipt)===norm(receipt))){ skippedDupReceipt++; return; }

      const key = norm(patientName)+'|'+dateStr+'|'+norm(receipt)+'|'+paid;
      if(existingKeys.has(key)){ skippedDup++; return; }
      existingKeys.add(key);

      const p = findOrCreatePatient(patientName, '');
      entries.push({
        id: genId(), date: dateStr, patient: patientName, patientId: p.id, medNum: '',
        receipt: receipt, doctor: doctorChoice, type: guessType(proc),
        proc: proc || 'مستورد من ملف Excel', value: value, discount: 0, paid: paid,
        createdBy: (currentUser?currentUser.name:'—') + ' (استيراد Excel)', createdByUid: currentUser?(currentUser.uid||currentUser.id||''):'', createdAt: new Date().toISOString(),
      });
      imported++;
    });

    await saveEntries();
    await savePatients();
    rebuildPatientDatalist();
    renderDoctorSelects();
    renderPeriodSelect(); renderFilterPeriodSelect();
    renderDashboard();
    renderRecords();
    renderPatients();
    renderDoctorsSettings();
    renderCompareRangeOptions();
    renderCompareChart();
    document.getElementById('topbarSub').textContent = 'عدد العمليات المسجلة: ' + entries.length;
    document.getElementById('importCount').textContent =
      `تم استيراد ${imported} عملية${skippedDup?(' · تم تجاهل '+skippedDup+' مكرر'):''}${skippedDupReceipt?(' · '+skippedDupReceipt+' برقم ايصال مكرر'):''}${skippedInvalid?(' · '+skippedInvalid+' صف غير صالح'):''}`;
    toast('تم الاستيراد بنجاح');
  });

  // ---------- Excel styled export toolkit (ExcelJS) ----------
  const EXCELJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';
  let excelJsPromise = null;
  function loadExcelJS(){
    if(window.ExcelJS) return Promise.resolve(window.ExcelJS);
    if(excelJsPromise) return excelJsPromise;
    excelJsPromise = new Promise((resolve, reject)=>{
      const s = document.createElement('script');
      s.src = EXCELJS_CDN; s.async = true;
      s.onload = ()=> window.ExcelJS ? resolve(window.ExcelJS) : reject(new Error('ExcelJS'));
      s.onerror = ()=>{ excelJsPromise = null; reject(new Error('ExcelJS')); };
      document.head.appendChild(s);
    });
    return excelJsPromise;
  }
  function downloadBlobUrl(blob, filename){
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(()=>URL.revokeObjectURL(url), 5000);
  }
  function xlRound2(n){ return Math.round((Number(n)||0)*100)/100; }
  const XL_COLORS = {
    dark:'FF171410', goldSoft:'FFFFF4D6', cream:'FFFDFBF7', alt:'FFFBF8F0',
    border:'FFD9D2BE', muted:'FF8A7F66', ink:'FF1F1B12', white:'FFFFFFFF'
  };
  // شيت منسق: عنوان + فترة + جدول ملون + صفوف إجمالي + تجميد + فلتر + تنسيق أرقام
  function xlAddSheet(ExcelJS, wb, sheetName, meta, columns, rows, accentHex, opts){
    opts = opts || {};
    const ws = wb.addWorksheet(sheetName, {
      views: [{ rightToLeft: true, state: 'frozen', ySplit: 5 }],
      pageSetup: { paperSize: 9, orientation: (opts.portrait ? 'portrait' : 'landscape'), fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 } }
    });
    const ncol = Math.max(1, columns.length);
    const accent = 'FF' + (accentHex || 'D4AF37');
    ws.columns = columns.map(c=>({ key: c.key, width: c.width || Math.min(46, Math.max(11, String(c.header).length + 7)) }));
    const thin = { style:'thin', color:{ argb: XL_COLORS.border } };
    const goldThin = { style:'thin', color:{ argb: 'FFD4AF37' } };
    const setBand = (r, value, fill, color, size, bold, height)=>{
      if(ncol > 1) ws.mergeCells(r, 1, r, ncol);
      for(let c=1;c<=ncol;c++){
        ws.getCell(r, c).fill = { type:'pattern', pattern:'solid', fgColor:{ argb: fill } };
      }
      const cell = ws.getCell(r, 1);
      cell.value = value;
      cell.font = { name:'Arial', size, bold: !!bold, color:{ argb: color } };
      cell.alignment = { horizontal:'right', vertical:'middle', readingOrder:'rtl', wrapText:true };
      ws.getRow(r).height = height;
    };
    setBand(1, 'Dental Zone — ' + (settings.clinicName || 'عيادة الأسنان'), XL_COLORS.dark, 'FFD4AF37', 15, true, 30);
    setBand(2, 'الفترة: ' + (meta.periodText || ''), XL_COLORS.goldSoft, XL_COLORS.ink, 12, true, 24);
    setBand(3, 'المطور: Dr. Ahmed Abdallah · تاريخ التصدير: ' + govToday(), XL_COLORS.cream, XL_COLORS.muted, 10, false, 20);
    ws.getRow(4).height = 8;
    const hr = ws.getRow(5);
    hr.height = 28;
    columns.forEach((c, i)=>{
      const cell = hr.getCell(i+1);
      cell.value = c.header;
      cell.fill = { type:'pattern', pattern:'solid', fgColor:{ argb: accent } };
      cell.font = { name:'Arial', size: 11, bold: true, color:{ argb: XL_COLORS.white } };
      cell.alignment = { horizontal:'center', vertical:'middle', wrapText: true, readingOrder:'rtl' };
      cell.border = { top: goldThin, left: goldThin, bottom: goldThin, right: goldThin };
    });
    rows.forEach((src, idx)=>{
      const isTotal = !!src.__total;
      const rowObj = {};
      columns.forEach(c=>{ rowObj[c.key] = src[c.key] === undefined || src[c.key] === null ? '' : src[c.key]; });
      const row = ws.addRow(rowObj);
      const fill = isTotal ? XL_COLORS.goldSoft : (idx % 2 ? XL_COLORS.alt : XL_COLORS.cream);
      columns.forEach((c, i)=>{
        const cell = row.getCell(i+1);
        cell.fill = { type:'pattern', pattern:'solid', fgColor:{ argb: fill } };
        cell.font = { name:'Arial', size: 10.5, bold: isTotal, color:{ argb: XL_COLORS.ink } };
        cell.border = { top: thin, left: thin, bottom: isTotal ? goldThin : thin, right: thin };
        cell.alignment = { horizontal:'right', vertical:'middle', wrapText: true, readingOrder:'rtl' };
        if(typeof cell.value === 'number' && c.numFmt) cell.numFmt = c.numFmt;
      });
    });
    if(rows.length) ws.autoFilter = { from: { row: 5, column: 1 }, to: { row: 5 + rows.length, column: ncol } };
    return ws;
  }
  async function xlNewWorkbook(){
    const ExcelJS = await loadExcelJS();
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Dental Zone';
    wb.lastModifiedBy = 'Dental Zone';
    wb.created = new Date();
    return { ExcelJS, wb };
  }
  async function xlWriteWorkbook(wb, filename){
    const buf = await wb.xlsx.writeBuffer();
    downloadBlobUrl(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), filename);
  }
  function xlPeriodText(period){
    return period==='all' ? 'كل الفترات' : periodLabel(period);
  }
  function xlFileLabel(period){
    return period==='all' ? 'كل-الفترات' : periodLabel(period).replace(/[^0-9a-zA-Zء-ي]+/g,'-');
  }
  function xlErrorMessage(err){
    console.error(err);
    toast('تعذر تجهيز ملف Excel — تأكد من الاتصال بالإنترنت وحاول تاني');
  }

  // تجميع بيانات الفترة في مكان واحد (تصدير Excel + صورة الشهر)
  function collectPeriodData(period){
    const scoped = entriesInPeriod(period);
    const byDocTotal = {}, byDocCheckupProc = {}, byDocCrownGross = {};
    doctorNames().forEach(name=>{ byDocTotal[name]=0; byDocCheckupProc[name]=0; byDocCrownGross[name]=0; });
    scoped.forEach(e=>{
      if(!(e.doctor in byDocTotal)) return;
      const paid = Number(e.paid)||0;
      byDocTotal[e.doctor] += paid;
      if(e.type==='كشف'||e.type==='اجراءات') byDocCheckupProc[e.doctor] += paid;
      else if(e.type==='تركيبات') byDocCrownGross[e.doctor] += paid;
    });
    const total = scoped.reduce((s,e)=>s+(Number(e.paid)||0),0);
    const totalCrownsGross = scoped.filter(e=>e.type==='تركيبات').reduce((s,e)=>s+(Number(e.paid)||0),0);
    const totalCheckupProc = scoped.filter(e=>e.type==='كشف'||e.type==='اجراءات').reduce((s,e)=>s+(Number(e.paid)||0),0);
    const labWork = labWorkInPeriod(period);
    const totalLabCost = labWork.reduce((s,w)=>s+(Number(w.total)||0),0);
    const attributedLabCost = {};
    doctorNames().forEach(name=>{ attributedLabCost[name]=0; });
    let attributedLabTotal = 0;
    labWork.forEach(w=>{ if(w.doctor && (w.doctor in attributedLabCost)){ const t = Number(w.total)||0; attributedLabCost[w.doctor]+=t; attributedLabTotal+=t; } });
    const unattributedLabCost = totalLabCost - attributedLabTotal;
    const adjustments = adjustmentsInPeriod(period);
    let sumDoc=0, sumMe=0, sumHosp=0, adjTotal=0;
    const doctorRows = Object.keys(byDocTotal).sort((a,b)=>byDocTotal[b]-byDocTotal[a]).map(name=>{
      const sp = getSplits(name);
      const checkupAmt = byDocCheckupProc[name]||0;
      const crownGross = byDocCrownGross[name]||0;
      const docLabCost = attributedLabCost[name] + (totalCrownsGross>0 ? (crownGross/totalCrownsGross)*unattributedLabCost : 0);
      const crownNetShare = crownGross - docLabCost;
      const adj = adjustments.filter(a=>a.doctorName===name).reduce((s,a)=>s+(Number(a.amount)||0),0);
      const docPayout = checkupAmt*(sp.checkup.doctor/100) + crownNetShare*(sp.crown.doctor/100) + adj;
      const mePayout = checkupAmt*(sp.checkup.me/100) + crownNetShare*(sp.crown.me/100);
      const hospPayout = checkupAmt*(sp.checkup.hospital/100) + crownNetShare*(sp.crown.hospital/100);
      sumDoc+=docPayout; sumMe+=mePayout; sumHosp+=hospPayout; adjTotal+=adj;
      return {
        name, total: xlRound2(byDocTotal[name]),
        pct: total>0 ? Number((byDocTotal[name]/total*100).toFixed(1)) : 0,
        adj: xlRound2(adj),
        doctor: xlRound2(docPayout), me: xlRound2(mePayout), hospital: xlRound2(hospPayout)
      };
    });
    const expenses = expensesInPeriod(period);
    const totalExpenses = expenses.reduce((s,x)=>s+(Number(x.amount)||0),0);
    const netCrowns = totalCrownsGross - totalLabCost;
    const grandTotal = netCrowns + totalCheckupProc;
    const netAfterExpenses = grandTotal - totalExpenses;
    const totalIncome = totalCheckupProc + totalCrownsGross;
    const netProfit = totalIncome - totalLabCost - totalExpenses - sumDoc;
    const receipts = new Set(scoped.map(e=>String(e.receipt||'').trim()).filter(Boolean)).size;
    const patPer = {}, patAll = {};
    entries.forEach(e=>{ const k = norm(e.patient); if(!k) return; patAll[k] = (patAll[k]||0) + (Number(e.paid)||0); });
    scoped.forEach(e=>{
      const k = norm(e.patient); if(!k) return;
      if(!patPer[k]) patPer[k] = { count:0, paid:0, due:0 };
      patPer[k].count++;
      patPer[k].paid += Number(e.paid)||0;
      patPer[k].due += (Number(e.value)||0) - (Number(e.discount)||0) - (Number(e.paid)||0);
    });
    const range = periodDateRange(period);
    const fromD = range[0], toD = range[1];
    const newPatients = patients.filter(p=>{
      const d = String(p.createdAt||'').slice(0,10);
      if(!d) return false;
      if(!fromD || !toD) return true;
      return d>=fromD && d<=toD;
    });
    const labMap = {};
    labWork.forEach(w=>{
      const key = w.labId || '—';
      if(!labMap[key]){
        const lb = labsData.labs.find(l=>l.id===w.labId);
        labMap[key] = { name: lb ? lb.name : 'غير محدد', count:0, total:0 };
      }
      labMap[key].count++;
      labMap[key].total += Number(w.total)||0;
    });
    const labByLab = Object.values(labMap).sort((a,b)=>b.total-a.total);
    const catMap = {};
    expenses.forEach(x=>{
      const k = String(x.category||'').trim() || 'غير مصنف';
      if(!catMap[k]) catMap[k] = { name:k, count:0, total:0 };
      catMap[k].count++;
      catMap[k].total += Number(x.amount)||0;
    });
    const expByCat = Object.values(catMap).sort((a,b)=>b.total-a.total);
    const procMap = {};
    scoped.forEach(e=>{
      const k = String(e.proc||'').trim() || '—';
      if(!procMap[k]) procMap[k] = { name:k, count:0, paid:0 };
      procMap[k].count++;
      procMap[k].paid += Number(e.paid)||0;
    });
    const topProcs = Object.values(procMap).sort((a,b)=>b.paid-a.paid).slice(0,8);
    const invMoves = inventoryTx.filter(t=>invInPeriod(t.date, period));
    const invValue = inventoryItems.reduce((s,x)=>s+itemStockValue(x),0);
    const invLow = inventoryItems.filter(x=>x.minQty>0 && x.qty<=x.minQty).length;
    return {
      period, scoped, expenses, labWork, adjustments,
      doctorRows, total, totalCheckupProc, totalCrownsGross, totalLabCost, netCrowns,
      grandTotal, totalExpenses, netAfterExpenses, totalIncome, netProfit,
      sumDoc: xlRound2(sumDoc), sumMe: xlRound2(sumMe), sumHosp: xlRound2(sumHosp), adjTotal: xlRound2(adjTotal),
      receipts, patPer, patAll, newPatients, labByLab, expByCat, topProcs,
      invMoves, invValue, invLow,
      invIn: invMoves.filter(t=>t.type==='in').length,
      invOut: invMoves.filter(t=>t.type==='out').length,
      hasData: !!(scoped.length || expenses.length || labWork.length || adjustments.length)
    };
  }

  document.getElementById('exportBtn').addEventListener('click', async function(){
    const period = selectedPeriod;
    const data = collectPeriodData(period);
    if(!data.hasData){ toast('لا توجد بيانات لهذه الفترة'); return; }
    try{
      const { ExcelJS, wb } = await xlNewWorkbook();
      const meta = { periodText: xlPeriodText(period) };

      // 1) الملخص المالي
      const finRows = [
        { '__total':true, 'البند':'إجمالي الدخل المحصّل', 'القيمة': xlRound2(data.total), 'ملاحظة':'إجمالي المدفوع في الفترة' },
        { 'البند':'دخل الكشف والتدخلات', 'القيمة': xlRound2(data.totalCheckupProc), 'ملاحظة':'' },
        { 'البند':'دخل التركيبات (قبل المعمل)', 'القيمة': xlRound2(data.totalCrownsGross), 'ملاحظة':'' },
        { 'البند':'تكلفة المعامل', 'القيمة': xlRound2(data.totalLabCost), 'ملاحظة':'' },
        { 'البند':'صافي التركيبات (بعد المعمل)', 'القيمة': xlRound2(data.netCrowns), 'ملاحظة':'' },
        { 'البند':'المصروفات التشغيلية', 'القيمة': xlRound2(data.totalExpenses), 'ملاحظة':'' },
        { 'البند':'صافي الإيراد بعد المصروفات', 'القيمة': xlRound2(data.netAfterExpenses), 'ملاحظة':'' },
        { 'البند':'مستحقات الأطباء', 'القيمة': data.sumDoc, 'ملاحظة':'يشمل التسويات/السلف' },
        { 'البند':'نصيب الإدارة', 'القيمة': data.sumMe, 'ملاحظة':'' },
        { 'البند':'نصيب العيادة', 'القيمة': data.sumHosp, 'ملاحظة':'' },
        { '__total':true, 'البند':'صافي ربح العيادة', 'القيمة': xlRound2(data.netProfit), 'ملاحظة':'بعد المعمل والمصروفات ومستحقات الأطباء' },
        { 'البند':'عدد العمليات', 'القيمة': data.scoped.length, 'ملاحظة':'' },
        { 'البند':'عدد الإيصالات', 'القيمة': data.receipts, 'ملاحظة':'' },
        { 'البند':'عدد المرضى (كل الفترات)', 'القيمة': patients.length, 'ملاحظة':'' },
        { 'البند':'مرضى جدد في الفترة', 'القيمة': data.newPatients.length, 'ملاحظة':'' }
      ];
      xlAddSheet(ExcelJS, wb, 'الملخص المالي', meta, [
        { key:'البند', header:'البند', width:42 },
        { key:'القيمة', header:'القيمة', width:16, numFmt:'#,##0.00' },
        { key:'ملاحظة', header:'ملاحظة', width:38 }
      ], finRows, '2E7D4F', { portrait:true });

      // 2) العمليات
      const entryRows = data.scoped.slice().sort((a,b)=>a.date<b.date?-1:1).map(e=>({
        'التاريخ': e.date, 'اسم المريض': e.patient, 'الرقم الطبي الموحد': e.medNum, 'رقم الايصال': e.receipt,
        'الطبيب': e.doctor, 'النوع': e.type, 'الاجراء': e.proc,
        'القيمة': Number(e.value)||0, 'الخصم': Number(e.discount)||0, 'المدفوع': Number(e.paid)||0,
        'المتبقي': (Number(e.value)||0) - (Number(e.discount)||0) - (Number(e.paid)||0),
        'سجّله': e.createdBy||'', 'تاريخ التسجيل': (e.createdAt||'').slice(0,16).replace('T',' '), 'آخر تعديل بواسطة': e.updatedBy||''
      }));
      xlAddSheet(ExcelJS, wb, 'العمليات', meta, [
        { key:'التاريخ', header:'التاريخ', width:12 }, { key:'اسم المريض', header:'اسم المريض', width:24 },
        { key:'الرقم الطبي الموحد', header:'الرقم الطبي الموحد', width:16 }, { key:'رقم الايصال', header:'رقم الايصال', width:13 },
        { key:'الطبيب', header:'الطبيب', width:18 }, { key:'النوع', header:'النوع', width:11 }, { key:'الاجراء', header:'الاجراء', width:24 },
        { key:'القيمة', header:'القيمة', numFmt:'#,##0.00' }, { key:'الخصم', header:'الخصم', numFmt:'#,##0.00' },
        { key:'المدفوع', header:'المدفوع', numFmt:'#,##0.00' }, { key:'المتبقي', header:'المتبقي', numFmt:'#,##0.00' },
        { key:'سجّله', header:'سجّله', width:15 }, { key:'تاريخ التسجيل', header:'تاريخ التسجيل', width:17 },
        { key:'آخر تعديل بواسطة', header:'آخر تعديل بواسطة', width:15 }
      ], entryRows, '2F6FB2');

      // 3) ملخص الأطباء
      const sumRows = data.doctorRows.map(r=>({
        'الطبيب': r.name, 'الإجمالي المحصّل': r.total, 'نسبة من الدخل %': r.pct,
        'تسويات': r.adj, 'نصيب الطبيب': r.doctor, 'نصيب الإدارة': r.me, 'نصيب العيادة': r.hospital
      }));
      sumRows.push({
        '__total':true, 'الطبيب':'الإجمالي الكلي', 'الإجمالي المحصّل': xlRound2(data.total), 'نسبة من الدخل %': 100,
        'تسويات': data.adjTotal, 'نصيب الطبيب': data.sumDoc, 'نصيب الإدارة': data.sumMe, 'نصيب العيادة': data.sumHosp
      });
      xlAddSheet(ExcelJS, wb, 'ملخص الأطباء', meta, [
        { key:'الطبيب', header:'الطبيب', width:24 }, { key:'الإجمالي المحصّل', header:'الإجمالي المحصّل', numFmt:'#,##0.00' },
        { key:'نسبة من الدخل %', header:'نسبة من الدخل %', width:14, numFmt:'0.0"%"' }, { key:'تسويات', header:'تسويات', numFmt:'#,##0.00' },
        { key:'نصيب الطبيب', header:'نصيب الطبيب', numFmt:'#,##0.00' }, { key:'نصيب الإدارة', header:'نصيب الإدارة', numFmt:'#,##0.00' },
        { key:'نصيب العيادة', header:'نصيب العيادة', numFmt:'#,##0.00' }
      ], sumRows, '2E7D4F');

      // 4) المعامل
      const labRows = data.labWork.map(w=>({
        'المعمل': (labsData.labs.find(l=>l.id===w.labId)||{}).name||'', 'التاريخ': w.date, 'المريض': w.patient,
        'الطبيب': w.doctor||'', 'الصنف': w.itemName, 'العدد': Number(w.qty)||0, 'سعر الوحدة': Number(w.unitPrice)||0,
        'خصم%': Number(w.discPct)||0, 'الإجمالي': Number(w.total)||0
      }));
      labRows.push({ '__total':true, 'المعمل':'إجمالي المعامل', 'الإجمالي': xlRound2(data.totalLabCost) });
      labRows.push({ '__total':true, 'المعمل':'صافي التركيبات بعد الخصم', 'الإجمالي': xlRound2(data.totalCrownsGross - data.totalLabCost) });
      labRows.push({ '__total':true, 'المعمل':'إجمالي الكشف والتدخلات', 'الإجمالي': xlRound2(data.totalCheckupProc) });
      labRows.push({ '__total':true, 'المعمل':'الإجمالي النهائي (قبل المصروفات)', 'الإجمالي': xlRound2(data.grandTotal) });
      xlAddSheet(ExcelJS, wb, 'المعامل', meta, [
        { key:'المعمل', header:'المعمل', width:22 }, { key:'التاريخ', header:'التاريخ', width:12 }, { key:'المريض', header:'المريض', width:22 },
        { key:'الطبيب', header:'الطبيب', width:16 }, { key:'الصنف', header:'الصنف', width:22 }, { key:'العدد', header:'العدد', numFmt:'#,##0.##' },
        { key:'سعر الوحدة', header:'سعر الوحدة', numFmt:'#,##0.00' }, { key:'خصم%', header:'خصم%', numFmt:'0.##' },
        { key:'الإجمالي', header:'الإجمالي', numFmt:'#,##0.00' }
      ], labRows, '7C5CBF');

      // 5) المصروفات
      const expRows = data.expenses.slice().sort((a,b)=>a.date<b.date?-1:1).map(x=>({
        'التاريخ': x.date, 'البند': x.category, 'البيان': x.description||'', 'القيمة': Number(x.amount)||0, 'سجّله': x.recordedBy||''
      }));
      expRows.push({ '__total':true, 'البند':'إجمالي المصروفات', 'القيمة': xlRound2(data.totalExpenses) });
      expRows.push({ '__total':true, 'البند':'صافي الإيراد النهائي (بعد المصروفات)', 'القيمة': xlRound2(data.netAfterExpenses) });
      xlAddSheet(ExcelJS, wb, 'المصروفات', meta, [
        { key:'التاريخ', header:'التاريخ', width:12 }, { key:'البند', header:'البند', width:22 }, { key:'البيان', header:'البيان', width:36 },
        { key:'القيمة', header:'القيمة', numFmt:'#,##0.00' }, { key:'سجّله', header:'سجّله', width:16 }
      ], expRows, 'C0504D');

      // 6) التسويات والسلف
      if(data.adjustments.length){
        const adjRows = data.adjustments.slice().sort((a,b)=>a.date<b.date?-1:1).map(a=>({
          'التاريخ': a.date, 'الطبيب': a.doctorName||'', 'المبلغ': Number(a.amount)||0, 'ملاحظة': a.note||''
        }));
        xlAddSheet(ExcelJS, wb, 'التسويات والسلف', meta, [
          { key:'التاريخ', header:'التاريخ', width:12 }, { key:'الطبيب', header:'الطبيب', width:22 },
          { key:'المبلغ', header:'المبلغ', numFmt:'#,##0.00' }, { key:'ملاحظة', header:'ملاحظة', width:40 }
        ], adjRows, '8A6D3B');
      }

      // 7) المرضى
      if(patients.length){
        const patRows = patients.slice().sort((a,b)=>String(a.name||'').localeCompare(String(b.name||''),'ar')).map(p=>{
          const k = norm(p.name);
          const per = data.patPer[k] || { count:0, paid:0, due:0 };
          return {
            'اسم المريض': p.name, 'الرقم الطبي': p.medNum||'', 'تاريخ الإضافة': String(p.createdAt||'').slice(0,10),
            'عدد العمليات بالفترة': per.count, 'المحصّل بالفترة': xlRound2(per.paid), 'المتبقي بالفترة': xlRound2(per.due),
            'إجمالي المحصّل (كل الفترات)': xlRound2(data.patAll[k]||0)
          };
        });
        xlAddSheet(ExcelJS, wb, 'المرضى', meta, [
          { key:'اسم المريض', header:'اسم المريض', width:26 }, { key:'الرقم الطبي', header:'الرقم الطبي', width:14 },
          { key:'تاريخ الإضافة', header:'تاريخ الإضافة', width:13 }, { key:'عدد العمليات بالفترة', header:'عدد العمليات بالفترة', width:13, numFmt:'#,##0' },
          { key:'المحصّل بالفترة', header:'المحصّل بالفترة', numFmt:'#,##0.00' }, { key:'المتبقي بالفترة', header:'المتبقي بالفترة', numFmt:'#,##0.00' },
          { key:'إجمالي المحصّل (كل الفترات)', header:'إجمالي المحصّل (كل الفترات)', width:16, numFmt:'#,##0.00' }
        ], patRows, '1F8A8A');
      }

      // 8) المخزن + حركة المخزن
      if(inventoryItems.length){
        const balRows = inventoryItems.map(x=>({
          'الكود': x.code||'', 'الصنف': x.name, 'التصنيف': x.category||'', 'الكمية': Number(x.qty)||0,
          'وحدة الصرف': x.unit||'', 'وحدة الشراء': x.purchaseUnit||'', 'عامل التحويل': Number(x.factor)||1,
          'سعر الشراء': Number(x.unitPrice)||0, 'سعر البيع': Number(x.salePrice)||0, 'القيمة': xlRound2(itemStockValue(x)),
          'الحد الأدنى': Number(x.minQty)||0, 'المورد': x.supplier||''
        }));
        balRows.push({ '__total':true, 'الصنف':'الإجمالي', 'القيمة': xlRound2(data.invValue) });
        xlAddSheet(ExcelJS, wb, 'المخزن', meta, [
          { key:'الكود', header:'الكود', width:10 }, { key:'الصنف', header:'الصنف', width:26 }, { key:'التصنيف', header:'التصنيف', width:14 },
          { key:'الكمية', header:'الكمية', numFmt:'#,##0.##' }, { key:'وحدة الصرف', header:'وحدة الصرف', width:10 },
          { key:'وحدة الشراء', header:'وحدة الشراء', width:10 }, { key:'عامل التحويل', header:'عامل التحويل', width:9, numFmt:'#,##0.##' },
          { key:'سعر الشراء', header:'سعر الشراء', numFmt:'#,##0.00' }, { key:'سعر البيع', header:'سعر البيع', numFmt:'#,##0.00' },
          { key:'القيمة', header:'القيمة', numFmt:'#,##0.00' }, { key:'الحد الأدنى', header:'الحد الأدنى', width:9, numFmt:'#,##0.##' },
          { key:'المورد', header:'المورد', width:18 }
        ], balRows, 'C77C1E');
      }
      if(data.invMoves.length){
        const byId = {}; inventoryItems.forEach(x=>byId[x.id]=x);
        const mvRows = data.invMoves.slice().sort((a,b)=>a.date<b.date?1:(a.date>b.date?-1:0)).map(t=>({
          'التاريخ': t.date, 'الصنف': (byId[t.itemId]||{}).name||'', 'الحركة': t.type==='in'?'وارد':'منصرف',
          'الكمية (وحدة الصرف)': Number(t.qty)||0, 'المُدخل': t.enteredQty?(t.enteredQty+' '+(t.enteredUnit||'')):'',
          'ملاحظة': t.note||'', 'سجّلها': t.recordedBy||''
        }));
        xlAddSheet(ExcelJS, wb, 'حركة المخزن', meta, [
          { key:'التاريخ', header:'التاريخ', width:12 }, { key:'الصنف', header:'الصنف', width:24 }, { key:'الحركة', header:'الحركة', width:10 },
          { key:'الكمية (وحدة الصرف)', header:'الكمية (وحدة الصرف)', width:15, numFmt:'#,##0.##' }, { key:'المُدخل', header:'المُدخل', width:16 },
          { key:'ملاحظة', header:'ملاحظة', width:30 }, { key:'سجّلها', header:'سجّلها', width:16 }
        ], mvRows, 'C77C1E');
      }

      // 9) الأسعار
      if(services.length){
        const svRows = services.map(s=>({ 'الخدمة': s.name, 'النوع': s.type||'', 'التصنيف': s.category||'', 'السعر': Number(s.price)||0 }));
        xlAddSheet(ExcelJS, wb, 'الأسعار', meta, [
          { key:'الخدمة', header:'الخدمة', width:32 }, { key:'النوع', header:'النوع', width:14 },
          { key:'التصنيف', header:'التصنيف', width:18 }, { key:'السعر', header:'السعر', numFmt:'#,##0.00' }
        ], svRows, '5B6C8F');
      }

      await xlWriteWorkbook(wb, `Dental-Zone-${xlFileLabel(period)}.xlsx`);
      toast('تم تجهيز ملف Excel');
      logAction('تصدير Excel منسق شامل كل الأقسام');
    }catch(err){ xlErrorMessage(err); }
  });

  // ---------- صورة الشهر (PNG شاملة الأقسام) ----------
  async function exportMonthImage(){
    const period = selectedPeriod;
    const data = collectPeriodData(period);
    if(!data.hasData){ toast('لا توجد بيانات لهذه الفترة'); return; }
    try{ if(document.fonts && document.fonts.ready) await document.fonts.ready; }catch(e){}
    const periodText = xlPeriodText(period);
    const W = 1200, P = 40, FONT = "Tajawal, Arial, sans-serif";
    const C = { bg:'#0B0A08', card:'#17140F', card2:'#1F1B13', line:'#2E2819', gold:'#E2BD55', goldDeep:'#D4AF37',
      ink:'#F6F1E3', soft:'#B8AA84', green:'#5EC27F', red:'#EF8B80', blue:'#74A9E8', purple:'#B79BE8', orange:'#E3A85B' };
    const estH = 1500 + (data.doctorRows.length+1)*38 + (Math.max(data.labByLab.length, data.expByCat.length)+1)*38 + data.topProcs.length*38 + 620;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = estH;
    const ctx = cv.getContext('2d');
    ctx.direction = 'rtl'; ctx.textBaseline = 'middle';
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, cv.height);
    const font = (size, weight)=>(weight||700) + ' ' + size + 'px ' + FONT;
    const num = n => (Number(n) < 0 ? '\u202A' + fmt(n) + '\u202C' : fmt(n));
    const money = n => num(xlRound2(n)) + ' ج.م';
    let y = P + 6;
    function rrect(x, yy, w, h, r, fill, stroke){
      const rr = Math.min(r, h/2, w/2);
      ctx.beginPath();
      ctx.moveTo(x+rr, yy); ctx.lineTo(x+w-rr, yy); ctx.quadraticCurveTo(x+w, yy, x+w, yy+rr);
      ctx.lineTo(x+w, yy+h-rr); ctx.quadraticCurveTo(x+w, yy+h, x+w-rr, yy+h);
      ctx.lineTo(x+rr, yy+h); ctx.quadraticCurveTo(x, yy+h, x, yy+h-rr);
      ctx.lineTo(x, yy+rr); ctx.quadraticCurveTo(x, yy, x+rr, yy); ctx.closePath();
      if(fill){ ctx.fillStyle = fill; ctx.fill(); }
      if(stroke){ ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.stroke(); }
    }
    function txt(s, x, yy, size, color, weight, align){
      ctx.font = font(size, weight); ctx.fillStyle = color || C.ink; ctx.textAlign = align || 'right';
      ctx.fillText(String(s == null ? '' : s), x, yy);
    }
    function clip(s, maxW, size, weight){
      s = String(s == null ? '' : s);
      ctx.font = font(size, weight);
      if(ctx.measureText(s).width <= maxW) return s;
      while(s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
      return s + '…';
    }
    // رأس الصورة
    ctx.fillStyle = C.goldDeep; ctx.fillRect(0, 0, W, 6);
    txt('Dental Zone', W/2, y+34, 46, C.gold, 900, 'center');
    txt(settings.clinicName || 'عيادة الأسنان', W/2, y+84, 22, C.ink, 700, 'center');
    rrect(W/2-270, y+104, 540, 42, 21, C.card2, C.line);
    txt(periodText, W/2, y+125, 19, C.gold, 900, 'center');
    txt('تقرير شامل للفترة · تاريخ الإصدار: ' + govToday(), W/2, y+170, 13, C.soft, 500, 'center');
    y += 200;
    // كروت المؤشرات
    const kpis = [
      ['إجمالي الدخل المحصّل', money(data.totalIncome), C.gold],
      ['تكلفة المعامل', money(data.totalLabCost), C.purple],
      ['المصروفات التشغيلية', money(data.totalExpenses), C.red],
      ['مستحقات الأطباء', money(data.sumDoc), C.blue],
      ['نصيب العيادة', money(data.sumHosp), C.ink],
      ['صافي ربح العيادة', money(data.netProfit), data.netProfit >= 0 ? C.green : C.red]
    ];
    const gap = 16, cw = (W - P*2 - gap*2)/3, ch = 112;
    kpis.forEach((k, i)=>{
      const cx = W - P - cw - (i % 3)*(cw + gap);
      const cy = y + Math.floor(i/3)*(ch + gap);
      const hot = i === 5;
      rrect(cx, cy, cw, ch, 16, hot ? '#241D0B' : C.card, hot ? C.goldDeep : C.line);
      txt(clip(k[0], cw-36, 15, 700), cx+cw-18, cy+32, 15, C.soft, 700, 'right');
      txt(clip(k[1], cw-36, 30, 900), cx+cw-18, cy+74, 30, k[2], 900, 'right');
    });
    y += 2*ch + gap + 28;
    // جدول عام
    function table(title, cols, rows, opts){
      opts = opts || {};
      const left = opts.left === undefined ? P : opts.left;
      const width = opts.width || (W - P*2);
      const accent = opts.accent || C.goldDeep;
      const sumW = cols.reduce((s,c)=>s+c.w, 0) || 1;
      const widths = cols.map(c=> width * c.w / sumW);
      const xs = []; let cur = left + width;
      widths.forEach(w=>{ xs.push(cur); cur -= w; });
      rrect(left + width - 6, y + 4, 6, 24, 3, accent);
      txt(clip(title, width - 24, 21, 900), left + width - 18, y + 16, 21, C.gold, 900, 'right');
      y += 40;
      const hh = 40;
      rrect(left, y, width, hh, 10, accent);
      cols.forEach((c, i)=>{
        txt(clip(c.label, widths[i]-24, 14, 700), xs[i]-12, y + hh/2, 14, '#171410', 700, 'right');
      });
      y += hh;
      if(!rows.length) rows = [{ __empty:true }];
      rows.forEach((r, ri)=>{
        const rh = 38;
        if(r.__empty){
          rrect(left, y, width, rh, 0, C.card);
          txt('لا توجد بيانات', left + width - 16, y + rh/2, 14, C.soft, 500, 'right');
          y += rh; return;
        }
        const isTotal = !!opts.totalLast && ri === rows.length - 1;
        rrect(left, y, width, rh, 0, isTotal ? '#241D0B' : (ri % 2 ? C.card : C.card2));
        cols.forEach((c, i)=>{
          const v = c.get ? c.get(r) : r[c.key];
          const color = typeof c.color === 'function' ? c.color(r) : (c.color || (isTotal ? C.gold : C.ink));
          txt(clip(v, widths[i]-24, 14.5, isTotal ? 900 : 500), xs[i]-12, y + rh/2, 14.5, color, isTotal ? 900 : 500, 'right');
        });
        y += rh;
      });
      ctx.fillStyle = C.line; ctx.fillRect(left, y, width, 1.5);
      y += 22;
    }
    // جدول الأطباء
    const docTotal = { name:'الإجمالي', total: xlRound2(data.total), pct: 100, adj: data.adjTotal, doctor: data.sumDoc, me: data.sumMe, hospital: data.sumHosp };
    table('تفاصيل الأطباء', [
      { label:'الطبيب', w: 2.4, get: r=>r.name },
      { label:'المحصّل', w: 1.5, get: r=>money(r.total) },
      { label:'نسبة من الدخل', w: 1.1, get: r=>fmt(r.pct) + '٪' },
      { label:'تسويات', w: 1.1, get: r=>num(r.adj) },
      { label:'نصيب الطبيب', w: 1.5, get: r=>money(r.doctor), color: C.blue },
      { label:'نصيب الإدارة', w: 1.5, get: r=>money(r.me) },
      { label:'نصيب العيادة', w: 1.5, get: r=>money(r.hospital) }
    ], data.doctorRows.concat([docTotal]), { totalLast:true, accent:'#2E7D4F' });
    // المعامل + المصروفات جنب بعض
    const half = (W - P*2 - 24)/2;
    const labRows = data.labByLab.map(l=>({ name:l.name, count:l.count, total:xlRound2(l.total) }));
    labRows.push({ name:'الإجمالي', count: data.labWork.length, total: xlRound2(data.totalLabCost) });
    const catRows = data.expByCat.map(l=>({ name:l.name, count:l.count, total:xlRound2(l.total) }));
    catRows.push({ name:'الإجمالي', count: data.expenses.length, total: xlRound2(data.totalExpenses) });
    const y0 = y;
    table('المعامل حسب المعمل', [
      { label:'المعمل', w: 2, get: r=>r.name },
      { label:'عدد الأعمال', w: 1, get: r=>fmt(r.count) },
      { label:'التكلفة', w: 1.4, get: r=>money(r.total) }
    ], data.labByLab.length ? labRows : [], { left: P, width: half, totalLast:true, accent:'#7C5CBF' });
    const yLab = y; y = y0;
    table('المصروفات حسب البند', [
      { label:'البند', w: 2, get: r=>r.name },
      { label:'العدد', w: 1, get: r=>fmt(r.count) },
      { label:'المبلغ', w: 1.4, get: r=>money(r.total) }
    ], data.expByCat.length ? catRows : [], { left: P + half + 24, width: half, totalLast:true, accent:'#C0504D' });
    y = Math.max(yLab, y);
    // أعلى الإجراءات
    if(data.topProcs.length){
      const procRows = data.topProcs.map(p=>({ name:p.name, count:p.count, paid:xlRound2(p.paid) }));
      table('أعلى الإجراءات', [
        { label:'الإجراء', w: 3, get: r=>r.name },
        { label:'العدد', w: 1, get: r=>fmt(r.count) },
        { label:'المحصّل', w: 1.5, get: r=>money(r.paid) }
      ], procRows, { accent:'#2F6FB2' });
    }
    // كروت العدادات
    const minis = [
      ['عدد العمليات', fmt(data.scoped.length), C.ink],
      ['عدد الإيصالات', fmt(data.receipts), C.ink],
      ['عدد المرضى', fmt(patients.length), C.ink],
      ['مرضى جدد بالفترة', fmt(data.newPatients.length), C.green],
      ['أصناف المخزن', fmt(inventoryItems.length), C.orange],
      ['تحت الحد الأدنى', fmt(data.invLow), data.invLow ? C.red : C.ink],
      ['قيمة المخزن', money(data.invValue), C.orange],
      ['حركة المخزن بالفترة', 'وارد ' + fmt(data.invIn) + ' · منصرف ' + fmt(data.invOut), C.ink]
    ];
    const mgap = 14, mcw = (W - P*2 - mgap*3)/4, mch = 84;
    minis.forEach((m, i)=>{
      const cx = W - P - mcw - (i % 4)*(mcw + mgap);
      const cy = y + Math.floor(i/4)*(mch + mgap);
      rrect(cx, cy, mcw, mch, 14, C.card, C.line);
      txt(clip(m[0], mcw-30, 13, 700), cx+mcw-16, cy+26, 13, C.soft, 700, 'right');
      txt(clip(m[1], mcw-30, 20, 900), cx+mcw-16, cy+56, 20, m[2], 900, 'right');
    });
    y += 2*mch + mgap + 26;
    // تذييل
    ctx.fillStyle = C.line; ctx.fillRect(P, y, W - P*2, 1);
    y += 26;
    txt('Dental Zone · Developed by Dr. Ahmed Abdallah · ' + govToday(), W/2, y, 13, C.soft, 500, 'center');
    y += 26;
    const H = Math.round(Math.min(cv.height, y + P));
    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    out.getContext('2d').drawImage(cv, 0, 0, W, H, 0, 0, W, H);
    const label = xlFileLabel(period);
    const finish = blob=>{
      if(!blob){ toast('تعذر تجهيز الصورة'); return; }
      downloadBlobUrl(blob, `Dental-Zone-صورة-الشهر-${label}.png`);
      toast('تم تجهيز صورة الشهر');
      logAction('تصدير صورة الشهر: ' + periodText);
    };
    if(out.toBlob) out.toBlob(finish, 'image/png');
    else {
      const a = document.createElement('a');
      a.href = out.toDataURL('image/png');
      a.download = `Dental-Zone-صورة-الشهر-${label}.png`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
    }
  }
  document.getElementById('monthImageBtn').addEventListener('click', ()=> exportMonthImage());

  // ---------- Firebase error messages ----------
  function firebaseErrorMessage(err){
    const code = err && err.code || '';
    const map = {
      'auth/email-already-in-use': 'البريد الإلكتروني ده مسجل بحساب قبل كده',
      'auth/invalid-email': 'صيغة البريد الإلكتروني مش صحيحة',
      'auth/weak-password': 'كلمة المرور ضعيفة، لازم ٨ أحرف على الأقل',
      'auth/wrong-password': 'كلمة المرور غلط',
      'auth/user-not-found': 'مفيش حساب بالبريد ده',
      'auth/invalid-credential': 'البريد الإلكتروني أو كلمة المرور غلط',
      'auth/too-many-requests': 'محاولات كتير غلط، حاول تاني بعد شوية',
      'auth/network-request-failed': 'تأكد من اتصال الإنترنت',
    };
    return map[code] || 'حصل خطأ، حاول تاني';
  }

  // ---------- Boot / auth flow ----------
  // شجرة التطبيق بتتقفل (inert + aria-hidden + مخفية) طول ما شاشة دخول/تبديل عيادة/شروط ظاهرة،
  // عشان التاب وقارئ الشاشة ميعدّوش على محتوى مش مسموح بيه قبل الدخول.
  function setAppInert(on){
    const app = document.getElementById('app');
    if(!app) return;
    if(on){ app.setAttribute('inert',''); app.setAttribute('aria-hidden','true'); }
    else { app.removeAttribute('inert'); app.removeAttribute('aria-hidden'); }
  }
  function setAuthScreensInert(on){
    ['authScreen','setupScreen'].forEach(function(id){
      const el = document.getElementById(id);
      if(!el) return;
      if(on){ el.setAttribute('inert',''); el.setAttribute('aria-hidden','true'); }
      else { el.removeAttribute('inert'); el.removeAttribute('aria-hidden'); }
    });
  }

  let authMode = 'login';
  function showAuthScreen(mode, prefillEmail){
    authMode = mode;
    setAppInert(true);
    document.getElementById('splashScreen').classList.add('hide');
    document.getElementById('setupScreen').style.display = 'none';
    document.getElementById('authName').style.display = mode==='signup' ? 'block' : 'none';
    document.getElementById('authTitle').textContent = mode==='signup' ? 'إنشاء حساب جديد' : 'تسجيل الدخول';
    document.getElementById('authDesc').textContent = mode==='signup'
      ? 'اكتب اسم عيادتك وبياناتك — هتبقى مديرها'
      : 'ادخل باسم عيادتك وبريدك الإلكتروني وكلمة المرور';
    document.getElementById('authSubmitBtn').textContent = mode==='signup' ? 'إنشاء الحساب' : 'دخول';
    const pwField = document.getElementById('authPassword');
    if(pwField){
      pwField.placeholder = mode==='signup' ? 'كلمة المرور (٨ أحرف على الأقل)' : 'كلمة المرور';
      pwField.autocomplete = mode==='signup' ? 'new-password' : 'current-password';
    }
    document.getElementById('authToggleMode').textContent = mode==='signup' ? 'عندك حساب بالفعل؟ سجّل دخول' : 'لسه معندكش حساب؟ سجّل عيادة جديدة';
    const consentRow = document.getElementById('authConsentRow');
    if(consentRow) consentRow.classList.toggle('show', mode==='signup');
    const consentCheck = document.getElementById('authConsentCheck');
    if(consentCheck) consentCheck.checked = false;
    document.getElementById('authError').textContent = '';
    if(prefillEmail) document.getElementById('authEmail').value = prefillEmail;
    document.getElementById('authScreen').style.display = 'flex';
  }
  document.getElementById('authToggleMode').addEventListener('click', ()=> showAuthScreen(authMode==='signup' ? 'login' : 'signup'));

  // ---------- الشروط وسياسة الخصوصية ----------
  function openTerms(){
    const t = document.getElementById('termsScreen');
    setAuthScreensInert(true);
    t.classList.add('show');
    t.scrollTop = 0;
    const back = document.getElementById('termsCloseBtn');
    if(back) back.focus();
  }
  function closeTerms(){
    document.getElementById('termsScreen').classList.remove('show');
    setAuthScreensInert(false);
  }
  document.getElementById('authTermsLink').addEventListener('click', openTerms);
  document.getElementById('authConsentTermsLink').addEventListener('click', openTerms);
  document.getElementById('termsCloseBtn').addEventListener('click', closeTerms);
  document.addEventListener('keydown', (e)=>{
    if(e.key==='Escape' && document.getElementById('termsScreen').classList.contains('show')) closeTerms();
  });

  async function fetchLegacyUsers(){
    try{ const r = await window.storage.get(K.users, SHARED); return r ? JSON.parse(r.value) : []; }catch(e){ return []; }
  }

  async function registerClinicForApproval(uid, clinicId, clinicNameRaw, managerName, managerEmail, autoApprove){
    try{
      const ref = __db.collection('platformRegistry').doc(clinicId);
      const ex = await ref.get().catch(()=>null);
      if(ex && ex.exists) return;
      await ref.set({ clinicId, clinicName: clinicNameRaw.trim(), managerName, managerEmail, uid, requestedAt: new Date().toISOString(), status: autoApprove ? 'approved' : 'pending' });
    }catch(e){ console.error(e); }
  }

  let authBusy = false;

  // يحدد وضع العيادة (أعضاء / قديم) ويرجّع المستخدم لو هو عضو
  async function establishMembership(fbUser){
    detachDocs(); docMode = false; servicesInDocs = false;
    labsSnap = {}; membersSnap = {};
    // نجيب مستند العضو ومستند العيادة مع بعض (أسرع) — فشل قراءة مستند العيادة بيتجاهل بهدوء
    const rootP = docCachedGet(clinicRef());
    const me = await readMemberDoc(fbUser.uid);
    if(me){
      // لو الترحيل اتسجّل إنه ما خلصش (محاولة قديمة ناقصة) نكمل بالنظام القديم بدل ما نعرض بيانات ناقصة
      let incomplete = false, docsFlag = false, svcFlag = false;
      try{ const r = await rootP; if(r && r.exists){ if(r.data().labsMigrated===false) incomplete = true; docsFlag = r.data().docsMigrated===true; svcFlag = r.data().servicesDocs===true; } }catch(e){}
      if(!incomplete){ memberMode = true; docMode = docsFlag; servicesInDocs = docsFlag && svcFlag; return me; }
      const legacyUsers = await fetchLegacyUsers();
      const legacyMe = legacyUsers.find(u=>u.uid===fbUser.uid);
      memberMode = false;
      if(legacyMe){ users = legacyUsers; return legacyMe; }
      memberMode = true; return me;
    }
    memberMode = false;
    const legacy = await fetchLegacyUsers();
    const match = legacy.find(u=>u.uid===fbUser.uid);
    if(match){ users = legacy; return match; }
    // المشرف العام يقدر يفتح أي عيادة موجودة في وضع المتابعة (قراءة فقط)
    if(isSupEmail(fbUser.email)){
      let root = null;
      try{ const r = await rootP; if(r && r.exists) root = r.data(); }catch(e){}
      if(root && root.labsMigrated !== false){
        memberMode = true;
        docMode = root.docsMigrated === true;
        servicesInDocs = docMode && root.servicesDocs === true;
        labsSnap = {}; membersSnap = {};
        return { id: fbUser.uid, uid: fbUser.uid, name:'مشرف عام', email: fbUser.email, role:'manager', approved:'approved', supervisorView:true };
      }
    }
    return null;
  }

  async function finishLogin(me, logMsg){
    dzMark('finish:start');
    // تحميل وحدة الشات/المكالمات في الخلفية — مش لازم يستنى دخول التطبيق
    try{ dzLoadRealtime().catch(e=>console.error('realtime module', e)); }catch(e){}
    currentUser = me;
    try{ dzSessionAccept(me); }catch(e){}
    appLockAfterLogin();
    // المستخدمون يتحمّلوا بالتوازي مع باقي البيانات
    const usersP = memberMode ? fetchUsersFor().then(list=>{ users = list; }).catch(()=>{}) : null;
    document.getElementById('authScreen').style.display = 'none';
    document.getElementById('setupScreen').style.display = 'none';
    setAuthScreensInert(false);
    setAppInert(false);
    document.getElementById('splashScreen').classList.remove('hide');
    try{ await window.storage.set(PERSONAL_KEY, clinicCode, false); }catch(e){}
    await loadAll();
    if(usersP) await usersP;
    applyRolePermissions();
    resetInactivityTimer();
    if(!memberMode && me.role==='manager'){
      const ok = await migrateClinicToMembers();
      if(ok){ users = await fetchUsersFor(); await loadData({ kv:false }); renderAll(); applyRolePermissions(); startRealtimeSync(); }
    }
    if(logMsg) logAction(logMsg);
    refreshSecurityStatus();
    try{ dzStartCollab(); }catch(e){}
  }

  // إنشاء عيادة جديدة والمستخدم يبقى صاحبها (مدير) — بيرفض لو الاسم مستخدم
  async function createClinicAsOwner(fbUser, displayName, rawName){
    const isSup = (fbUser.email||'').toLowerCase()===SUPERVISOR_EMAIL;
    const legacy = await fetchLegacyUsers();
    if(legacy.length) return { error:'taken' };
    try{ const ex = await clinicRef().get(); if(ex.exists) return { error:'taken' }; }catch(e){}
    try{
      await clinicRef().set({ ownerUid: fbUser.uid, createdAt: new Date().toISOString(), migrationVersion: 4, labsMigrated: true, docsMigrated: true, servicesDocs: true });
    }catch(e){ console.error(e); return { error:'taken' }; }
    const me = { id: fbUser.uid, uid: fbUser.uid, name: displayName, email: fbUser.email, role:'manager', linkedDoctor:'', approved: isSup ? undefined : 'pending' };
    memberMode = true; docMode = true; servicesInDocs = true; labsSnap = {}; membersSnap = {};
    users = [me]; currentUser = me;
    const saved = await saveUsers();
    if(!saved) return { error:'failed' };
    await registerClinicForApproval(fbUser.uid, clinicCode, rawName, displayName, fbUser.email, isSup);
    return { user: me };
  }

  async function resumeSession(fbUser){
    if(authBusy) return;
    dzMark('resume:start');
    let code = '';
    try{ const r = await window.storage.get(PERSONAL_KEY, false); code = r ? r.value : ''; }catch(e){ code = ''; }
    if(!code){ showAuthScreen('login', fbUser.email||''); return; }
    clinicCode = code;
    buildKeys();
    const me = await establishMembership(fbUser);
    dzMark('resume:member');
    if(!me){ showAuthScreen('login', fbUser.email||''); return; }
    await finishLogin(me);
  }

  async function handleAuthSubmit(){
    const clinicNameRaw = document.getElementById('authClinicName').value;
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    const name = document.getElementById('authName').value.trim();
    const errEl = document.getElementById('authError');
    errEl.textContent = '';
    const sanitized = sanitizeClinicCode(clinicNameRaw);
    if(!sanitized){ errEl.textContent = 'اكتب اسم العيادة'; return; }
    if(!email || !password){ errEl.textContent = 'اكتب البريد الإلكتروني وكلمة المرور'; return; }
    if(authMode==='signup' && !name){ errEl.textContent = 'اكتب اسمك'; return; }
    if(authMode==='signup' && !document.getElementById('authConsentCheck').checked){
      errEl.textContent = 'لازم توافق على الشروط وسياسة الخصوصية الأول';
      return;
    }
    // الحد الأدنى ٨ أحرف للحساب الجديد بس — الدخول بحساب موجود مش بيتأثر
    if(authMode==='signup' && password.length < 8){
      errEl.textContent = 'كلمة المرور لازم ٨ أحرف على الأقل';
      return;
    }

    clinicCode = sanitized;
    buildKeys();
    const btn = document.getElementById('authSubmitBtn');
    btn.disabled = true;
    authBusy = true;
    try{
      let me = null;
      if(authMode==='signup'){
        const cred = await __auth.createUserWithEmailAndPassword(email, password);
        const res = await createClinicAsOwner(cred.user, name, clinicNameRaw);
        if(res.error){
          try{ await cred.user.delete(); }catch(e){ try{ await __auth.signOut(); }catch(_){} }
          errEl.textContent = res.error==='taken'
            ? 'اسم العيادة ده مستخدم بالفعل. لو عيادتك موجودة اطلب من مديرها يضيفك من تبويب "المستخدمون"، أو اختار اسم تاني.'
            : 'تعذر إنشاء العيادة، حاول تاني.';
          return;
        }
        me = res.user;
      } else {
        const cred = await __auth.signInWithEmailAndPassword(email, password);
        me = await establishMembership(cred.user);
        if(!me){
          errEl.textContent = `الحساب ده مش مسجل في عيادة "${clinicNameRaw.trim()}". تأكد من اسم العيادة، أو اطلب من المدير يضيفك.`;
          return;
        }
      }
      await finishLogin(me, authMode==='signup' ? 'إنشاء حساب وعيادة جديدة' : 'تسجيل دخول');
    }catch(err){
      console.error(err);
      errEl.textContent = firebaseErrorMessage(err);
    }finally{
      setTimeout(()=>{ authBusy = false; }, 1500);
      btn.disabled = false;
    }
  }
  document.getElementById('authSubmitBtn').addEventListener('click', handleAuthSubmit);
  ['authClinicName','authName','authEmail','authPassword'].forEach(id=>{
    const el = document.getElementById(id);
    if(el) el.addEventListener('keydown', e=>{ if(e.key==='Enter'){ e.preventDefault(); handleAuthSubmit(); } });
  });
  document.getElementById('authForgotPassword').addEventListener('click', async ()=>{
    const email = document.getElementById('authEmail').value.trim();
    const errEl = document.getElementById('authError');
    if(!email){ errEl.textContent = 'اكتب بريدك الإلكتروني الأول'; return; }
    try{ await __auth.sendPasswordResetEmail(email); toast('اتبعت لينك تصفير كلمة المرور على بريدك'); }
    catch(err){ errEl.textContent = firebaseErrorMessage(err); }
  });

  // ---------- Switch clinic (same logged-in account) ----------
  async function enterClinic(){
    const val = document.getElementById('clinicCodeInput').value;
    const sanitized = sanitizeClinicCode(val);
    const errEl = document.getElementById('clinicSwitchError');
    errEl.textContent = '';
    if(!sanitized){ errEl.textContent = 'اكتب اسم عيادة صحيح'; return; }
    const fbUser = __auth.currentUser;
    if(!fbUser){ errEl.textContent = 'لازم تسجل دخول الأول'; return; }
    const prev = { code: clinicCode, mode: memberMode, labsSnap, membersSnap };
    clinicCode = sanitized;
    buildKeys();
    let me = await establishMembership(fbUser);
    if(!me){
      if(isSupEmail(fbUser.email)){
        clinicCode = prev.code; buildKeys(); memberMode = prev.mode; labsSnap = prev.labsSnap; membersSnap = prev.membersSnap;
        errEl.textContent = 'العيادة دي مش موجودة — استخدم تاب «العيادات» لإنشاء عيادة جديدة وحساب مديرها';
        return;
      }
      const res = await createClinicAsOwner(fbUser, currentUser?currentUser.name:fbUser.email, val);
      if(res.error){
        clinicCode = prev.code; buildKeys(); memberMode = prev.mode; labsSnap = prev.labsSnap; membersSnap = prev.membersSnap;
        errEl.textContent = 'معندكش صلاحية في العيادة دي — لازم مديرها يضيفك من تبويب "المستخدمون"';
        return;
      }
      me = res.user;
    }
    stopRealtimeSync();
    await finishLogin(me, 'تبديل العيادة إلى: ' + clinicCode);
  }
  document.getElementById('clinicEnterBtn').addEventListener('click', enterClinic);
  document.getElementById('clinicCodeInput').addEventListener('keydown', e=>{ if(e.key==='Enter') enterClinic(); });
  document.getElementById('switchClinicBtn').addEventListener('click', ()=>{
    document.getElementById('clinicCodeInput').value = clinicCode;
    document.getElementById('clinicSwitchError').textContent = '';
    setAppInert(true);
    document.getElementById('setupScreen').style.display = 'flex';
  });
  document.getElementById('cancelClinicSwitch').addEventListener('click', ()=>{
    document.getElementById('setupScreen').style.display = 'none';
    setAppInert(false);
  });

  let logoutBusy = false;
  async function logout(){
    if(logoutBusy) return;
    logoutBusy = true;
    try{
      // (١) نوقف الـ listeners والمؤقتات ونبدأ كتابات ما قبل الخروج (حضور أوفلاين + سجل النشاط + حذف اشتراك الإشعارات)
      const cleanup = [];
      try{ const p0 = dzStopCollab(); if(p0 && p0.then) cleanup.push(p0); }catch(e){}
      try{ dzCloudBakTried = false; dzPlanLast = 0; }catch(e){}
      try{ if(currentUser) cleanup.push(Promise.resolve(logAction('تسجيل خروج'))); }catch(e){}
      try{ cleanup.push(Promise.resolve(dzPushRemoveDoc())); }catch(e){}
      try{ lockHide(); lockCloseModal(); }catch(e){}
      // (٢) نستنى الكتابات تخلص (بحد أقصى ٣ ث) قبل signOut — من غير ده توكن الدخول بيتشال والكتابات لسه
      // في طابور Firestore المحلي فالسيرفر بيرفضها (في المحاكي بتظهر كخطأ 400 وقت الخروج)
      await Promise.race([
        Promise.all(cleanup.map(p=>Promise.resolve(p).catch(()=>{}))),
        new Promise(r=>setTimeout(r, 3000))
      ]);
      currentUser = null;
      if(inactivityTimer) clearTimeout(inactivityTimer);
      document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach(b=>b.classList.remove('active'));
      stopRealtimeSync();
      detachDocs(); docMode = false; servicesInDocs = false;
      try{ if(dzFastAuth) await dzFastAuth.signOut(); }catch(e){}
      try{ await __auth.signOut(); }catch(e){}
      showAuthScreen('login');
    } finally {
      logoutBusy = false;
    }
  }

  __auth.onAuthStateChanged(async function(fbUser){
    if(fbUser){
      await resumeSession(fbUser);
    } else {
      if(!authBusy) showAuthScreen('login');
    }
  });

  function applyRolePermissions(){
    if(!currentUser) return;
    const allowed = allowedTabs();
    document.querySelectorAll('.tab-btn').forEach(b=>{
      b.style.display = allowed.includes(b.dataset.view) ? '' : 'none';
    });
    const activeView = document.querySelector('.view.active');
    const activeName = activeView ? activeView.id.replace('view-','') : '';
    const orderedNames = Array.from(document.querySelectorAll('.tab-btn')).map(b=>b.dataset.view);
    const targetTab = pickTabToShow(allowed, activeName, orderedNames);
    if(targetTab) switchTab(targetTab);

    const banner = document.getElementById('pendingBanner');
    document.body.classList.toggle('sup-view', !!currentUser.supervisorView);
    if(currentUser.supervisorView){
      banner.style.display = 'block';
      banner.textContent = '👁️ وضع المتابعة — بتشوف بيانات العيادة «' + clinicCode + '» للقراءة فقط. مش هتقدر تعدّل حاجة هنا. ارجع لتاب «العيادات» عشان تفتح عيادة تانية أو ترجع لعيادتك.';
    } else if(currentUser.role==='manager' && currentUser.approved && currentUser.approved!=='approved'){
      banner.style.display = 'block';
      banner.textContent = currentUser.approved==='rejected'
        ? '⛔ طلب تسجيل عيادتك اترفض من المشرف العام. تقدر تظبط الأطباء والمعامل والأسعار، بس مش هتقدر تشوف الدخل أو الحالات لحد ما يتم قبولك.'
        : '⏳ عيادتك قيد المراجعة من المشرف العام. تقدر تظبط الأطباء والمعامل والأسعار دلوقتي، وهتقدر تشوف الدخل والحالات أول ما يتم القبول.';
    } else {
      banner.style.display = 'none';
    }

    const userEl = document.getElementById('topbarUser');
    userEl.style.display = 'flex';
    const bellHtml = currentUser.role==='manager' ? `<button id="notifBellBtn">🔔<span id="notifBadge" class="notif-badge" style="display:none;"></span></button>` : '';
    const isSup = currentUser.email && currentUser.email.toLowerCase()===SUPERVISOR_EMAIL;
    userEl.innerHTML = `أهلاً، <b>${escapeHtml(currentUser.name)}</b> · ${ROLE_LABEL[currentUser.role]}${isSup?' · <b>مشرف عام</b>':''} ${bellHtml} <button id="lockAppBtn" title="قفل التطبيق على الجهاز ده">🔒 قفل</button> <button id="lockSettingsBtn" title="إعدادات قفل التطبيق">⚙️</button> <button id="logoutAllBtn" title="تسجيل الخروج من كل الأجهزة التانية">🚪 خروج من الأجهزة</button> <button id="logoutBtn">تسجيل خروج</button>`;
    document.getElementById('logoutBtn').addEventListener('click', logout);
    document.getElementById('logoutAllBtn').addEventListener('click', ()=> dzLogoutAllDevices());
    const lockBtn = document.getElementById('lockAppBtn');
    if(lockBtn) lockBtn.addEventListener('click', ()=>{ const rec = lockRead(); if(rec && rec.bioId) lockNow(); else openLockModal(); });
    const lockSetBtn = document.getElementById('lockSettingsBtn');
    if(lockSetBtn) lockSetBtn.addEventListener('click', openLockModal);
    if(isSup) refreshApprovalsBadge();
    if(currentUser.role==='manager'){
      document.getElementById('notifBellBtn').addEventListener('click', ()=> switchTab('notifications'));
      renderNotifBadge();
    }

    document.getElementById('switchClinicBtn').style.display = (currentUser.role==='manager' || isSupEmail(currentUser.email)) ? '' : 'none';
    document.getElementById('scanDupBtn').style.display = currentUser.role==='manager' ? '' : 'none';

    const fDoctor = document.getElementById('fDoctor');
    const filterDoctor = document.getElementById('filterDoctor');
    if(currentUser.role==='doctor' && currentUser.linkedDoctor){
      fDoctor.value = currentUser.linkedDoctor;
      fDoctor.disabled = true;
      filterDoctor.value = currentUser.linkedDoctor;
      filterDoctor.disabled = true;
    } else {
      fDoctor.disabled = false;
      filterDoctor.disabled = false;
    }

    document.getElementById('exportBtn').style.display = currentUser.role==='manager' ? '' : 'none';
    document.getElementById('monthImageBtn').style.display = currentUser.role==='manager' ? '' : 'none';

    try{ renderActiveView(); }catch(e){ renderDashboard(); }
    try{ dzCollabAfterPerms(); }catch(e){}
  }

  // ---------- Users management (manager only) ----------
  document.getElementById('newUserRole').addEventListener('change', function(){
    const wrap = document.getElementById('newUserLinkWrap');
    wrap.style.display = this.value==='doctor' ? 'block' : 'none';
    const labWrap = document.getElementById('newUserLabWrap');
    labWrap.style.display = this.value==='lab' ? 'block' : 'none';
    if(this.value==='lab'){
      document.getElementById('newUserLabSelect').innerHTML = '<option value="">اختار المعمل</option>' + labsData.labs.map(l=>`<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('');
    }
    if(this.value==='doctor'){
      const sel = document.getElementById('newUserLinkDoctor');
      sel.innerHTML = '<option value="">اربط باسم طبيب (اختياري)</option>' + doctorNames().map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    }
  });
  document.getElementById('saveClinicNameBtn').addEventListener('click', async ()=>{
    settings.clinicName = document.getElementById('clinicNameInput').value.trim();
    await saveSettings();
    toast('تم حفظ اسم العيادة');
  });

  // ---------- Backup / restore (كل الأقسام + الحجوزات الجديدة) ----------
  function dzBackupObject(){
    return {
      exportedAt: new Date().toISOString(),
      clinicCode,
      backupVersion: 3, appBuild: (typeof CURRENT_BUILD!=='undefined' ? CURRENT_BUILD : ''),
      entries, doctors, patients, settings, labsData, services, adjustments,
      expenses, inventoryItems, inventoryTx, treatmentPlans, notifications, auditLog, priceHistory, visits,
      queue, pkgList, instructions, approvalReqs,
      users: users.map(u=>({ id:u.id, name:u.name, role:u.role, linkedDoctor:u.linkedDoctor, pin:'' }))
    };
  }
  const AUTO_BAK_KEY = 'dz_autobak_' + clinicCode;
  function dzSaveAutoBackup(){
    try{
      const j = JSON.stringify(dzBackupObject());
      if(j.length > 4000000) return false;          // مساحة localStorage محدودة
      localStorage.setItem(AUTO_BAK_KEY, JSON.stringify({ at: new Date().toISOString(), data: JSON.parse(j) }));
      return true;
    }catch(e){ return false; }
  }
  let dzAutoBakTried = false;
  function dzAutoBackupDaily(){
    if(dzAutoBakTried) return; dzAutoBakTried = true;
    try{
      const cur = JSON.parse(localStorage.getItem(AUTO_BAK_KEY) || 'null');
      if(cur && cur.at && String(cur.at).slice(0,10) === govToday()) return;
      dzSaveAutoBackup();
    }catch(e){}
  }
  function dzAutoBakInfo(){
    const b = document.getElementById('restoreAutoBtn');
    if(!b) return;
    try{
      const cur = JSON.parse(localStorage.getItem(AUTO_BAK_KEY) || 'null');
      if(cur && cur.data){ b.style.display = ''; b.textContent = '↩ استعادة آخر نسخة تلقائية (' + String(cur.at||'').slice(0,10) + ')'; }
      else b.style.display = 'none';
    }catch(e){ b.style.display = 'none'; }
  }
  async function dzApplyBackup(data){
    entries = data.entries || [];
    doctors = data.doctors || [];
    patients = data.patients || [];
    settings = data.settings || { me:'' };
    labsData = data.labsData || { labs:[], items:[], work:[], invoices:[], payments:[] };
    if(!labsData.invoices) labsData.invoices = [];
    if(!labsData.payments) labsData.payments = [];
    services = data.services || [];
    adjustments = data.adjustments || [];
    if(Array.isArray(data.expenses)) expenses = data.expenses;
    if(Array.isArray(data.inventoryItems)) inventoryItems = data.inventoryItems;
    if(Array.isArray(data.inventoryTx)) inventoryTx = data.inventoryTx;
    if(Array.isArray(data.treatmentPlans)) treatmentPlans = data.treatmentPlans;
    if(Array.isArray(data.notifications)) notifications = data.notifications;
    if(Array.isArray(data.auditLog)) auditLog = data.auditLog;
    if(Array.isArray(data.priceHistory)) priceHistory = data.priceHistory;
    if(Array.isArray(data.visits)) visits = data.visits;
    if(Array.isArray(data.queue)) queue = data.queue;
    if(Array.isArray(data.pkgList)) pkgList = data.pkgList;
    if(Array.isArray(data.instructions)) instructions = data.instructions;
    if(Array.isArray(data.approvalReqs)) approvalReqs = data.approvalReqs;
    const results = [
      await saveEntries(), await saveDoctors(), await savePatients(), await saveSettings(),
      await saveLabs({ noReload:true }), await saveServices(), await saveAdjustments(),
      await saveExpenses(), await saveInventoryItems(), await saveInventoryTx(), await saveTreatmentPlans(), await saveNotifications(),
      await saveColl('audit', true), await savePriceHistory(), await saveVisits(),
      await saveQueue(), await savePkgs(), await saveInstructions(), await saveApprovalReqs()
    ];
    renderAll();
    document.getElementById('topbarSub').textContent = 'عدد العمليات المسجلة: ' + entries.length;
    return results;
  }
  // ---------- الخروج من كل الأجهزة (sessionEpoch على مستند العضو) ----------
  function dzSessKey(uid){ return 'dz_sess_' + clinicCode + '_' + uid; }
  function dzSessionAccept(me){
    try{
      if(!me) return;
      const uid = me.uid || me.id;
      if(!uid) return;
      localStorage.setItem(dzSessKey(uid), String(Number(me.sessionEpoch) || 0));
    }catch(e){}
  }
  function dzSessionStale(me){
    try{
      if(!me) return false;
      const uid = me.uid || me.id;
      const raw = localStorage.getItem(dzSessKey(uid));
      if(raw === null) return false;
      return (Number(me.sessionEpoch) || 0) > (Number(raw) || 0);
    }catch(e){ return false; }
  }
  function dzSessionKickIfStale(me){
    if(!me || !currentUser) return false;
    if(!dzSessionStale(me)) return false;
    try{ toast('تم تسجيل الخروج من هذا الجهاز من جهاز آخر'); }catch(e){}
    setTimeout(()=>{ try{ logout(); }catch(e){} }, 500);
    return true;
  }
  async function dzLogoutAllDevices(targetUid, targetName){
    if(!currentUser) return false;
    const uid = targetUid || currentUser.uid || currentUser.id;
    if(!uid) return false;
    if(!memberMode){ toast('الخروج من كل الأجهزة متاح بعد ترحيل العيادة للنظام الجديد'); return false; }
    const selfUid = currentUser.uid || currentUser.id;
    const isSelf = (selfUid === uid);
    if(!isSelf && currentUser.role !== 'manager'){ toast('دي صلاحية المدير بس'); return false; }
    const u = users.find(x=>x.uid===uid || x.id===uid);
    const label = targetName || (u && u.name) || 'المستخدم';
    if(!isSelf && !confirm('تسجيل خروج "' + label + '" من كل الأجهزة؟')) return false;
    const curEpoch = Number((u && u.sessionEpoch) || (isSelf ? currentUser.sessionEpoch : 0) || 0);
    const next = curEpoch + 1;
    try{
      await clinicRef().collection('members').doc(uid).update({ sessionEpoch: next });
    }catch(e){
      console.error('logout all', e);
      toast('تعذر تسجيل الخروج من كل الأجهزة — راجع الصلاحيات');
      return false;
    }
    if(u) u.sessionEpoch = next;
    if(isSelf){
      currentUser.sessionEpoch = next;
      dzSessionAccept({ uid: selfUid, sessionEpoch: next });
      if(membersSnap[uid]){ try{ membersSnap[uid] = JSON.stringify(cleanJson(memberData(Object.assign({}, u || {}, { sessionEpoch: next })))); }catch(e){} }
      toast('تم تسجيل الخروج من كل الأجهزة التانية ✅ (الجهاز ده فاضل مفتوح)');
    } else {
      toast('تم تسجيل خروج ' + label + ' من كل الأجهزة ✅');
    }
    try{ logAction(isSelf ? 'تسجيل الخروج من كل الأجهزة التانية' : ('تسجيل خروج مستخدم من كل الأجهزة: ' + label)); }catch(e){}
    return true;
  }

  // ---------- نسخة احتياطية تلقائية في السحابة (Firestore) ----------
  const CLOUD_BAK_KEEP = 7;
  const CLOUD_BAK_PART = 600000;
  let dzCloudBakTried = false;
  function dzCloudBakCol(){ return clinicRef().collection('backups'); }
  function dzCloudBakInfoKey(){ return 'dz_cloudbak_' + clinicCode; }
  function dzCloudBakCanUse(){ return !!(currentUser && currentUser.role === 'manager' && memberMode && docMode && !currentUser.supervisorView && !(currentUser.approved && currentUser.approved !== 'approved')); }
  async function dzCloudBackupRun(silent){
    if(!currentUser || currentUser.role !== 'manager'){ if(!silent) toast('النسخة السحابية من صلاحية المدير'); return false; }
    if(!memberMode || !docMode){ if(!silent) toast('النسخ السحابي بيتفعّل بعد ترحيل العيادة للنظام الجديد'); return false; }
    if(currentUser.approved && currentUser.approved !== 'approved'){ if(!silent) toast('النسخ السحابي بيتفعّل بعد موافقة المشرف على العيادة'); return false; }
    try{
      if(!silent) toast('جاري تجهيز النسخة السحابية…');
      const json = JSON.stringify(dzBackupObject());
      const parts = [];
      for(let i=0;i<json.length;i+=CLOUD_BAK_PART) parts.push(json.slice(i, i + CLOUD_BAK_PART));
      if(parts.length > 60){ toast('حجم البيانات أكبر من حدود النسخة السحابية'); return false; }
      const id = govToday();
      const col = dzCloudBakCol();
      const nowIso = new Date().toISOString();
      const metaRef = col.doc(id);
      const partsCol = metaRef.collection('parts');
      let prevParts = 0;
      try{ const old = await partsCol.get(); prevParts = old.size; }catch(e){}
      for(let i=0;i<parts.length;i++){
        await partsCol.doc(String(i)).set({ i, data: parts[i] });
      }
      for(let i=parts.length;i<prevParts;i++){
        try{ await partsCol.doc(String(i)).delete(); }catch(e){}
      }
      await metaRef.set({
        date: id, at: nowIso, by: currentUser.name || '', byUid: currentUser.uid || currentUser.id || '',
        size: json.length, parts: parts.length, build: (typeof CURRENT_BUILD !== 'undefined' ? CURRENT_BUILD : ''),
        counts: { entries: entries.length, patients: patients.length, doctors: doctors.length, expenses: expenses.length, users: users.length }
      });
      try{ localStorage.setItem(dzCloudBakInfoKey(), JSON.stringify({ date: id, at: nowIso })); }catch(e){}
      try{
        const snap = await col.get();
        const dates = snap.docs.map(d=>d.id).sort().reverse();
        for(const oldId of dates.slice(CLOUD_BAK_KEEP)){
          const oldParts = await col.doc(oldId).collection('parts').get();
          for(const p of oldParts.docs){ try{ await p.ref.delete(); }catch(e){} }
          try{ await col.doc(oldId).delete(); }catch(e){}
        }
      }catch(e){ console.warn('cloud bak prune', e); }
      if(!silent){
        toast('تم حفظ النسخة السحابية ✅');
        logAction('نسخة احتياطية سحابية يدوية');
      }
      try{ renderCloudBackups(); }catch(e){}
      return true;
    }catch(e){
      console.error('cloud backup', e);
      if(!silent) toast('تعذر حفظ النسخة السحابية — راجع النت والصلاحيات (backups)');
      return false;
    }
  }
  async function dzCloudBackupAuto(){
    if(dzCloudBakTried) return;
    if(!dzCloudBakCanUse()) return;
    dzCloudBakTried = true;
    try{
      const cur = JSON.parse(localStorage.getItem(dzCloudBakInfoKey()) || 'null');
      if(cur && cur.date === govToday() && cur.at && String(cur.at).slice(0,10) === govToday()) return;
    }catch(e){}
    const ok = await dzCloudBackupRun(true);
    if(!ok) dzCloudBakTried = false;
  }
  async function renderCloudBackups(){
    const info = document.getElementById('cloudBackupInfo');
    const box = document.getElementById('cloudBackupList');
    if(!box) return;
    if(!currentUser || currentUser.role !== 'manager' || currentUser.supervisorView){ box.innerHTML = ''; if(info) info.style.display = 'none'; return; }
    if(info){
      info.style.display = '';
      info.textContent = 'النسخة السحابية التلقائية بتتحفظ مرة كل يوم على السحابة (آخر ' + CLOUD_BAK_KEEP + ' نسخ) وتفضل حتى لو الجهاز ضاع.';
    }
    if(!memberMode || !docMode){ box.innerHTML = '<div class="empty-note">النسخ السحابي بيتفعّل بعد ترحيل العيادة للنظام الجديد.</div>'; return; }
    try{
      const snap = await dzCloudBakCol().get();
      const list = snap.docs.map(d=>Object.assign({ id:d.id }, d.data())).sort((a,b)=>String(b.id).localeCompare(String(a.id))).slice(0, CLOUD_BAK_KEEP);
      if(info && list.length) info.textContent = 'آخر نسخة سحابية: ' + String(list[0].at||'').slice(0,16).replace('T',' ') + ' · متاح ' + list.length + ' نسخة (آخر ' + CLOUD_BAK_KEEP + ' نسخ).';
      if(!list.length){ box.innerHTML = ''; return; }
      box.innerHTML = list.map(b=>`<div class="doc-list-row" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--line);border-radius:10px;margin-top:6px;">
        <div><b>${escapeHtml(String(b.date||b.id))}</b><div class="stat-sub">${escapeHtml(String(b.at||'').slice(0,16).replace('T',' '))} · ${fmt((b.counts && b.counts.entries) || 0)} عملية · ${fmt(Math.round((Number(b.size)||0)/1024))} ك.ب</div></div>
        <button class="btn-mini cloud-bak-restore" data-id="${escapeHtml(String(b.id))}">↩ استعادة</button>
      </div>`).join('');
      box.querySelectorAll('.cloud-bak-restore').forEach(btn=>{
        btn.addEventListener('click', ()=> dzCloudBackupRestore(btn.dataset.id));
      });
    }catch(e){
      console.warn('cloud bak list', e);
      if(info) info.textContent = 'تعذر قراءة النسخ السحابية — راجع الصلاحيات (backups)';
      box.innerHTML = '';
    }
  }
  async function dzCloudBackupRestore(id){
    if(!currentUser || currentUser.role !== 'manager'){ toast('الاستعادة من صلاحية المدير'); return; }
    if(!confirm('استعادة النسخة السحابية بتاعة ' + id + '؟ البيانات الحالية هتتستبدل بالنسخة دي.')) return;
    try{
      toast('جاري تحميل النسخة السحابية…');
      const metaRef = dzCloudBakCol().doc(id);
      const metaSnap = await metaRef.get();
      if(!metaSnap.exists){ toast('النسخة مش موجودة'); return; }
      const meta = metaSnap.data() || {};
      const parts = [];
      const n = Number(meta.parts) || 0;
      for(let i=0;i<n;i++){
        const ps = await metaRef.collection('parts').doc(String(i)).get();
        if(!ps.exists){ toast('النسخة ناقصة — جزء مفقود'); return; }
        parts.push(String(ps.data().data || ''));
      }
      const data = JSON.parse(parts.join(''));
      if(!data || !Array.isArray(data.entries) || !Array.isArray(data.doctors)){ toast('النسخة السحابية غير صالحة'); return; }
      const safetyOk = dzSaveAutoBackup();
      const results = await dzApplyBackup(data);
      if(results.some(r=>!r)) toast('الاستعادة ما كملتش بالكامل — بعض الأقسام ما اتحفظتش');
      else toast('تم استعادة النسخة السحابية ✅' + (safetyOk ? ' — نسخة أمان محلية محفوظة' : ''));
      logAction('استعادة نسخة احتياطية سحابية (' + id + ')');
    }catch(e){
      console.error('cloud restore', e);
      toast('تعذر استعادة النسخة السحابية');
    }
  }
  const cloudBackupBtnEl = document.getElementById('cloudBackupBtn');
  if(cloudBackupBtnEl) cloudBackupBtnEl.addEventListener('click', ()=> dzCloudBackupRun(false));

  document.getElementById('backupBtn').addEventListener('click', ()=>{
    const backup = dzBackupObject();
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type:'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Dental-Zone-Backup-${clinicCode}-${govToday()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('تم تنزيل النسخة الاحتياطية');
    logAction('تنزيل نسخة احتياطية كاملة');
  });

  document.getElementById('restoreFile').addEventListener('change', function(){
    const file = this.files[0];
    if(!file) return;
    const inputEl = this;
    const reader = new FileReader();
    reader.onload = async function(ev){
      try{
        const data = JSON.parse(ev.target.result);
        if(!data || !Array.isArray(data.entries) || !Array.isArray(data.doctors)){
          toast('الملف مش نسخة احتياطية صحيحة'); inputEl.value=''; return;
        }
        const ok = confirm('هتستبدل بيانات العيادة الحالية (الإيصالات والأطباء والمرضى والمعامل والمصروفات والمخزن وخطط العلاج والحجوزات…) بالنسخة دي. المستخدمين وحساباتهم هتفضل زي ما هي. الأقسام اللي مش موجودة في النسخة (نسخ قديمة) مش هتتغيّر. متأكد؟');
        if(!ok){ inputEl.value=''; return; }
        const safetyOk = dzSaveAutoBackup();           // نسخة أمان تلقائية قبل الاستبدال
        const results = await dzApplyBackup(data);
        if(results.some(r=>!r)){ toast('الاستعادة ما كملتش بالكامل — بعض الأقسام ما اتحفظتش. راجع الاتصال وحاول تاني'); }
        else toast('تم استعادة النسخة الاحتياطية بنجاح' + (safetyOk ? ' — النسخة القديمة محفوظة كنسخة أمان' : ''));
        logAction('استعادة نسخة احتياطية من ملف' + (safetyOk ? ' (اتعملت نسخة أمان تلقائية)' : ''));
      }catch(err){ console.error(err); toast('تعذر قراءة الملف، تأكد إنه ملف نسخة احتياطية صحيح'); }
      inputEl.value = '';
    };
    reader.readAsText(file);
  });

  const restoreAutoBtnEl = document.getElementById('restoreAutoBtn');
  if(restoreAutoBtnEl) restoreAutoBtnEl.addEventListener('click', async ()=>{
    let saved = null;
    try{ saved = JSON.parse(localStorage.getItem(AUTO_BAK_KEY) || 'null'); }catch(e){}
    if(!saved || !saved.data || !Array.isArray(saved.data.entries)){ toast('مفيش نسخة تلقائية محفوظة على الجهاز ده'); return; }
    const when = String(saved.at||'').slice(0,16).replace('T',' ');
    if(!confirm('هترجع البيانات لآخر نسخة تلقائية محفوظة على الجهاز (' + when + '). البيانات الحالية هتتستبدل. متأكد؟')) return;
    const results = await dzApplyBackup(saved.data);
    if(results.some(r=>!r)) toast('الاستعادة ما كملتش بالكامل — بعض الأقسام ما اتحفظتش. راجع الاتصال وحاول تاني');
    else toast('تم استعادة آخر نسخة تلقائية ✅');
    logAction('استعادة آخر نسخة أمان تلقائية (' + when + ')');
  });
  document.getElementById('addUserBtn').addEventListener('click', async ()=>{
    const name = document.getElementById('newUserName').value.trim();
    let email = document.getElementById('newUserEmail').value.trim();
    const password = document.getElementById('newUserPassword').value;
    const role = document.getElementById('newUserRole').value;
    const linkedDoctor = document.getElementById('newUserLinkDoctor').value;
    const labId = document.getElementById('newUserLabSelect').value;
    const errEl = document.getElementById('newUserError');
    errEl.textContent = '';
    if(!name){ errEl.textContent = 'اكتب اسم المستخدم'; return; }
    if(currentUser.supervisorView){ errEl.textContent = 'وضع المتابعة — القراءة فقط'; return; }
    if(currentUser.approved && currentUser.approved!=='approved'){ errEl.textContent = 'إضافة المستخدمين بتتفعّل بعد موافقة المشرف على العيادة'; return; }
    if(role==='lab'){
      if(!memberMode){ errEl.textContent = 'حسابات المعامل محتاجة ترحيل العيادة لنظام الأمان الجديد الأول (الزرار فوق)'; return; }
      if(!labId){ errEl.textContent = 'اختار المعمل'; return; }
    }
    if(role==='manager' && !email){ errEl.textContent = 'لازم بريد إلكتروني حقيقي لحساب مدير (عشان تصفير كلمة المرور لو نسيها)'; return; }
    if(!password || password.length<6){ errEl.textContent = 'كلمة المرور لازم ٦ أحرف على الأقل'; return; }
    let autoGenerated = false;
    if(!email){
      email = `${sanitizeClinicCode(name).toLowerCase() || genId()}.${clinicCode}@staff.dentalzone.local`;
      autoGenerated = true;
    }
    const btn = document.getElementById('addUserBtn');
    btn.disabled = true;
    try{
      // بيتعمل على تطبيق ثانوي منفصل عشان متسجّلش خروج المدير الحالي
      const sAuth = __dzSecondaryAuth();
      const cred = await sAuth.createUserWithEmailAndPassword(email, password);
      const newUid = cred.user.uid;
      await sAuth.signOut();
      users.push({ id: newUid, uid: newUid, name, email, autoEmail: autoGenerated, role, linkedDoctor: role==='doctor'?linkedDoctor:'', labId: role==='lab'?labId:'', createdAt: new Date().toISOString() });
      const savedOk = await saveUsers();
      if(!savedOk){ users = users.filter(u=>u.uid!==newUid); throw new Error('members-save-failed'); }
      document.getElementById('newUserName').value='';
      document.getElementById('newUserEmail').value='';
      document.getElementById('newUserPassword').value='';
      renderUsers();
      toast(autoGenerated ? 'تمت الإضافة — استخدم كلمة المرور اللي حطيتها للدخول باسمه' : 'تمت إضافة المستخدم');
      logAction(`إضافة مستخدم جديد: ${name} (${ROLE_LABEL[role]})`);
    }catch(err){
      console.error(err);
      errEl.textContent = firebaseErrorMessage(err);
    }
    btn.disabled = false;
  });

  function renderNotifBadge(){
    const badge = document.getElementById('notifBadge');
    if(!badge) return;
    const unread = notifications.filter(n=>!n.read).length;
    badge.style.display = unread ? 'flex' : 'none';
    badge.textContent = unread>99 ? '99+' : unread;
  }
  function renderNotifications(){
    const box = document.getElementById('notifList');
    if(!box) return;
    if(!notifications.length){ box.innerHTML = '<div class="empty-note">لا توجد إشعارات</div>'; return; }
    box.innerHTML = notifications.slice(0,150).map(n=>{
      const d = new Date(n.ts);
      const dateStr = isNaN(d) ? n.ts : d.toLocaleString('ar-EG');
      return `<div class="notif-item ${n.read?'':'unread'}"><div class="n-top"><span>${escapeHtml(dateStr)}</span></div>${escapeHtml(n.message)}</div>`;
    }).join('');
    notifications.forEach(n=>n.read=true);
    saveNotifications();
    renderNotifBadge();
  }
  document.getElementById('markAllReadBtn').addEventListener('click', async ()=>{
    notifications.forEach(n=>n.read=true);
    await saveNotifications();
    renderNotifications();
  });

  async function fetchRegistry(){
    let list = [];
    try{ const s = await __db.collection('platformRegistry').get(); list = s.docs.map(d=>d.data()); }catch(e){ console.warn(e); }
    try{
      const raw = await getClinicKV(PLATFORM_CLINIC_ID, 'clinicRegistry');
      (raw ? JSON.parse(raw) : []).forEach(r=>{ if(!list.some(x=>x.clinicId===r.clinicId)) list.push(r); });
    }catch(e){}
    return list.sort((a,b)=> (b.requestedAt||'') > (a.requestedAt||'') ? 1 : -1);
  }
  async function decideClinicApproval(clinicId, decision){
    if(decision==='pending' && !confirm('ترجّع العيادة لقيد المراجعة؟ هتتوقف عن استخدام البرنامج لحد ما توافق عليها تاني.')) return;
    const registry = await fetchRegistry();
    const entry = registry.find(r=>r.clinicId===clinicId);
    if(!entry) return;
    entry.status = decision;
    try{ await __db.collection('platformRegistry').doc(clinicId).set(cleanJson(entry)); }catch(e){ console.error(e); toast('تعذر حفظ القرار'); return; }
    // المصدر الأساسي دلوقتي: مستند العضوية بتاع المدير
    try{ await __db.collection('clinics').doc(clinicId).collection('members').doc(entry.uid).update({ approved: decision }); }catch(e){ console.warn('member doc not updated', e); }
    // النظام القديم (لسه ما اتحوّلتش)
    try{
      const usersKey = `dz-${clinicId}-users`;
      const raw = await getClinicKV(clinicId, usersKey);
      const clinicUsers = raw ? JSON.parse(raw) : [];
      const mgr = clinicUsers.find(u=>u.uid===entry.uid);
      if(mgr){ mgr.approved = decision; await setClinicKV(clinicId, usersKey, JSON.stringify(clinicUsers)); }
    }catch(e){ console.warn(e); }
    toast(decision==='approved' ? 'تم قبول العيادة' : (decision==='rejected' ? 'تم رفض العيادة' : 'رجعت لقيد المراجعة'));
    logAction(`${decision==='approved'?'قبول':(decision==='rejected'?'رفض':'إرجاع')} عيادة: ${entry.clinicName}`);
    renderApprovals();
    refreshApprovalsBadge();
  }

  async function refreshApprovalsBadge(){
    const badge = document.getElementById('approvalsBadge');
    if(!badge) return;
    const registry = await fetchRegistry();
    const pending = registry.filter(r=>r.status==='pending').length;
    badge.style.display = pending ? 'inline-flex' : 'none';
    badge.textContent = pending>99 ? '99+' : pending;
  }

  async function renderApprovals(){
    const box = document.getElementById('approvalsList');
    if(!box) return;
    box.innerHTML = '<div class="empty-note">جاري التحميل…</div>';
    const registry = await fetchRegistry();
    if(!registry.length){ box.innerHTML = '<div class="empty-note">لا توجد عيادات مسجلة بعد</div>'; return; }
    const statusLabel = { pending:'قيد المراجعة', approved:'مقبولة', rejected:'مرفوضة' };
    const cardHtml = (r, decided)=>{
      const d = new Date(r.requestedAt);
      const dateStr = isNaN(d) ? r.requestedAt : d.toLocaleString('ar-EG');
      return `
        <div class="approval-card">
          <div style="font-weight:900;font-size:14.5px;">${escapeHtml(r.clinicName)}</div>
          <div class="stat-sub" style="margin-top:4px;">المدير: ${escapeHtml(r.managerName)} · ${escapeHtml(r.managerEmail)}</div>
          <div class="stat-sub">تاريخ التسجيل: ${escapeHtml(dateStr)}</div>
          <div class="approval-status ${r.status}">${statusLabel[r.status]||r.status}</div>
          <div class="approval-actions">
            ${decided
              ? `<button class="approve-btn" data-cid="${escapeHtml(r.clinicId)}" data-decision="pending">↩ رجّع لقيد المراجعة</button>`
              : `<button class="approve-btn" data-cid="${escapeHtml(r.clinicId)}" data-decision="approved">✓ قبول</button>
                 <button class="reject-btn" data-cid="${escapeHtml(r.clinicId)}" data-decision="rejected">✕ رفض</button>`}
          </div>
        </div>
      `;
    };
    const pend = registry.filter(r=>r.status==='pending');
    const done = registry.filter(r=>r.status!=='pending');
    box.innerHTML = `<div class="stat-sub" style="margin-bottom:10px;">مستنية المراجعة: <b>${pend.length}</b> · تمت مراجعتها: <b>${done.length}</b></div>`
      + (pend.length ? pend.map(r=>cardHtml(r,false)).join('')
                     : '<div class="empty-note">مفيش عيادات مستنية مراجعة دلوقتي — اللي قبلتها أو رفضتها تحت في «عيادات تمت مراجعتها»</div>')
      + (done.length ? `<div class="import-step" style="margin-top:14px;"><h3>🗂️ عيادات تمت مراجعتها (${done.length})</h3>${done.map(r=>cardHtml(r,true)).join('')}</div>` : '');
    box.querySelectorAll('.approve-btn, .reject-btn').forEach(btn=>{
      btn.addEventListener('click', ()=> decideClinicApproval(btn.dataset.cid, btn.dataset.decision));
    });
  }


  // ---------- تاب العيادات (المشرف العام): متابعة كل العيادات + إنشاء عيادة وحساب مديرها ----------
  function renderClinics(){
    const box = document.getElementById('clinicsList');
    if(!box) return;
    box.innerHTML = '<div class="empty-note">جاري التحميل…</div>';
    fetchRegistry().then(async registry=>{
      if(!registry.length){ box.innerHTML = '<div class="empty-note">لا توجد عيادات مسجلة بعد — أنشئ أول عيادة من الفورم فوق</div>'; return; }
      const counts = {};
      await Promise.all(registry.slice(0,80).map(async r=>{
        try{ const s = await __db.collection('clinics').doc(r.clinicId).collection('members').get(); counts[r.clinicId] = s.docs.length; }
        catch(e){ counts[r.clinicId] = null; }
      }));
      const statusLabel = { pending:'⏳ قيد المراجعة', approved:'✅ مقبولة', rejected:'⛔ مرفوضة' };
      const sorted = registry.slice().sort((a,b)=>{
        const pa = a.status==='pending'?0:1, pb = b.status==='pending'?0:1;
        if(pa!==pb) return pa-pb;
        return (b.requestedAt||'') > (a.requestedAt||'') ? 1 : -1;
      });
      const pending = sorted.filter(r=>r.status==='pending').length;
      const cardHtml = r=>{
        const d = new Date(r.requestedAt);
        const dateStr = isNaN(d) ? (r.requestedAt||'') : d.toLocaleString('ar-EG');
        const cnt = counts[r.clinicId];
        return `
          <div class="approval-card">
            <div style="font-weight:900;font-size:14.5px;">${escapeHtml(r.clinicName||r.clinicId)} <span class="stat-sub" style="font-weight:400;">· ${escapeHtml(r.clinicId)}</span></div>
            <div class="stat-sub" style="margin-top:4px;">المدير: ${escapeHtml(r.managerName||'')} · ${escapeHtml(r.managerEmail||'')}</div>
            <div class="stat-sub">تاريخ التسجيل: ${escapeHtml(dateStr)}${(cnt!==null && cnt!==undefined) ? (' · المستخدمون: ' + cnt) : ''}</div>
            <div class="approval-status ${r.status}">${statusLabel[r.status]||r.status}</div>
            <div class="approval-actions">
              <button class="btn-mini gold clinic-open-btn" data-cid="${escapeHtml(r.clinicId)}">👁 فتح ومتابعة</button>
              ${r.status==='pending'
                ? `<button class="approve-btn" data-cid="${escapeHtml(r.clinicId)}" data-decision="approved">✓ قبول</button>
                   <button class="reject-btn" data-cid="${escapeHtml(r.clinicId)}" data-decision="rejected">✕ رفض</button>`
                : (r.status==='approved'
                    ? `<button class="reject-btn" data-cid="${escapeHtml(r.clinicId)}" data-decision="rejected">✕ رفض</button>`
                    : `<button class="approve-btn" data-cid="${escapeHtml(r.clinicId)}" data-decision="approved">✓ قبول</button>`)}
            </div>
          </div>`;
      };
      box.innerHTML = `<div class="stat-sub" style="margin-bottom:10px;">إجمالي العيادات: <b>${registry.length}</b> · مستنية مراجعة: <b>${pending}</b></div>` + sorted.map(cardHtml).join('');
      box.querySelectorAll('.clinic-open-btn').forEach(b=> b.addEventListener('click', ()=> openClinicFollow(b.dataset.cid)));
      box.querySelectorAll('.approve-btn, .reject-btn').forEach(b=> b.addEventListener('click', ()=> decideClinicApproval(b.dataset.cid, b.dataset.decision)));
    }).catch(e=>{ console.error(e); box.innerHTML = '<div class="empty-note">تعذر تحميل العيادات</div>'; });
  }

  async function createClinicBySupervisor(){
    const errEl = document.getElementById('supCreateErr');
    if(errEl) errEl.textContent = '';
    const btn = document.getElementById('supCreateBtn');
    if(!currentUser || !isSupEmail(currentUser.email) || currentUser.supervisorView){ if(errEl) errEl.textContent = 'دي صلاحية المشرف العام بس'; return; }
    const rawName = (document.getElementById('supClinicName').value||'').trim();
    const mgrName = (document.getElementById('supManagerName').value||'').trim();
    const email = (document.getElementById('supManagerEmail').value||'').trim().toLowerCase();
    const password = document.getElementById('supManagerPassword').value||'';
    if(!rawName){ errEl.textContent = 'اكتب اسم العيادة'; return; }
    const code = sanitizeClinicCode(rawName);
    if(!code){ errEl.textContent = 'اكتب اسم عيادة صحيح'; return; }
    if(!mgrName){ errEl.textContent = 'اكتب اسم مدير العيادة'; return; }
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){ errEl.textContent = 'اكتب إيميل صحيح لمدير العيادة'; return; }
    if(password.length < 6){ errEl.textContent = 'كلمة المرور لازم ٦ أحرف على الأقل'; return; }
    btn.disabled = true;
    let uid = null;
    let sAuth = null;
    try{
      // نتأكد إن الاسم مش مستخدم قبل ما نعمل حساب الإيميل
      try{ const ex = await __db.collection('clinics').doc(code).get(); if(ex.exists){ errEl.textContent = 'اسم العيادة ده مستخدم بالفعل — اختار اسم تاني'; return; } }catch(e){}
      try{ const ex = await __db.collection('platformRegistry').doc(code).get(); if(ex.exists){ errEl.textContent = 'اسم العيادة ده مستخدم بالفعل — اختار اسم تاني'; return; } }catch(e){}
      sAuth = __dzSecondaryAuth();
      const cred = await sAuth.createUserWithEmailAndPassword(email, password);
      uid = cred.user.uid;
      await sAuth.signOut();
      const now = new Date().toISOString();
      await __db.collection('clinics').doc(code).set({ ownerUid: uid, createdAt: now, migrationVersion: 4, labsMigrated: true, docsMigrated: true, servicesDocs: true, createdBySupervisor: true });
      await __db.collection('clinics').doc(code).collection('members').doc(uid).set({ uid, name: mgrName, email, role:'manager', linkedDoctor:'', approved:'approved', createdAt: now });
      await __db.collection('platformRegistry').doc(code).set({ clinicId: code, clinicName: rawName, managerName: mgrName, managerEmail: email, uid, requestedAt: now, status:'approved', createdBySupervisor:true });
      document.getElementById('supClinicName').value = '';
      document.getElementById('supManagerName').value = '';
      document.getElementById('supManagerEmail').value = '';
      document.getElementById('supManagerPassword').value = '';
      toast('تم إنشاء عيادة «' + rawName + '» وحساب المدير ✅');
      try{ refreshApprovalsBadge(); }catch(e){}
      renderClinics();
    }catch(err){
      console.error(err);
      // لو الحساب اتعمل وبعدها فشل حفظ العيادة: نمسح الحساب عشان ما يفضلش حساب معلّق
      if(uid && sAuth){
        try{ const c2 = await sAuth.signInWithEmailAndPassword(email, password); try{ await c2.user.delete(); }catch(e){} }catch(e){}
        try{ await sAuth.signOut(); }catch(e){}
      }
      errEl.textContent = firebaseErrorMessage(err);
    }
    btn.disabled = false;
  }

  async function openClinicFollow(clinicId){
    const fbUser = __auth.currentUser;
    if(!fbUser){ toast('سجّل دخول الأول'); return; }
    const code = sanitizeClinicCode(clinicId);
    if(!code) return;
    const prev = { code: clinicCode, mode: memberMode, doc: docMode, svc: servicesInDocs, labs: labsSnap, members: membersSnap };
    stopRealtimeSync();
    clinicCode = code;
    buildKeys();
    const me = await establishMembership(fbUser);
    if(!me){
      clinicCode = prev.code; buildKeys(); memberMode = prev.mode; docMode = prev.doc; servicesInDocs = prev.svc; labsSnap = prev.labs; membersSnap = prev.members;
      toast('تعذر فتح العيادة دي');
      return;
    }
    await finishLogin(me, 'فتح متابعة عيادة: ' + code);
    switchTab('dash');
  }

  const supCreateBtnEl = document.getElementById('supCreateBtn');
  if(supCreateBtnEl) supCreateBtnEl.addEventListener('click', ()=> createClinicBySupervisor());
  ['supClinicName','supManagerName','supManagerEmail','supManagerPassword'].forEach(id=>{
    const el = document.getElementById(id);
    if(el) el.addEventListener('keydown', e=>{ if(e.key==='Enter'){ e.preventDefault(); createClinicBySupervisor(); } });
  });

  function renderAuditLog(){
    const box = document.getElementById('auditList');
    if(!box) return;
    const modSel = document.getElementById('auditModuleFilter');
    const usrSel = document.getElementById('auditUserFilter');
    if(modSel && modSel.options.length<=1){
      GOV_MODULES.forEach(m=>{ const o=document.createElement('option'); o.value=m[0]; o.textContent=m[1]; modSel.appendChild(o); });
    }
    if(usrSel && usrSel.options.length<=1){
      Array.from(new Set(auditLog.map(a=>a.user).filter(Boolean))).forEach(n=>{ const o=document.createElement('option'); o.value=n; o.textContent=n; usrSel.appendChild(o); });
    }
    if(!box.dataset.wired){
      box.dataset.wired = '1';
      ['auditModuleFilter','auditUserFilter','auditFrom','auditTo'].forEach(id=>{
        const el = document.getElementById(id);
        if(el) el.addEventListener('change', renderAuditLog);
      });
      const ex = document.getElementById('auditExportBtn');
      if(ex) ex.addEventListener('click', ()=>{
        const blob = new Blob([JSON.stringify(auditLog,null,2)], {type:'application/json'});
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = 'audit-' + govToday() + '.json'; a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href), 3000);
      });
      const cl = document.getElementById('auditClearFilters');
      if(cl) cl.addEventListener('click', ()=>{
        ['auditModuleFilter','auditUserFilter','auditFrom','auditTo'].forEach(id=>{ const el=document.getElementById(id); if(el) el.value=''; });
        renderAuditLog();
      });
    }
    const mf = modSel ? modSel.value : '', uf = usrSel ? usrSel.value : '';
    const df = (document.getElementById('auditFrom')||{}).value || '', dt = (document.getElementById('auditTo')||{}).value || '';
    const list = auditLog.filter(a=>{
      if(mf && a.module!==mf) return false;
      if(uf && a.user!==uf) return false;
      const day = (a.ts||'').slice(0,10);
      if(df && day < df) return false;
      if(dt && day > dt) return false;
      return true;
    });
    const cnt = document.getElementById('auditCount');
    if(cnt) cnt.textContent = 'عدد الحركات: ' + list.length + ' من ' + auditLog.length;
    if(!list.length){ box.innerHTML = '<div class="empty-note">مفيش حركات مطابقة</div>'; return; }
    box.innerHTML = list.slice(0,200).map(a=>{
      const d = new Date(a.ts);
      const dateStr = isNaN(d) ? a.ts : d.toLocaleString('ar-EG');
      const diff = govDiff(a.before, a.after);
      return `<div class="audit-item">
        <div class="a-top"><span class="a-user">${escapeHtml(a.user||'—')} (${ROLE_LABEL[a.role]||a.role||'—'})</span><span>${escapeHtml(dateStr)}</span></div>
        <div>${escapeHtml(a.action||'')}${a.module?` <span class="gov-tag">${GOV_LABEL[a.module]||a.module}</span>`:''}</div>
        ${a.reason?`<div class="gov-reason">السبب: ${escapeHtml(a.reason)}</div>`:''}
        ${diff?`<details class="gov-diff"><summary>قبل / بعد</summary>${diff}</details>`:''}
      </div>`;
    }).join('');
  }


  // ================= طبقة الإدارة والرقابة (إضافات) =================
  const GOV_MODULES = [
    ['dash','الرئيسية'],['add','إضافة عملية'],['records','السجل'],['expenses','المصروفات'],
    ['patients','المرضى'],['queue','حجوزات العيادة اليومية'],['doctors','الأطباء'],
    ['labs','المعامل'],['prices','الأسعار'],['inventory','المخزن'],['reports','التقارير'],
    ['compare','مقارنات'],['import','استيراد'],['users','المستخدمون'],['audit','سجل المراجعة'],
    ['notifications','التنبيهات'],['chat','شات الفريق'],['labportal','أعمال معملي'],['approvals','الاعتمادات']
  ];
  const GOV_LABEL = (function(){ const o={}; GOV_MODULES.forEach(m=>o[m[0]]=m[1]); return o; })();
  const GOV_LEVEL = { none:0, view:1, edit:2 };
  const GOV_LEVEL_AR = { none:'مخفي', view:'يشوف', edit:'يعدل' };
  const GOV_DAYS = ['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];
  const GOV_KEY_MODULE = { entries:'records', patients:'patients', expenses:'expenses', doctors:'doctors',
    settings:'users', services:'prices', adjustments:'reports', invItems:'inventory', invTx:'inventory',
    plans:'patients', visits:'patients', priceHistory:'prices', labs:'labs', users:'users',
    queue:'queue', instructions:'users' };
  function govToday(){ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
  const GOV_MANAGER_MODULES = ['dash','add','records','expenses','patients','queue','doctors','labs',
    'prices','inventory','reports','compare','import','users','audit','notifications','chat','approvals'];
  function govRoleDefault(u, mod){
    if(!u) return 'none';
    if(u.role==='manager') return GOV_MANAGER_MODULES.indexOf(mod)>=0 ? 'edit' : 'none';
    const t = ROLE_TABS[u.role] || [];
    return t.includes(mod) ? 'edit' : 'none';
  }
  function govBaseLevel(u, mod){
    const p = (u && u.perms) ? u.perms[mod] : null;
    if(p && GOV_LEVEL[p]!==undefined) return p;
    return govRoleDefault(u, mod);
  }
  function govGrant(u, mod){
    if(!u || !Array.isArray(u.grants)) return null;
    const g = u.grants.find(x=>x && x.module===mod);
    if(!g) return null;
    if(g.until && g.until < govToday()) return null;
    return g;
  }
  function govPerm(u, mod){
    if(!u) return 'none';
    if(u.role==='manager' && mod==='users') return 'edit';   // قفل أمان: المدير مايقفلش نفسه بره المستخدمين
    let lvl = GOV_LEVEL[govBaseLevel(u, mod)];
    if(lvl===undefined) lvl = 0;
    const g = govGrant(u, mod);
    if(g){ const gl = GOV_LEVEL[g.level]; if(gl!==undefined && gl>lvl) lvl = gl; }
    return lvl>=2 ? 'edit' : (lvl===1 ? 'view' : 'none');
  }
  function canWrite(mod){ return !!currentUser && govPerm(currentUser, mod)==='edit'; }
  function govModuleForKey(key){
    const tail = String(key||'').split('-').pop();
    return GOV_KEY_MODULE[tail] || '';
  }
  function shiftBlocked(u){
    u = u || currentUser;
    if(!u || !u.shift || !u.shift.on) return false;
    if(u.role==='manager') return false;
    const now = new Date(), day = now.getDay();
    if(Array.isArray(u.shift.days) && u.shift.days.length && u.shift.days.indexOf(day)<0) return true;
    const hm = String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0');
    const from = u.shift.from || '00:00', to = u.shift.to || '23:59';
    if(from <= to) return !(hm>=from && hm<=to);
    return !(hm>=from || hm<=to);
  }
  function govWriteBlocked(mod){
    if(!mod || !currentUser) return '';
    if(currentUser.role==='lab' && (mod==='labs' || mod==='labportal')) return '';   // بوابة المعمل بتكتب في نفسها
    if(govPerm(currentUser, mod)!=='edit') return 'مفيش صلاحية تعديل في «'+(GOV_LABEL[mod]||mod)+'» — كلّم المدير';
    if(shiftBlocked(currentUser)) return 'بره شيفت العمل — القراءة مسموحة والتعديل لأ';
    return '';
  }
  function govRefreshShiftBanner(){
    const el = document.getElementById('govShiftBar');
    if(!el) return;
    if(shiftBlocked(currentUser)){
      el.style.display = 'block';
      el.textContent = '🌙 إنت بره شيفت العمل — التطبيق للقراءة بس دلوقتي.';
    } else { el.style.display = 'none'; }
  }
  // ملخص فرق بسيط للعرض في سجل المراجعة
  function govDiff(before, after){
    if(before===undefined && after===undefined) return '';
    const keys = new Set([].concat(Object.keys(before||{}), Object.keys(after||{})));
    const skip = { id:1, _c:1, createdAt:1, createdBy:1, updatedAt:1 };
    const rows = [];
    keys.forEach(k=>{
      if(skip[k]) return;
      const b = before ? before[k] : undefined, a = after ? after[k] : undefined;
      const bs = (b===undefined||b===null||b==='') ? '—' : (typeof b==='object' ? JSON.stringify(b) : String(b));
      const as = (a===undefined||a===null||a==='') ? '—' : (typeof a==='object' ? JSON.stringify(a) : String(a));
      if(bs!==as) rows.push([k, bs, as]);
    });
    if(!rows.length) return '';
    return rows.map(r=>`<div class="gov-diff-row"><span class="gov-diff-k">${escapeHtml(r[0])}</span><span class="gov-diff-b">${escapeHtml(r[1])}</span><span class="gov-diff-a">${escapeHtml(r[2])}</span></div>`).join('');
  }
  // لوحة صلاحيات الموظف داخل تاب المستخدمون
  function govPermsPanel(u){
    const det = document.createElement('details');
    det.className = 'gov-perms';
    const active = u.grants ? u.grants.filter(g=>g && (!g.until || g.until>=govToday())) : [];
    const shiftOn = !!(u.shift && u.shift.on);
    const days = (u.shift && Array.isArray(u.shift.days)) ? u.shift.days : [];
    det.innerHTML = `
      <summary>🔐 الصلاحيات والشيفت${active.length?(' · منح مؤقتة '+active.length):''}</summary>
      <div class="gov-perms-body">
        <div class="stat-sub" style="margin-bottom:8px;">لكل موديول: مخفي · يشوف · يعدل. بيتحفظ فورًا.</div>
        <div class="gov-rows">
          ${GOV_MODULES.map(m=>{
            const cur = govPerm(u, m[0]);
            const isGrant = !!govGrant(u, m[0]);
            return `<div class="gov-row" data-mod="${m[0]}">
              <span class="gov-row-name">${m[1]}${isGrant?' <span class="gov-tag">مؤقتة</span>':''}</span>
              <span class="gov-seg">
                <button type="button" class="gov-lvl ${cur==='none'?'on':''}" data-mod="${m[0]}" data-lvl="none">مخفي</button>
                <button type="button" class="gov-lvl ${cur==='view'?'on':''}" data-mod="${m[0]}" data-lvl="view">يشوف</button>
                <button type="button" class="gov-lvl ${cur==='edit'?'on':''}" data-mod="${m[0]}" data-lvl="edit">يعدل</button>
              </span>
            </div>`;
          }).join('')}
        </div>
        <h4 class="gov-h">منحة مؤقتة (بترجع لوحدها بعد التاريخ)</h4>
        <div class="row3">
          <div class="field"><select class="gov-grant-mod">${GOV_MODULES.map(m=>`<option value="${m[0]}">${m[1]}</option>`).join('')}</select></div>
          <div class="field"><select class="gov-grant-lvl"><option value="view">يشوف</option><option value="edit">يعدل</option></select></div>
          <div class="field"><input type="date" class="gov-grant-until" value="${govToday()}"></div>
        </div>
        <button type="button" class="btn-mini gold gov-grant-add" style="width:100%;">➕ إضافة منحة مؤقتة</button>
        ${active.length?`<div class="gov-grant-list">${active.map((g,i)=>`<div class="gov-grant-item"><span>${GOV_LABEL[g.module]||g.module} · ${GOV_LEVEL_AR[g.level]||g.level}${g.until?(' · لحد '+g.until):''}</span><button type="button" class="rm-btn gov-grant-del" data-i="${u.grants.indexOf(g)}">✕</button></div>`).join('')}</div>`:'<div class="stat-sub" style="margin-top:6px;">مفيش منح مؤقتة</div>'}
        <h4 class="gov-h">شيفت العمل</h4>
        <label class="gov-toggle"><input type="checkbox" class="gov-shift-on" ${shiftOn?'checked':''}> قفل التعديل بره الشيفت (قراءة بس)</label>
        <div class="gov-days">${GOV_DAYS.map((d,i)=>`<label class="gov-day"><input type="checkbox" class="gov-shift-day" value="${i}" ${days.indexOf(i)>=0?'checked':''}> ${d}</label>`).join('')}</div>
        <div class="row2">
          <div class="field"><label>من</label><input type="time" class="gov-shift-from" value="${(u.shift&&u.shift.from)||'09:00'}"></div>
          <div class="field"><label>لـ</label><input type="time" class="gov-shift-to" value="${(u.shift&&u.shift.to)||'21:00'}"></div>
        </div>
        <button type="button" class="btn-mini gold gov-shift-save" style="width:100%;">💾 حفظ الشيفت</button>
        <h4 class="gov-h">اعتماد المدير</h4>
        <label class="gov-toggle"><input type="checkbox" class="gov-need-approval" ${u.needApproval?'checked':''}> تعديلات الموظف ده تقف «مستني اعتماد» قبل ما تتنفذ</label>
      </div>`;
    const save = async ()=> { await saveUsers(); renderUsers(); toast('تم حفظ الصلاحيات'); };
    det.querySelectorAll('.gov-lvl').forEach(b=>{
      b.addEventListener('click', async ()=>{
        if(!u.perms) u.perms = {};
        u.perms[b.dataset.mod] = b.dataset.lvl;
        if(u.grants){ u.grants = u.grants.filter(g=>g.module!==b.dataset.mod); }
        await save();
        if(currentUser && currentUser.id===u.id){ applyRolePermissions(); }
      });
    });
    const addBtn = det.querySelector('.gov-grant-add');
    if(addBtn) addBtn.addEventListener('click', async ()=>{
      const mod = det.querySelector('.gov-grant-mod').value;
      const lvl = det.querySelector('.gov-grant-lvl').value;
      const until = det.querySelector('.gov-grant-until').value;
      if(!until){ toast('اختار تاريخ انتهاء المنحة'); return; }
      if(!u.grants) u.grants = [];
      u.grants = u.grants.filter(g=>g.module!==mod);
      u.grants.push({ module:mod, level:lvl, until });
      await save();
      if(currentUser && currentUser.id===u.id){ applyRolePermissions(); }
    });
    det.querySelectorAll('.gov-grant-del').forEach(b=>{
      b.addEventListener('click', async ()=>{
        u.grants.splice(Number(b.dataset.i),1);
        await save();
        if(currentUser && currentUser.id===u.id){ applyRolePermissions(); }
      });
    });
    const shSave = det.querySelector('.gov-shift-save');
    if(shSave) shSave.addEventListener('click', async ()=>{
      const on = det.querySelector('.gov-shift-on').checked;
      const ds = Array.from(det.querySelectorAll('.gov-shift-day:checked')).map(x=>Number(x.value));
      u.shift = { on, days: ds, from: det.querySelector('.gov-shift-from').value||'09:00', to: det.querySelector('.gov-shift-to').value||'21:00' };
      await save();
    });
    const ap = det.querySelector('.gov-need-approval');
    if(ap) ap.addEventListener('change', async ()=>{ u.needApproval = ap.checked; await save(); });
    return det;
  }

  // ================= الطبقة الجديدة: حجوزات · باكدجات · تعليمات · اعتمادات =================
  let pkgList = [], approvalReqs = [];
  async function saveQueue(){ const ok = await saveColl('queue'); if(ok){ try{ dzSyncTomorrowPlan(); }catch(e){} } return ok; }
  async function savePkgs(){ return saveColl('packages'); }
  async function saveInstructions(){ return saveColl('instructions'); }
  async function saveApprovalReqs(){ return saveColl('approvalReqs'); }

  // ---------- حجوزات العيادة اليومية (نفس مجموعة queue) ----------
  function queueToday(){ const t = govToday(); return queue.filter(q=>q && q.date===t); }

  // ---------- الباكدجات ----------
  function pkgRemaining(p){ return Math.max(0, (Number(p.sessions)||0) - (Number(p.used)||0)); }
  function renderPackages(){
    const box = document.getElementById('pkgsList');
    if(!box) return;
    if(!pkgList.length){ box.innerHTML = '<div class="empty-note">مفيش باكدجات بعد</div>'; return; }
    box.innerHTML = pkgList.slice().sort((a,b)=>(b.createdAt||'')>(a.createdAt||'')?1:-1).map(p=>{
      const rem = pkgRemaining(p), due = Math.max(0,(Number(p.price)||0)-(Number(p.paid)||0));
      return `<div class="approval-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
          <div style="font-weight:900;">${escapeHtml(p.patientName||'')}</div>
          <span class="proc-status ${rem?'st-جارٍ':'st-تم'}">${rem?('باقي '+rem+' جلسة'):'خلص'}</span>
        </div>
        <div class="stat-sub">${escapeHtml(p.name||'باكدج')} · ${Number(p.used)||0} من ${Number(p.sessions)||0} جلسة · ${fmt(Number(p.price)||0)} ج.م${due?(' · متبقي '+fmt(due)+' ج.م'):' · مدفوع بالكامل'}</div>
        <div class="row-edit" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
          <button class="btn-mini gold pk-act" data-id="${p.id}" data-act="use" ${rem?'':'disabled style="opacity:.4"'}>➕ تسجيل جلسة</button>
          <button class="btn-mini pk-act" data-id="${p.id}" data-act="undo" ${Number(p.used)>0?'':'disabled style="opacity:.4"'}>↩ رجّع جلسة</button>
          <button class="btn-mini pk-act" data-id="${p.id}" data-act="pay">💵 تسجيل دفعة</button>
          ${(currentUser && currentUser.role==='manager') ? '<button class="btn-mini pk-act" data-id="' + p.id + '" data-act="del">✕ حذف</button>' : ''}
        </div>
      </div>`;
    }).join('');
    box.querySelectorAll('.pk-act').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const p = pkgList.find(x=>x.id===b.dataset.id);
        if(!p) return;
        const act = b.dataset.act;
        if(act==='use') p.used = (Number(p.used)||0)+1;
        else if(act==='undo') p.used = Math.max(0,(Number(p.used)||0)-1);
        else if(act==='pay'){
          const v = prompt('قيمة الدفعة (ج.م)؟');
          if(v===null) return;
          const amt = parseFloat(v); if(!(amt>0)){ toast('قيمة غير صحيحة'); return; }
          p.paid = (Number(p.paid)||0) + amt;
        }
        else if(act==='del'){ if(!(currentUser && currentUser.role==='manager')){ toast('حذف الباكدج للمدير بس'); return; } if(!confirm('حذف الباكدج؟')) return; pkgList = pkgList.filter(x=>x.id!==p.id); }
        if(await savePkgs()){ renderPackages(); } else { toast('ما اتحفظش'); }
      });
    });
  }
  async function govAddPkg(){
    const name = (document.getElementById('pkPatient').value||'').trim();
    if(!name){ toast('اكتب اسم المريض'); return; }
    const p = patients.find(x=>norm(x.name)===norm(name));
    const rec = { id: genId(), patientId: p?p.id:'', patientName: name,
      name: (document.getElementById('pkName').value||'').trim() || 'باكدج',
      sessions: Math.max(1, parseInt(document.getElementById('pkSessions').value||'1',10)),
      used: 0,
      price: Math.max(0, parseFloat(document.getElementById('pkPrice').value||'0')),
      paid: Math.max(0, parseFloat(document.getElementById('pkPaid').value||'0')),
      createdAt: new Date().toISOString(), createdBy: currentUser?currentUser.name:'—' };
    pkgList.unshift(rec);
    if(!(await savePkgs())){ pkgList = pkgList.filter(x=>x.id!==rec.id); toast('ما اتحفظش'); return; }
    ['pkPatient','pkName'].forEach(id=>{ const el=document.getElementById(id); if(el) el.value=''; });
    document.getElementById('pkSessions').value='1'; document.getElementById('pkPrice').value='0'; document.getElementById('pkPaid').value='0';
    renderPackages();
    toast('تم حفظ الباكدج');
    logAction(`باكدج جديد: ${name} · ${rec.name}`, { module:'packages', entity:{type:'package', id:rec.id}, after:rec });
  }


  // ================= حجوزات العيادة اليومية =================
  let bkEditingId = null;
  let bkSvcItems = []; // خدمات الزيارة المختارة من قائمة الأسعار: [{name, price}]
  function bkSvcTotal(){ return bkSvcItems.reduce((s,i)=> s + (Number(i.price)||0), 0); }
  function bkSvcFill(){
    const sel = document.getElementById('bkSvcPick');
    if(!sel) return;
    const cur = sel.value;
    const used = new Set(bkSvcItems.map(i=>norm(i.name)));
    const opts = (services||[]).filter(s=> s && s.name && !used.has(norm(s.name)));
    sel.innerHTML = '<option value="">اختار خدمة من قائمة الأسعار…</option>'
      + opts.map(s=>`<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}${Number(s.price)?(' — ' + fmt(Number(s.price)) + ' ج.م'):''}</option>`).join('');
    if(cur && opts.some(s=>s.name===cur)) sel.value = cur;
  }
  function bkSvcRender(){
    bkSvcFill();
    const box = document.getElementById('bkSvcList');
    if(box){
      box.innerHTML = bkSvcItems.map((it,i)=>`<span class="bk-svc-chip">${escapeHtml(it.name)}${Number(it.price)?(' — ' + fmt(Number(it.price)) + ' ج.م'):''}<button type="button" class="bk-svc-rm" data-i="${i}" aria-label="حذف الخدمة">✕</button></span>`).join('');
      box.querySelectorAll('.bk-svc-rm').forEach(b=>{
        b.addEventListener('click', ()=>{ bkSvcItems.splice(Number(b.dataset.i),1); bkSvcRender(); });
      });
    }
    const tot = document.getElementById('bkSvcTotal');
    if(tot) tot.textContent = bkSvcItems.length ? ('إجمالي الخدمات المختارة: ' + fmt(bkSvcTotal()) + ' ج.م') : '';
  }
  function bkSvcAdd(){
    const sel = document.getElementById('bkSvcPick');
    const name = sel ? sel.value : '';
    if(!name){ toast('اختار خدمة من القائمة الأول'); return; }
    if(!bkSvcItems.some(i=>norm(i.name)===norm(name))){
      const svc = (services||[]).find(s=> s && norm(s.name)===norm(name));
      bkSvcItems.push({ name, price: svc ? (Number(svc.price)||0) : 0 });
    }
    if(sel) sel.value = '';
    bkSvcRender();
  }
  const BK_STATUS = {
    booked:{ label:'محجوز', cls:'bk-st-booked' },
    arrived:{ label:'وصل', cls:'bk-st-arrived' },
    done:{ label:'تم', cls:'bk-st-done' },
    cancelled:{ label:'ملغي', cls:'bk-st-cancel' }
  };
  // الحالات القديمة (waiting / in) بتتحول للحالات الجديدة عند العرض
  function bkNormStatus(s){
    if(s==='waiting') return 'booked';
    if(s==='in') return 'arrived';
    if(BK_STATUS[s]) return s;
    return 'booked';
  }
  function bkTime(q){ return (q && (q.time || localHm(q.timeIn))) || ''; }
  function diaryDayInit(){ if(!diaryDay) diaryDay = govToday(); return diaryDay; }
  function diaryShift(days){
    diaryDayInit();
    const d = new Date(diaryDay + 'T12:00:00');
    d.setDate(d.getDate() + days);
    diaryDay = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
    renderDiary();
  }
  // وقت محلي (ساعة:دقيقة) — timeIn بيتخزن ISO بتوقيت UTC، فمينفعش نقص منه نص الساعة
  function localHm(iso){
    const d = iso ? new Date(iso) : null;
    if(!d || isNaN(d)) return (iso && String(iso).length>=16) ? String(iso).slice(11,16) : '';
    return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
  }
  function bkDayLabel(day){
    try{
      const d = new Date(day + 'T12:00:00');
      if(isNaN(d)) return day || '';
      return GOV_DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS_AR[d.getMonth()] + ' ' + d.getFullYear();
    }catch(e){ return day || ''; }
  }
  function bkAddDays(day, days){
    const d = new Date((day || govToday()) + 'T12:00:00');
    if(isNaN(d)) return day;
    d.setDate(d.getDate() + Number(days||0));
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  }
  // تحويل رقم التليفون المصري لصيغة دولية للواتساب: 01xxxxxxxxx → 201xxxxxxxxx
  function bkPhoneDigits(raw){
    let s = String(raw||'').replace(/\D/g,'');
    if(s.startsWith('00')) s = s.slice(2);
    if(s.length===10 && s.startsWith('1')) s = '0' + s;
    if(s.startsWith('0')) s = '20' + s.slice(1);
    return s;
  }
  function bkTelHref(raw){
    const s = String(raw||'').replace(/[^\d+]/g,'');
    return s ? ('tel:' + s) : '';
  }
  function bkClinicName(){ return (settings && settings.clinicName) || 'عيادة الأسنان'; }
  function bkMessage(q, day){
    const dateTxt = bkDayLabel(day || q.date || '');
    const t = bkTime(q);
    return 'مرحبًا ' + (q.patientName||'') + ' 👋\n'
      + 'بنفكرك بموعدك في ' + bkClinicName() + (dateTxt ? (' يوم ' + dateTxt) : '') + (t ? (' الساعة ' + t) : '') + '.'
      + (q.procedure ? ('\nالإجراء: ' + q.procedure) : '')
      + (q.doctor ? ('\nالطبيب: ' + docLabel(q.doctor)) : '')
      + (q.note ? ('\nملاحظة: ' + q.note) : '')
      + '\nلو محتاج تغيّر الموعد كلّمنا.';
  }
  function bkWhatsAppHref(phone, text){
    const p = bkPhoneDigits(phone);
    if(!p) return '';
    return 'https://wa.me/' + p + '?text=' + encodeURIComponent(text || '');
  }
  function bkListFor(day){ return (queue||[]).filter(q=> q && q.date===day); }
  function bkSorted(day){
    const tm = q => bkTime(q) || '99:99';
    return bkListFor(day).slice().sort((a,b)=> tm(a)===tm(b) ? 0 : (tm(a) > tm(b) ? 1 : -1));
  }
  function bkDayText(day){
    const list = bkSorted(day).filter(q=> bkNormStatus(q.status)!=='cancelled');
    const lines = ['📅 حجوزات ' + bkDayLabel(day) + ' — ' + bkClinicName()];
    if(!list.length) lines.push('مفيش حجوزات في اليوم ده');
    list.forEach((q,i)=>{
      lines.push((i+1) + ') ' + (bkTime(q) || 'بدون موعد') + ' — ' + (q.patientName||'—')
        + (q.procedure ? (' — ' + q.procedure) : '')
        + (q.doctor ? (' — ' + docLabel(q.doctor)) : '')
        + (q.phone ? (' — ' + q.phone) : ''));
    });
    return lines.join('\n');
  }
  function bkCopyFallback(text, okMsg){
    try{
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if(ok) toast(okMsg); else prompt('انسخ النص ده:', text);
    }catch(e){ prompt('انسخ النص ده:', text); }
  }
  function bkCopyText(text, okMsg){
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(()=> toast(okMsg), ()=> bkCopyFallback(text, okMsg));
    } else bkCopyFallback(text, okMsg);
  }
  function bkApplyForm(q){
    document.getElementById('bkName').value = q ? (q.patientName||'') : '';
    document.getElementById('bkPhone').value = q ? (q.phone||'') : '';
    document.getElementById('bkDateIn').value = q ? (q.date||'') : diaryDayInit();
    document.getElementById('bkTime').value = q ? bkTime(q) : '';
    const docSel = document.getElementById('bkDoctor');
    if(docSel){
      if(q && q.doctor && !Array.from(docSel.options).some(o=>o.value===q.doctor)){
        const o = document.createElement('option'); o.value = q.doctor; o.textContent = docLabel(q.doctor); docSel.appendChild(o);
      }
      docSel.value = q ? (q.doctor||'') : '';
    }
    document.getElementById('bkProc').value = q ? (q.procedure||'') : '';
    document.getElementById('bkNote').value = q ? (q.note||'') : '';
    bkSvcItems = (q && Array.isArray(q.services)) ? q.services.filter(s=>s && s.name).map(s=>({ name:s.name, price:Number(s.price)||0 })) : [];
    bkSvcRender();
  }
  function bkFormOpen(open){
    const f = document.getElementById('bkForm');
    if(!f) return;
    f.style.display = open ? 'block' : 'none';
    if(open){ try{ f.scrollIntoView({ behavior:'smooth', block:'nearest' }); }catch(e){} }
  }
  function bkStopEdit(){
    bkEditingId = null;
    const t = document.getElementById('bkFormTitle'); if(t) t.textContent = 'حجز جديد';
    const b = document.getElementById('bkSaveBtn'); if(b) b.textContent = 'حفظ الحجز';
    const c = document.getElementById('bkCancelBtn'); if(c) c.style.display = 'none';
    const rr = document.getElementById('bkRepeatRow'); if(rr) rr.style.display = '';
    const rp = document.getElementById('bkRepeat'); if(rp) rp.value = '0';
    const rc = document.getElementById('bkRepeatCount'); if(rc) rc.value = '4';
    bkApplyForm(null);
  }
  function bkStartEdit(id){
    const q = (queue||[]).find(x=>x.id===id);
    if(!q) return;
    bkEditingId = id;
    const t = document.getElementById('bkFormTitle'); if(t) t.textContent = 'تعديل الحجز';
    const b = document.getElementById('bkSaveBtn'); if(b) b.textContent = 'حفظ التعديل';
    const c = document.getElementById('bkCancelBtn'); if(c) c.style.display = '';
    const rr = document.getElementById('bkRepeatRow'); if(rr) rr.style.display = 'none';
    bkApplyForm(q);
    bkFormOpen(true);
  }
  async function bkSetStatus(id, status){
    const q = (queue||[]).find(x=>x.id===id);
    if(!q || !BK_STATUS[status]) return;
    const oldRaw = q.status;
    const before = Object.assign({}, q);
    let reason = '';
    if(status==='cancelled'){
      const r = prompt('سبب إلغاء حجز ' + (q.patientName||'') + '؟ (اختياري — بيتسجل)');
      if(r===null) return;
      reason = r.trim();
      q.cancelReason = reason; q.cancelledAt = new Date().toISOString();
      q.cancelledBy = currentUser ? currentUser.name : '—';
    } else {
      q.cancelReason = ''; q.cancelledAt = null; q.cancelledBy = '';
    }
    q.status = status;
    if(status==='arrived'){ q.startedAt = new Date().toISOString(); if(!q.timeIn) q.timeIn = q.startedAt; }
    if(status==='done'){ q.doneAt = new Date().toISOString(); }
    if(status==='booked'){ q.startedAt = null; q.doneAt = null; }
    if(!(await saveQueue())){ Object.assign(q, before); toast('الحجز ما اتحفظش'); return; }
    logAction('تغيير حالة حجز: ' + (q.patientName||'') + ' → ' + BK_STATUS[status].label + (reason ? (' · السبب: ' + reason) : ''),
      { module:'queue', entity:{type:'booking', id:q.id}, before, after:{ status }, reason });
    renderDiary();
    toast('تم تحديث الحجز ✅');
  }
  async function bkPostpone(id){
    const q = (queue||[]).find(x=>x.id===id);
    if(!q) return;
    const oldDay = q.date;
    const suggest = bkAddDays(oldDay || govToday(), 1);
    const nd = prompt('تأجيل حجز ' + (q.patientName||'') + ' ليوم إيه؟ (اكتب التاريخ بالشكل YYYY-MM-DD)', suggest);
    if(nd===null) return;
    const newDay = String(nd).trim();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(newDay) || isNaN(new Date(newDay + 'T12:00:00'))){ toast('التاريخ لازم يكون بالشكل YYYY-MM-DD'); return; }
    if(newDay === oldDay){ toast('الحجز في اليوم ده أصلاً'); return; }
    const r = prompt('سبب التأجيل (اختياري):', '');
    if(r===null) return;
    const reason = r.trim();
    const before = Object.assign({}, q);
    q.date = newDay; q.status = 'booked'; q.startedAt = null; q.doneAt = null;
    q.postponedFrom = oldDay; q.postponeReason = reason;
    q.postponedBy = currentUser ? currentUser.name : '—'; q.postponedAt = new Date().toISOString();
    if(!(await saveQueue())){ Object.assign(q, before); toast('الحجز ما اتحفظش'); return; }
    logAction('تأجيل حجز: ' + (q.patientName||'') + ' من ' + oldDay + ' إلى ' + newDay + (reason ? (' · السبب: ' + reason) : ''),
      { module:'queue', entity:{type:'booking', id:q.id}, before, after:{ date:newDay, status:'booked' }, reason });
    renderDiary();
    toast('تم تأجيل الحجز إلى ' + bkDayLabel(newDay) + ' ✅');
  }
  async function bkDelete(id){
    const q = (queue||[]).find(x=>x.id===id);
    if(!q) return;
    const isMgr = !!(currentUser && currentUser.role==='manager');
    if(!isMgr){ toast('حذف الحجز للمدير بس — استخدم «إلغاء» بدل الحذف'); return; }
    if(!confirm('حذف حجز ' + (q.patientName||'') + ' نهائيًا؟')) return;
    const snap = JSON.stringify(queue);
    queue = queue.filter(x=>x.id!==id);
    if(!(await saveQueue())){ queue = JSON.parse(snap); toast('الحجز ما اتحذفش'); return; }
    if(bkEditingId===id) bkStopEdit();
    logAction('حذف حجز: ' + (q.patientName||'') + ' · ' + (q.date||''),
      { module:'queue', entity:{type:'booking', id:q.id}, before:q });
    renderDiary(); renderDashboard();
    toast('تم حذف الحجز');
  }
  // فتح إيصال جديد جاهز بخدمات الحجز (الزيارة كوحدة واحدة)
  function bkOpenReceipt(id){
    const q = (queue||[]).find(x=>x.id===id);
    if(!q) return;
    const p = patients.find(x=> x.id===q.patientId || norm(x.name)===norm(q.patientName||''));
    let list = Array.isArray(q.services) ? q.services.filter(s=> s && s.name).map(s=>({ name:s.name, value:Number(s.price)||0 })) : [];
    if(!list.length && q.procedure){
      list = String(q.procedure).split(/\s*\+\s*/).filter(Boolean).map(name=>({ name, value:0 }));
    }
    if(!list.length){ toast('مفيش خدمة على الحجز ده — اضغط «تعديل» وضيف الخدمات الأول'); return; }
    resetForm();
    document.getElementById('fPatient').value = q.patientName || '';
    document.getElementById('fMedNum').value = p ? (p.medNum||'') : '';
    document.getElementById('fDate').value = govToday();
    const dsel = document.getElementById('fDoctor');
    if(dsel && q.doctor){
      if(!Array.from(dsel.options).some(o=>o.value===q.doctor)){
        const o = document.createElement('option'); o.value = q.doctor; o.textContent = docLabel(q.doctor); dsel.appendChild(o);
      }
      dsel.value = q.doctor;
    }
    document.getElementById('fType').value = 'اجراءات';
    const first = list[0];
    document.getElementById('fProc').value = first.name;
    fValue.value = first.value || '';
    document.getElementById('fQty').value = 1;
    cartItems = list.slice(1).map(it=>({ name: it.name, value: it.value, qty: 1, unitPrice: it.value }));
    renderCartList();
    updateRemaining();
    updatePatientStatus();
    switchTab('add');
    try{ fPaid.focus(); }catch(e){}
    toast('الإيصال جاهز — راجع الخدمات والقيمة واكتب المدفوع');
  }
  async function govSaveBooking(){
    const name = (document.getElementById('bkName').value||'').trim();
    const phone = (document.getElementById('bkPhone').value||'').trim();
    const date = (document.getElementById('bkDateIn').value || diaryDayInit());
    const time = (document.getElementById('bkTime').value || '');
    const doctor = (document.getElementById('bkDoctor')||{}).value || '';
    const mainProc = (document.getElementById('bkProc').value||'').trim();
    const svcItems = bkSvcItems.filter(s=> s && s.name).map(s=>({ name:s.name, price:Number(s.price)||0 }));
    const procNames = [];
    [mainProc].concat(svcItems.map(s=>s.name)).forEach(n=>{ if(n && !procNames.some(x=>norm(x)===norm(n))) procNames.push(n); });
    const procedure = procNames.join(' + ');
    const note = ((document.getElementById('bkNote')||{}).value||'').trim();
    if(!name){ toast('اكتب اسم المريض'); return; }
    if(phone && !/^[0-9+\-\s()]{5,20}$/.test(phone)){ toast('رقم التليفون غير صحيح'); return; }
    const p = patients.find(x=>norm(x.name)===norm(name));
    if(bkEditingId){
      const q = queue.find(x=>x.id===bkEditingId);
      if(!q){ bkStopEdit(); return; }
      const before = Object.assign({}, q);
      Object.assign(q, { date, time, doctor, procedure, note, phone, services: svcItems,
        patientName: name, patientId: p ? p.id : (q.patientId || '') });
      if(!(await saveQueue())){ Object.assign(q, before); return; }
      logAction('تعديل حجز: ' + name + ' · ' + date,
        { module:'queue', entity:{type:'booking', id:q.id}, before, after:Object.assign({}, q) });
      bkStopEdit();
      diaryDay = date;
      renderDiary();
      toast('تم تعديل الحجز ✅');
      return;
    }
    const now = new Date();
    const rec = { id: genId(), date, time, patientId: p ? p.id : '', patientName: name, phone,
      doctor, procedure, services: svcItems, note, status:'booked', timeIn: date===govToday() ? now.toISOString() : '',
      createdAt: now.toISOString(), createdBy: currentUser ? currentUser.name : '—',
      createdByUid: currentUser ? (currentUser.uid||currentUser.id||'') : '' };
    const step = parseInt((document.getElementById('bkRepeat')||{}).value || '0', 10) || 0;
    let count = 1;
    if(step>0){
      count = parseInt((document.getElementById('bkRepeatCount')||{}).value || '4', 10) || 4;
      count = Math.max(2, Math.min(24, count));
    }
    const grp = count>1 ? genId() : '';
    const newRecs = [];
    for(let i=0;i<count;i++){
      if(i===0){ newRecs.push(rec); continue; }
      newRecs.push(Object.assign({}, rec, { id:genId(), date:bkAddDays(date, step*i), timeIn:'', createdAt:new Date().toISOString(), repeatGroup:grp }));
    }
    newRecs.forEach(r=> queue.push(r));
    if(!(await saveQueue())){ const ids = new Set(newRecs.map(r=>r.id)); queue = queue.filter(x=>!ids.has(x.id)); toast('الحجز ما اتحفظش'); return; }
    if(count>1){
      const lastDay = newRecs[newRecs.length-1].date;
      logAction('حجز متكرر: ' + name + ' · ' + count + ' مواعيد من ' + date + ' إلى ' + lastDay + (time ? (' · ' + time) : ''),
        { module:'queue', entity:{type:'booking', id:rec.id}, after:{ repeatCount:count, repeatStep:step, firstDate:date, lastDate:lastDay } });
    } else {
      logAction('حجز جديد: ' + name + ' · ' + date + (time ? (' · ' + time) : ''),
        { module:'queue', entity:{type:'booking', id:rec.id}, after:rec });
    }
    bkStopEdit();
    diaryDay = date;
    renderDiary();
    toast(count>1 ? ('تم حفظ ' + count + ' حجوزات ✅ (تكرار كل ' + step + ' يوم من ' + date + ')') : 'تم حفظ الحجز ✅');
  }
  function bkRemindTomorrow(){
    const day = bkAddDays(govToday(), 1);
    const list = bkSorted(day).filter(q=> bkNormStatus(q.status)==='booked');
    if(!list.length){ toast('مفيش حجوزات محجوزة لبكرة'); return; }
    const text = '⏰ تذكير بمواعيد بكرة — ' + bkClinicName() + '\n' + '📅 ' + bkDayLabel(day) + '\n'
      + list.map((q,i)=> (i+1) + ') ' + (bkTime(q) || 'بدون موعد') + ' — ' + (q.patientName||'—')
        + (q.procedure ? (' — ' + q.procedure) : '') + (q.doctor ? (' — ' + docLabel(q.doctor)) : '')).join('\n')
      + '\n\nلو محتاج تغيّر الموعد كلّمنا.';
    const done = ()=> logAction('تجهيز تذكير واتساب لحجوزات بكرة (' + list.length + ' حجز)', { module:'queue' });
    const openWa = ()=>{ window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener'); done(); };
    if(navigator.share){
      navigator.share({ title:'تذكير حجوزات بكرة', text }).then(done, err=>{ if(!(err && err.name==='AbortError')) openWa(); });
      return;
    }
    openWa();
  }
  async function bkShareDay(){
    const day = diaryDayInit();
    const text = bkDayText(day);
    try{
      if(navigator.share){
        await navigator.share({ title: 'حجوزات ' + bkDayLabel(day), text });
        return;
      }
    }catch(e){ if(e && e.name==='AbortError') return; }
    window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener');
  }
  function bkCopyDayPhones(){
    const phones = bkSorted(diaryDayInit())
      .filter(q=> bkNormStatus(q.status)!=='cancelled' && q.phone)
      .map(q=> q.phone);
    if(!phones.length){ toast('مفيش أرقام تليفونات محفوظة في اليوم ده'); return; }
    bkCopyText(phones.join('\n'), 'تم نسخ ' + phones.length + ' رقم — الصقهم في واتساب');
  }
  function renderDiary(){
    const box = document.getElementById('bkList');
    if(!box) return;
    const day = diaryDayInit();
    const dateEl = document.getElementById('bkDate'); if(dateEl && dateEl.value!==day) dateEl.value = day;
    const dn = document.getElementById('bkDayName'); if(dn) dn.textContent = bkDayLabel(day);
    const dIn = document.getElementById('bkDateIn'); if(dIn && !dIn.value) dIn.value = day;
    const sel = document.getElementById('bkDoctor');
    if(sel && sel.options.length<=1){
      doctors.forEach(d=>{ const o=document.createElement('option'); o.value=d.name; o.textContent=docLabel(d.name); sel.appendChild(o); });
    }
    const pl = document.getElementById('bkProcList');
    if(pl){
      const names = (services||[]).map(s=> s && s.name).filter(Boolean);
      pl.innerHTML = names.map(n=>`<option value="${escapeHtml(n)}">`).join('');
    }
    bkSvcFill();
    const list = bkSorted(day);
    const cnt = { booked:0, arrived:0, done:0, cancelled:0 };
    list.forEach(q=>{ const st0 = bkNormStatus(q.status); cnt[st0] = (cnt[st0]||0) + 1; });
    const recs = (entries||[]).filter(e=>e && e.date===day);
    const totalValue = recs.reduce((s,e)=> s + (Number(e.value)||0) - (Number(e.discount)||0), 0);
    const totalPaid  = recs.reduce((s,e)=> s + (Number(e.paid)||0), 0);
    const st = document.getElementById('bkStats');
    if(st){
      st.innerHTML = `
        <span class="bk-chip bk-st-booked">🕒 محجوز <b>${cnt.booked}</b></span>
        <span class="bk-chip bk-st-arrived">🏥 وصل <b>${cnt.arrived}</b></span>
        <span class="bk-chip bk-st-done">✓ تم <b>${cnt.done}</b></span>
        <span class="bk-chip bk-st-cancel">✕ ملغي <b>${cnt.cancelled}</b></span>
        <span class="bk-chip bk-chip-money">💰 إيصالات ${recs.length} · ${fmt(totalValue)} ج.م · مدفوع ${fmt(totalPaid)} ج.م</span>`;
    }
    const isMgr = !!(currentUser && currentUser.role==='manager');
    const tmrCount = bkSorted(bkAddDays(govToday(), 1)).filter(q=> bkNormStatus(q.status)==='booked').length;
    const rmBtn = document.getElementById('bkRemindTomorrow');
    if(rmBtn){ rmBtn.textContent = '⏰ تذكير بكرة (' + tmrCount + ')'; rmBtn.disabled = !tmrCount; rmBtn.style.opacity = tmrCount ? '' : '.45'; }
    try{ renderNotifBtn(); }catch(e){}
    box.innerHTML = list.length ? list.map(q=>{
      const st0 = bkNormStatus(q.status), S = BK_STATUS[st0];
      const t = bkTime(q);
      const canDel = isMgr;
      const svcTotal = Array.isArray(q.services) ? q.services.reduce((s,x)=> s + (Number(x && x.price)||0), 0) : 0;
      const wa = q.phone ? bkWhatsAppHref(q.phone, bkMessage(q, day)) : '';
      return `<div class="bk-card ${S.cls}">
        <div class="bk-timebox">
          <span class="bk-time">${escapeHtml(t || '—')}</span>
          <span class="bk-status-dot" aria-hidden="true"></span>
        </div>
        <div class="bk-body">
          <div class="bk-top">
            <div class="bk-name">${escapeHtml(q.patientName || '—')}</div>
            <span class="bk-badge ${S.cls}">${S.label}</span>
          </div>
          <div class="bk-tags">
            ${q.procedure ? `<span class="bk-tag">🦷 ${escapeHtml(q.procedure)}</span>` : ''}
            ${svcTotal ? `<span class="bk-tag">💰 ${fmt(svcTotal)} ج.م</span>` : ''}
            ${q.doctor ? `<span class="bk-tag">👨‍⚕️ ${escapeHtml(docLabel(q.doctor))}</span>` : ''}
            ${q.phone ? `<span class="bk-tag">📞 ${escapeHtml(q.phone)}</span>` : ''}
          </div>
          ${q.note ? `<div class="bk-note">📝 ${escapeHtml(q.note)}</div>` : ''}
          ${q.postponedFrom ? `<div class="bk-note">⏭ مؤجل من ${escapeHtml(q.postponedFrom)}${q.postponeReason ? (' — ' + escapeHtml(q.postponeReason)) : ''}</div>` : ''}
          ${st0==='cancelled' && q.cancelReason ? `<div class="bk-note">✕ سبب الإلغاء: ${escapeHtml(q.cancelReason)}</div>` : ''}
          <div class="bk-actions">
            ${wa ? `<a class="bk-act bk-wa" href="${wa}" target="_blank" rel="noopener">💬 واتساب</a>` : `<button type="button" class="bk-act bk-edit" data-id="${escapeHtml(q.id)}">💬 أضف رقم</button>`}
            ${q.phone ? `<a class="bk-act bk-call" href="${escapeHtml(bkTelHref(q.phone))}">📞 اتصال</a>` : ''}
            ${st0==='booked' ? `<button type="button" class="bk-act bk-go bk-status" data-id="${escapeHtml(q.id)}" data-status="arrived">▶ وصل</button><button type="button" class="bk-act bk-postpone" data-id="${escapeHtml(q.id)}">⏭ تأجيل</button><button type="button" class="bk-act bk-status" data-id="${escapeHtml(q.id)}" data-status="cancelled">✕ إلغاء</button>` : ''}
            ${st0==='arrived' ? `<button type="button" class="bk-act bk-go bk-status" data-id="${escapeHtml(q.id)}" data-status="done">✓ تم</button><button type="button" class="bk-act bk-postpone" data-id="${escapeHtml(q.id)}">⏭ تأجيل</button><button type="button" class="bk-act bk-status" data-id="${escapeHtml(q.id)}" data-status="booked">↩ محجوز</button>` : ''}
            ${st0==='done' ? `<button type="button" class="bk-act bk-status" data-id="${escapeHtml(q.id)}" data-status="booked">↩ محجوز</button>` : ''}
            ${st0==='cancelled' ? `<button type="button" class="bk-act bk-status" data-id="${escapeHtml(q.id)}" data-status="booked">↩ رجّع الحجز</button>` : ''}
            ${(st0==='arrived' || st0==='done') ? `<button type="button" class="bk-act bk-receipt" data-id="${escapeHtml(q.id)}">🧾 إيصال</button>` : ''}
            <button type="button" class="bk-act bk-edit" data-id="${escapeHtml(q.id)}">✎ تعديل</button>
            ${canDel ? `<button type="button" class="bk-act bk-del" data-id="${escapeHtml(q.id)}">🗑 حذف</button>` : ''}
          </div>
        </div>
      </div>`;
    }).join('') : '<div class="empty-note">مفيش حجوزات في اليوم ده — اضغط «➕ حجز جديد» وضيف أول حجز</div>';
    box.querySelectorAll('.bk-status').forEach(b=>{
      b.addEventListener('click', ()=> bkSetStatus(b.dataset.id, b.dataset.status));
    });
    box.querySelectorAll('.bk-postpone').forEach(b=>{
      b.addEventListener('click', ()=> bkPostpone(b.dataset.id));
    });
    box.querySelectorAll('.bk-edit').forEach(b=>{
      b.addEventListener('click', ()=>{ bkStartEdit(b.dataset.id); });
    });
    box.querySelectorAll('.bk-del').forEach(b=>{
      b.addEventListener('click', ()=> bkDelete(b.dataset.id));
    });
    box.querySelectorAll('.bk-receipt').forEach(b=>{
      b.addEventListener('click', ()=> bkOpenReceipt(b.dataset.id));
    });
    const rc = document.getElementById('bkRecCount'); if(rc) rc.textContent = recs.length;
    const rbox = document.getElementById('bkReceipts');
    if(rbox){
      rbox.innerHTML = recs.length ? recs.map(e=>{
        const net = (Number(e.value)||0) - (Number(e.discount)||0);
        const due = net - (Number(e.paid)||0);
        return `<div class="approval-card">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
            <div style="font-weight:900;">${escapeHtml(e.patient||'')}</div>
            <span class="proc-status ${due>0?'st-جارٍ':'st-تم'}">${due>0?('متبقي '+fmt(due)):'مدفوع'}</span>
          </div>
          <div class="stat-sub">${escapeHtml(e.proc||'')}${e.doctor?(' · '+escapeHtml(docLabel(e.doctor))):''}${e.receipt?(' · إيصال '+escapeHtml(String(e.receipt))):''}</div>
          <div class="stat-sub">القيمة ${fmt(net)} ج.م · المدفوع ${fmt(Number(e.paid)||0)} ج.م</div>
        </div>`;
      }).join('') : '<div class="empty-note">مفيش إيصالات في اليوم ده</div>';
    }
    try{ renderGlance(); }catch(e){}
  }
  function renderQueue(){ renderDiary(); }
  (function wireBookings(){
    const on = (id, ev, fn)=>{ const el = document.getElementById(id); if(el) el.addEventListener(ev, fn); };
    on('bkPrev','click', ()=> diaryShift(-1));
    on('bkNext','click', ()=> diaryShift(1));
    on('bkToday','click', ()=>{ diaryDay = govToday(); renderDiary(); });
    on('bkDate','change', e=>{ diaryDay = e.target.value || govToday(); renderDiary(); });
    on('bkAddToggle','click', ()=>{
      const f = document.getElementById('bkForm');
      const opening = !f || f.style.display === 'none';
      bkStopEdit();
      if(opening) bkFormOpen(true); else bkFormOpen(false);
    });
    on('bkCancelBtn','click', ()=>{ bkStopEdit(); bkFormOpen(false); });
    on('bkSaveBtn','click', ()=> govSaveBooking());
    on('bkSvcAdd','click', ()=> bkSvcAdd());
    on('bkShareDay','click', ()=> bkShareDay());
    on('bkCopyPhones','click', ()=> bkCopyDayPhones());
    on('bkRemindTomorrow','click', ()=> bkRemindTomorrow());
    on('bkNotifBtn','click', ()=> dzEnableNotif());
    on('bkName','input', ()=>{
      const name = (document.getElementById('bkName').value||'').trim();
      const p = patients.find(x=>norm(x.name)===norm(name));
      const ph = document.getElementById('bkPhone');
      if(p && p.phone && ph && !ph.value.trim()) ph.value = p.phone;
    });
  })();

  // ---------- لوحة تعليمات الفريق ----------
  function govActiveInstruction(){
    const act = instructions.filter(i=>i && i.active!==false);
    return act.length ? act.slice().sort((a,b)=>(b.ts||'')>(a.ts||'')?1:-1)[0] : null;
  }
  function govRenderInstructions(){
    const box = document.getElementById('govInstructionsCard');
    if(!box) return;
    const cur = govActiveInstruction();
    const canEdit = !!(currentUser && currentUser.role === 'manager');
    box.innerHTML = `<div class="approval-card" style="margin-bottom:14px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div style="font-weight:900;font-size:13.5px;">📌 تعليمات الفريق</div>
        ${canEdit?`<button class="btn-mini" id="govInstrEdit">${cur?'تعديل':'إضافة'}</button>`:''}
      </div>
      <div id="govInstrText" style="margin-top:6px;font-size:13px;line-height:1.8;">${cur?escapeHtml(cur.text):'<span class="stat-sub">مفيش تعليمات مكتوبة دلوقتي</span>'}</div>
      ${cur?`<div class="stat-sub" style="margin-top:4px;">${escapeHtml(cur.by||'')} · ${escapeHtml((cur.ts||'').slice(0,10))}</div>`:''}
      <div id="govInstrForm" style="display:none;margin-top:8px;">
        <textarea id="govInstrInput" rows="2" maxlength="500" style="width:100%;font-family:inherit;font-size:14px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink);">${cur?escapeHtml(cur.text):''}</textarea>
        <div class="row2" style="margin-top:6px;">
          <button class="btn-mini gold" id="govInstrSave">💾 حفظ</button>
          <button class="btn-mini" id="govInstrOff">إيقاف التعليمات</button>
        </div>
      </div>
    </div>`;
    const eb = document.getElementById('govInstrEdit');
    if(eb) eb.addEventListener('click', ()=>{ document.getElementById('govInstrForm').style.display='block'; });
    const sb = document.getElementById('govInstrSave');
    if(sb) sb.addEventListener('click', async ()=>{
      const txt = (document.getElementById('govInstrInput').value||'').trim();
      if(!txt){ toast('اكتب التعليمات الأول'); return; }
      instructions.forEach(i=>{ i.active = false; });
      const newInstr = { id: genId(), text: txt, by: currentUser?currentUser.name:'—', ts: new Date().toISOString(), active:true };
      instructions.unshift(newInstr);
      if(await saveInstructions()){ govRenderInstructions(); toast('تم حفظ التعليمات'); try{ dzPushInstr(newInstr); }catch(e){} }
    });
    const ob = document.getElementById('govInstrOff');
    if(ob) ob.addEventListener('click', async ()=>{
      instructions.forEach(i=>{ i.active = false; });
      if(await saveInstructions()){ govRenderInstructions(); toast('اتوقفت التعليمات'); }
    });
    try{ dzCheckInstrAlerts(); }catch(e){}
  }

  // ---------- بحث سريع ----------
  function govSearchRun(q){
    const box = document.getElementById('govSearchResults');
    if(!box) return;
    const term = norm(q||'');
    if(!term){ box.style.display='none'; box.innerHTML=''; return; }
    const out = [];
    patients.forEach(p=>{
      if(norm(p.name).includes(term) || (p.medNum&&String(p.medNum).includes(term))) out.push({ kind:'patient', id:p.id, label:p.name, sub:(p.medNum?('رقم طبي '+p.medNum):'مريض') });
    });
    entries.forEach(e=>{
      if((e.receipt&&String(e.receipt).includes(term)) || norm(e.patient).includes(term)) out.push({ kind:'entry', id:e.id, label:'إيصال '+e.receipt+' · '+e.patient, sub:(e.date||'')+' · '+fmt(e.paid)+' ج.م' });
    });
    const top = out.slice(0,8);
    if(!top.length){ box.innerHTML = '<div class="empty-note" style="margin:0;">مفيش نتايج</div>'; box.style.display='block'; return; }
    box.innerHTML = top.map(r=>`<button type="button" class="gov-sr" data-kind="${r.kind}" data-id="${r.id}"><b>${escapeHtml(r.label)}</b><span>${escapeHtml(r.sub)}</span></button>`).join('');
    box.style.display='block';
    box.querySelectorAll('.gov-sr').forEach(b=>{
      b.addEventListener('click', ()=>{
        box.style.display='none';
        document.getElementById('govSearchInput').value='';
        if(b.dataset.kind==='patient'){ openPatientProfile(b.dataset.id); }
        else { switchTab('records'); const sb=document.getElementById('recordSearch'); if(sb){ const en=entries.find(x=>x.id===b.dataset.id); sb.value = en?en.receipt:''; sb.dispatchEvent(new Event('input')); } }
      });
    });
  }

  // ---------- طلبات الاعتماد ----------
  async function govQueueApproval(kind, payload){
    const rec = Object.assign({ id: genId(), kind, ts: new Date().toISOString(), status:'pending',
      requestedBy: currentUser?currentUser.name:'—', requestedByUid: currentUser?(currentUser.uid||currentUser.id||''):'' }, payload||{});
    approvalReqs.unshift(rec);
    const ok = await saveApprovalReqs();
    if(ok){ try{ await notifyManagers(`${rec.requestedBy} طلب اعتماد: ${rec.label||kind}`); }catch(e){} }
    return ok;
  }
  function govPendingApprovals(){ return approvalReqs.filter(a=>a && a.status==='pending'); }
  function govRenderApprovalRequests(){
    const box = document.getElementById('govApprovalsList');
    if(!box) return;
    const isMgr = currentUser && currentUser.role==='manager';
    const list = isMgr ? approvalReqs.slice(0,100) : approvalReqs.filter(a=>a.requestedByUid===(currentUser?(currentUser.uid||currentUser.id):''));
    if(!list.length){ box.innerHTML = '<div class="empty-note">مفيش طلبات اعتماد</div>'; return; }
    const KIND = { 'entry-edit':'تعديل إيصال', 'entry-delete':'حذف إيصال', 'expense-edit':'تعديل مصروف', 'expense-delete':'إلغاء مصروف', 'plan-edit':'تعديل خطة علاج', 'inv-edit':'تعديل صنف مخزن', 'inv-del':'حذف صنف مخزن', 'inv-move-edit':'تعديل حركة مخزن', 'inv-move-delete':'إلغاء حركة مخزن' };
    box.innerHTML = list.map(a=>{
      const d = new Date(a.ts); const when = isNaN(d)?a.ts:d.toLocaleString('ar-EG');
      const diff = govDiff(a.before, a.after);
      return `<div class="approval-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
          <div style="font-weight:900;">${escapeHtml(KIND[a.kind]||a.kind)}${a.label?(' — '+escapeHtml(a.label)):''}</div>
          <span class="approval-status ${a.status==='pending'?'pending':(a.status==='approved'?'approved':'rejected')}">${a.status==='pending'?'مستني اعتماد':(a.status==='approved'?'تم':'مرفوض')}</span>
        </div>
        <div class="stat-sub">${escapeHtml(a.requestedBy||'')} · ${escapeHtml(when)}${a.reason?(' · السبب: '+escapeHtml(a.reason)):''}</div>
        ${diff?`<details class="gov-diff"><summary>قبل / بعد</summary>${diff}</details>`:''}
        ${(isMgr && a.status==='pending')?`<div class="approval-actions">
          <button class="approve-btn gov-ap" data-id="${a.id}" data-dec="approved">✓ موافقة</button>
          <button class="reject-btn gov-ap" data-id="${a.id}" data-dec="rejected">✕ رفض</button>
        </div>`:''}
      </div>`;
    }).join('');
    box.querySelectorAll('.gov-ap').forEach(b=>{
      b.addEventListener('click', ()=> govDecideApproval(b.dataset.id, b.dataset.dec));
    });
  }
  async function govDecideApproval(id, dec){
    const req = approvalReqs.find(a=>a.id===id);
    if(!req || req.status!=='pending') return;
    if(dec==='rejected'){ req.status='rejected'; req.decidedBy=currentUser?currentUser.name:'—'; req.decidedAt=new Date().toISOString(); await saveApprovalReqs(); govRenderApprovalRequests(); toast('تم الرفض'); return; }
    let ok = true;
    if(req.kind==='entry-edit'){
      const idx = entries.findIndex(e=>e.id===req.entityId);
      if(idx>-1){ const snap=JSON.stringify(entries); entries[idx] = Object.assign({}, entries[idx], req.after, { id:req.entityId }); ok = await saveEntries(); if(!ok) entries=JSON.parse(snap); }
    } else if(req.kind==='entry-delete'){
      const snap=JSON.stringify(entries); entries = entries.filter(e=>e.id!==req.entityId); ok = await saveEntries(); if(!ok) entries=JSON.parse(snap);
    } else if(req.kind==='expense-delete'){
      const snap=JSON.stringify(expenses); expenses = expenses.filter(e=>e.id!==req.entityId); ok = await saveExpenses(); if(!ok) expenses=JSON.parse(snap);
    } else if(req.kind==='plan-edit'){
      const snap=JSON.stringify(treatmentPlans);
      const idx = treatmentPlans.findIndex(p=>p.id===req.entityId);
      if(idx>-1) treatmentPlans[idx] = Object.assign({}, req.after, { id:req.entityId });
      ok = await saveTreatmentPlans(); if(!ok) treatmentPlans=JSON.parse(snap);
    } else if(req.kind==='expense-edit'){
      const snap=JSON.stringify(expenses);
      const idx = expenses.findIndex(e=>e.id===req.entityId);
      if(idx>-1) expenses[idx] = Object.assign({}, expenses[idx], req.after, { id:req.entityId });
      ok = await saveExpenses(); if(!ok) expenses=JSON.parse(snap);
    } else if(req.kind==='inv-edit'){
      const snap=JSON.stringify(inventoryItems);
      const idx = inventoryItems.findIndex(x=>x.id===req.entityId);
      if(idx>-1) inventoryItems[idx] = Object.assign({}, inventoryItems[idx], req.after, { id:req.entityId, qty:inventoryItems[idx].qty });
      ok = await saveInventoryItems(); if(!ok) inventoryItems=JSON.parse(snap);
    } else if(req.kind==='inv-del'){
      const snapI=JSON.stringify(inventoryItems), snapT=JSON.stringify(inventoryTx);
      inventoryItems = inventoryItems.filter(x=>x.id!==req.entityId);
      inventoryTx = inventoryTx.filter(t=>t.itemId!==req.entityId);
      ok = await saveInvPair(snapI, snapT);
    } else if(req.kind==='inv-move-edit'){
      const t = inventoryTx.find(x=>x.id===req.entityId);
      if(t){
        const snapI=JSON.stringify(inventoryItems), snapT=JSON.stringify(inventoryTx);
        const beforeMove = JSON.parse(JSON.stringify(t));
        invApplyMoveDelta(beforeMove, -1);
        Object.assign(t, req.after, { id:req.entityId });
        invApplyMoveDelta(t, +1);
        ok = await saveInvPair(snapI, snapT);
      }
    } else if(req.kind==='inv-move-delete'){
      const t = inventoryTx.find(x=>x.id===req.entityId);
      if(t){
        const snapI=JSON.stringify(inventoryItems), snapT=JSON.stringify(inventoryTx);
        invApplyMoveDelta(t, -1);
        inventoryTx = inventoryTx.filter(x=>x.id!==req.entityId);
        ok = await saveInvPair(snapI, snapT);
      }
    }
    if(!ok){ toast('ما اتنفذش — تعذر الحفظ'); return; }
    req.status='approved'; req.decidedBy=currentUser?currentUser.name:'—'; req.decidedAt=new Date().toISOString();
    await saveApprovalReqs();
    await logAction(`اعتماد ${req.label||req.kind}`, { module:'approvals', entity:{type:'approval', id:req.id}, before:req.before, after:req.after, reason:'موافقة المدير على طلب '+req.requestedBy });
    govRenderApprovalRequests();
    renderRecords(); renderDashboard(); renderExpenses(); renderPatients();
    try{ renderInventory(); }catch(e){}
    toast('تم الاعتماد والتنفيذ');
  }
  // ================= قفل التطبيق · الموجودون الآن · تنبيه التعليمات · الشات · إشعارات المواعيد =================

  // ---------- قفل التطبيق (بصمة/وجه فقط — بدون رمز PIN) ----------
  function lockStorageKey(){ return 'dz_lock_' + clinicCode + '_' + (currentUser ? (currentUser.uid || currentUser.id) : ''); }
  function lockRead(){ try{ return JSON.parse(localStorage.getItem(lockStorageKey()) || 'null'); }catch(e){ return null; } }
  function lockWrite(rec){ try{ if(rec) localStorage.setItem(lockStorageKey(), JSON.stringify(rec)); else localStorage.removeItem(lockStorageKey()); }catch(e){} }
  function bufToB64(buf){ let s=''; const u=new Uint8Array(buf); for(let i=0;i<u.length;i++) s+=String.fromCharCode(u[i]); return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
  function b64ToBuf(s){ s=String(s||'').replace(/-/g,'+').replace(/_/g,'/'); const bin=atob(s); const u=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i); return u.buffer; }
  const LOCK_BG_MS = 60000;     // القفل التلقائي لو التطبيق فضل في الخلفية المدة دي
  let lockSkipAutoUntil = 0;    // بعد إلغاء القفل بكلمة مرور الحساب: مانقفلش التطبيق فورًا
  function lockSkipAutoLock(){ lockSkipAutoUntil = Date.now() + 15000; }
  // القفل مفعّل بس لو في بصمة مسجّلة على الجهاز — أي سجل قديم برمز PIN بس ما يقفل التطبيق
  function lockActive(){ const rec = lockRead(); return !!(rec && rec.bioId); }
  async function lockBioSupported(){
    try{
      if(!window.PublicKeyCredential || !navigator.credentials) return false;
      if(PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      return true;
    }catch(e){ return false; }
  }
  async function lockBioRegister(){
    if(!currentUser) return false;
    if(!(await lockBioSupported())){ toast('البصمة / الوجه مش متاحة على الجهاز أو المتصفح ده'); return false; }
    try{
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'Dental Zone' },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: (currentUser.email || currentUser.name || 'user'), displayName: (currentUser.name || 'مستخدم') },
        pubKeyCredParams: [{ type:'public-key', alg:-7 }, { type:'public-key', alg:-257 }],
        authenticatorSelection: { authenticatorAttachment:'platform', userVerification:'required', residentKey:'preferred' },
        timeout: 60000
      }});
      if(!cred) return false;
      lockWrite({ bioId: bufToB64(cred.rawId), bioAt: Date.now() });
      return true;
    }catch(e){ console.warn('bio register', e); toast('تعذر تفعيل البصمة على الجهاز ده'); return false; }
  }
  async function lockBioVerify(){
    const rec = lockRead(); if(!rec || !rec.bioId) return false;
    try{
      const assertion = await navigator.credentials.get({ publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type:'public-key', id: b64ToBuf(rec.bioId) }],
        userVerification: 'required',
        timeout: 60000
      }});
      return !!assertion;
    }catch(e){ return false; }
  }
  function lockNow(){
    if(!currentUser || !lockActive()) return;
    const ov = document.getElementById('appLock'); if(!ov) return;
    const rbox = document.getElementById('lockResetBox'); if(rbox){ rbox.style.display = 'none'; rbox.innerHTML = ''; }
    const fbtn = document.getElementById('lockForgotBtn'); if(fbtn) fbtn.style.display = '';
    const lout = document.getElementById('lockLogoutBtn'); if(lout) lout.style.display = '';
    const lerr = document.getElementById('lockErr'); if(lerr){ lerr.style.display = ''; lerr.textContent = ''; }
    const sub = document.getElementById('lockUserSub'); if(sub) sub.textContent = (currentUser.name || '') + ' · ' + (ROLE_LABEL[currentUser.role] || '');
    const bio = document.getElementById('lockBioBtn'); if(bio) bio.style.display = 'block';
    ov.classList.add('on');
    const appEl = document.getElementById('app'); if(appEl) appEl.classList.add('dz-locked');
  }
  function lockHide(){
    const ov = document.getElementById('appLock'); if(ov) ov.classList.remove('on');
    const appEl = document.getElementById('app'); if(appEl) appEl.classList.remove('dz-locked');
  }
  function appLockAfterLogin(){
    try{ if(Date.now() < lockSkipAutoUntil) return; if(currentUser && lockActive()) lockNow(); }catch(e){}
  }
  async function lockTryBio(){
    const ok = await lockBioVerify();
    const err = document.getElementById('lockErr');
    if(!ok){ if(err) err.textContent = 'البصمة ما اتأكدتش — جرب مرة ثانية، أو اضغط «البصمة ما تشتغل؟» تحت'; return; }
    if(err) err.textContent = '';
    lockHide(); resetInactivityTimer();
  }
  function lockCloseModal(){ const m = document.getElementById('lockModal'); if(m) m.classList.remove('open'); }
  async function lockAccountPasswordOk(pw){
    try{
      const u = __auth.currentUser;
      const email = (u && u.email) || (currentUser && currentUser.email) || '';
      if(!u || !email || !pw) return false;
      const cred = firebase.auth.EmailAuthProvider.credential(email, pw);
      await u.reauthenticateWithCredential(cred);
      lockSkipAutoLock();
      return true;
    }catch(e){ console.warn('lock reauth', e); return false; }
  }
  // صندوق إلغاء قفل البصمة: يطلب كلمة مرور الحساب عشان يشيل قفل البصمة من الجهاز
  function lockRenderReset(container, opts){
    if(!container) return;
    opts = opts || {};
    container.innerHTML = `
      <div class="stat-sub" style="margin:8px 0 10px;text-align:right;line-height:1.8;">عشان تشيل قفل البصمة من الجهاز ده من غير بصمة، اكتب كلمة مرور حسابك (بريد الدخول) أول.</div>
      <input type="password" class="lock-reset-input" id="lockAccPw" placeholder="كلمة مرور الحساب" autocomplete="current-password" style="letter-spacing:1px;font-size:15px;">
      <div class="lock-err" id="lockRstErr"></div>
      <button type="button" class="btn-primary" id="lockRstOffBtn" style="width:100%;">إلغاء قفل البصمة</button>
      <div style="display:flex;gap:8px;margin-top:8px;">
        <button type="button" class="btn-mini" id="lockRstBackBtn" style="flex:1;">رجوع</button>
      </div>`;
    const q = id => container.querySelector('#' + id);
    const errEl = q('lockRstErr');
    const busy = on => { ['lockRstOffBtn','lockRstBackBtn'].forEach(id=>{ const b=q(id); if(b) b.disabled = !!on; }); };
    q('lockRstBackBtn').addEventListener('click', ()=>{ if(opts.back) opts.back(); else container.style.display = 'none'; });
    q('lockRstOffBtn').addEventListener('click', async ()=>{
      const pw = q('lockAccPw').value;
      errEl.textContent = '';
      if(!pw){ errEl.textContent = 'اكتب كلمة مرور الحساب'; return; }
      busy(true);
      const ok = await lockAccountPasswordOk(pw);
      busy(false);
      if(!ok){ errEl.textContent = 'كلمة مرور الحساب غلط — جرب تاني'; return; }
      lockWrite(null);
      logAction('إلغاء قفل البصمة بكلمة مرور الحساب');
      if(opts.removed) opts.removed();
      else { container.innerHTML = ''; container.style.display = 'none'; }
    });
  }
  async function openLockModal(){
    const box = document.getElementById('lockModalBody'); const modal = document.getElementById('lockModal');
    if(!box || !modal || !currentUser) return;
    const rec = lockRead(); const has = !!(rec && rec.bioId);
    const bioOk = await lockBioSupported();
    if(!has){
      box.innerHTML = `
        <div class="stat-sub" style="margin-bottom:10px;">سجّل بصمة الجهاز (أو الوجه) وبعدها التطبيق راح يطلبها أول ما تفتحه على الجهاز ده. ما فيه رمز PIN.</div>
        <button type="button" class="btn-primary" id="lockBioRegBtn" style="width:100%;">👆 تسجيل البصمة وتفعيل القفل</button>
        <div class="lock-err" id="lockMsg" style="margin-top:8px;"></div>
        <div class="stat-sub" style="margin-top:8px;">القفل خاص بالجهاز ده وبالحساب ده — مش بيأثر على الأجهزة التانية.</div>`;
      if(!bioOk){ const e = document.getElementById('lockMsg'); if(e) e.textContent = 'البصمة / الوجه مش متاحة على الجهاز أو المتصفح ده'; const b = document.getElementById('lockBioRegBtn'); if(b) b.disabled = true; }
      const regBtn = document.getElementById('lockBioRegBtn');
      if(regBtn) regBtn.addEventListener('click', async ()=>{
        const ok = await lockBioRegister();
        if(!ok) return;
        lockCloseModal();
        toast('تم تسجيل البصمة ✅');
        logAction('تسجيل قفل التطبيق بالبصمة على الجهاز');
      });
    } else {
      box.innerHTML = `
        <div class="stat-sub" style="margin-bottom:10px;">قفل البصمة مفعّل على الجهاز ده.</div>
        <button type="button" class="btn-primary" id="lockNowBtn" style="width:100%;">🔒 اقفل التطبيق الآن</button>
        <div style="display:flex;gap:8px;margin-top:10px;">
          <button type="button" class="btn-mini" id="lockBioOffBtn" style="flex:1;">إلغاء قفل البصمة</button>
        </div>`;
      document.getElementById('lockNowBtn').addEventListener('click', ()=>{ lockCloseModal(); lockNow(); });
      document.getElementById('lockBioOffBtn').addEventListener('click', ()=>{
        if(!confirm('إلغاء قفل البصمة على الجهاز ده؟ التطبيق راح يفتح بدون بصمة.')) return;
        lockWrite(null);
        lockCloseModal();
        toast('تم إلغاء قفل البصمة');
        logAction('إلغاء قفل البصمة من الإعدادات');
      });
    }
    modal.classList.add('open');
  }
  (function bindLockUi(){
    const b2 = document.getElementById('lockBioBtn'); if(b2) b2.addEventListener('click', lockTryBio);
    const b3 = document.getElementById('lockLogoutBtn'); if(b3) b3.addEventListener('click', ()=>{ lockHide(); logout(); });
    const b4 = document.getElementById('lockCloseBtn'); if(b4) b4.addEventListener('click', lockCloseModal);
    // البصمة ما تشتغل؟ إلغاء قفل البصمة بكلمة مرور الحساب
    const lockScreenResetShow = ()=>{
      const box = document.getElementById('lockResetBox'); if(!box) return;
      ['lockErr','lockBioBtn','lockForgotBtn','lockLogoutBtn'].forEach(id=>{ const el = document.getElementById(id); if(el) el.style.display = 'none'; });
      box.style.display = 'block';
      lockRenderReset(box, {
        back: ()=>{ box.style.display = 'none'; box.innerHTML = ''; ['lockErr','lockBioBtn','lockForgotBtn','lockLogoutBtn'].forEach(id=>{ const el = document.getElementById(id); if(el) el.style.display = ''; }); },
        removed: ()=>{ box.style.display = 'none'; box.innerHTML = ''; lockHide(); toast('تم إلغاء قفل البصمة — التطبيق راح يفتح بدون قفل'); }
      });
    };
    const forgotBtn = document.getElementById('lockForgotBtn');
    if(forgotBtn) forgotBtn.addEventListener('click', lockScreenResetShow);
    const lm = document.getElementById('lockModal');
    if(lm) lm.addEventListener('click', e=>{ if(e.target === lm) lockCloseModal(); });
    // قفل تلقائي لو التطبيق فضل في الخلفية فترة (مثلاً حد سابه مفتوح ورمى الموبايل)
    let lockBgAt = 0;
    document.addEventListener('visibilitychange', ()=>{
      try{
        if(document.visibilityState === 'hidden'){ lockBgAt = Date.now(); return; }
        if(document.visibilityState === 'visible' && currentUser && lockBgAt){
          const ov = document.getElementById('appLock');
          const already = !!(ov && ov.classList.contains('on'));
          if(lockActive() && !already && (Date.now() - lockBgAt) >= LOCK_BG_MS) lockNow();
          lockBgAt = 0;
        }
      }catch(e){}
    });
  })();

  // ---------- /قفل التطبيق · حضور · تعليمات · شات · إشعارات ----------

  // ربط أزرار الشاشات الجديدة (السكربت الخارجي بينده من هنا)
  window.__gov = {
    diaryShift: d=>diaryShift(d),
    diaryToday: ()=>{ diaryDay = govToday(); renderDiary(); },
    diarySet: v=>{ diaryDay = v || govToday(); renderDiary(); },
    queueAdd: ()=>govSaveBooking(),
    pkgAdd: ()=>govAddPkg(),
    search: q=>govSearchRun(q)
  };
  // سقف المديونية: تحذير في نموذج الإضافة
  function govCreditWarning(){
    const el = document.getElementById('govCreditWarn');
    if(!el) return;
    const name = (document.getElementById('fPatient').value||'').trim();
    if(!name){ el.style.display='none'; return; }
    const p = patients.find(x=>norm(x.name)===norm(name));
    if(!p || !p.creditLimit){ el.style.display='none'; return; }
    const outstanding = entries.filter(e=>e.patientId===p.id).reduce((s,e)=>s+(Number(e.value)||0)-(Number(e.discount)||0)-(Number(e.paid)||0),0);
    if(outstanding > Number(p.creditLimit)){
      el.style.display='block';
      el.textContent = `⚠️ مديونية ${p.name} (${fmt(outstanding)} ج.م) تعدّت سقف ${fmt(Number(p.creditLimit))} ج.م`;
    } else { el.style.display='none'; }
  }

  // ---------- نسخ الخطة العلاجية ----------
  function govPlanVersionsHtml(d){
    const vers = (d && Array.isArray(d.versions)) ? d.versions : [];
    if(!vers.length) return '';
    return `<details class="gov-vers" style="margin-bottom:12px;">
      <summary>🕘 النسخ السابقة (${vers.length}) — القديم محفوظ زي ما هو</summary>
      <div style="margin-top:8px;">
        ${vers.map((v,i)=>{
          const dt = v.ts ? new Date(v.ts) : null;
          const when = dt && !isNaN(dt) ? dt.toLocaleString('ar-EG') : (v.ts||'');
          const snap = v.snapshot || {};
          const procs = Array.isArray(snap.procedures) ? snap.procedures.length : 0;
          return `<div class="gov-ver-item">
            <div class="stat-sub">نسخة ${vers.length-i} · ${escapeHtml(when)} · ${escapeHtml(v.by||'')}</div>
            <div style="font-size:12px;">التشخيص: ${escapeHtml(snap.diagnosis||'—')} · ${procs} إجراء · مدفوع ${fmt(Number(snap.paid)||0)} ج.م</div>
            <button type="button" class="btn-mini gov-ver-restore" data-i="${i}" style="margin-top:6px;">↩ استرجاع النسخة دي</button>
          </div>`;
        }).join('')}
      </div>
    </details>`;
  }
  function govRestorePlanVersion(i){
    if(!currentPlanDraft || !Array.isArray(currentPlanDraft.versions)) return;
    const v = currentPlanDraft.versions[i];
    if(!v || !v.snapshot) return;
    if(!confirm('استرجاع النسخة دي؟ التعديل الحالي هيتحفظ كنسخة قبل الاسترجاع.')) return;
    const cur = JSON.parse(JSON.stringify(currentPlanDraft));
    delete cur.versions;
    const vers = currentPlanDraft.versions.slice();
    vers.unshift({ v: vers.length+1, ts: new Date().toISOString(), by: currentUser?currentUser.name:'—', snapshot: cur });
    const restored = JSON.parse(JSON.stringify(v.snapshot));
    restored.id = currentPlanDraft.id;
    restored.versions = vers.slice(0,30);
    currentPlanDraft = restored;
    renderPlanEditor();
    toast('اترجعت النسخة — اضغط «حفظ الخطة» لتثبيتها');
  }

  // ---------- إضافة وأرشفة المرضى ----------
  function govPatientActive(p){ return !p || !p.archived; }
  function govActivePatients(){ return patients.filter(govPatientActive); }
  async function govAddPatient(){
    const nameEl = document.getElementById('npName');
    const medEl = document.getElementById('npMed');
    if(!nameEl) return;
    const name = (nameEl.value||'').trim();
    const med = (medEl.value||'').trim();
    if(!name){ toast('اكتب اسم المريض'); return; }
    if(patients.some(p=>norm(p.name)===norm(name) && !p.archived)){ toast('فيه مريض بنفس الاسم بالفعل'); return; }
    if(med && patients.some(p=>String(p.medNum||'')===med)){ toast('الرقم الطبي ده مستخدم لمريض تاني'); return; }
    const rec = { id: genId(), name, medNum: med, createdAt: new Date().toISOString(), createdBy: currentUser?currentUser.name:'—' };
    patients.push(rec);
    if(!(await savePatients())){ patients = patients.filter(p=>p.id!==rec.id); toast('ما اتحفظش — تعذر الحفظ'); return; }
    nameEl.value=''; medEl.value='';
    rebuildPatientDatalist(); renderPatients(); renderDashboard();
    toast('تمت إضافة المريض');
    logAction(`إضافة مريض: ${name}`, { module:'patients', entity:{type:'patient', id:rec.id}, after:rec });
  }
  async function govArchivePatient(pid){
    if(!currentUser || currentUser.role!=='manager'){ toast('الأرشفة من صلاحية المدير بس'); return; }
    const p = patients.find(x=>x.id===pid);
    if(!p) return;
    if(!p.archived){
      const reason = prompt(`أرشفة ملف ${p.name}؟ اكتب السبب (اختياري) — الملف وتاريخه هيفضلوا محفوظين.`);
      if(reason===null) return;
      p.archived = true; p.archivedAt = new Date().toISOString(); p.archivedBy = currentUser.name;
      if(reason.trim()) p.archiveReason = reason.trim();
    } else {
      if(!confirm(`إرجاع ${p.name} للقوايم النشطة؟`)) return;
      p.archived = false; p.archivedAt = null; p.archivedBy = null; p.archiveReason = '';
    }
    if(!(await savePatients())){ toast('ما اتحفظش'); return; }
    rebuildPatientDatalist(); renderPatients(); renderDashboard();
    try{ renderProfile(); }catch(e){}
    toast(p.archived ? 'تمت أرشفة المريض — ملفه محفوظ' : 'رجع للقائمة');
    logAction(p.archived ? `أرشفة مريض: ${p.name}` : `إرجاع مريض من الأرشيف: ${p.name}`,
      { module:'patients', entity:{type:'patient', id:p.id}, reason:p.archiveReason||'', after:{archived:p.archived} });
  }
  // ---------- قالب الاستيراد ----------
  async function govDownloadImportTemplate(){
    try{ await dzLoadXlsx(); }catch(e){ toast('تعذر تحميل مكتبة Excel — تأكد من الاتصال'); return; }
    const headers = ['التاريخ','اسم المريض','الرقم الطبي','رقم الايصال','الطبيب','نوع الخدمة','الاجراء','العدد','القيمة','الخصم','المدفوع'];
    const sample = ['2026-01-15','محمد أحمد','7556','1045','د. طارق س.','اجراءات','حشو عصب',1,1800,0,1800];
    const ws = XLSX.utils.aoa_to_sheet([headers, sample]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'عمليات');
    XLSX.writeFile(wb, 'dental-import-template.xlsx');
    toast('نزل قالب الاستيراد — املأه وارفعه');
  }

  // ---------- معاينة قبل الطباعة ----------
  let govPpZoomVal = 1;
  let govPpZoomable = false;
  const GOV_PP_ZOOM_MIN = 1, GOV_PP_ZOOM_MAX = 2.5;
  function govPpApplyZoom(v){
    govPpZoomVal = Math.max(GOV_PP_ZOOM_MIN, Math.min(GOV_PP_ZOOM_MAX, v));
    const box = document.getElementById('govPpZoom');
    const pct = document.getElementById('govPpZoomPct');
    if(!box) return;
    if('zoom' in document.documentElement.style){
      box.style.zoom = String(govPpZoomVal);
      box.style.transform = '';
      box.style.width = '';
    } else {
      box.style.transformOrigin = 'top right';
      box.style.transform = 'scale(' + govPpZoomVal + ')';
      box.style.width = (100 / govPpZoomVal) + '%';
    }
    if(pct) pct.textContent = Math.round(govPpZoomVal * 100) + '%';
  }
  function govShowPrintPreview(html, opts){
    let m = document.getElementById('govPrintPreview');
    if(!m){
      m = document.createElement('div');
      m.id = 'govPrintPreview';
      m.innerHTML = `
        <div class="gov-pp-box">
          <div class="gov-pp-head">
            <span>معاينة قبل الطباعة</span>
            <button type="button" id="govPpClose" aria-label="إغلاق">✕</button>
          </div>
          <div class="gov-pp-zoom" id="govPpZoomBar">
            <button type="button" id="govPpZoomOut" aria-label="تصغير">−</button>
            <span id="govPpZoomPct">100%</span>
            <button type="button" id="govPpZoomIn" aria-label="تكبير">+</button>
            <button type="button" id="govPpZoomReset">إعادة الضبط</button>
          </div>
          <div class="gov-pp-body" id="govPpBody" data-dz-zoomable="1"><div id="govPpZoom"></div></div>
          <div class="gov-pp-foot">
            <button type="button" class="btn-mini gold" id="govPpPrint" style="flex:1;">🖨 طباعة</button>
            <button type="button" class="btn-mini" id="govPpClose2" style="flex:1;">إغلاق</button>
          </div>
        </div>`;
      document.body.appendChild(m);
      const close = ()=> m.classList.remove('show');
      m.querySelector('#govPpClose').addEventListener('click', close);
      m.querySelector('#govPpClose2').addEventListener('click', close);
      m.addEventListener('click', ev=>{ if(ev.target===m) close(); });
      m.querySelector('#govPpPrint').addEventListener('click', ()=>{
        const body = document.getElementById('govPpZoom').innerHTML;
        close();
        printHtmlDoc(body);
      });
      m.querySelector('#govPpZoomIn').addEventListener('click', ()=> govPpApplyZoom(govPpZoomVal + 0.25));
      m.querySelector('#govPpZoomOut').addEventListener('click', ()=> govPpApplyZoom(govPpZoomVal - 0.25));
      m.querySelector('#govPpZoomReset').addEventListener('click', ()=> govPpApplyZoom(1));
      /* تكبير بالإصبعين جوه المعاينة */
      const bodyEl = m.querySelector('#govPpBody');
      let pinch = null;
      const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
      bodyEl.addEventListener('touchstart', ev=>{
        if(!govPpZoomable || !ev.touches || ev.touches.length !== 2) return;
        pinch = { d: dist(ev.touches) || 1, s: govPpZoomVal };
        ev.preventDefault();
      }, { passive:false });
      bodyEl.addEventListener('touchmove', ev=>{
        if(!pinch || !ev.touches || ev.touches.length !== 2) return;
        ev.preventDefault();
        govPpApplyZoom(pinch.s * (dist(ev.touches) / pinch.d));
      }, { passive:false });
      const endPinch = ev=>{ if(!ev.touches || ev.touches.length < 2) pinch = null; };
      bodyEl.addEventListener('touchend', endPinch);
      bodyEl.addEventListener('touchcancel', endPinch);
    }
    govPpZoomable = !!(opts && opts.zoom);
    const bar = document.getElementById('govPpZoomBar');
    if(bar) bar.classList.toggle('show', govPpZoomable);
    document.getElementById('govPpZoom').innerHTML = html;
    govPpApplyZoom(1);
    m.classList.add('show');
    const body = document.getElementById('govPpBody');
    body.scrollTop = 0;
    body.scrollLeft = 0;
  }
  function renderUsers(){
    refreshSecurityStatus();
    try{ renderCloudBackups(); }catch(e){}
    const nameInput = document.getElementById('clinicNameInput');
    if(nameInput) nameInput.value = settings.clinicName || '';
    const box = document.getElementById('usersList');
    if(!box) return;
    box.innerHTML = '';
    if(!users.length){ box.innerHTML = '<div class="empty-note">لا يوجد مستخدمون</div>'; return; }
    const ro = !!(currentUser && currentUser.supervisorView);
    users.forEach(u=>{
      const row = document.createElement('div');
      row.className = 'doc-list-row';
      row.innerHTML = `
        <div class="doc-list-top">
          <div class="doc-list-name">${escapeHtml(u.name)} <span class="role-badge">${ROLE_LABEL[u.role]}</span></div>
          ${ro ? '' : `<div style="display:flex;gap:6px;align-items:center;">
            <button class="btn-mini rename-user-btn" data-id="${u.id}" title="تعديل الاسم">✎</button>
            <button class="btn-mini logout-user-btn" data-id="${u.id}" title="تسجيل خروج المستخدم من كل الأجهزة">🚪</button>
            <button class="rm-btn" data-id="${u.id}" ${u.id===currentUser.id?'disabled style="opacity:.3"':''}>✕</button>
          </div>`}
        </div>
        <div class="stat-sub" style="margin-top:2px;">بريد الدخول: ${escapeHtml(u.email||'')}${u.autoEmail?' (اتعمل تلقائي — ده اللي هيدخل بيه)':''}${u.linkedDoctor?(' · مرتبط بـ '+escapeHtml(u.linkedDoctor)):''}${u.labId?(' · معمل: '+escapeHtml((labsData.labs.find(l=>l.id===u.labId)||{}).name||'؟')):''}</div>
      `;
      box.appendChild(row);
      if(!ro){ try{ row.appendChild(govPermsPanel(u)); }catch(e){ console.warn('perms panel', e); } }
    });
    box.querySelectorAll('.rename-user-btn').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const u = users.find(x=>x.id===b.dataset.id || x.uid===b.dataset.id);
        if(!u) return;
        const newName = prompt('الاسم الجديد للمستخدم:', u.name||'');
        if(newName===null) return;
        const trimmed = newName.trim();
        if(!trimmed || trimmed===u.name) return;
        const oldName = u.name;
        u.name = trimmed;
        const ok = await saveUsers();
        if(!ok){ u.name = oldName; toast('تعذر حفظ الاسم — راجع الصلاحيات'); renderUsers(); return; }
        if(currentUser && (currentUser.uid===u.uid || currentUser.id===u.id)){ currentUser.name = trimmed; applyRolePermissions(); }
        renderUsers();
        toast('تم تعديل الاسم');
        logAction(`تعديل اسم المستخدم: ${oldName} → ${trimmed}`);
      });
    });
    box.querySelectorAll('.logout-user-btn').forEach(b=>{
      b.addEventListener('click', async ()=>{
        const u = users.find(x=>x.id===b.dataset.id || x.uid===b.dataset.id);
        if(!u) return;
        await dzLogoutAllDevices(u.uid || u.id, u.name);
      });
    });
    box.querySelectorAll('.rm-btn').forEach(b=>{
      if(b.disabled) return;
      b.addEventListener('click', async ()=>{
        const removed = users.find(u=>u.id===b.dataset.id);
        if(removed && !confirm(`حذف حساب "${removed.name}"؟ مش هيقدر يدخل تاني.`)) return;
        users = users.filter(u=>u.id!==b.dataset.id);
        await saveUsers();
        renderUsers();
        toast('تم حذف المستخدم');
        if(removed) logAction(`حذف مستخدم: ${removed.name}`);
      });
    });
  }


  // ===== الجسر بين النواة والوحدات المؤجلة (app-realtime / app-ocr) =====
  const __dzExports = {
    SHARED, ROLE_LABEL, clinicRef, escapeHtml, activeViewName, allowedTabs, toast, genId,
    govWriteBlocked, norm, dzCloudBackupAuto, logAction, fmt, switchTab, bkAddDays, govToday,
    renderDiary, bkTime, bkNormStatus, groupKeyOf, normName, nameSimilarity, patientByMedNum,
    updatePatientStatus, updateMedNumStatus, startContinuePayment, fValue, renderCartList,
    checkReceiptDuplicate, resetForm
  };
  Object.keys(__dzExports).forEach(function(k){ window[k] = __dzExports[k]; });

  let dzRealtimePromise = null;
  function dzLoadRealtime(){
    if(window.__dzRealtimeLoaded) return Promise.resolve();
    if(dzRealtimePromise) return dzRealtimePromise;
    dzRealtimePromise = new Promise(function(resolve, reject){
      const s = document.createElement('script');
      s.src = 'js/app-realtime.min.js'; s.async = true;
      s.onload = function(){ if(window.__dzRealtimeLoaded){ resolve(); } else { dzRealtimePromise = null; reject(new Error('realtime')); } };
      s.onerror = function(){ dzRealtimePromise = null; reject(new Error('realtime')); };
      document.head.appendChild(s);
    });
    return dzRealtimePromise;
  }
  let dzOcrPromise = null;
  function dzLoadOcr(){
    if(window.__dzOcrLoaded) return Promise.resolve();
    if(dzOcrPromise) return dzOcrPromise;
    dzOcrPromise = new Promise(function(resolve, reject){
      const s = document.createElement('script');
      s.src = 'js/app-ocr.min.js'; s.async = true;
      s.onload = function(){ if(window.__dzOcrLoaded){ resolve(); } else { dzOcrPromise = null; reject(new Error('ocr')); } };
      s.onerror = function(){ dzOcrPromise = null; reject(new Error('ocr')); };
      document.head.appendChild(s);
    });
    return dzOcrPromise;
  }
  function dzLazyStub(name, loader){
    const stub = function(){
      const self = this, args = arguments;
      return loader().then(function(){
        const fn = window[name];
        if(typeof fn === 'function' && fn !== stub) return fn.apply(self, args);
      }).catch(function(e){ console.error('module load', name, e); });
    };
    return stub;
  }
  ['dzCheckInstrAlerts','chatMarkSeen','renderChat','dzCollabAfterPerms','dzStartCollab','dzStopCollab',
   'dzPushRemoveDoc','dzPushInstr','dzStockLowAfterChange','dzSyncTomorrowPlan','renderNotifBtn',
   'dzEnableNotif','dzScheduleNotifCheck'].forEach(function(n){
    if(typeof window[n] === 'undefined') window[n] = dzLazyStub(n, dzLoadRealtime);
  });
  if(typeof window.dzPushWorkerBase === 'undefined') window.dzPushWorkerBase = function(){ return ''; };
  ['clearOcrState','clearPhotoState','showPhotoPreview','uploadReceiptPhoto','loadReceiptPhoto','openEntryPhoto','openDzImageViewer'].forEach(function(n){
    if(typeof window[n] === 'undefined') window[n] = dzLazyStub(n, dzLoadOcr);
  });

})();
