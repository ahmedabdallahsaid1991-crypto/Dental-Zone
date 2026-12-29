/* Dental Zone — وحدة الحضور والشات والمكالمات والإشعارات (realtime)
   تُحمَّل بعد تسجيل الدخول من js/app.min.js عبر dzLoadRealtime().
   بتشارك الحالة والدوال مع النواة من خلال خصائص window اللي بتتعرّف في app.js. */
(function(){
  // ---------- الموجودون الآن (presence) ----------
  let dzPresenceUnsub = null, dzPresenceTimer = null, dzOnlineUsers = [], dzPresenceAll = [];
  function dzPresenceActive(){ return !!(currentUser && clinicCode && __db && currentUser.role !== 'lab'); }
  async function dzPresenceBeat(){
    if(!dzPresenceActive()) return;
    try{
      const uid = currentUser.uid || currentUser.id;
      await clinicRef().collection('presence').doc(uid).set(Object.assign({ uid, name: currentUser.name || '', role: currentUser.role || '', ts: Date.now(), at: new Date().toISOString() }, dzTypingSnapshot()));
    }catch(e){ /* ممكن القواعد لسه ما اتحدثتش */ }
  }
  function renderPresenceBar(){
    const el = document.getElementById('presenceBar');
    if(!el) return;
    if(!currentUser || currentUser.role === 'lab' || !dzOnlineUsers.length){ el.style.display = 'none'; el.innerHTML = ''; return; }
    el.style.display = 'block';
    el.innerHTML = `<span class="presence-dot"></span> موجودين دلوقتي (${dzOnlineUsers.length}): ` + dzOnlineUsers.map(u=>`<b>${escapeHtml(u.name || '—')}</b>${u.role && ROLE_LABEL[u.role] ? ` <small>(${ROLE_LABEL[u.role]})</small>` : ''}`).join(' · ');
  }
  function dzStartPresence(){
    dzStopPresence();
    if(!dzPresenceActive()) return;
    dzPresenceBeat();
    dzPresenceTimer = setInterval(dzPresenceBeat, 45000);
    try{
      dzPresenceUnsub = clinicRef().collection('presence').onSnapshot(snap=>{
        const now = Date.now();
        dzPresenceAll = snap.docs.map(d=>Object.assign({ uid: d.id }, d.data())).filter(u=> u && u.uid);
        dzOnlineUsers = dzPresenceAll.filter(u=> u.ts && (now - Number(u.ts) < 130000));
        renderPresenceBar();
        try{ if(chatPeopleOpen) renderChatPeople(); }catch(e){}
        try{ if(activeViewName()==='chat') renderChatTyping(); }catch(e){}
      }, err=>{ console.warn('presence', err); });
    }catch(e){ console.warn('presence start', e); }
  }
  function dzStopPresence(){
    if(dzPresenceTimer){ clearInterval(dzPresenceTimer); dzPresenceTimer = null; }
    if(dzPresenceUnsub){ try{ dzPresenceUnsub(); }catch(e){} dzPresenceUnsub = null; }
    if(dzPresenceActive()){
      try{
        const uid = currentUser.uid || currentUser.id;
        clinicRef().collection('presence').doc(uid).set({ uid, name: currentUser.name || '', role: currentUser.role || '', ts: 0, lastSeen: Date.now(), at: new Date().toISOString() }).catch(()=>{});
      }catch(e){}
    }
    dzTyping = null;
    if(dzTypingWriteTimer){ clearTimeout(dzTypingWriteTimer); dzTypingWriteTimer = null; }
    dzOnlineUsers = [];
    dzPresenceAll = [];
    renderPresenceBar();
    try{ renderChatPeople(); }catch(e){}
  }

  // ---------- تنبيه التعليمات الجديدة للموجودين ----------
  let dzInstrAlertIds = [];
  function dzInstrSeenKey(){ return 'dz_instr_seen_' + clinicCode + '_' + (currentUser ? (currentUser.uid || currentUser.id) : ''); }
  function dzInstrSeen(){ try{ return JSON.parse(localStorage.getItem(dzInstrSeenKey()) || '[]'); }catch(e){ return []; } }
  function dzInstrSeenSave(ids){ try{ localStorage.setItem(dzInstrSeenKey(), JSON.stringify(ids.slice(-200))); }catch(e){} }
  function dzCheckInstrAlerts(){
    if(!currentUser || currentUser.role === 'lab') return;
    const active = (instructions || []).filter(i=> i && i.active !== false && i.text);
    if(!active.length) return;
    const seen = dzInstrSeen();
    const mineName = currentUser.name || '';
    let changed = false;
    active.forEach(i=>{ if(i.by === mineName && !seen.includes(i.id)){ seen.push(i.id); changed = true; } });
    if(changed) dzInstrSeenSave(seen);
    const fresh = active.filter(i=> !seen.includes(i.id));
    const alertEl = document.getElementById('instrAlert');
    if(!alertEl || !fresh.length) return;
    if(alertEl.classList.contains('open')) return;
    dzInstrAlertIds = fresh.map(i=> i.id);
    const body = document.getElementById('instrAlertBody');
    if(body) body.innerHTML = fresh.slice(0, 3).map(i=>`<div class="instr-item"><div>${escapeHtml(i.text)}</div><div class="stat-sub">— ${escapeHtml(i.by || 'الإدارة')} · ${escapeHtml(String(i.ts || '').slice(0,10))}</div></div>`).join('');
    alertEl.classList.add('open');
  }
  function dzInstrAlertAck(){
    const seen = dzInstrSeen();
    dzInstrAlertIds.forEach(id=>{ if(!seen.includes(id)) seen.push(id); });
    dzInstrSeenSave(seen);
    dzInstrAlertIds = [];
    const el = document.getElementById('instrAlert'); if(el) el.classList.remove('open');
  }
  (function bindInstrAlert(){ const b = document.getElementById('instrAlertOk'); if(b) b.addEventListener('click', dzInstrAlertAck); })();

  // ---------- شات الفريق ----------
  let chatMsgs = [];
  let chatReplyTo = null;
  let chatReactTarget = null;
  let chatDm = null;          // { uid, name, role } لو رسالة خاصة، أو null لشات الفريق
  let dzPendingDm = null;     // رسالة خاصة مطلوب فتحها من إشعار: { uid, name }
  let chatPeopleOpen = false;
  let dzChatUnsub = null;
  let dzChatBound = false;
  let chatMigrated = {};
  let chatEditId = null, chatFwdMsg = null, chatUnreadAnchor = null;
  let dzTyping = null, dzTypingWriteTimer = null;
  function dzTypingSnapshot(){
    if(dzTyping && dzTyping.to && (Date.now() - dzTyping.ts) < 5500) return { typingTo: dzTyping.to, typingTs: dzTyping.ts };
    return {};
  }
  function dzTypingPing(){
    if(!dzPresenceActive() || !currentUser) return;
    dzTyping = { to: chatDm ? chatDm.uid : 'team', ts: Date.now() };
    if(dzTypingWriteTimer) return;
    dzTypingWriteTimer = setTimeout(()=>{ dzTypingWriteTimer = null; if(dzTyping && (Date.now() - dzTyping.ts) < 5500) dzPresenceBeat(); }, 1200);
  }
  function dzTypingStop(){
    if(!dzTyping) return;
    dzTyping = null;
    if(dzTypingWriteTimer){ clearTimeout(dzTypingWriteTimer); dzTypingWriteTimer = null; }
    dzPresenceBeat();
  }
  function renderChatTyping(){
    const el = document.getElementById('chatTyping');
    if(!el) return;
    clearTimeout(renderChatTyping._t);
    if(!currentUser || !chatCanUse() || activeViewName() !== 'chat'){ el.classList.remove('on'); el.textContent = ''; return; }
    const me = chatMeUid(), target = chatDm ? chatDm.uid : 'team', now = Date.now();
    const names = (dzPresenceAll || []).filter(u=> u && u.uid && u.uid !== me && u.typingTo === target && u.typingTs && (now - Number(u.typingTs) < 5500)).map(u=> u.name || '—');
    if(!names.length){ el.classList.remove('on'); el.textContent = ''; return; }
    el.textContent = '✎ ' + names.slice(0, 2).join(' و ') + (names.length > 2 ? ' وغيرهم' : '') + ' بيكتب' + (names.length > 1 ? 'وا' : '') + ' الآن…';
    el.classList.add('on');
    renderChatTyping._t = setTimeout(()=>{ try{ renderChatTyping(); }catch(e){} }, 2000);
  }
  function dzFmtLastSeen(ts){
    ts = Number(ts) || 0;
    if(!ts) return '';
    const d = new Date(ts), now = new Date();
    const hm = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    if(diff === 0) return 'آخر ظهور اليوم ' + hm;
    if(diff === 1) return 'آخر ظهور أمس ' + hm;
    try{ return 'آخر ظهور ' + d.toLocaleDateString('ar-EG', { day:'numeric', month:'short' }); }catch(e){ return 'آخر ظهور ' + hm; }
  }
  function chatLinkify(t){
    const esc = escapeHtml(String(t || ''));
    return esc.replace(/(https?:\/\/[^\s<]+|www\.[^\s<]+)/g, u=>{
      let href = u;
      if(href.indexOf('http') !== 0) href = 'https://' + href;
      return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + u + '</a>';
    });
  }
  function chatFileIcon(f){
    const ty = String((f && f.type) || ''), nm = String((f && f.name) || '').toLowerCase();
    const ext = (nm.split('.').pop() || '');
    if(ty.indexOf('image/') === 0) return '🖼';
    if(ty === 'application/pdf' || ext === 'pdf') return '📄';
    if(/sheet|excel|csv/.test(ty) || /^(xlsx?|csv)$/.test(ext)) return '📊';
    if(/word|document/.test(ty) || /^(docx?|rtf)$/.test(ext)) return '📝';
    if(/zip|rar|compressed/.test(ty) || /^(zip|rar|7z)$/.test(ext)) return '🗜';
    if(ty.indexOf('audio/') === 0 || /^(mp3|wav|m4a|ogg)$/.test(ext)) return '🎵';
    if(ty.indexOf('video/') === 0 || /^(mp4|mov|mkv)$/.test(ext)) return '🎬';
    return '📎';
  }
  function chatFmtSize(n){
    n = Number(n) || 0;
    if(n < 1024) return n + ' بايت';
    if(n < 1048576) return (n / 1024).toFixed(0) + ' ك.ب';
    return (n / 1048576).toFixed(1) + ' م.ب';
  }
  function chatMeUid(){ return currentUser ? (currentUser.uid || currentUser.id) : ''; }
  function chatIsDm(m){ return !!(m && m.to); }
  // مجموعة الرسالة: chat للفريق و dm للخاصة
  function chatColFor(m){
    if(m && m._col) return m._col;
    return chatIsDm(m) ? 'dm' : 'chat';
  }
  function chatSeenKeyFor(dm){
    return 'dz_chat_seen_' + clinicCode + '_' + chatMeUid() + (dm && dm.uid ? ('_dm_' + dm.uid) : '');
  }
  function chatLastSeenKey(){ return chatSeenKeyFor(null); }
  function chatSeenAtFor(dm){
    const k = chatSeenKeyFor(dm);
    let v = null;
    try{ v = localStorage.getItem(k); }catch(e){}
    if(v === null || v === undefined){
      if(dm && dm.uid) return 0; // محادثة خاصة لسه مفتحتش: أي رسالة فيها تتحسب غير مقروءة
      v = String(Date.now()); try{ localStorage.setItem(k, v); }catch(e){}
    }
    return Number(v) || 0;
  }
  function chatSeenAt(){ return chatSeenAtFor(null); }
  function chatMarkSeen(fromOpen){
    try{
      if(fromOpen){
        const seen = chatSeenAtFor(chatDm), me = chatMeUid();
        const un = chatVisibleMsgs().filter(m=> m && m.uid !== me && (Number(m.ts) || 0) > seen);
        chatUnreadAnchor = un.length ? Math.min.apply(null, un.map(m=> Number(m.ts) || 0)) : null;
      }
      localStorage.setItem(chatSeenKeyFor(chatDm), String(Date.now()));
    }catch(e){}
    renderChatBadge(); renderChatPeople();
    try{ chatMarkReads(); }catch(e){}
  }
  let chatReadMarked = {};
  function chatMarkReads(){
    if(!currentUser || !chatCanUse()) return;
    if(document.visibilityState !== 'visible' || activeViewName() !== 'chat') return;
    const me = chatMeUid();
    const now = Date.now();
    chatVisibleMsgs().filter(m=> m && m.uid !== me && !(m.readBy && m.readBy[me])).slice(-30).forEach(m=>{
      const key = chatColFor(m) + ':' + m.id;
      if(chatReadMarked[key]) return;
      chatReadMarked[key] = 1;
      if(!m.readBy || typeof m.readBy !== 'object') m.readBy = {};
      m.readBy[me] = now;
      try{
        clinicRef().collection(chatColFor(m)).doc(m.id).set({ readBy: { [me]: now } }, { merge: true })
          .catch(err=>{ delete chatReadMarked[key]; console.warn('read receipt', err); });
      }catch(e){ delete chatReadMarked[key]; }
    });
  }
  function chatCanUse(){ return !!(currentUser && allowedTabs().includes('chat')); }
  function chatVisibleMsgs(){
    const me = chatMeUid();
    if(!chatDm) return chatMsgs.filter(m=> !chatIsDm(m));
    return chatMsgs.filter(m=> chatIsDm(m) && ((m.uid === me && m.to === chatDm.uid) || (m.uid === chatDm.uid && m.to === me)));
  }
  function chatUnreadTeam(){
    const me = chatMeUid(), seen = chatSeenAtFor(null);
    return chatMsgs.filter(m=> m && !chatIsDm(m) && m.uid !== me && Number(m.ts || 0) > seen).length;
  }
  function chatUnreadDm(peer){
    const me = chatMeUid(), seen = chatSeenAtFor({ uid: peer });
    return chatMsgs.filter(m=> m && m.uid === peer && m.to === me && Number(m.ts || 0) > seen).length;
  }
  function chatUnreadTotal(){
    const me = chatMeUid();
    let n = chatUnreadTeam();
    const peers = {};
    chatMsgs.forEach(m=>{ if(m && m.to === me && m.uid !== me && !peers[m.uid]){ peers[m.uid] = 1; n += chatUnreadDm(m.uid); } });
    return n;
  }
  function dzSetAppBadge(n){
    try{
      if(typeof navigator === 'undefined') return;
      n = Math.max(0, Number(n) || 0);
      if(n > 0){ if(navigator.setAppBadge){ const p = navigator.setAppBadge(n); if(p && p.catch) p.catch(()=>{}); } }
      else if(navigator.clearAppBadge){ const p = navigator.clearAppBadge(); if(p && p.catch) p.catch(()=>{}); }
    }catch(e){}
  }
  function renderChatBadge(){
    const badge = document.getElementById('chatBadge');
    if(!badge || !currentUser){ dzSetAppBadge(0); return; }
    if(!allowedTabs().includes('chat')){ badge.style.display = 'none'; dzSetAppBadge(0); return; }
    const unread = chatUnreadTotal();
    badge.style.display = unread ? 'flex' : 'none';
    badge.textContent = unread > 99 ? '99+' : unread;
    dzSetAppBadge(unread);
  }
  function chatPeopleList(){
    const me = chatMeUid();
    const map = {};
    const add = u=>{
      if(!u || !currentUser) return;
      const id = u.uid || u.id || '';
      if(!id || id === me || u.role === 'lab') return;
      if(!map[id]) map[id] = { uid: id, name: u.name || '—', role: u.role || '' };
    };
    (users || []).forEach(add);
    (dzPresenceAll || []).forEach(add);
    chatMsgs.forEach(m=>{ if(m && !chatIsDm(m)) add({ uid: m.uid, name: m.name, role: m.role }); });
    const online = {};
    (dzOnlineUsers || []).forEach(u=>{ if(u && u.uid) online[u.uid] = 1; });
    return Object.keys(map).map(k=> map[k]).sort((a,b)=>{
      const oa = online[a.uid] ? 0 : 1, ob = online[b.uid] ? 0 : 1;
      if(oa !== ob) return oa - ob;
      try{ return String(a.name).localeCompare(String(b.name), 'ar'); }catch(e){ return String(a.name) < String(b.name) ? -1 : 1; }
    }).map(p=> Object.assign(p, { online: !!online[p.uid] }));
  }
  function renderChatPeople(){
    const listEl = document.getElementById('chatPeopleList');
    if(!listEl || !currentUser) return;
    const teamRow = document.getElementById('chatTeamRow');
    if(teamRow) teamRow.classList.toggle('active', !chatDm && !dzCallPickKind);
    const pTitle = document.getElementById('chatPeopleTitle');
    if(pTitle) pTitle.textContent = dzCallPickKind ? ('اختار مين تحب تكلمه ' + (dzCallPickKind === 'video' ? 'بالفيديو' : 'بالصوت')) : 'اختار تحكي مع مين';
    const tu = document.getElementById('chatTeamUnread');
    if(tu){ const n = chatUnreadTeam(); tu.style.display = n ? '' : 'none'; tu.textContent = n > 99 ? '99+' : n; }
    if(!chatPeopleOpen) return;   // القائمة مقفولة — مش محتاجين نرسمها
    const people = chatPeopleList();
    if(!people.length){
      listEl.innerHTML = '<div class="chat-people-empty">لسه محدش تاني ظهر في القائمة — أي حد من الفريق يفتح التطبيق هيظهر هنا تلقائيًا.</div>';
      return;
    }
    listEl.innerHTML = people.map(p=>{
      const n = chatUnreadDm(p.uid);
      const active = !!(chatDm && chatDm.uid === p.uid);
      const roleTxt = (ROLE_LABEL[p.role] || '');
      const pres = (dzPresenceAll || []).find(u=> u && u.uid === p.uid);
      const seenTxt = (!p.online && pres && pres.lastSeen) ? dzFmtLastSeen(pres.lastSeen) : '';
      const subTxt = p.online ? (roleTxt ? (roleTxt + ' · متصل دلوقتي') : 'متصل دلوقتي') : (roleTxt + (seenTxt ? ((roleTxt ? ' · ' : '') + seenTxt) : ''));
      return `<button type="button" class="chat-person ${active ? 'active' : ''}" data-uid="${escapeHtml(p.uid)}">
        <span class="chat-person-av" style="background:${chatColorFor(p.name)}">${escapeHtml(String(p.name).trim().charAt(0) || '?')}</span>
        <span class="chat-person-info">
          <span class="chat-person-name">${escapeHtml(p.name)}${p.online ? '<span class="chat-online-dot" title="متصل دلوقتي"></span>' : ''}</span>
          <span class="chat-person-role">${escapeHtml(subTxt)}</span>
        </span>
        ${n ? `<span class="chat-person-unread">${n > 99 ? '99+' : n}</span>` : ''}
      </button>`;
    }).join('');
    listEl.querySelectorAll('.chat-person').forEach(b=> b.addEventListener('click', ()=>{
      const uid = b.dataset.uid;
      if(dzCallPickKind){
        const k = dzCallPickKind;
        dzCallPickKind = null;
        const p = chatPeopleList().find(x=> x.uid === uid);
        if(!p){ chatClosePeople(); return; }
        chatDm = { uid: p.uid, name: p.name, role: p.role };
        chatUnreadAnchor = null;
        try{ chatClearReply(); }catch(e){}
        chatClosePeople();
        chatMarkSeen(true);
        renderChat();
        dzCallStart(k);
        return;
      }
      chatOpenDm(uid);
    }));
  }
  function chatClosePeople(){ chatPeopleOpen = false; dzCallPickKind = null; const p = document.getElementById('chatPeople'); if(p) p.classList.remove('open'); }
  function chatTogglePeople(force){
    chatPeopleOpen = (typeof force === 'boolean') ? force : !chatPeopleOpen;
    const p = document.getElementById('chatPeople');
    if(p) p.classList.toggle('open', chatPeopleOpen);
    if(chatPeopleOpen){ renderChatPeople(); if(p){ try{ p.scrollTop = 0; }catch(e){} } }
  }
  function chatCloseMoreMenu(){
    const m = document.getElementById('chatMoreMenu');
    const b = document.getElementById('chatMoreBtn');
    if(m) m.classList.remove('open');
    if(b) b.setAttribute('aria-expanded', 'false');
  }
  function chatScrollToUnread(){
    const box = document.getElementById('chatList');
    if(!box) return;
    const div = box.querySelector('.chat-unread-sep');
    if(div){ try{ div.scrollIntoView({ block:'center' }); }catch(e){} }
    else box.scrollTop = box.scrollHeight;
  }
  function chatOpenTeam(){
    chatDm = null;
    dzCallPickKind = null;
    chatUnreadAnchor = null;
    try{ chatClearReply(); }catch(e){}
    chatClosePeople();
    chatMarkSeen(true);
    renderChat();
    chatScrollToUnread();
  }
  function chatOpenDm(uid){
    const p = chatPeopleList().find(x=> x.uid === uid);
    if(!p) return;
    dzCallPickKind = null;
    chatDm = { uid: p.uid, name: p.name, role: p.role };
    chatUnreadAnchor = null;
    try{ chatClearReply(); }catch(e){}
    chatClosePeople();
    chatMarkSeen(true);
    renderChat();
    chatScrollToUnread();
    const inp = document.getElementById('chatInput'); if(inp) inp.focus();
  }
  function chatApplyPendingDm(){
    const p = dzPendingDm; dzPendingDm = null;
    if(p && !chatDm){ chatDm = { uid: p.uid, name: p.name || '—', role: '' }; chatUnreadAnchor = null; try{ chatMarkSeen(true); }catch(e){} }
  }
  const CHAT_COLORS = ['#e57373','#f06292','#ba68c8','#9575cd','#7986cb','#64b5f6','#4fc3f7','#4dd0e1','#4db6ac','#81c784','#dce775','#ffd54f','#ffb74d','#ff8a65'];
  function chatColorFor(name){
    const str = String(name || '—'); let h = 0;
    for(let i=0;i<str.length;i++) h = (h*31 + str.charCodeAt(i)) >>> 0;
    return CHAT_COLORS[h % CHAT_COLORS.length];
  }
  function chatSnippet(t, n){
    t = String(t || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? (t.slice(0, n - 1) + '…') : t;
  }
  function chatDayLabel(ts){
    const d = new Date(ts), now = new Date();
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    if(diff === 0) return 'اليوم';
    if(diff === 1) return 'أمس';
    try{ return d.toLocaleDateString('ar-EG', { day:'numeric', month:'long', year:'numeric' }); }
    catch(e){ return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
  }
  function renderReplyBar(){
    const bar = document.getElementById('chatReplyBar');
    if(!bar) return;
    const nm = document.getElementById('chatReplyName');
    const tx = document.getElementById('chatReplyText');
    if(chatEditId){
      const em = chatMsgs.find(x=> x.id === chatEditId);
      if(nm) nm.textContent = 'تعديل الرسالة';
      if(tx) tx.textContent = em ? chatSnippet(em.text || '', 120) : '';
      bar.classList.add('open');
      return;
    }
    if(!chatReplyTo){ bar.classList.remove('open'); return; }
    if(nm) nm.textContent = 'رد على ' + (chatReplyTo.name || '—');
    if(tx) tx.textContent = chatSnippet(chatReplyTo.text, 120);
    bar.classList.add('open');
  }
  function chatStartEdit(id){
    const m = chatMsgs.find(x=> x.id === id);
    if(!m || !currentUser || m.uid !== chatMeUid() || !m.text){ return; }
    chatEditId = id;
    chatReplyTo = null; chatReactTarget = null;
    chatCloseEmojiRow();
    renderReplyBar();
    const inp = document.getElementById('chatInput');
    if(inp){ inp.value = m.text; chatAutoGrow(inp); inp.focus(); try{ inp.setSelectionRange(inp.value.length, inp.value.length); }catch(e){} }
  }
  async function chatCopy(id){
    const m = chatMsgs.find(x=> x.id === id);
    if(!m || !m.text) return;
    try{
      if(navigator.clipboard && navigator.clipboard.writeText){ await navigator.clipboard.writeText(m.text); toast('تم نسخ الرسالة ✅'); return; }
    }catch(e){}
    try{
      const ta = document.createElement('textarea');
      ta.value = m.text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      document.body.removeChild(ta);
      toast(ok ? 'تم نسخ الرسالة ✅' : 'تعذر النسخ');
    }catch(e){ toast('تعذر النسخ'); }
  }
  async function chatPinToggle(id){
    const m = chatMsgs.find(x=> x.id === id);
    if(!m || !currentUser || !chatCanUse()) return;
    const on = !(m.pinned && m.pinned.byUid);
    const old = m.pinned;
    if(on) m.pinned = { by: currentUser.name || '', byUid: chatMeUid(), ts: Date.now() };
    else delete m.pinned;
    renderChat();
    try{
      await clinicRef().collection(chatColFor(m)).doc(id).set({ pinned: on ? m.pinned : null }, { merge: true });
      toast(on ? 'اتثبتت الرسالة 📌' : 'اتفك تثبيت الرسالة');
    }catch(e){
      console.warn('pin', e);
      if(old) m.pinned = old; else delete m.pinned;
      renderChat();
      toast('التثبيت ما اتحفظش — راجع النت أو قواعد الأمان');
    }
  }
  function chatForwardClose(){ chatFwdMsg = null; const box = document.getElementById('chatFwdModal'); if(box) box.classList.remove('open'); }
  function chatForwardOpen(id){
    const m = chatMsgs.find(x=> x.id === id);
    if(!m || !chatCanUse()) return;
    if(!m.text && !m.img && !m.audio && !(m.file && m.file.url)){ toast('مفيش حاجة تتحوّل'); return; }
    chatFwdMsg = m;
    const box = document.getElementById('chatFwdModal');
    const listEl = document.getElementById('chatFwdList');
    if(!box || !listEl) return;
    const people = chatPeopleList();
    listEl.innerHTML = `<button type="button" class="dz-fwd-item" data-uid=""><span class="chat-person-av" style="background:#00a884;color:#fff">👥</span><span>شات الفريق</span></button>` +
      people.map(p=>`<button type="button" class="dz-fwd-item" data-uid="${escapeHtml(p.uid)}"><span class="chat-person-av" style="background:${chatColorFor(p.name)}">${escapeHtml(String(p.name).trim().charAt(0) || '?')}</span><span>${escapeHtml(p.name)}</span></button>`).join('');
    listEl.querySelectorAll('.dz-fwd-item').forEach(b=> b.addEventListener('click', ()=> chatForwardTo(b.dataset.uid || null)));
    box.classList.add('open');
  }
  async function chatForwardTo(toUid){
    const m = chatFwdMsg;
    if(!m || !currentUser){ chatForwardClose(); return; }
    const uid = chatMeUid();
    const target = toUid ? chatPeopleList().find(p=> p.uid === toUid) : null;
    const rec = { id: genId(), uid, name: currentUser.name || '', role: currentUser.role || '', text: String(m.text || '').slice(0, 1000), ts: Date.now(), at: new Date().toISOString(), fwd: '1' };
    if(target){ rec.to = target.uid; rec.toName = target.name || ''; rec.members = [uid, target.uid]; }
    if(m.img) rec.img = m.img;
    if(m.audio){ rec.audio = m.audio; rec.audioDur = Number(m.audioDur) || 0; if(m.audioMime) rec.audioMime = m.audioMime; }
    if(m.file && m.file.url) rec.file = m.file;
    chatForwardClose();
    try{
      await clinicRef().collection(target ? 'dm' : 'chat').doc(rec.id).set(rec);
      toast(target ? ('اتحوّلت لـ ' + (target.name || '—')) : 'اتحوّلت لشات الفريق');
      try{ dzPushChat(rec); }catch(e){}
    }catch(e){ console.warn('fwd', e); toast('التحويل ما اتبعتش — راجع النت أو قواعد الأمان'); }
  }
  function chatCloseEmojiRow(){
    const row = document.getElementById('chatEmoji');
    if(row) row.classList.remove('open');
  }
  function chatSetReply(id){
    const m = chatMsgs.find(x=> x.id === id);
    if(!m || !currentUser) return;
    const mine = m.uid === (currentUser.uid || currentUser.id);
    chatReplyTo = { id: m.id, name: mine ? 'إنت' : (m.name || '—'), text: m.text || (m.img ? '📷 صورة' : m.audio ? '🎙 رسالة صوتية' : '') };
    chatReactTarget = null;
    chatCloseEmojiRow();
    renderReplyBar();
    const inp = document.getElementById('chatInput');
    if(inp) inp.focus();
  }
  function chatClearReply(){
    chatReplyTo = null;
    chatEditId = null;
    chatReactTarget = null;
    chatCloseEmojiRow();
    renderReplyBar();
  }
  function chatPickReact(id){
    if(!chatMsgs.some(x=> x.id === id)) return;
    chatReactTarget = id;
    if(chatReplyTo){ chatReplyTo = null; renderReplyBar(); }
    const row = document.getElementById('chatEmoji');
    if(row){ row.classList.add('open'); try{ row.scrollIntoView({ block:'nearest' }); }catch(e){} }
    toast('اختار إيموجي للريأكشن');
  }
  function chatScrollToMsg(id){
    if(!id) return;
    const box = document.getElementById('chatList');
    if(!box) return;
    let row = null;
    try{ row = box.querySelector('.chat-row[data-id="' + String(id).replace(/["\\]/g, '') + '"]'); }catch(e){}
    if(!row) return;
    try{ row.scrollIntoView({ block:'center', behavior:'smooth' }); }catch(e){}
    row.classList.remove('flash');
    void row.offsetWidth;
    row.classList.add('flash');
    setTimeout(()=> row.classList.remove('flash'), 1300);
  }
  async function chatReact(id, emoji){
    const m = chatMsgs.find(x=> x.id === id);
    if(!m || !currentUser || !emoji) return;
    if(!chatCanUse()){ toast('الشات مش متاح لدورك'); return; }
    const blk = govWriteBlocked('chat'); if(blk){ toast(blk); return; }
    const uid = currentUser.uid || currentUser.id;
    const cur = {};
    const old = (m.reactions && typeof m.reactions === 'object') ? m.reactions : {};
    Object.keys(old).forEach(e=>{ if(Array.isArray(old[e]) && old[e].length) cur[e] = old[e].slice(); });
    const arr = cur[emoji] ? cur[emoji] : [];
    const i = arr.indexOf(uid);
    if(i >= 0) arr.splice(i, 1); else arr.push(uid);
    if(arr.length) cur[emoji] = arr; else delete cur[emoji];
    m.reactions = cur;
    renderChat();
    try{ await clinicRef().collection(chatColFor(m)).doc(id).set({ reactions: cur }, { merge: true }); }
    catch(e){ console.error('chat react', e); toast('الريأكشن ما اتسجلش — راجع النت أو قواعد الأمان'); }
  }
  function chatPinnedMsg(){
    const list = chatVisibleMsgs().filter(m=> m && m.pinned && typeof m.pinned === 'object' && m.pinned.byUid && m.pinned.ts);
    if(!list.length) return null;
    return list.reduce((a,b)=> (Number(b.pinned.ts) || 0) > (Number(a.pinned.ts) || 0) ? b : a);
  }
  function renderChatPin(){
    const bar = document.getElementById('chatPinBar');
    if(!bar) return;
    const pin = chatPinnedMsg();
    bar.classList.toggle('open', !!pin);
    if(!pin) return;
    const info = document.getElementById('chatPinInfo');
    const txt = document.getElementById('chatPinText');
    if(txt) txt.textContent = chatSnippet(pin.text || (pin.file ? ('📎 ' + (pin.file.name || 'ملف')) : pin.img ? '📷 صورة' : pin.audio ? '🎙 رسالة صوتية' : '—'), 120);
    if(info) info.dataset.id = pin.id;
  }
  function chatListDelegateClick(e){
    const t = e.target;
    if(!t || !t.closest) return;
    const act = t.closest('.chat-del, .chat-react-chip, .chat-quote, .chat-act, .chat-img');
    if(!act) return;
    e.stopPropagation();
    if(act.classList.contains('chat-del')){ chatDelete(act.dataset.id); return; }
    if(act.classList.contains('chat-react-chip')){ chatReact(act.dataset.id, act.dataset.emoji); return; }
    if(act.classList.contains('chat-quote')){ chatScrollToMsg(act.dataset.goto); return; }
    if(act.classList.contains('chat-img')){
      const mm = chatMsgs.find(x=> x.id === act.dataset.mid);
      try{ openDzImageViewer(act.src, 'صورة' + (mm && mm.name ? (' من ' + mm.name) : '')); }catch(err){}
      return;
    }
    if(act.classList.contains('react')){ chatPickReact(act.dataset.id); return; }
    if(act.classList.contains('reply')){ chatSetReply(act.dataset.id); return; }
    if(act.classList.contains('edit')){ chatStartEdit(act.dataset.id); return; }
    if(act.classList.contains('fwd')){ chatForwardOpen(act.dataset.id); return; }
    if(act.classList.contains('pin')){ chatPinToggle(act.dataset.id); return; }
    if(act.classList.contains('copy')){ chatCopy(act.dataset.id); return; }
  }
  function chatListDelegateDbl(e){
    if(!e.target || !e.target.closest) return;
    if(e.target.closest('button')) return;
    const r = e.target.closest('.chat-row');
    if(r && r.dataset.id) chatReact(r.dataset.id, '❤️');
  }
  function renderChat(){
    const box = document.getElementById('chatList');
    if(!box) return;
    if(!currentUser){ box.innerHTML = ''; return; }
    const uid = chatMeUid();
    const isMgr = currentUser.role === 'manager';
    const dm = chatDm;
    const allMsgs = chatVisibleMsgs();
    const sEl = document.getElementById('chatSearch');
    const sq = sEl ? norm(sEl.value || '') : '';
    const list = sq ? allMsgs.filter(m=> norm((m.text || '') + ' ' + (m.name || '') + (m.img ? ' صورة' : '') + (m.audio ? ' صوتية' : '')).includes(sq)) : allMsgs;
    const title = document.getElementById('chatHeadTitle');
    const sub = document.getElementById('chatHeadSub');
    const av = document.getElementById('chatHeadAv');
    const back = document.getElementById('chatBackBtn');
    if(title) title.textContent = dm ? (dm.name || '—') : 'شات الفريق';
    if(av){
      if(dm){ av.style.display = 'flex'; av.style.background = chatColorFor(dm.name || dm.uid); av.textContent = String(dm.name || '?').trim().charAt(0) || '?'; }
      else { av.style.display = 'none'; av.textContent = ''; }
    }
    if(back) back.classList.toggle('open', !!dm);
    if(sub){
      if(dm){
        const pres = (dzPresenceAll || []).find(u=> u && u.uid === dm.uid);
        const online = (dzOnlineUsers || []).some(u=> u && u.uid === dm.uid);
        const seenTxt = (!online && pres && pres.lastSeen) ? (' · ' + dzFmtLastSeen(pres.lastSeen)) : '';
        sub.textContent = 'رسالة خاصة' + (online ? ' · متصل دلوقتي' : seenTxt) + (list.length ? (' · ' + list.length + ' رسالة') : '');
      } else {
        sub.textContent = list.length ? (list.length + ' رسالة · رسايل بين فريق العيادة') : 'مفيش رسائل لسه';
      }
    }
    renderChatPin();
    renderChatPeople();
    renderChatBadge();
    try{ renderChatTyping(); }catch(e){}
    if(!list.length){
      box.innerHTML = sq
        ? '<div class="empty-note">مفيش نتايج للبحث ده</div>'
        : (dm
          ? `<div class="empty-note">مفيش رسايل بينك وبين ${escapeHtml(dm.name || '—')} لسه — اكتب أول رسالة</div>`
          : '<div class="empty-note">مفيش رسايل لسه — اكتب أول رسالة لفريق العيادة</div>');
      const jb0 = document.getElementById('chatJumpBtn'); if(jb0) jb0.classList.remove('on');
      return;
    }
    const nearBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) < 90;
    let html = '', lastDay = '', prev = null, unreadShown = false;
    list.forEach(m=>{
      const ts = Number(m.ts) || Date.parse(m.at) || Date.now();
      const day = chatDayLabel(ts);
      if(day !== lastDay){ html += `<div class="chat-day">${escapeHtml(day)}</div>`; lastDay = day; prev = null; }
      if(chatUnreadAnchor && !sq && !unreadShown && ts >= chatUnreadAnchor){ html += '<div class="chat-unread-sep"><span>رسايل غير مقروءة</span></div>'; unreadShown = true; }
      const mine = m.uid === uid;
      const canDel = mine || (isMgr && !chatIsDm(m));
      const cont = !!(prev && prev.uid === m.uid && (ts - prev.ts) < 180000);
      const tm = new Date(ts);
      const hhmm = String(tm.getHours()).padStart(2,'0') + ':' + String(tm.getMinutes()).padStart(2,'0');
      const nm = mine ? 'إنت' : (m.name || '—');
      const col = mine ? '#7fe0a5' : chatColorFor(m.name || m.uid || '');
      const roleTxt = (!mine && !cont && m.role && ROLE_LABEL[m.role]) ? (' · ' + ROLE_LABEL[m.role]) : '';
      const reacts = (m.reactions && typeof m.reactions === 'object') ? m.reactions : {};
      const emojis = Object.keys(reacts).filter(e=> Array.isArray(reacts[e]) && reacts[e].length);
      const rhtml = emojis.length ? `<div class="chat-reacts">${emojis.map(e=>{
        const uids = reacts[e];
        return `<button type="button" class="chat-react-chip ${uids.includes(uid) ? 'me' : ''}" data-id="${escapeHtml(m.id)}" data-emoji="${escapeHtml(e)}" title="اضغط لو عايز تشيل أو تضيف الريأكشن">${escapeHtml(e)}${uids.length > 1 ? ('<span>' + uids.length + '</span>') : ''}</button>`;
      }).join('')}</div>` : '';
      const rt = (m.replyTo && m.replyTo.text) ? `<button type="button" class="chat-quote" data-goto="${escapeHtml(m.replyTo.id || '')}" title="اضغط للرجوع للرسالة الأصلية"><b style="color:${chatColorFor(m.replyTo.name || '')}">${escapeHtml(m.replyTo.name || '—')}</b><span>${escapeHtml(chatSnippet(m.replyTo.text, 160))}</span></button>` : '';
      const fileHtml = (m.file && m.file.url) ? `<a class="chat-file" href="${escapeHtml(m.file.url)}" target="_blank" rel="noopener" download="${escapeHtml(m.file.name || 'file')}"><span class="chat-file-ico">${chatFileIcon(m.file)}</span><span class="chat-file-info"><span class="chat-file-name">${escapeHtml(m.file.name || 'ملف')}</span><span class="chat-file-meta">${escapeHtml(chatFmtSize(m.file.size || 0))}${m.file.type ? (' · ' + escapeHtml(String(m.file.type).split('/').pop())) : ''}</span></span><span class="chat-file-dl">⬇</span></a>` : '';
      const mediaHtml = (m.img || m.audio || fileHtml) ? `<div class="chat-media">${m.img ? `<img class="chat-img" src="${escapeHtml(m.img)}" alt="صورة" data-mid="${escapeHtml(m.id)}" loading="lazy" decoding="async">` : ''}${fileHtml}${m.audio ? `<audio class="chat-audio" controls preload="metadata" src="${escapeHtml(m.audio)}"></audio>${m.audioDur ? `<span class="chat-audio-dur">🎙 ${chatFmtDur(m.audioDur)}</span>` : ''}` : ''}</div>` : '';
      const readByOther = (m.readBy && typeof m.readBy === 'object') ? Object.keys(m.readBy).filter(k=> k && k !== m.uid) : [];
      const tickHtml = mine ? (readByOther.length ? '<span class="chat-tick read" title="اتقرت">✓✓</span>' : '<span class="chat-tick" title="اتبعتت">✓</span>') : '';
      const pinned = !!(m.pinned && m.pinned.byUid);
      html += `<div class="chat-row ${mine ? 'mine' : ''} ${cont ? 'cont' : ''}" data-id="${escapeHtml(m.id)}">
        ${mine ? '' : `<div class="chat-av" style="background:${col}">${escapeHtml(String(nm).trim().charAt(0) || '?')}</div>`}
        <div class="chat-bubble ${emojis.length ? 'has-reacts' : ''}">
          ${(!mine && !cont) ? `<div class="chat-sender" style="color:${col}">${escapeHtml(nm)}${roleTxt}</div>` : ''}
          ${rt}
          ${m.fwd ? '<div class="chat-fwd-tag">↪ محوّلة</div>' : ''}
          ${mediaHtml}
          ${m.text ? `<div class="chat-text">${chatLinkify(m.text || '')}</div>` : ''}
          ${rhtml}
          <span class="chat-foot">${pinned ? '<span title="رسالة مثبتة">📌</span>' : ''}${m.editedAt ? '<span class="chat-edited">معدّلة</span>' : ''}${escapeHtml(hhmm)}${tickHtml}</span>
          <span class="chat-acts">
            ${m.text ? `<button type="button" class="chat-act copy" data-id="${escapeHtml(m.id)}" aria-label="نسخ" title="نسخ">⧉</button>` : ''}
            <button type="button" class="chat-act react" data-id="${escapeHtml(m.id)}" aria-label="ريأكشن" title="ريأكشن">😊</button>
            <button type="button" class="chat-act reply" data-id="${escapeHtml(m.id)}" aria-label="رد" title="رد">↩</button>
            <button type="button" class="chat-act fwd" data-id="${escapeHtml(m.id)}" aria-label="تحويل" title="تحويل">⤴</button>
            <button type="button" class="chat-act pin" data-id="${escapeHtml(m.id)}" aria-label="${pinned ? 'فك التثبيت' : 'تثبيت'}" title="${pinned ? 'فك التثبيت' : 'تثبيت'}">📌</button>
            ${(mine && m.text) ? `<button type="button" class="chat-act edit" data-id="${escapeHtml(m.id)}" aria-label="تعديل" title="تعديل">✎</button>` : ''}
            ${canDel ? `<button type="button" class="chat-act del chat-del" data-id="${escapeHtml(m.id)}" aria-label="مسح الرسالة" title="مسح للجميع">✕</button>` : ''}
          </span>
        </div>
      </div>`;
      prev = { uid: m.uid, ts };
    });
    box.innerHTML = html;
    // مستمع واحد على القائمة كلها بدل مستمع لكل زرار في كل رسالة
    if(!box.dataset.dzDelegated){
      box.dataset.dzDelegated = '1';
      box.addEventListener('click', chatListDelegateClick);
      box.addEventListener('dblclick', chatListDelegateDbl);
    }
    if(nearBottom) box.scrollTop = box.scrollHeight;
    const jb = document.getElementById('chatJumpBtn');
    if(jb) jb.classList.toggle('on', (box.scrollHeight - box.scrollTop - box.clientHeight) > 260);
  }
  function dzStartChat(){
    dzStopChat();
    if(!chatCanUse()) return;
    const me = chatMeUid();
    const errEl = document.getElementById('chatErr');
    let teamRows = [], legacyRows = [], dmRows = {};
    function chatRebuild(){
      const arr = [];
      teamRows.forEach(m=>{ if(m && !chatIsDm(m)) arr.push(Object.assign({ _col:'chat' }, m)); });
      // رسايل خاصة قديمة لسه في مجموعة chat (من قبل التحديث) — تظهر بس لطرفيها لحد ما تتهاجر
      legacyRows.forEach(m=>{ if(m && chatIsDm(m) && (m.uid === me || m.to === me) && !dmRows[m.id]) arr.push(Object.assign({ _col:'chat', _legacy:true }, m)); });
      Object.keys(dmRows).forEach(id=>{ if(dmRows[id]) arr.push(Object.assign({ _col:'dm' }, dmRows[id])); });
      arr.sort((a,b)=> (Number(a.ts) || 0) - (Number(b.ts) || 0));
      chatMsgs = arr;
      if(errEl) errEl.style.display = 'none';
      try{ chatApplyPendingDm(); }catch(e){}
      renderChat();
      { const box = document.getElementById('chatList'); if(box && activeViewName() === 'chat' && document.visibilityState === 'visible' && (box.scrollHeight - box.scrollTop - box.clientHeight) < 140) box.scrollTop = box.scrollHeight; }
      if(activeViewName() === 'chat' && document.visibilityState === 'visible') chatMarkSeen();
      renderChatBadge();
    }
    function chatErr(err){
      console.warn('chat', err);
      const code = (err && err.code) ? String(err.code) : '';
      let msg = 'الشات مش شغال دلوقتي';
      if(code === 'permission-denied'){
        msg += ' — Firebase رافض قراءة الشات (' + code + '). غالبًا قواعد الأمان في الكونسول لسه قديمة: انشر أحدث نسخة من القواعد.';
      } else if(code === 'unavailable' || code === 'deadline-exceeded' || code === 'failed-precondition'){
        msg += ' — مشكلة اتصال/شبكة (' + code + '). اتأكد من النت وحدّث الصفحة.';
      } else {
        msg += (code ? (' — (' + code + ')') : '') + '. حدّث الصفحة وجرّب مرة ثانية.';
      }
      if(errEl){ errEl.style.display = 'block'; errEl.textContent = msg; }
    }
    try{
      const unsubs = [];
      // شات الفريق (رسايل من غير to)
      unsubs.push(clinicRef().collection('chat').orderBy('ts','desc').limit(200).onSnapshot(snap=>{
        const rows = [];
        snap.docs.forEach(d=> rows.push(Object.assign({ id: d.id }, d.data())));
        teamRows = rows;
        legacyRows = rows.filter(m=> m && m.to);
        // هجرة الرسايل الخاصة القديمة من chat لـ dm (اللي أنا مرسلها بس — ده اللي القواعد بتسمح بيه)
        rows.forEach(m=>{
          if(!m || !m.to || m.uid !== me || m.to === me || chatMigrated[m.id]) return;
          chatMigrated[m.id] = 1;
          const copy = Object.assign({}, m);
          delete copy.id;
          copy.members = [m.uid, m.to];
          clinicRef().collection('dm').doc(m.id).set(copy)
            .then(()=> clinicRef().collection('chat').doc(m.id).delete().catch(()=>{}))
            .catch(()=>{});
        });
        chatRebuild();
      }, err=> chatErr(err)));
      // الرسايل الخاصة: مجموعة dm — القواعد بتسمح للطرفين بس (اللي بعت واللي مستلم) يقرأوها
      // وضع المتابعة (المشرف العام) ما بيقراش الرسايل الخاصة — نتجنب طلب مرفوض من القواعد
      if(!(currentUser && currentUser.supervisorView)){
        unsubs.push(clinicRef().collection('dm').where('members','array-contains',me).limit(300).onSnapshot(snap=>{
          const map = {};
          snap.docs.forEach(d=>{ map[d.id] = Object.assign({ id: d.id }, d.data()); });
          dmRows = map;
          chatRebuild();
        }, err=> chatErr(err)));
      }
      dzChatUnsub = ()=>{ unsubs.forEach(u=>{ try{ u(); }catch(e){} }); };
    }catch(e){ console.warn('chat start', e); }
    try{ dzStartCallListen(); }catch(e){}
  }
  function dzStopChat(){
    if(dzChatUnsub){ try{ dzChatUnsub(); }catch(e){} dzChatUnsub = null; }
    try{ dzStopCallListen(); }catch(e){}
    try{ if(dzCall) dzCallEnd('', 'ended'); }catch(e){}
    chatMsgs = [];
    chatMigrated = {};
    chatDm = null;
    chatUnreadAnchor = null;
    try{ chatClosePeople(); }catch(e){}
    try{ chatClearReply(); }catch(e){}
    try{ renderChat(); renderChatBadge(); }catch(e){}
  }
  async function chatSend(extra){
    const inp = document.getElementById('chatInput');
    if(!inp || !currentUser) return;
    const text = (inp.value || '').trim();
    const ex = (extra && typeof extra === 'object') ? extra : {};
    if(!text && !ex.img && !ex.audio && !ex.file) return;
    if(!chatCanUse()){ toast('الشات مش متاح لدورك'); return; }
    const blk = govWriteBlocked('chat'); if(blk){ toast(blk); return; }
    const uid = currentUser.uid || currentUser.id;
    // وضع التعديل: تحديث نص رسالة أنا صاحبها
    if(chatEditId && !ex.img && !ex.audio && !ex.file){
      const em = chatMsgs.find(x=> x.id === chatEditId);
      chatEditId = null;
      if(!em){ try{ renderReplyBar(); }catch(e){} return; }
      if(!text){ toast('اكتب نص الرسالة'); try{ renderReplyBar(); }catch(e){} return; }
      const nt = text.slice(0, 1000), oldText = em.text || '', hadEdited = em.editedAt || 0;
      em.text = nt; em.editedAt = Date.now();
      inp.value = ''; inp.style.height = '';
      try{ await clinicRef().collection(chatColFor(em)).doc(em.id).set({ text: nt, editedAt: em.editedAt }, { merge: true }); renderReplyBar(); }
      catch(e){ em.text = oldText; if(hadEdited) em.editedAt = hadEdited; else delete em.editedAt; inp.value = text; renderReplyBar(); toast('التعديل ما اتحفظش — راجع النت أو قواعد الأمان'); }
      try{ renderChat(); }catch(e){}
      try{ dzTypingStop(); }catch(e){}
      return;
    }
    const id = genId();
    const rt = chatReplyTo;
    const target = chatDm;
    const rec = { id, uid, name: currentUser.name || '', role: currentUser.role || '', text: text.slice(0, 1000), ts: Date.now(), at: new Date().toISOString() };
    if(ex.img) rec.img = ex.img;
    if(ex.audio){ rec.audio = ex.audio; rec.audioDur = Number(ex.audioDur) || 0; if(ex.audioMime) rec.audioMime = String(ex.audioMime).slice(0, 60); }
    if(ex.file && ex.file.url){ rec.file = { name: String(ex.file.name || 'ملف').slice(0, 120), url: String(ex.file.url).slice(0, 600), type: String(ex.file.type || 'application/octet-stream').slice(0, 100), size: Number(ex.file.size) || 0 }; }
    if(target){ rec.to = target.uid; rec.toName = target.name || ''; rec.members = [uid, target.uid]; }
    if(rt) rec.replyTo = { id: rt.id, name: rt.name, text: chatSnippet(rt.text, 200) };
    inp.value = '';
    inp.style.height = '';
    const col = target ? 'dm' : 'chat';
    try{ await clinicRef().collection(col).doc(id).set(rec); if(rt) chatClearReply(); try{ dzTypingStop(); }catch(e){} try{ dzPushChat(rec); }catch(e){} }
    catch(e){ console.error('chat send', e); inp.value = text; toast('الرسالة ما اتبعتتش — راجع النت أو قواعد الأمان'); }
  }
  function chatFmtDur(s){ s = Math.max(0, Math.round(Number(s) || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
  function chatImgToDataUrl(file){
    return new Promise((resolve, reject)=>{
      if(!file || !/^image\//.test(file.type || '')){ reject(new Error('not-image')); return; }
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = ()=>{
        try{
          let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
          const k = Math.min(1, 1280 / Math.max(w, h));
          w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
          const cv = document.createElement('canvas');
          const tries = [[1, 0.72], [1, 0.55], [0.75, 0.5], [0.55, 0.45]];
          let out = '';
          for(let i=0;i<tries.length;i++){
            const s = tries[i][0], q = tries[i][1];
            cv.width = Math.max(1, Math.round(w * s)); cv.height = Math.max(1, Math.round(h * s));
            const cx = cv.getContext('2d');
            cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
            cx.drawImage(img, 0, 0, cv.width, cv.height);
            out = cv.toDataURL('image/jpeg', q);
            if(out.length <= 620000) break;
          }
          try{ URL.revokeObjectURL(url); }catch(e){}
          if(out.length > 620000){ reject(new Error('too-big')); return; }
          resolve(out);
        }catch(e){ try{ URL.revokeObjectURL(url); }catch(err){} reject(e); }
      };
      img.onerror = ()=>{ try{ URL.revokeObjectURL(url); }catch(e){} reject(new Error('decode')); };
      img.src = url;
    });
  }
  function chatBlobToDataUrl(blob){
    return new Promise((resolve, reject)=>{
      try{
        const fr = new FileReader();
        fr.onload = ()=> resolve(String(fr.result || ''));
        fr.onerror = ()=> reject(new Error('read'));
        fr.readAsDataURL(blob);
      }catch(e){ reject(e); }
    });
  }
  let chatRec = null;
  function chatRecSetUi(on, secs){
    const b = document.getElementById('chatMicBtn');
    const bar = document.getElementById('chatRecBar');
    const tm = document.getElementById('chatRecTime');
    if(b) b.classList.toggle('rec', !!on);
    if(bar) bar.classList.toggle('open', !!on);
    if(tm) tm.textContent = chatFmtDur(secs || 0);
  }
  function chatRecStop(cancel){
    const st = chatRec;
    if(!st) return;
    st.cancel = !!cancel;
    try{ if(st.rec && st.rec.state !== 'inactive') st.rec.stop(); }catch(e){}
  }
  function chatRecStart(){
    if(chatRec){ chatRecStop(false); return; }
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined'){ toast('المتصفح ده مش بيدعم تسجيل الصوت'); return; }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(stream=>{
      let mime = '';
      try{
        if(MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) mime = 'audio/webm;codecs=opus';
        else if(MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/mp4')) mime = 'audio/mp4';
        else if(MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/webm')) mime = 'audio/webm';
      }catch(e){}
      let rec;
      try{ rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
      catch(e){ try{ rec = new MediaRecorder(stream); }catch(err){ try{ stream.getTracks().forEach(t=>t.stop()); }catch(e2){} toast('تعذر بدء التسجيل'); return; } }
      const st = { rec: rec, stream: stream, chunks: [], startedAt: Date.now(), timer: null, cancel: false };
      chatRec = st;
      rec.ondataavailable = e=>{ if(e && e.data && e.data.size) st.chunks.push(e.data); };
      rec.onstop = async ()=>{
        try{ st.stream.getTracks().forEach(t=>t.stop()); }catch(e){}
        if(st.timer) clearInterval(st.timer);
        if(chatRec === st) chatRec = null;
        chatRecSetUi(false, 0);
        if(st.cancel) return;
        const dur = Math.min(60, Math.round((Date.now() - st.startedAt) / 1000));
        if(!st.chunks.length){ toast('التسجيل فاضي'); return; }
        const fullType = rec.mimeType || mime || 'audio/webm';
        const baseType = fullType.split(';')[0] || 'audio/webm';
        const blob = new Blob(st.chunks, { type: baseType });
        if(blob.size > 460000){ toast('التسجيل طويل — خليه أقصر'); return; }
        if(dur < 1){ toast('التسجيل قصير جدًا'); return; }
        try{
          const dataUrl = await chatBlobToDataUrl(blob);
          if(dataUrl.length > 640000){ toast('التسجيل طويل — خليه أقصر'); return; }
          await chatSend({ audio: dataUrl, audioDur: dur, audioMime: baseType });
        }catch(e){ console.warn('audio send', e); toast('تعذر إرسال التسجيل'); }
      };
      try{ rec.start(); }catch(e){ try{ st.stream.getTracks().forEach(t=>t.stop()); }catch(e2){} chatRec = null; toast('تعذر بدء التسجيل'); return; }
      chatRecSetUi(true, 0);
      st.timer = setInterval(()=>{
        const secs = Math.round((Date.now() - st.startedAt) / 1000);
        chatRecSetUi(true, secs);
        if(secs >= 60) chatRecStop(false);
      }, 500);
    }).catch(e=>{
      console.warn('mic', e);
      toast(e && e.name === 'NotAllowedError' ? 'لازم تسمح بالميكروفون' : 'تعذر الوصول للميكروفون');
    });
  }
  async function chatFileUpload(file){
    if(!file) return;
    const max = 8 * 1024 * 1024;
    if(file.size > max){ toast('الملف كبير — أقصى حجم 8 ميجا'); return; }
    const base = dzPushWorkerBase();
    if(!base){ toast('إرسال الملفات محتاج سيرفر الإشعارات — شوف docs/push-worker-setup.md'); return; }
    const name = String(file.name || 'file').slice(0, 120);
    toast('جاري رفع الملف…');
    try{
      const dataUrl = await chatBlobToDataUrl(file);
      const data = String(dataUrl).split(',')[1] || '';
      if(!data) throw new Error('empty');
      const res = await fetch(base + '/upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name, type: file.type || 'application/octet-stream', data: data }) });
      const j = await res.json().catch(()=> null);
      if(!res.ok || !j || !j.ok || !j.url) throw new Error((j && j.error) || ('http ' + res.status));
      await chatSend({ file: { name: j.name || name, url: j.url, type: j.type || file.type || 'application/octet-stream', size: Number(j.size) || file.size || 0 } });
      toast('تم إرسال الملف ✅');
    }catch(e){ console.warn('file upload', e); toast('الملف ما اترفعش — جرّب تاني أو ملف أصغر'); }
  }
  async function chatDelete(id){
    const m = chatMsgs.find(x=> x.id === id);
    if(!m || !currentUser) return;
    const uid = currentUser.uid || currentUser.id;
    if(m.uid !== uid && (chatIsDm(m) || currentUser.role !== 'manager')){ toast('تقدر تمسح رسايلك بس'); return; }
    if(!confirm('مسح الرسالة دي للجميع؟')) return;
    try{ await clinicRef().collection(chatColFor(m)).doc(id).delete(); }
    catch(e){ toast('تعذر مسح الرسالة'); }
  }
  function chatAutoGrow(inp){
    if(!inp) return;
    inp.style.height = 'auto';
    inp.style.height = Math.min(inp.scrollHeight || 42, 130) + 'px';
  }
  function bindChatUi(){
    if(dzChatBound) return;
    dzChatBound = true;
    const btn = document.getElementById('chatSendBtn');
    const inp = document.getElementById('chatInput');
    const emojiBtn = document.getElementById('chatEmojiBtn');
    const emojiRow = document.getElementById('chatEmoji');
    if(btn) btn.addEventListener('click', ()=> chatSend());
    if(inp){
      inp.addEventListener('keydown', e=>{
        if(e.key === 'Enter' && !e.shiftKey && !e.isComposing){ e.preventDefault(); chatSend(); }
      });
      inp.addEventListener('input', ()=>{ chatAutoGrow(inp); try{ if((inp.value || '').trim()) dzTypingPing(); else dzTypingStop(); }catch(e){} });
    }
    if(emojiRow && !emojiRow.dataset.ready){
      emojiRow.dataset.ready = '1';
      ['😊','😂','👍','🙏','✅','❤️','🔥','👌','😅','🥰','🤝','👍🏻','😉','🙌'].forEach(em=>{
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = em; b.setAttribute('aria-label', 'إضافة إيموجي');
        b.addEventListener('click', ()=>{
          if(chatReactTarget){ const rid = chatReactTarget; chatReactTarget = null; chatCloseEmojiRow(); chatReact(rid, em); return; }
          if(!inp) return;
          const at = inp.selectionStart != null ? inp.selectionStart : inp.value.length;
          inp.value = inp.value.slice(0, at) + em + inp.value.slice(at);
          try{ inp.focus(); inp.setSelectionRange(at + em.length, at + em.length); }catch(e){}
          chatAutoGrow(inp);
        });
        emojiRow.appendChild(b);
      });
    }
    if(emojiBtn && emojiRow){
      emojiBtn.addEventListener('click', ()=>{
        emojiRow.classList.toggle('open');
        const box = document.getElementById('chatList');
        if(box) box.scrollTop = box.scrollHeight;
      });
    }
    const quickRow = document.getElementById('chatQuickRow');
    if(quickRow && !quickRow.dataset.dzBound){
      quickRow.dataset.dzBound = '1';
      quickRow.addEventListener('click', e=>{
        const b = (e.target && e.target.closest) ? e.target.closest('button[data-qr]') : null;
        if(!b || !inp) return;
        const txt = b.dataset.qr || '';
        const at = inp.selectionStart != null ? inp.selectionStart : inp.value.length;
        inp.value = inp.value.slice(0, at) + txt + inp.value.slice(at);
        try{ inp.focus(); inp.setSelectionRange(at + txt.length, at + txt.length); }catch(e){}
        chatAutoGrow(inp);
        try{ dzTypingPing(); }catch(e){}
      });
    }
    const replyCancel = document.getElementById('chatReplyCancel');
    if(replyCancel) replyCancel.addEventListener('click', ()=>{ const wasEdit = !!chatEditId; chatClearReply(); const i2 = document.getElementById('chatInput'); if(i2){ if(wasEdit){ i2.value = ''; chatAutoGrow(i2); } i2.focus(); } });
    const sInp = document.getElementById('chatSearch');
    const sClr = document.getElementById('chatSearchClear');
    if(sInp) sInp.addEventListener('input', ()=>{ if(sClr) sClr.classList.toggle('on', !!sInp.value); clearTimeout(renderChat._searchT); renderChat._searchT = setTimeout(renderChat, 140); });
    if(sClr) sClr.addEventListener('click', ()=>{ if(sInp){ sInp.value = ''; sClr.classList.remove('on'); renderChat(); } });
    const imgBtn = document.getElementById('chatImgBtn');
    const imgFile = document.getElementById('chatImgFile');
    const camFile = document.getElementById('chatCamFile');
    const imgMenu = document.getElementById('chatImgMenu');
    const imgCam = document.getElementById('chatImgCam');
    const imgGal = document.getElementById('chatImgGal');
    const chatImgMenuToggle = (open)=>{
      if(!imgMenu) return;
      imgMenu.classList.toggle('open', !!open);
      if(imgBtn) imgBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    const chatImgPicked = async (input)=>{
      const f = input.files && input.files[0];
      input.value = '';
      if(!f) return;
      if(f.size > 12 * 1024 * 1024){ toast('الصورة كبيرة جدًا'); return; }
      toast('جاري تجهيز الصورة…');
      try{ const dataUrl = await chatImgToDataUrl(f); await chatSend({ img: dataUrl }); }
      catch(e){ console.warn('img send', e); toast(e && e.message === 'too-big' ? 'الصورة كبيرة — جرب صورة أصغر' : 'تعذر قراءة الصورة'); }
    };
    if(imgBtn && imgMenu) imgBtn.addEventListener('click', e=>{ e.stopPropagation(); chatImgMenuToggle(!imgMenu.classList.contains('open')); });
    if(imgCam && camFile) imgCam.addEventListener('click', ()=>{ chatImgMenuToggle(false); camFile.click(); });
    if(imgGal && imgFile) imgGal.addEventListener('click', ()=>{ chatImgMenuToggle(false); imgFile.click(); });
    if(imgFile) imgFile.addEventListener('change', ()=> chatImgPicked(imgFile));
    if(camFile) camFile.addEventListener('change', ()=> chatImgPicked(camFile));
    document.addEventListener('click', e=>{ if(imgMenu && imgMenu.classList.contains('open') && !imgMenu.contains(e.target) && e.target !== imgBtn) chatImgMenuToggle(false); });
    document.addEventListener('keydown', e=>{ if(e.key === 'Escape') chatImgMenuToggle(false); });
    const micBtn = document.getElementById('chatMicBtn');
    if(micBtn) micBtn.addEventListener('click', ()=> chatRecStart());
    const recCancel = document.getElementById('chatRecCancel');
    if(recCancel) recCancel.addEventListener('click', ()=> chatRecStop(true));
    const moreBtn = document.getElementById('chatMoreBtn');
    const moreMenu = document.getElementById('chatMoreMenu');
    if(moreBtn && moreMenu) moreBtn.addEventListener('click', e=>{
      e.stopPropagation();
      const open = !moreMenu.classList.contains('open');
      chatCloseMoreMenu();
      if(open){ moreMenu.classList.add('open'); moreBtn.setAttribute('aria-expanded', 'true'); }
    });
    document.addEventListener('click', e=>{ if(moreMenu && moreMenu.classList.contains('open') && !moreMenu.contains(e.target) && e.target !== moreBtn) chatCloseMoreMenu(); });
    document.addEventListener('keydown', e=>{ if(e.key === 'Escape') chatCloseMoreMenu(); });
    const searchBtn = document.getElementById('chatSearchBtn');
    if(searchBtn) searchBtn.addEventListener('click', ()=>{
      chatCloseMoreMenu();
      const si = document.getElementById('chatSearch');
      if(si){ try{ si.scrollIntoView({ block:'center' }); }catch(e){} si.focus(); }
    });
    const pushBtn = document.getElementById('chatPushBtn');
    if(pushBtn) pushBtn.addEventListener('click', ()=>{ chatCloseMoreMenu(); dzPushToggle(); });
    const privBtn = document.getElementById('chatPrivBtn');
    if(privBtn) privBtn.addEventListener('click', ()=>{
      chatCloseMoreMenu();
      const next = !dzPushHideText();
      dzPushSetHideText(next);
      toast(next ? 'نص الرسايل هيتخفي في الإشعارات' : 'نص الرسايل هيظهر في الإشعارات');
    });
    try{ dzPushRenderPriv(); }catch(e){}
    const peopleBtn = document.getElementById('chatPeopleBtn');
    if(peopleBtn) peopleBtn.addEventListener('click', ()=>{ chatCloseMoreMenu(); chatTogglePeople(); });
    const backBtn = document.getElementById('chatBackBtn');
    if(backBtn) backBtn.addEventListener('click', ()=> chatOpenTeam());
    const teamRow = document.getElementById('chatTeamRow');
    if(teamRow) teamRow.addEventListener('click', ()=> chatOpenTeam());
    const jumpBtn = document.getElementById('chatJumpBtn');
    const listBox = document.getElementById('chatList');
    if(listBox && jumpBtn){
      listBox.addEventListener('scroll', ()=>{ jumpBtn.classList.toggle('on', (listBox.scrollHeight - listBox.scrollTop - listBox.clientHeight) > 260); });
      jumpBtn.addEventListener('click', ()=>{ try{ listBox.scrollTo({ top: listBox.scrollHeight, behavior:'smooth' }); }catch(e){ listBox.scrollTop = listBox.scrollHeight; } });
    }
    const pinInfo = document.getElementById('chatPinInfo');
    if(pinInfo) pinInfo.addEventListener('click', ()=>{ const p = chatPinnedMsg(); if(p) chatScrollToMsg(p.id); });
    const pinClear = document.getElementById('chatPinClear');
    if(pinClear) pinClear.addEventListener('click', ()=>{ const p = chatPinnedMsg(); if(p) chatPinToggle(p.id); });
    const fwdClose = document.getElementById('chatFwdClose');
    if(fwdClose) fwdClose.addEventListener('click', chatForwardClose);
    const fwdModal = document.getElementById('chatFwdModal');
    if(fwdModal) fwdModal.addEventListener('click', e=>{ if(e.target === fwdModal) chatForwardClose(); });
    const filePick = document.getElementById('chatFilePick');
    const anyFile = document.getElementById('chatAnyFile');
    if(filePick && anyFile && imgMenu) filePick.addEventListener('click', ()=>{ chatImgMenuToggle(false); anyFile.click(); });
    if(anyFile) anyFile.addEventListener('change', ()=>{ const f = anyFile.files && anyFile.files[0]; anyFile.value = ''; if(f) chatFileUpload(f); });
    const callBtn = document.getElementById('chatCallBtn');
    if(callBtn) callBtn.addEventListener('click', ()=> dzCallStart('audio'));
    const videoBtn = document.getElementById('chatVideoBtn');
    if(videoBtn) videoBtn.addEventListener('click', ()=> dzCallStart('video'));
    const cAcc = document.getElementById('dzCallAccept');
    if(cAcc) cAcc.addEventListener('click', ()=> dzCallAccept());
    const cEnd = document.getElementById('dzCallEnd');
    if(cEnd) cEnd.addEventListener('click', ()=>{ if(dzCall) dzCallEnd('تم إنهاء المكالمة', 'ended'); else dzCallDecline(); });
    const cMute = document.getElementById('dzCallMute');
    if(cMute) cMute.addEventListener('click', ()=> dzCallToggleMute());
    const cCam = document.getElementById('dzCallCam');
    if(cCam) cCam.addEventListener('click', ()=> dzCallToggleCam());
    document.addEventListener('visibilitychange', ()=>{
      if(document.visibilityState === 'visible' && currentUser && activeViewName() === 'chat') chatMarkSeen();
      if(document.visibilityState === 'visible' && currentUser){ try{ dzSyncTomorrowPlan(); }catch(e){} try{ dzCloudBackupAuto(); }catch(e){} }
    });
  }
  // ---------- مكالمات صوتية/فيديو (WebRTC) — الإشارات في مجموعة calls ----------
  let dzCall = null;
  let dzCallPickKind = null;
  let dzCallIncoming = null;
  let dzCallIncomingUnsub = null;
  let dzCallListenWarned = false;
  let dzRingTimer = null, dzRingCtx = null;
  const DZ_CALL_ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
  /* TURN: الـ Worker (dz-push) بيجيب صلاحيات مؤقتة لسيرفر Cloudflare TURN لو المفتاحين متظبطين عليه.
     من غير TURN المكالمات تشتغل على نفس الشبكة/واي فاي كتير، لكن ممكن تفشل على شبكات موبايل مقفولة. */
  let dzTurnFetching = null;
  function dzTurnReadCache(){
    try{
      const c = JSON.parse(localStorage.getItem('dz_turn_cache') || 'null');
      if(c && Array.isArray(c.servers) && c.exp > Date.now()) return c;
    }catch(e){}
    return null;
  }
  function dzCallIceServers(){
    const c = dzTurnReadCache();
    return c ? DZ_CALL_ICE.concat(c.servers) : DZ_CALL_ICE.slice();
  }
  function dzTurnRefresh(force){
    const base = dzPushWorkerBase();
    if(!base) return Promise.resolve([]);
    const c = dzTurnReadCache();
    if(!force && c && c.exp > Date.now() + 3600000) return Promise.resolve(c.servers);
    if(dzTurnFetching) return dzTurnFetching;
    dzTurnFetching = (async ()=>{
      try{
        const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        const tm = ctl ? setTimeout(()=>{ try{ ctl.abort(); }catch(e){} }, 3500) : null;
        const res = await fetch(base + '/turn', ctl ? { signal: ctl.signal } : undefined);
        if(tm) clearTimeout(tm);
        if(!res.ok) return [];
        const data = await res.json();
        const arr = (Array.isArray(data && data.iceServers) ? data.iceServers : []).filter(s=> s && (typeof s.urls === 'string' || Array.isArray(s.urls) || typeof s.url === 'string')).slice(0, 8);
        if(arr.length){
          const ttl = Math.max(600, Number(data.ttl) || 86400);
          try{ localStorage.setItem('dz_turn_cache', JSON.stringify({ exp: Date.now() + ttl * 1000, servers: arr })); }catch(e){}
        }
        return arr;
      }catch(e){ return []; }
      finally{ dzTurnFetching = null; }
    })();
    return dzTurnFetching;
  }
  function dzCallSetStatus(t){ const el = document.getElementById('dzCallStatus'); if(el) el.textContent = t || ''; }
  function dzCallAvSet(name){
    const av = document.getElementById('dzCallAv');
    if(av){ av.style.background = chatColorFor(name || '—'); av.textContent = String(name || '?').trim().charAt(0) || '?'; }
    const n = document.getElementById('dzCallName'); if(n) n.textContent = name || '—';
  }
  function dzCallShow(name, mode, kind){
    const ov = document.getElementById('dzCallOv'); if(!ov) return;
    dzCallAvSet(name);
    ov.classList.add('open');
    const acc = document.getElementById('dzCallAccept'); if(acc) acc.style.display = mode === 'incoming' ? 'flex' : 'none';
    const mute = document.getElementById('dzCallMute'); if(mute) mute.style.display = mode === 'incoming' ? 'none' : 'flex';
    const cam = document.getElementById('dzCallCam'); if(cam) cam.style.display = (mode === 'incoming' || kind !== 'video') ? 'none' : 'flex';
    const end = document.getElementById('dzCallEnd'); if(end) end.style.display = 'flex';
    const vids = document.getElementById('dzCallVideos'); if(vids) vids.classList.remove('on');
    const loc = document.getElementById('dzCallLocal'); if(loc) loc.classList.remove('on');
    dzCallSetStatus(mode === 'incoming' ? ((kind === 'video' ? 'مكالمة فيديو واردة' : 'مكالمة صوتية واردة') + '…') : 'جاري الاتصال…');
  }
  function dzCallHide(){
    const ov = document.getElementById('dzCallOv'); if(ov) ov.classList.remove('open');
    try{
      const ra = document.getElementById('dzCallRemoteAudio'); if(ra){ if(ra.pause) ra.pause(); ra.srcObject = null; }
      const rv = document.getElementById('dzCallRemoteVideo'); if(rv) rv.srcObject = null;
      const lv = document.getElementById('dzCallLocal'); if(lv){ lv.srcObject = null; lv.classList.remove('on'); }
      const vids = document.getElementById('dzCallVideos'); if(vids) vids.classList.remove('on');
    }catch(e){}
    dzCallSetStatus('');
  }
  let dzAudioCtx = null;
  function dzUnlockAudio(){
    try{
      const AC = window.AudioContext || window.webkitAudioContext;
      if(!AC) return;
      if(!dzAudioCtx) dzAudioCtx = new AC();
      if(dzAudioCtx.state === 'suspended' && dzAudioCtx.resume) dzAudioCtx.resume().catch(()=>{});
    }catch(e){}
  }
  try{ document.addEventListener('pointerdown', dzUnlockAudio, { passive: true }); }catch(e){}
  function dzRingStart(){
    dzRingStop();
    try{
      const AC = window.AudioContext || window.webkitAudioContext;
      if(AC){
        dzRingCtx = dzAudioCtx || new AC();
        try{ if(dzRingCtx.state === 'suspended' && dzRingCtx.resume) dzRingCtx.resume().catch(()=>{}); }catch(e){}
        const beep = ()=>{
          try{
            if(!dzRingCtx) return;
            const o = dzRingCtx.createOscillator(), g = dzRingCtx.createGain();
            o.type = 'sine'; o.frequency.value = 880; g.gain.value = 0.12;
            o.connect(g); g.connect(dzRingCtx.destination); o.start(); o.stop(dzRingCtx.currentTime + 0.35);
          }catch(e){}
        };
        beep();
        dzRingTimer = setInterval(beep, 1500);
      }
      try{ if(navigator.vibrate) navigator.vibrate([300, 150, 300]); }catch(e){}
    }catch(e){}
  }
  function dzRingStop(){
    if(dzRingTimer){ clearInterval(dzRingTimer); dzRingTimer = null; }
    try{ if(navigator.vibrate) navigator.vibrate(0); }catch(e){}
    try{ if(dzRingCtx && dzRingCtx !== dzAudioCtx && dzRingCtx.close) dzRingCtx.close(); }catch(e){}
    dzRingCtx = null;
  }
  function dzCallPrepareMedia(st){
    const pc = st.pc;
    pc.ontrack = e=>{
      try{
        const remote = (e.streams && e.streams[0]) ? e.streams[0] : new MediaStream([e.track]);
        if(st.kind === 'video' && e.track && e.track.kind === 'video'){
          const rv = document.getElementById('dzCallRemoteVideo');
          if(rv){ rv.srcObject = remote; const vids = document.getElementById('dzCallVideos'); if(vids) vids.classList.add('on'); const p = rv.play && rv.play(); if(p && p.catch) p.catch(()=>{}); }
        }
        const ra = document.getElementById('dzCallRemoteAudio');
        if(ra){ ra.srcObject = remote; const p = ra.play && ra.play(); if(p && p.catch) p.catch(()=>{}); }
      }catch(err){ console.warn('call track', err); }
    };
    if(st.kind === 'video'){
      const lv = document.getElementById('dzCallLocal');
      if(lv){ lv.srcObject = st.localStream; lv.muted = true; lv.classList.add('on'); const p = lv.play && lv.play(); if(p && p.catch) p.catch(()=>{}); }
    }
  }
  function dzCallPushIce(st){
    if(!st || !st.docReady) return;
    try{
      const key = st.role === 'caller' ? 'callerIce' : 'calleeIce';
      clinicRef().collection('calls').doc(st.callId).set({ [key]: st.iceBuf[key] }, { merge: true }).catch(()=>{});
    }catch(e){}
  }
  async function dzCallAddIce(st, arr, key){
    if(!st || !Array.isArray(arr) || !st.pc || !st.pc.remoteDescription) return;
    if(!st.iceDone) st.iceDone = { callerIce: 0, calleeIce: 0 };
    for(let i = st.iceDone[key] || 0; i < arr.length; i++){
      try{ await st.pc.addIceCandidate(arr[i]); }catch(e){ console.warn('ice add', e); }
      st.iceDone[key] = i + 1;
    }
  }
  function dzCallSetConnected(st){
    if(!st) return;
    const acc = document.getElementById('dzCallAccept'); if(acc) acc.style.display = 'none';
    if(st.startedAt) return;
    st.startedAt = Date.now();
    if(st.ringTimer){ clearTimeout(st.ringTimer); st.ringTimer = null; }
    dzCallSetStatus(st.muted ? 'متصل · الميكروفون مكتوم' : 'متصل');
    st.timer = setInterval(()=>{
      if(!dzCall || dzCall !== st){ clearInterval(st.timer); return; }
      if(st.muted) return;
      dzCallSetStatus('متصل · ' + chatFmtDur(Math.round((Date.now() - st.startedAt) / 1000)));
    }, 1000);
  }
  function dzStartCallListen(){
    dzStopCallListen();
    if(!currentUser || currentUser.supervisorView || currentUser.role === 'lab') return;
    if(!chatCanUse()) return;
    const me = chatMeUid();
    try{ dzTurnRefresh(); }catch(e){}
    try{
      // لازم الاستعلام يكون متوافق مع قواعد الأمان (العضو لازم يكون في members)،
      // فبنسأل بـ array-contains على members ونفلتر على to/status في الكود.
      dzCallIncomingUnsub = clinicRef().collection('calls').where('members', 'array-contains', me).onSnapshot(snap=>{
        const now = Date.now();
        let inv = null;
        snap.docs.forEach(d=>{
          const c = Object.assign({ id: d.id }, d.data());
          if(c && c.to === me && c.status === 'ringing' && c.from && c.from !== me && c.offer && (now - Number(c.createdAt || 0)) < 45000) inv = c;
        });
        if(inv){
          if(!dzCall && !dzCallIncoming){ dzCallIncoming = inv; dzShowIncoming(inv); }
        } else if(!dzCall && dzCallIncoming){
          dzHideIncoming();
        }
      }, err=>{
        console.warn('calls listen', err);
        if(err && err.code === 'permission-denied' && !dzCallListenWarned){
          dzCallListenWarned = true;
          try{ toast('المكالمات الواردة مش شغالة — قواعد Firestore للمكالمات (calls) لازم تتنشر'); }catch(e){}
        }
      });
    }catch(e){ console.warn('start call listen', e); }
  }
  function dzStopCallListen(){
    if(dzCallIncomingUnsub){ try{ dzCallIncomingUnsub(); }catch(e){} dzCallIncomingUnsub = null; }
    dzRingStop();
    dzCallIncoming = null;
  }
  function dzShowIncoming(c){
    if(!c || !c.id) return;
    dzCallShow(c.fromName || '—', 'incoming', c.kind === 'video' ? 'video' : 'audio');
    dzRingStart();
  }
  function dzHideIncoming(){
    dzRingStop();
    dzCallIncoming = null;
    if(!dzCall) dzCallHide();
  }
  async function dzCallPush(fromUid, fromName, toUid, kind){
    try{
      if(!dzPushWorkerBase() || !toUid) return;
      const subs = await dzPushRecipients(fromUid || chatMeUid(), toUid);
      if(!subs.length) return;
      const hide = dzPushHideText();
      const url = './?open=chat&dm=' + encodeURIComponent(fromUid || chatMeUid()) + '&dmName=' + encodeURIComponent(fromName || '');
      const kTxt = kind === 'video' ? 'فيديو' : 'صوتية';
      await dzPushSend({ title: hide ? '📞 Dental Zone — مكالمة واردة' : ('📞 مكالمة ' + kTxt + ' من ' + (fromName || '—')), body: hide ? 'افتح التطبيق عشان ترد' : 'اضغط للرد على المكالمة', tag: 'dz-call', url: url, call: true, subs: subs });
    }catch(e){ console.warn('call push', e); }
  }
  async function dzCallStart(kind){
    kind = kind === 'video' ? 'video' : 'audio';
    if(dzCall || dzCallIncoming){ toast('فيه مكالمة شغالة'); return; }
    if(!chatCanUse()){ toast('الشات مش متاح لدورك'); return; }
    try{ chatCloseMoreMenu(); }catch(e){}
    if(!chatDm){
      if(!chatPeopleList().length){ toast('مفيش حد تاني ظهر في القائمة لسه'); return; }
      dzCallPickKind = kind;
      chatTogglePeople(true);
      return;
    }
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof RTCPeerConnection === 'undefined'){ toast('المتصفح ده مش بيدعم المكالمات'); return; }
    const peer = chatDm;
    let st = null;
    try{
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'video' ? { facingMode: 'user' } : false });
      try{ await Promise.race([dzTurnRefresh(), new Promise(r=> setTimeout(r, 1500))]); }catch(e){}
      const pc = new RTCPeerConnection({ iceServers: dzCallIceServers() });
      const callId = genId();
      st = { pc: pc, localStream: stream, callId: callId, kind: kind, peer: peer, role: 'caller', muted: false, camOff: false, startedAt: 0, timer: null, ringTimer: null, connTimer: null, unsub: null, docReady: false, iceBuf: { callerIce: [], calleeIce: [] }, iceDone: { callerIce: 0, calleeIce: 0 } };
      dzCall = st;
      stream.getTracks().forEach(t=> pc.addTrack(t, stream));
      dzCallPrepareMedia(st);
      pc.onicecandidate = e=>{
        if(!e || !e.candidate || !dzCall || dzCall.callId !== callId) return;
        const cd = e.candidate.toJSON ? e.candidate.toJSON() : e.candidate;
        st.iceBuf.callerIce.push(cd);
        dzCallPushIce(st);
      };
      pc.onconnectionstatechange = ()=>{
        if(!dzCall || dzCall.callId !== callId) return;
        if(pc.connectionState === 'connected') dzCallSetConnected(dzCall);
        else if(pc.connectionState === 'failed') dzCallEnd('تعذر الاتصال بالمكالمة — جرّب شبكة تانية', 'ended');
      };
      pc.oniceconnectionstatechange = ()=>{
        if(!dzCall || dzCall.callId !== callId) return;
        if(pc.iceConnectionState === 'failed') dzCallEnd('تعذر الاتصال بالمكالمة — جرّب شبكة تانية', 'ended');
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      dzCallShow(peer.name || '—', 'caller', kind);
      await clinicRef().collection('calls').doc(callId).set({
        id: callId, from: chatMeUid(), fromName: currentUser.name || '', to: peer.uid, toName: peer.name || '',
        members: [chatMeUid(), peer.uid], kind: kind, status: 'ringing', offer: { type: offer.type, sdp: offer.sdp }, createdAt: Date.now()
      });
      st.docReady = true;
      dzCallPushIce(st);
      dzCallPush(chatMeUid(), currentUser.name || '', peer.uid, kind);
      st.unsub = clinicRef().collection('calls').doc(callId).onSnapshot(async snap=>{
        if(!dzCall || dzCall.callId !== callId) return;
        if(!snap.exists){ dzCallEnd('انتهت المكالمة', 'ended'); return; }
        const c = Object.assign({ id: snap.id }, snap.data());
        if(c.status === 'declined'){ dzCallEnd((c.toName || 'الطرف التاني') + ' رفض المكالمة', 'ended'); return; }
        if(c.status === 'ended' || c.status === 'missed'){ dzCallEnd(c.status === 'missed' ? 'محدش رد على المكالمة' : 'انتهت المكالمة', 'ended'); return; }
        try{
          if(c.answer && pc.signalingState === 'have-local-offer'){ await pc.setRemoteDescription(c.answer); }
        }catch(e){ console.warn('setRemote', e); }
        dzCallAddIce(st, c.calleeIce || [], 'calleeIce');
        if(c.status === 'accepted'){
          dzCallSetConnected(st);
          if(!st.connTimer && pc.connectionState !== 'connected'){
            st.connTimer = setTimeout(()=>{ if(dzCall === st && pc.connectionState !== 'connected') dzCallEnd('تعذر الاتصال بالمكالمة — جرّب شبكة تانية', 'ended'); }, 20000);
          }
        }
      }, err=>{ console.warn('call doc', err); });
      st.ringTimer = setTimeout(()=>{
        if(dzCall && dzCall.callId === callId && !st.startedAt) dzCallEnd('محدش رد على المكالمة', 'missed');
      }, 45000);
    }catch(e){
      console.warn('call start', e);
      if(st && dzCall === st) dzCallEnd('', 'ended');
      else { try{ if(st && st.localStream) st.localStream.getTracks().forEach(t=> t.stop()); }catch(err){} try{ if(st && st.pc) st.pc.close(); }catch(err){} }
      dzRingStop(); dzCallHide();
      toast(e && e.name === 'NotAllowedError' ? ('لازم تسمح بالميكروفون' + (kind === 'video' ? ' والكاميرا' : '')) : 'تعذر بدء المكالمة');
    }
  }
  async function dzCallAccept(){
    const inc = dzCallIncoming;
    if(!inc || dzCall) return;
    dzRingStop();
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof RTCPeerConnection === 'undefined'){ toast('المتصفح ده مش بيدعم المكالمات'); return; }
    let st = null;
    try{
      const kind = inc.kind === 'video' ? 'video' : 'audio';
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'video' ? { facingMode: 'user' } : false });
      const callId = inc.id;
      try{ await Promise.race([dzTurnRefresh(), new Promise(r=> setTimeout(r, 1200))]); }catch(e){}
      const pc = new RTCPeerConnection({ iceServers: dzCallIceServers() });
      st = { pc: pc, localStream: stream, callId: callId, kind: kind, peer: { uid: inc.from, name: inc.fromName || '—' }, role: 'callee', muted: false, camOff: false, startedAt: 0, timer: null, ringTimer: null, connTimer: null, unsub: null, docReady: false, iceBuf: { callerIce: [], calleeIce: [] }, iceDone: { callerIce: 0, calleeIce: 0 } };
      dzCall = st; dzCallIncoming = null;
      stream.getTracks().forEach(t=> pc.addTrack(t, stream));
      dzCallPrepareMedia(st);
      pc.onicecandidate = e=>{
        if(!e || !e.candidate || !dzCall || dzCall.callId !== callId) return;
        const cd = e.candidate.toJSON ? e.candidate.toJSON() : e.candidate;
        st.iceBuf.calleeIce.push(cd);
        dzCallPushIce(st);
      };
      pc.onconnectionstatechange = ()=>{
        if(!dzCall || dzCall.callId !== callId) return;
        if(pc.connectionState === 'connected') dzCallSetConnected(dzCall);
        else if(pc.connectionState === 'failed') dzCallEnd('تعذر الاتصال بالمكالمة — جرّب شبكة تانية', 'ended');
      };
      pc.oniceconnectionstatechange = ()=>{
        if(!dzCall || dzCall.callId !== callId) return;
        if(pc.iceConnectionState === 'failed') dzCallEnd('تعذر الاتصال بالمكالمة — جرّب شبكة تانية', 'ended');
      };
      dzCallShow(inc.fromName || '—', 'active', kind);
      await pc.setRemoteDescription(inc.offer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await clinicRef().collection('calls').doc(callId).set({ answer: { type: answer.type, sdp: answer.sdp }, status: 'accepted' }, { merge: true });
      st.docReady = true;
      dzCallPushIce(st);
      await dzCallAddIce(st, inc.callerIce || [], 'callerIce');
      st.unsub = clinicRef().collection('calls').doc(callId).onSnapshot(snap=>{
        if(!dzCall || dzCall.callId !== callId) return;
        if(!snap.exists){ dzCallEnd('انتهت المكالمة', 'ended'); return; }
        const c = Object.assign({ id: snap.id }, snap.data());
        if(c.status === 'ended' || c.status === 'missed' || c.status === 'declined'){ dzCallEnd('انتهت المكالمة', 'ended'); return; }
        dzCallAddIce(st, c.callerIce || [], 'callerIce');
        if(c.status === 'accepted' && pc.connectionState === 'connected') dzCallSetConnected(st);
      }, err=>{ console.warn('call doc', err); });
      setTimeout(()=>{ try{ if(dzCall === st && !st.startedAt && pc.connectionState === 'connected') dzCallSetConnected(st); }catch(e){} }, 1500);
    }catch(e){
      console.warn('call accept', e);
      if(st && dzCall === st) dzCallEnd('تعذر الرد على المكالمة', 'ended');
      else { try{ if(st && st.localStream) st.localStream.getTracks().forEach(t=> t.stop()); }catch(err){} try{ if(st && st.pc) st.pc.close(); }catch(err){} dzCallHide(); }
      try{ await clinicRef().collection('calls').doc(inc.id).set({ status: 'declined' }, { merge: true }); }catch(err){}
      toast(e && e.name === 'NotAllowedError' ? ('لازم تسمح بالميكروفون' + (inc.kind === 'video' ? ' والكاميرا' : '')) : 'تعذر الرد على المكالمة');
    }
  }
  async function dzCallDecline(){
    const inc = dzCallIncoming;
    dzRingStop();
    dzCallIncoming = null;
    dzCallHide();
    if(inc && inc.id){
      try{ await clinicRef().collection('calls').doc(inc.id).set({ status: 'declined', endedAt: Date.now(), endedBy: chatMeUid() }, { merge: true }); }catch(e){}
    }
  }
  function dzCallEnd(msg, status){
    const st = dzCall;
    dzCall = null;
    dzRingStop();
    if(!st){ if(!dzCallIncoming) dzCallHide(); if(msg) toast(msg); return; }
    if(st.timer){ clearInterval(st.timer); st.timer = null; }
    if(st.ringTimer){ clearTimeout(st.ringTimer); st.ringTimer = null; }
    if(st.connTimer){ clearTimeout(st.connTimer); st.connTimer = null; }
    if(st.unsub){ try{ st.unsub(); }catch(e){} }
    try{ st.localStream.getTracks().forEach(t=> t.stop()); }catch(e){}
    try{ if(st.pc){ st.pc.onicecandidate = null; st.pc.ontrack = null; st.pc.close(); } }catch(e){}
    dzCallHide();
    if(st.callId && status){
      try{ clinicRef().collection('calls').doc(st.callId).set({ status: status, endedAt: Date.now(), endedBy: chatMeUid() }, { merge: true }).catch(()=>{}); }catch(e){}
    }
    if(msg) toast(msg);
  }
  function dzCallToggleMute(){
    const st = dzCall; if(!st) return;
    st.muted = !st.muted;
    try{ st.localStream.getAudioTracks().forEach(t=>{ t.enabled = !st.muted; }); }catch(e){}
    const b = document.getElementById('dzCallMute');
    if(b){ b.classList.toggle('off', st.muted); b.textContent = st.muted ? '🔇' : '🎙'; }
    if(st.muted) dzCallSetStatus('الميكروفون مكتوم');
    else dzCallSetStatus(st.startedAt ? ('متصل · ' + chatFmtDur(Math.round((Date.now() - st.startedAt) / 1000))) : 'جاري الاتصال…');
  }
  function dzCallToggleCam(){
    const st = dzCall; if(!st || st.kind !== 'video') return;
    st.camOff = !st.camOff;
    try{ st.localStream.getVideoTracks().forEach(t=>{ t.enabled = !st.camOff; }); }catch(e){}
    const b = document.getElementById('dzCallCam');
    if(b){ b.classList.toggle('off', st.camOff); b.textContent = st.camOff ? '🚫' : '🎥'; }
    const lv = document.getElementById('dzCallLocal');
    if(lv) lv.classList.toggle('on', !st.camOff);
  }
  function dzCollabAfterPerms(){
    if(!currentUser) return;
    if(allowedTabs().includes('chat')){ if(!dzChatUnsub) dzStartChat(); }
    else dzStopChat();
  }
  function dzStartCollab(){
    if(!currentUser) return;
    bindChatUi();
    if(currentUser.supervisorView){ dzCollabAfterPerms(); return; }
    dzStartPresence();
    dzCollabAfterPerms();
    try{ renderNotifBtn(); }catch(e){}
    try{ dzPushAfterLogin(); }catch(e){}
    try{ dzOpenFromUrlOrMessage(); }catch(e){}
  }
  function dzStopCollab(){
    try{ dzStopPresence(); }catch(e){}
    try{ dzStopChat(); }catch(e){}
    try{ dzSetAppBadge(0); }catch(e){}
    if(dzNotifTimer){ clearInterval(dzNotifTimer); dzNotifTimer = null; }
  }

  // ---------- إشعارات Web Push (والتطبيق مقفول) عبر Cloudflare Worker ----------
  // رابط الـ Worker بعد النشر (شوف docs/push-worker-setup.md). فاضي = الإشعارات الخلفية متوقفة.
  let DZ_PUSH_WORKER = 'https://dz-push.ahmed-abdallah-said1991.workers.dev';
  function dzPushSupported(){
    return !!(typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined');
  }
  function dzPushWorkerBase(){ return String(DZ_PUSH_WORKER || '').replace(/\/+$/, ''); }
  function dzPushHideText(){ try{ return localStorage.getItem('dz_push_hidetext') === '1'; }catch(e){ return false; } }
  function dzPushRenderPriv(){
    const b = document.getElementById('chatPrivBtn');
    if(!b) return;
    const hide = dzPushHideText();
    b.textContent = hide ? '🙈' : '👁';
    b.classList.toggle('on', hide);
    const tip = hide ? 'نص الرسايل مخفي في الإشعارات — اضغط لإظهاره' : 'نص الرسايل ظاهر في الإشعارات — اضغط لإخفائه';
    b.title = tip; b.setAttribute('aria-label', tip);
  }
  function dzPushSetHideText(v){
    try{ localStorage.setItem('dz_push_hidetext', v ? '1' : '0'); }catch(e){}
    dzPushRenderPriv();
  }
  function dzPushDeviceId(){
    let id = '';
    try{ id = localStorage.getItem('dz_push_dev') || ''; }catch(e){}
    if(!id){ id = genId(); try{ localStorage.setItem('dz_push_dev', id); }catch(e){} }
    return id;
  }
  function dzPushB64ToBytes(s){
    s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    while(s.length % 4) s += '=';
    const raw = atob(s);
    const out = new Uint8Array(raw.length);
    for(let i=0;i<raw.length;i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  async function dzPushVapidKey(force){
    const base = dzPushWorkerBase();
    if(!base) throw new Error('no-worker');
    try{
      const c = JSON.parse(localStorage.getItem('dz_push_vapid') || 'null');
      if(!force && c && c.url === base && c.key) return c.key;
    }catch(e){}
    const res = await fetch(base + '/vapid');
    if(!res || !res.ok) throw new Error('vapid fetch');
    const data = await res.json();
    if(!data || !data.key) throw new Error('no-vapid');
    try{ localStorage.setItem('dz_push_vapid', JSON.stringify({ url: base, key: data.key })); }catch(e){}
    return data.key;
  }
  async function dzPushCurrentSub(){
    if(!dzPushSupported()) return null;
    try{
      const reg = await navigator.serviceWorker.ready;
      return await reg.pushManager.getSubscription();
    }catch(e){ return null; }
  }
  async function dzPushSave(sub){
    if(!currentUser || !sub) return false;
    try{
      const j = sub.toJSON ? sub.toJSON() : sub;
      const keys = j.keys || {};
      const rec = {
        uid: chatMeUid(), name: currentUser.name || '', role: currentUser.role || '',
        endpoint: j.endpoint || '', p256dh: keys.p256dh || '', auth: keys.auth || '',
        ts: Date.now(), at: new Date().toISOString()
      };
      if(!rec.endpoint || !rec.p256dh || !rec.auth) return false;
      await clinicRef().collection('pushSubs').doc(dzPushDeviceId()).set(rec);
      return true;
    }catch(e){ console.warn('push save', e); return false; }
  }
  async function dzPushRemoveDoc(){
    try{
      if(!currentUser || !clinicCode) return;
      await clinicRef().collection('pushSubs').doc(dzPushDeviceId()).delete();
    }catch(e){}
  }
  async function dzPushEnsure(){
    if(!dzPushSupported() || !dzPushWorkerBase() || !currentUser || currentUser.role === 'lab') return;
    if(Notification.permission !== 'granted') return;
    try{
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if(!sub){
        const key = await dzPushVapidKey(false);
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: dzPushB64ToBytes(key) });
      }
      if(sub) await dzPushSave(sub);
    }catch(e){ console.warn('push ensure', e); }
  }
  async function dzPushAfterLogin(){
    await dzPushEnsure();
    try{ renderPushUi(); }catch(e){}
    try{ dzSyncTomorrowPlan(); }catch(e){}
    try{ dzCloudBackupAuto(); }catch(e){}
  }
  async function dzPushEnable(){
    if(!dzPushSupported()){ toast('المتصفح ده مش بيدعم إشعارات الخلفية'); return false; }
    if(!dzPushWorkerBase()){ toast('الإشعارات والتطبيق مقفول محتاجة إعداد سيرفر الإشعارات الأول — شوف docs/push-worker-setup.md'); return false; }
    let perm = Notification.permission;
    if(perm === 'default'){ try{ perm = await Notification.requestPermission(); }catch(e){} }
    if(perm !== 'granted'){ toast('لازم تسمح بالإشعارات من المتصفح'); try{ renderPushUi(); }catch(e){} return false; }
    try{
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if(!sub){
        const key = await dzPushVapidKey(true);
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: dzPushB64ToBytes(key) });
      }
      const ok = await dzPushSave(sub);
      try{ renderPushUi(); }catch(e){}
      if(!ok){ toast('الإشعارات اتفعّلت على الجهاز بس مش اتسجلت في العيادة — راجع قواعد الأمان (pushSubs)'); return false; }
      toast('تم تفعيل الإشعارات ✅ هتوصلك رسايل الشات والتعليمات حتى لو التطبيق مقفول');
      try{ logAction('تفعيل إشعارات الشات والتطبيق مقفول'); }catch(e){}
      return true;
    }catch(e){
      console.warn('push enable', e);
      toast('تعذر تفعيل إشعارات الخلفية — ' + (e && e.name === 'NotAllowedError' ? 'مسموش' : 'حاول تاني'));
      try{ renderPushUi(); }catch(err){}
      return false;
    }
  }
  async function dzPushDisable(){
    try{
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if(sub){ try{ await sub.unsubscribe(); }catch(e){} }
    }catch(e){}
    await dzPushRemoveDoc();
    try{ renderPushUi(); }catch(e){}
    toast('اتقفلت الإشعارات على الجهاز ده');
    return true;
  }
  async function dzPushToggle(){
    const sub = await dzPushCurrentSub();
    if(sub) await dzPushDisable(); else await dzPushEnable();
  }
  async function renderPushUi(){
    const pb = document.getElementById('chatPrivBtn');
    const b = document.getElementById('chatPushBtn');
    const show = !!(currentUser && currentUser.role !== 'lab' && allowedTabs().includes('chat'));
    if(pb){ pb.style.display = show ? '' : 'none'; if(show) dzPushRenderPriv(); }
    if(!b) return;
    if(!show){ b.style.display = 'none'; return; }
    b.style.display = '';
    let on = false;
    try{ on = !!(await dzPushCurrentSub()); }catch(e){}
    b.textContent = on ? '🔔' : '🔕';
    b.classList.toggle('on', on);
    const tip = on ? 'الإشعارات والتطبيق مقفول: مفعّلة — اضغط للإلغاء' : 'تفعيل الإشعارات والتطبيق مقفول';
    b.title = tip; b.setAttribute('aria-label', tip);
  }
  async function dzPushRecipients(excludeUid, onlyUid, roles){
    if(!dzPushWorkerBase() || !currentUser) return [];
    let snap;
    try{ snap = await clinicRef().collection('pushSubs').get(); }catch(e){ console.warn('push subs', e); return []; }
    const out = [];
    snap.docs.forEach(d=>{
      const s = d.data() || {};
      if(!s.endpoint || !s.p256dh || !s.auth) return;
      if(excludeUid && s.uid === excludeUid) return;
      if(onlyUid){ if(s.uid !== onlyUid) return; }
      else if(s.role === 'lab') return;
      if(Array.isArray(roles) && roles.length && roles.indexOf(s.role) < 0) return;
      out.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth });
    });
    return out;
  }
  async function dzPushSend(payload){
    const base = dzPushWorkerBase();
    if(!base || !payload || !Array.isArray(payload.subs) || !payload.subs.length) return false;
    const msg = {
      title: String(payload.title || '').slice(0, 120),
      body: String(payload.body || '').slice(0, 500),
      tag: String(payload.tag || '').slice(0, 80),
      url: String(payload.url || './').slice(0, 300)
    };
    if(payload.reply && typeof payload.reply === 'object'){
      msg.reply = { col: payload.reply.col === 'dm' ? 'dm' : 'chat', to: String(payload.reply.to || '').slice(0, 80), toName: String(payload.reply.toName || '').slice(0, 80) };
    }
    if(payload.call) msg.call = true;
    let okAny = false;
    await Promise.all(payload.subs.map(s=>{
      try{
        return fetch(base + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({}, msg, { subs: [s] })) })
          .then(r=>{ if(r && r.ok) okAny = true; }).catch(()=>{});
      }catch(e){ return Promise.resolve(); }
    }));
    return okAny;
  }
  async function dzPushChat(rec){
    try{
      if(!dzPushWorkerBase() || !rec) return;
      const target = rec.to || '';
      const subs = await dzPushRecipients(rec.uid || chatMeUid(), target || null);
      if(!subs.length) return;
      const nm = rec.name || '—';
      const hide = dzPushHideText();
      const url = target ? ('./?open=chat&dm=' + encodeURIComponent(rec.uid || '') + '&dmName=' + encodeURIComponent(nm)) : './?open=chat';
      const tag = target ? ('dz-dm-' + (rec.uid || '')) : 'dz-team';
      const bodyTxt = chatSnippet(rec.text || (rec.img ? '📷 صورة' : rec.audio ? '🎙 رسالة صوتية' : (rec.file && rec.file.name ? ('📎 ' + rec.file.name) : '')), 140);
      const payload = hide
        ? { title: target ? '💬 Dental Zone — رسالة خاصة' : '💬 Dental Zone — رسالة جديدة', body: 'افتح التطبيق عشان تقرا الرسالة', tag: tag, url: url }
        : (target
          ? { title: '💬 رسالة خاصة من ' + nm, body: bodyTxt, tag: tag, url: url }
          : { title: '💬 شات الفريق — ' + nm, body: bodyTxt, tag: tag, url: url });
      payload.reply = target ? { col: 'dm', to: target, toName: nm } : { col: 'chat' };
      payload.subs = subs;
      await dzPushSend(payload);
    }catch(e){ console.warn('push chat', e); }
  }
  async function dzPushInstr(item){
    try{
      if(!dzPushWorkerBase() || !currentUser || !item || !item.text) return;
      const subs = await dzPushRecipients(chatMeUid(), null);
      if(!subs.length) return;
      const hide = dzPushHideText();
      await dzPushSend(hide
        ? { title: '📌 Dental Zone', body: 'فيه تعليمات جديدة — افتح التطبيق', tag: 'dz-instr', url: './?open=dash', subs }
        : { title: '📌 تعليمات جديدة من الإدارة', body: chatSnippet(item.text, 160), tag: 'dz-instr', url: './?open=dash', subs });
    }catch(e){ console.warn('push instr', e); }
  }
  function dzStockLowList(){ return (inventoryItems || []).filter(x=> x && Number(x.minQty) > 0 && Number(x.qty) <= Number(x.minQty)); }
  async function dzStockLowAfterChange(){
    try{
      const low = dzStockLowList();
      if(!low.length || !currentUser || currentUser.role === 'lab') return;
      const sig = low.map(x=> x.id + ':' + x.qty).sort().join(',');
      const key = 'dz_stock_low_' + clinicCode + '_' + sig;
      try{ if(localStorage.getItem(key) === '1') return; }catch(e){}
      const items = low.slice(0, 5).map(x=> x.name + ' (' + fmt(x.qty) + ' ' + (x.unit || '') + ')').join(' · ');
      const title = '⚠️ المخزن: ' + low.length + ' صنف تحت الحد الأدنى';
      const body = items + (low.length > 5 ? ' …' : '');
      try{
        if(dzNotifSupported() && Notification.permission === 'granted' && (currentUser.role === 'manager' || currentUser.role === 'inventory' || currentUser.role === 'purchasing')){
          new Notification(title, { body: body, tag: 'dz-stock-low', dir: 'rtl', lang: 'ar' });
        }
      }catch(e){}
      try{ localStorage.setItem(key, '1'); }catch(e){}
      const subs = await dzPushRecipients(chatMeUid(), null, ['manager', 'inventory', 'purchasing']);
      if(subs.length) await dzPushSend({ title: title, body: body, tag: 'dz-stock-low', url: './?open=dash', subs });
    }catch(e){ console.warn('stock low', e); }
  }
  let dzOpenBound = false;
  function dzOpenParamsFrom(raw){
    try{
      const u = new URL(raw || location.href, location.href);
      const open = u.searchParams.get('open');
      if(!open) return null;
      return { open: open, dm: u.searchParams.get('dm') || '', dmName: u.searchParams.get('dmName') || '', day: u.searchParams.get('day') || '', qr: u.searchParams.get('qr') || '' };
    }catch(e){ return null; }
  }
  function dzApplyOpenRequest(req){
    if(!req || !currentUser) return;
    if(req.open === 'chat'){
      if(!allowedTabs().includes('chat')) return;
      if(req.dm) dzPendingDm = { uid: req.dm, name: req.dmName || '—' };
      if(dzChatUnsub){ try{ chatApplyPendingDm(); }catch(e){} }
      try{ switchTab('chat'); }catch(e){}
      if(req.qr){ try{ dzQuickReplySend({ col: req.dm ? 'dm' : 'chat', to: req.dm || '', toName: req.dmName || '' }, req.qr); }catch(e){} }
    } else if(req.open === 'dash'){
      try{ switchTab('dash'); }catch(e){}
    } else if(req.open === 'queue'){
      if(!allowedTabs().includes('queue')) return;
      if(req.day === 'tomorrow'){ diaryDay = bkAddDays(govToday(), 1); }
      try{ switchTab('queue'); renderDiary(); }catch(e){}
    }
  }
  function dzOpenFromUrlOrMessage(){
    if(!dzOpenBound){
      dzOpenBound = true;
      try{
        if('serviceWorker' in navigator){
          navigator.serviceWorker.addEventListener('message', e=>{
            const d = e.data || {};
            if(d.dzQuickReply && currentUser){ try{ dzQuickReplySend(d.dzQuickReply.reply, d.dzQuickReply.text); }catch(err){} return; }
            if(d.dzOpen){ try{ dzApplyOpenRequest(dzOpenParamsFrom(d.dzOpen)); }catch(err){} }
          });
        }
      }catch(e){}
    }
    const req = dzOpenParamsFrom(location.href);
    if(req){
      try{ history.replaceState(null, '', location.pathname); }catch(e){}
      dzApplyOpenRequest(req);
    }
  }

  // ---------- الرد السريع من الإشعار ----------
  async function dzQuickReplySend(reply, text){
    try{
      if(!currentUser || !text) return false;
      if(currentUser.role === 'lab') return false;
      const uid = currentUser.uid || currentUser.id;
      const r = (reply && typeof reply === 'object') ? reply : {};
      const useDm = r.col === 'dm' && r.to && r.to !== uid;
      const rec = { id: genId(), uid, name: currentUser.name || '', role: currentUser.role || '', text: String(text).slice(0, 1000), ts: Date.now(), at: new Date().toISOString() };
      if(useDm){ rec.to = r.to; rec.toName = r.toName || ''; rec.members = [uid, r.to]; }
      const col = useDm ? 'dm' : 'chat';
      await clinicRef().collection(col).doc(rec.id).set(rec);
      try{ dzPushChat(rec); }catch(e){}
      toast('تم إرسال الرد السريع: ' + rec.text);
      try{ logAction('رد سريع من الإشعار'); }catch(e){}
      return true;
    }catch(e){
      console.warn('quick reply', e);
      toast('تعذر إرسال الرد السريع');
      return false;
    }
  }

  // ---------- تذكير مواعيد بكرة والتطبيق مقفول (خطة محفوظة على Cloudflare Worker) ----------
  function dzTomorrowPlanMessage(word){
    const list = dzNotifTomorrowBooked();
    if(!list.length) return null;
    const first = list[0];
    const day = bkAddDays(govToday(), 1);
    const body = list.length === 1
      ? ('عندك موعد ' + word + ': ' + (bkTime(first) || 'بدون موعد') + ' — ' + (first.patientName || ''))
      : ('عندك ' + list.length + ' حجوزات ' + word + ' — أول موعد ' + (bkTime(first) || 'بدون موعد') + ' (' + (first.patientName || '') + ')');
    return { title: '⏰ تذكير مواعيد ' + word + ' — Dental Zone', body, tag: 'dz-tomorrow-' + govToday(), url: './?open=queue&day=tomorrow', day };
  }
  async function dzSyncTomorrowPlan(force){
    try{
      const base = dzPushWorkerBase();
      if(!base || !currentUser || currentUser.role === 'lab' || currentUser.supervisorView) return;
      if(!allowedTabs().includes('queue')) return;
      if(!force && Date.now() - dzPlanLast < 60*1000) return;
      dzPlanLast = Date.now();
      const now = new Date();
      const t20 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 20, 0, 0, 0);
      let when, word;
      if(now.getTime() < t20.getTime() - 60000){ when = t20.getTime(); word = 'بكرة'; }
      else {
        const t8 = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8, 0, 0, 0);
        when = t8.getTime(); word = 'النهاردة';
      }
      const plan = dzTomorrowPlanMessage(word);
      if(!plan) return;
      const subs = await dzPushRecipients(null, null, ['manager','doctor','reception']);
      if(!subs.length) return;
      const key = String(clinicCode || '').replace(/[^a-zA-Z0-9_-]/g, '') + '-' + plan.day;
      await fetch(base + '/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, when, subs, title: plan.title, body: plan.body, tag: plan.tag, url: plan.url }) }).catch(()=>{});
    }catch(e){ console.warn('plan sync', e); }
  }

  // ---------- إشعارات مواعيد بكرة على الجهاز ----------
  let dzNotifTimer = null;
  function dzNotifSupported(){ return typeof Notification !== 'undefined'; }
  function dzNotifStateKey(){ return 'dz_notif_tom_' + clinicCode + '_' + govToday(); }
  function dzNotifTomorrowBooked(){
    const day = bkAddDays(govToday(), 1);
    return (queue || []).filter(q=> q && q.date === day && bkNormStatus(q.status) === 'booked');
  }
  function renderNotifBtn(){
    const b = document.getElementById('bkNotifBtn');
    if(!b) return;
    if(!dzNotifSupported() || !currentUser || currentUser.role === 'lab'){ b.style.display = 'none'; return; }
    b.style.display = '';
    const perm = Notification.permission;
    b.textContent = perm === 'granted' ? '🔔 إشعارات المواعيد: مفعّلة' : (perm === 'denied' ? '🔔 الإشعارات ممنوعة من المتصفح' : '🔔 تفعيل إشعارات المواعيد');
    b.disabled = perm === 'denied';
    b.style.opacity = perm === 'denied' ? '.55' : '';
  }
  async function dzFireTomorrowNotif(force){
    if(!dzNotifSupported() || Notification.permission !== 'granted') return false;
    if(!currentUser || currentUser.role === 'lab') return false;
    if(!allowedTabs().includes('queue')) return false;
    if(!force){
      try{ if(localStorage.getItem(dzNotifStateKey()) === '1') return false; }catch(e){}
    }
    const list = dzNotifTomorrowBooked();
    if(!list.length) return false;
    const first = list[0];
    const body = list.length === 1
      ? ('عندك موعد بكرة: ' + (bkTime(first) || 'بدون موعد') + ' — ' + (first.patientName || ''))
      : ('عندك ' + list.length + ' حجوزات بكرة — أول موعد ' + (bkTime(first) || 'بدون موعد') + ' (' + (first.patientName || '') + ')');
    try{
      const n = new Notification('⏰ تذكير مواعيد بكرة — Dental Zone', { body, tag: 'dz-tomorrow-' + govToday(), dir: 'rtl', lang: 'ar' });
      n.onclick = ()=>{ try{ window.focus(); }catch(e){} if(allowedTabs().includes('queue')){ diaryDay = bkAddDays(govToday(), 1); switchTab('queue'); renderDiary(); } try{ n.close(); }catch(e){} };
      try{ localStorage.setItem(dzNotifStateKey(), '1'); }catch(e){}
      return true;
    }catch(e){ console.warn('notif', e); return false; }
  }
  async function dzEnableNotif(){
    if(!dzNotifSupported()){ toast('المتصفح ده مش بيدعم الإشعارات'); return false; }
    let perm = Notification.permission;
    if(perm === 'default'){ try{ perm = await Notification.requestPermission(); }catch(e){} }
    if(perm !== 'granted'){ toast('لازم تسمح بالإشعارات من المتصفح'); renderNotifBtn(); return false; }
    renderNotifBtn();
    try{ await dzPushEnsure(); }catch(e){}
    try{ await dzSyncTomorrowPlan(true); }catch(e){}
    const fired = await dzFireTomorrowNotif(true);
    toast(fired ? 'تم تفعيل الإشعارات ✅ هيذكّرك بمواعيد بكرة أول ما تفتح التطبيق' : 'تم تفعيل الإشعارات ✅ (مفيش حجوزات بكرة دلوقتي)');
    logAction('تفعيل إشعارات مواعيد الغد على الجهاز');
    return true;
  }
  function dzDailySummaryKey(){ return 'dz_daily_sum_' + clinicCode + '_' + (currentUser ? (currentUser.uid || currentUser.id) : '') + '_' + govToday(); }
  function dzFireDailySummary(force){
    try{
      if(!dzNotifSupported() || Notification.permission !== 'granted') return false;
      if(!currentUser || currentUser.role !== 'manager') return false;
      if(!force && localStorage.getItem(dzDailySummaryKey()) === '1') return false;
      const today = govToday();
      const todaysQ = (queue || []).filter(q=> q && q.date === today && bkNormStatus(q.status) === 'booked');
      const todaysExp = (expenses || []).filter(e=> e && e.date === today).reduce((s,e)=> s + (Number(e.amount) || 0), 0);
      const low = dzStockLowList().length;
      const body = 'حجوزات اليوم: ' + todaysQ.length + ' · مصروفات اليوم: ' + fmt(todaysExp) + ' ج.م' + (low ? (' · أصناف تحت الحد الأدنى: ' + low) : '');
      const n = new Notification('📊 ملخص اليوم — Dental Zone', { body: body, tag: 'dz-daily-' + today, dir: 'rtl', lang: 'ar' });
      n.onclick = ()=>{ try{ window.focus(); }catch(e){} try{ n.close(); }catch(e){} };
      try{ localStorage.setItem(dzDailySummaryKey(), '1'); }catch(e){}
      return true;
    }catch(e){ return false; }
  }
  function dzScheduleNotifCheck(){
    try{ dzFireTomorrowNotif(false); }catch(e){}
    try{ dzFireDailySummary(false); }catch(e){}
    try{ dzSyncTomorrowPlan(); }catch(e){}
    try{ dzCloudBackupAuto(); }catch(e){}
    if(dzNotifTimer) clearInterval(dzNotifTimer);
    dzNotifTimer = setInterval(()=>{ try{ dzFireTomorrowNotif(false); }catch(e){} try{ dzFireDailySummary(false); }catch(e){} try{ dzSyncTomorrowPlan(); }catch(e){} try{ dzCloudBackupAuto(); }catch(e){} }, 30*60*1000);
  }
  // ---- التصدير للنواة ----
  window.dzCheckInstrAlerts = dzCheckInstrAlerts;
  window.chatMarkSeen = chatMarkSeen;
  window.renderChat = renderChat;
  window.dzCollabAfterPerms = dzCollabAfterPerms;
  window.dzStartCollab = dzStartCollab;
  window.dzStopCollab = dzStopCollab;
  window.dzPushWorkerBase = dzPushWorkerBase;
  window.dzPushRemoveDoc = dzPushRemoveDoc;
  window.dzPushInstr = dzPushInstr;
  window.dzStockLowAfterChange = dzStockLowAfterChange;
  window.dzSyncTomorrowPlan = dzSyncTomorrowPlan;
  window.renderNotifBtn = renderNotifBtn;
  window.dzEnableNotif = dzEnableNotif;
  window.dzScheduleNotifCheck = dzScheduleNotifCheck;
  window.__dzRealtimeLoaded = true;
})();
