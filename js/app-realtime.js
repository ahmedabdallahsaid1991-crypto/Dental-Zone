/* Dental Zone — وحدة الحضور والشات والإشعارات (realtime)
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
    let offlineP = null;
    if(dzPresenceActive()){
      try{
        const uid = currentUser.uid || currentUser.id;
        offlineP = clinicRef().collection('presence').doc(uid).set({ uid, name: currentUser.name || '', role: currentUser.role || '', ts: 0, lastSeen: Date.now(), at: new Date().toISOString() }).catch(()=>{});
      }catch(e){}
    }
    dzTyping = null;
    if(dzTypingWriteTimer){ clearTimeout(dzTypingWriteTimer); dzTypingWriteTimer = null; }
    dzOnlineUsers = [];
    dzPresenceAll = [];
    renderPresenceBar();
    try{ renderChatPeople(); }catch(e){}
    return offlineP;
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
    if(teamRow) teamRow.classList.toggle('active', !chatDm);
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
    listEl.querySelectorAll('.chat-person').forEach(b=> b.addEventListener('click', ()=> chatOpenDm(b.dataset.uid)));
  }
  function chatClosePeople(){ chatPeopleOpen = false; const p = document.getElementById('chatPeople'); if(p) p.classList.remove('open'); }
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
  function chatEmojiOnly(t){
    t = String(t || '').replace(/\s+/g, '');
    if(!t || t.length > 12) return false;
    try{ return /^(?:\p{Extended_Pictographic}|\u200d|\ufe0f|\u20e3)+$/u.test(t); }catch(e){ return false; }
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
    if(inp){ inp.value = m.text; chatAutoGrow(inp); chatComposeSync(); inp.focus(); try{ inp.setSelectionRange(inp.value.length, inp.value.length); }catch(e){} }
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
    if(!m.text && !m.img && !m.audio && !m.video && !(m.file && m.file.url)){ toast('مفيش حاجة تتحوّل'); return; }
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
    if(m.video){ rec.video = m.video; rec.videoDur = Number(m.videoDur) || 0; }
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
    chatReplyTo = { id: m.id, name: mine ? 'إنت' : (m.name || '—'), text: m.text || (m.img ? '📷 صورة' : m.video ? '🎬 فيديو' : m.audio ? '🎙 رسالة صوتية' : '') };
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
    chatReactBarHide();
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
    const act = t.closest('.chat-del, .chat-react-chip, .chat-quote, .chat-act, .chat-img, .chat-voice-btn');
    if(!act) return;
    e.stopPropagation();
    if(act.classList.contains('chat-voice-btn')){ chatVoiceToggle(act); return; }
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
  // ---------- مشغّل الرسايل الصوتية بشكل واتساب ----------
  let chatVoiceAudio = null, chatVoiceEl = null, chatVoiceWrap = null;
  function chatVoiceStop(){
    if(chatVoiceAudio){ try{ chatVoiceAudio.pause(); }catch(e){} chatVoiceAudio = null; }
    if(chatVoiceEl){ chatVoiceEl.textContent = '▶'; chatVoiceEl.classList.remove('on'); chatVoiceEl = null; }
    if(chatVoiceWrap){ const i = chatVoiceWrap.querySelector('.chat-voice-bar i'); if(i) i.style.width = '0%'; chatVoiceWrap.classList.remove('playing'); chatVoiceWrap = null; }
  }
  function chatVoiceToggle(btn){
    const wrap = btn && btn.closest ? btn.closest('.chat-voice') : null;
    if(!wrap) return;
    const src = wrap.dataset.src || '';
    if(!src) return;
    if(chatVoiceAudio && chatVoiceWrap === wrap){
      if(chatVoiceAudio.paused){ chatVoiceAudio.play().catch(()=>{}); btn.textContent = '⏸'; btn.classList.add('on'); wrap.classList.add('playing'); }
      else { chatVoiceAudio.pause(); btn.textContent = '▶'; btn.classList.remove('on'); wrap.classList.remove('playing'); }
      return;
    }
    chatVoiceStop();
    try{
      chatVoiceAudio = new Audio(src);
      chatVoiceEl = btn; chatVoiceWrap = wrap;
      btn.textContent = '⏸'; btn.classList.add('on'); wrap.classList.add('playing');
      const durEl = wrap.querySelector('.chat-voice-dur');
      const bar = wrap.querySelector('.chat-voice-bar i');
      const fmt = s=> chatFmtDur(Math.round(Number(s) || 0));
      chatVoiceAudio.addEventListener('loadedmetadata', ()=>{ if(durEl && isFinite(chatVoiceAudio.duration) && chatVoiceAudio.duration > 0) durEl.textContent = fmt(chatVoiceAudio.duration); });
      chatVoiceAudio.addEventListener('timeupdate', ()=>{
        if(!chatVoiceAudio) return;
        const d = chatVoiceAudio.duration || Number(wrap.dataset.dur) || 0;
        if(bar && d) bar.style.width = Math.max(0, Math.min(100, (chatVoiceAudio.currentTime / d) * 100)) + '%';
        if(durEl && d) durEl.textContent = chatVoiceAudio.currentTime > 0 ? fmt(chatVoiceAudio.currentTime) : fmt(d);
      });
      chatVoiceAudio.addEventListener('ended', ()=>{ chatVoiceStop(); });
      chatVoiceAudio.play().catch(()=>{ toast('تعذر تشغيل التسجيل'); chatVoiceStop(); });
    }catch(e){ chatVoiceStop(); toast('تعذر تشغيل التسجيل'); }
  }
  // ---------- شريط الريأكشن السريع (ضغط مطول) ----------
  function chatReactBarHide(){
    const bar = document.getElementById('chatReactBar');
    if(bar) bar.classList.remove('open');
  }
  function chatReactBarShow(id, row){
    const bar = document.getElementById('chatReactBar');
    if(!bar || !row) return;
    bar.dataset.id = id;
    bar.classList.add('open');
    try{
      const r = row.getBoundingClientRect();
      const bw = bar.offsetWidth || 300, bh = bar.offsetHeight || 52;
      let left = r.left + (r.width / 2) - (bw / 2);
      left = Math.max(8, Math.min(window.innerWidth - bw - 8, left));
      let top = r.top - bh - 8;
      if(top < 8) top = r.bottom + 8;
      bar.style.left = left + 'px';
      bar.style.top = top + 'px';
    }catch(e){}
  }
  // ---------- إيماءات الرسايل: ضغط مطول = ريأكشن · سحب لليسار = رد ----------
  let chatPressTimer = null, chatPressStart = null, chatLongFired = false;
  function chatSwipeReset(st){
    if(!st || !st.row) return;
    try{ st.row.style.transform = ''; st.row.classList.remove('swiping', 'swipe-ready'); }catch(e){}
  }
  function chatGestureDown(e){
    if(e.pointerType === 'mouse' && e.button !== 0) return;
    const t = e.target;
    if(!t || !t.closest) return;
    if(t.closest('button, a, audio, video, input, textarea, .chat-voice')) return;
    const row = t.closest('.chat-row');
    if(!row || !row.dataset.id) return;
    chatPressStart = { x: e.clientX, y: e.clientY, row: row, id: row.dataset.id, moved: false, long: false, swiping: false };
    chatLongFired = false;
    if(chatPressTimer) clearTimeout(chatPressTimer);
    chatPressTimer = setTimeout(()=>{
      chatPressTimer = null;
      const st = chatPressStart;
      if(!st || st.moved || st.long) return;
      st.long = true; chatLongFired = true;
      try{ if(navigator.vibrate) navigator.vibrate(15); }catch(err){}
      chatReactBarShow(st.id, st.row);
    }, 480);
  }
  function chatGestureMove(e){
    const st = chatPressStart; if(!st) return;
    const dx = e.clientX - st.x, dy = e.clientY - st.y;
    if(Math.abs(dx) > 8 || Math.abs(dy) > 8) st.moved = true;
    if(st.long) return;
    if(st.moved && chatPressTimer){ clearTimeout(chatPressTimer); chatPressTimer = null; }
    if(Math.abs(dy) > 28 && Math.abs(dx) < 14){ chatSwipeReset(st); chatPressStart = null; return; }
    if(dx < -12 && Math.abs(dx) > Math.abs(dy)){
      st.swiping = true;
      const shift = Math.max(-86, dx);
      st.row.style.transform = 'translateX(' + shift + 'px)';
      st.row.classList.add('swiping');
      st.row.classList.toggle('swipe-ready', dx <= -56);
      if(e.cancelable){ try{ e.preventDefault(); }catch(err){} }
    }
  }
  function chatGestureUp(e){
    if(chatPressTimer){ clearTimeout(chatPressTimer); chatPressTimer = null; }
    const st = chatPressStart; chatPressStart = null;
    if(!st) return;
    chatSwipeReset(st);
    if(st.long) return;
    if(st.swiping && st.moved){
      const dx = e.clientX - st.x;
      if(dx <= -56){ chatReactBarHide(); chatSetReply(st.id); }
    }
  }
  function chatBindGestures(box){
    if(!box || box.dataset.dzGestures) return;
    box.dataset.dzGestures = '1';
    box.addEventListener('pointerdown', chatGestureDown);
    box.addEventListener('pointermove', chatGestureMove);
    box.addEventListener('pointerup', chatGestureUp);
    box.addEventListener('pointercancel', chatGestureUp);
    box.addEventListener('contextmenu', e=>{
      const t = e.target;
      if(!t || !t.closest) return;
      if(t.closest('button, a, audio, video, input, textarea, .chat-voice')) return;
      const r = t.closest('.chat-row');
      if(r && r.dataset.id){ e.preventDefault(); chatReactBarShow(r.dataset.id, r); }
    });
  }
  // ---------- كاميرا الشات (صور وفيديو بإيفكتس زي ماسنجر) ----------
  const CHAT_CAM_FX = [
    { id:'none', label:'✨ عادي', filter:'none', items:[] },
    { id:'crown', label:'👑', filter:'saturate(1.08)', items:[{e:'👑',x:.5,y:.14,s:.2,r:0}] },
    { id:'sunglasses', label:'😎', filter:'contrast(1.06)', items:[{e:'😎',x:.5,y:.43,s:.17,r:0}] },
    { id:'hearts', label:'💖', filter:'saturate(1.25) hue-rotate(-8deg)', items:[{e:'❤️',x:.1,y:.14,s:.11,r:-18},{e:'❤️',x:.9,y:.2,s:.09,r:14},{e:'😍',x:.5,y:.45,s:.17,r:0},{e:'💕',x:.2,y:.82,s:.1,r:0},{e:'💕',x:.8,y:.84,s:.1,r:8}] },
    { id:'party', label:'🎉', filter:'saturate(1.35)', items:[{e:'🎉',x:.12,y:.15,s:.13,r:-22},{e:'🎉',x:.88,y:.18,s:.13,r:22},{e:'✨',x:.2,y:.68,s:.09,r:0},{e:'✨',x:.82,y:.66,s:.09,r:0},{e:'🥳',x:.5,y:.45,s:.17,r:0}] },
    { id:'dog', label:'🐶', filter:'saturate(1.12)', items:[{e:'🐶',x:.5,y:.1,s:.18,r:0},{e:'🐾',x:.18,y:.82,s:.09,r:-15},{e:'🐾',x:.82,y:.86,s:.09,r:12}] },
    { id:'cat', label:'🐱', filter:'saturate(1.1)', items:[{e:'🐱',x:.5,y:.1,s:.18,r:0},{e:'🐾',x:.2,y:.84,s:.09,r:0},{e:'🐾',x:.8,y:.82,s:.09,r:15}] },
    { id:'angel', label:'😇', filter:'brightness(1.1) saturate(1.08)', items:[{e:'😇',x:.5,y:.45,s:.17,r:0},{e:'✨',x:.24,y:.28,s:.09,r:0},{e:'✨',x:.76,y:.28,s:.09,r:0}] },
    { id:'clown', label:'🤡', filter:'saturate(1.45) contrast(1.05)', items:[{e:'🤡',x:.5,y:.45,s:.18,r:0},{e:'🎈',x:.16,y:.2,s:.1,r:-10},{e:'🎈',x:.86,y:.24,s:.1,r:10}] },
    { id:'fire', label:'🔥', filter:'contrast(1.08) saturate(1.3)', items:[{e:'🔥',x:.5,y:.45,s:.18,r:0},{e:'🔥',x:.12,y:.78,s:.12,r:-12},{e:'🔥',x:.88,y:.78,s:.12,r:12}] },
    { id:'bw', label:'🎞 أبيض وأسود', filter:'grayscale(1) contrast(1.12)', items:[] },
    { id:'warm', label:'🌅 دافي', filter:'sepia(.35) saturate(1.3) brightness(1.04)', items:[] },
    { id:'cool', label:'❄️ بارد', filter:'hue-rotate(190deg) saturate(1.2)', items:[{e:'❄️',x:.14,y:.16,s:.09,r:0},{e:'❄️',x:.86,y:.2,s:.09,r:0},{e:'❄️',x:.2,y:.82,s:.08,r:0},{e:'❄️',x:.8,y:.8,s:.08,r:0}] },
    { id:'vivid', label:'🌈 زاهي', filter:'saturate(1.65) contrast(1.08)', items:[] },
    { id:'vintage', label:'📽 كلاسيك', filter:'sepia(.55) contrast(1.05) brightness(.98)', items:[] },
    { id:'princess', label:'👸 أميرة', filter:'brightness(1.06) saturate(1.15)', items:[{e:'👑',x:.5,y:.1,s:.2,r:0},{e:'💎',x:.14,y:.3,s:.08,r:0},{e:'✨',x:.86,y:.24,s:.09,r:0},{e:'✨',x:.24,y:.78,s:.08,r:0}] },
    { id:'cowboy', label:'🤠 كاوبوي', filter:'sepia(.2) saturate(1.2)', items:[{e:'🤠',x:.5,y:.42,s:.18,r:0},{e:'🌵',x:.12,y:.84,s:.11,r:0},{e:'⭐',x:.88,y:.16,s:.08,r:0}] },
    { id:'pirate', label:'🏴‍☠️ قرصان', filter:'contrast(1.1) sepia(.15)', items:[{e:'🦜',x:.82,y:.22,s:.12,r:6},{e:'⚓',x:.14,y:.82,s:.11,r:0},{e:'🗺️',x:.86,y:.8,s:.1,r:8}] },
    { id:'detective', label:'🕵️ محقق', filter:'grayscale(.3) contrast(1.1)', items:[{e:'🕵️',x:.5,y:.42,s:.18,r:0},{e:'🔍',x:.84,y:.78,s:.13,r:0}] },
    { id:'astro', label:'🚀 فضاء', filter:'hue-rotate(215deg) saturate(1.3) brightness(.96)', items:[{e:'🚀',x:.15,y:.18,s:.12,r:-18},{e:'🪐',x:.85,y:.22,s:.1,r:0},{e:'⭐',x:.5,y:.08,s:.07,r:0},{e:'🌌',x:.2,y:.85,s:.1,r:0}] },
    { id:'flowers', label:'🌸 زهور', filter:'saturate(1.2) brightness(1.03)', items:[{e:'🌸',x:.12,y:.12,s:.11,r:0},{e:'🌸',x:.88,y:.14,s:.1,r:0},{e:'🌺',x:.24,y:.82,s:.1,r:0},{e:'🌷',x:.78,y:.84,s:.1,r:0},{e:'🦋',x:.62,y:.26,s:.08,r:0}] },
    { id:'tiger', label:'🐯 نمر', filter:'contrast(1.12) saturate(1.4)', items:[{e:'🐯',x:.5,y:.1,s:.18,r:0},{e:'🐾',x:.18,y:.84,s:.09,r:0},{e:'🐾',x:.82,y:.84,s:.09,r:0}] },
    { id:'night', label:'🌙 ليل', filter:'brightness(.9) contrast(1.06) saturate(1.1)', items:[{e:'🌙',x:.82,y:.13,s:.11,r:0},{e:'⭐',x:.2,y:.16,s:.07,r:0},{e:'⭐',x:.62,y:.07,s:.05,r:0},{e:'✨',x:.9,y:.4,s:.07,r:0}] },
    { id:'sunny', label:'☀️ شمس', filter:'saturate(1.3) brightness(1.08) sepia(.08)', items:[{e:'☀️',x:.85,y:.13,s:.11,r:0},{e:'🕶️',x:.5,y:.37,s:.16,r:0}] },
    { id:'nerd', label:'🎓 نيرد', filter:'saturate(1.05)', items:[{e:'🎓',x:.5,y:.1,s:.17,r:0},{e:'📚',x:.15,y:.84,s:.11,r:0},{e:'✏️',x:.86,y:.84,s:.09,r:0}] },
    { id:'baby', label:'👶 بيبي', filter:'brightness(1.06) saturate(1.1)', items:[{e:'👶',x:.5,y:.42,s:.17,r:0},{e:'🍼',x:.16,y:.82,s:.11,r:0},{e:'💙',x:.86,y:.82,s:.08,r:0}] },
    { id:'zen', label:'🧘 هادي', filter:'saturate(.92) brightness(1.05)', items:[{e:'🧘',x:.5,y:.42,s:.18,r:0},{e:'🌸',x:.15,y:.2,s:.09,r:0},{e:'🕉️',x:.85,y:.2,s:.08,r:0}] },
    { id:'sparkle', label:'✨ بريق', filter:'brightness(1.05) saturate(1.15)', items:[{e:'✨',x:.1,y:.14,s:.1,r:0},{e:'✨',x:.9,y:.18,s:.1,r:0},{e:'✨',x:.5,y:.06,s:.07,r:0},{e:'🌟',x:.2,y:.84,s:.09,r:0},{e:'🌟',x:.82,y:.82,s:.09,r:0},{e:'💫',x:.88,y:.52,s:.08,r:0}] }
  ];
  let chatCam = null;
  function chatCamFx(){ return CHAT_CAM_FX.find(f=> f.id === (chatCam && chatCam.fxId)) || CHAT_CAM_FX[0]; }
  function chatCamRenderFx(){
    if(!chatCam) return;
    const fx = chatCamFx();
    const v = document.getElementById('chatCamVideo');
    const layer = document.getElementById('chatCamLayer');
    if(v){ v.style.filter = (fx.filter && fx.filter !== 'none') ? fx.filter : ''; v.classList.toggle('mirror', chatCam.facing === 'user'); }
    if(layer){ layer.innerHTML = (fx.items || []).map(it=>`<span style="--r:${Number(it.r)||0}deg;left:${(it.x*100).toFixed(1)}%;top:${(it.y*100).toFixed(1)}%;font-size:${(it.s*100).toFixed(1)}vmin;transform:translate(-50%,-50%) rotate(${Number(it.r)||0}deg)">${escapeHtml(it.e)}</span>`).join(''); }
    const strip = document.getElementById('chatCamEffects');
    if(strip){ strip.querySelectorAll('button[data-fx]').forEach(b=> b.classList.toggle('on', b.dataset.fx === fx.id)); }
  }
  function chatCamStopTracks(){
    if(chatCam && chatCam.raf){ try{ cancelAnimationFrame(chatCam.raf); }catch(e){} chatCam.raf = null; }
    if(chatCam && chatCam.timer){ clearInterval(chatCam.timer); chatCam.timer = null; }
    if(chatCam && chatCam.stream){ try{ chatCam.stream.getTracks().forEach(t=> t.stop()); }catch(e){} chatCam.stream = null; }
  }
  function chatCamClose(){
    const rec = chatCam && chatCam.rec;
    if(rec && rec.state && rec.state !== 'inactive'){ try{ rec.onstop = null; rec.stop(); }catch(e){} }
    chatCamStopTracks();
    chatCam = null;
    const m = document.getElementById('chatCamModal'); if(m) m.classList.remove('open');
    const v = document.getElementById('chatCamVideo'); if(v){ v.srcObject = null; v.style.filter = ''; }
    const cv = document.getElementById('chatCamCanvas'); if(cv){ try{ cv.width = 0; cv.height = 0; }catch(e){} }
    const layer = document.getElementById('chatCamLayer'); if(layer) layer.innerHTML = '';
    const shoot = document.getElementById('chatCamShoot'); if(shoot) shoot.classList.remove('rec');
    const tm = document.getElementById('chatCamTimer'); if(tm) tm.textContent = '';
  }
  async function chatCamStartStream(){
    if(!chatCam) return;
    if(chatCam.stream){ try{ chatCam.stream.getTracks().forEach(t=> t.stop()); }catch(e){} chatCam.stream = null; }
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){ toast('المتصفح ده مش بيدعم الكاميرا'); chatCamClose(); return; }
    const wantAudio = chatCam.mode === 'video';
    try{
      chatCam.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: chatCam.facing === 'user' ? 'user' : 'environment', width: { ideal: 1280 }, height: { ideal: 1280 } }, audio: wantAudio });
    }catch(e){
      console.warn('chat cam', e);
      toast(e && e.name === 'NotAllowedError' ? 'لازم تسمح بالكاميرا (والميكروفون للفيديو)' : 'تعذر فتح الكاميرا');
      chatCamClose(); return;
    }
    const v = document.getElementById('chatCamVideo');
    if(v){ v.srcObject = chatCam.stream; try{ await v.play(); }catch(e){} }
    chatCamRenderFx();
    const shoot = document.getElementById('chatCamShoot'); if(shoot) shoot.classList.remove('rec');
    const tm = document.getElementById('chatCamTimer'); if(tm) tm.textContent = '';
    const modeBtn = document.getElementById('chatCamMode'); if(modeBtn) modeBtn.textContent = chatCam.mode === 'video' ? '📷 صورة' : '🎬 فيديو';
  }
  function chatCamOpen(mode){
    try{ chatCloseMoreMenu(); }catch(e){}
    try{ chatReactBarHide(); }catch(e){}
    const m = document.getElementById('chatCamModal'); if(!m) return;
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){ toast('المتصفح ده مش بيدعم الكاميرا'); return; }
    const oldFacing = (chatCam && chatCam.facing) || 'user';
    const strip = document.getElementById('chatCamEffects');
    chatCam = { stream: null, facing: oldFacing, mode: mode === 'video' ? 'video' : 'photo', fxId: (strip && strip.dataset.fx) || 'none', rec: null, recActive: false, chunks: [], startedAt: 0, timer: null, raf: null };
    if(strip && !strip.dataset.ready){
      strip.dataset.ready = '1';
      strip.innerHTML = CHAT_CAM_FX.map(f=>`<button type="button" data-fx="${escapeHtml(f.id)}" aria-label="${escapeHtml(f.label)}">${escapeHtml(f.label)}</button>`).join('');
    }
    m.classList.add('open');
    chatCamRenderFx();
    chatCamStartStream();
  }
  function chatCamDrawFrame(){
    if(!chatCam) return false;
    const v = document.getElementById('chatCamVideo');
    const cv = document.getElementById('chatCamCanvas');
    if(!v || !cv || !v.videoWidth || !v.videoHeight) return false;
    const fx = chatCamFx();
    const vw = v.videoWidth, vh = v.videoHeight;
    // نقص نفس الجزء اللي الكاميرا عارضاه في الشاشة (object-fit: cover) عشان الصورة تطلع زي اللي شايفه بالظبط
    let sx = 0, sy = 0, sw = vw, sh = vh;
    const stage = document.querySelector('#chatCamModal .chat-cam-stage');
    const sa = (stage && stage.clientWidth && stage.clientHeight) ? (stage.clientWidth / stage.clientHeight) : 0;
    if(sa > 0){
      const va = vw / vh;
      if(va > sa){ sw = Math.round(vh * sa); sx = Math.round((vw - sw) / 2); }
      else { sh = Math.round(vw / sa); sy = Math.round((vh - sh) / 2); }
    }
    const maxSide = chatCam.mode === 'video' ? 720 : 1280;
    const scale = Math.min(1, maxSide / Math.max(sw, sh));
    const cw = Math.max(2, Math.round(sw * scale)), ch = Math.max(2, Math.round(sh * scale));
    if(cv.width !== cw || cv.height !== ch){ cv.width = cw; cv.height = ch; }
    const ctx = cv.getContext('2d');
    ctx.save();
    ctx.clearRect(0, 0, cw, ch);
    if(chatCam.facing === 'user'){ ctx.translate(cw, 0); ctx.scale(-1, 1); }
    try{ ctx.filter = (fx.filter && fx.filter !== 'none') ? fx.filter : 'none'; }catch(e){}
    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, cw, ch);
    ctx.restore();
    try{ ctx.filter = 'none'; }catch(e){}
    const base = Math.min(cw, ch);
    (fx.items || []).forEach(it=>{
      ctx.save();
      ctx.translate(it.x * cw, it.y * ch);
      ctx.rotate((Number(it.r) || 0) * Math.PI / 180);
      ctx.font = Math.round(it.s * base) + 'px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(it.e, 0, 0);
      ctx.restore();
    });
    return true;
  }
  function chatCamWaitFrame(ms){
    return new Promise(resolve=>{
      const v = document.getElementById('chatCamVideo');
      const ok = ()=> !!(v && v.readyState >= 2 && v.videoWidth && v.videoHeight);
      if(ok()){ resolve(true); return; }
      const t0 = Date.now();
      const tm = setInterval(()=>{ if(ok()){ clearInterval(tm); resolve(true); } else if(Date.now() - t0 >= ms){ clearInterval(tm); resolve(false); } }, 60);
    });
  }
  function chatCamEncode(){
    const cv = document.getElementById('chatCamCanvas');
    if(!cv) return '';
    const maxLen = 4800000;
    const qs = [0.86, 0.76, 0.66, 0.56];
    let out = '';
    for(let i=0;i<qs.length;i++){
      try{ out = cv.toDataURL('image/jpeg', qs[i]); }catch(e){ return ''; }
      if(out && out.length <= maxLen) return out;
    }
    try{
      const w2 = Math.max(2, Math.round(cv.width * 0.65)), h2 = Math.max(2, Math.round(cv.height * 0.65));
      const c2 = document.createElement('canvas'); c2.width = w2; c2.height = h2;
      const cx = c2.getContext('2d');
      cx.fillStyle = '#fff'; cx.fillRect(0, 0, w2, h2);
      cx.drawImage(cv, 0, 0, w2, h2);
      out = c2.toDataURL('image/jpeg', 0.62);
      return (out && out.length <= maxLen) ? out : '';
    }catch(e){ return ''; }
  }
  async function chatCamCapture(){
    const cv = document.getElementById('chatCamCanvas');
    if(!chatCam || !cv) return;
    if(!chatCamDrawFrame()){
      const ready = await chatCamWaitFrame(1800);
      if(!ready || !chatCam || !chatCamDrawFrame()){ toast('الكاميرا لسه شغالة… جرّب تاني'); return; }
    }
    const out = chatCamEncode();
    if(!out){ toast('تعذر التقاط الصورة — جرّب تاني'); return; }
    try{ if(navigator.vibrate) navigator.vibrate(10); }catch(e){}
    const stage = document.querySelector('#chatCamModal .chat-cam-stage');
    if(stage){ stage.classList.remove('flash'); try{ void stage.offsetWidth; }catch(e){} stage.classList.add('flash'); }
    try{ await new Promise(r=> setTimeout(r, 140)); }catch(e){}
    chatCamClose();
    toast('جاري إرسال الصورة…');
    try{ await chatImgSend(out); }catch(e){ console.warn('cam send', e); toast('الصورة ما اتبعتتش'); }
  }
  function chatCamStopRec(){
    if(!chatCam || !chatCam.rec) return;
    try{ if(chatCam.rec.state !== 'inactive') chatCam.rec.stop(); }catch(e){}
  }
  function chatCamStartRec(){
    if(!chatCam) return;
    const cv = document.getElementById('chatCamCanvas');
    if(typeof MediaRecorder === 'undefined' || !cv || !cv.captureStream){ toast('المتصفح ده مش بيدعم تسجيل فيديو من الكاميرا'); return; }
    if(!chatCamDrawFrame()){ toast('الكاميرا لسه شغالة… جرّب تاني'); return; }
    let stream;
    try{ stream = cv.captureStream(24); }catch(e){ stream = null; }
    if(!stream){ toast('تعذر بدء تسجيل الفيديو'); return; }
    try{ chatCam.stream.getAudioTracks().forEach(t=> stream.addTrack(t)); }catch(e){}
    let mime = '';
    try{
      const types = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm'];
      for(let i=0;i<types.length;i++){ if(MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(types[i])){ mime = types[i]; break; } }
    }catch(e){}
    let rec;
    try{ rec = mime ? new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 850000, audioBitsPerSecond: 64000 }) : new MediaRecorder(stream); }
    catch(e){ try{ rec = new MediaRecorder(stream); }catch(err){ toast('تعذر بدء تسجيل الفيديو'); return; } }
    chatCam.rec = rec;
    chatCam.recActive = true;
    chatCam.chunks = [];
    chatCam.startedAt = Date.now();
    rec.ondataavailable = e=>{ if(e && e.data && e.data.size && chatCam) chatCam.chunks.push(e.data); };
    rec.onstop = async ()=>{
      const st = chatCam;
      if(!st) return;
      st.recActive = false;
      if(st.raf){ try{ cancelAnimationFrame(st.raf); }catch(e){} st.raf = null; }
      if(st.timer){ clearInterval(st.timer); st.timer = null; }
      const shoot = document.getElementById('chatCamShoot'); if(shoot) shoot.classList.remove('rec');
      const tm = document.getElementById('chatCamTimer'); if(tm) tm.textContent = '';
      const secs = Math.max(1, Math.round((Date.now() - st.startedAt) / 1000));
      const rawType = rec.mimeType || mime || 'video/webm';
      const baseType = rawType.split(';')[0] || 'video/webm';
      const blob = new Blob(st.chunks || [], { type: baseType });
      chatCamClose();
      if(blob.size < 1000){ toast('الفيديو فاضي — جرّب تاني'); return; }
      if(blob.size > 5600000){ toast('الفيديو طويل — خليه أقصر'); return; }
      toast('جاري إرسال الفيديو…');
      try{
        const ext = baseType.indexOf('mp4') >= 0 ? '.mp4' : '.webm';
        const up = await chatUploadBlob(blob, 'video-' + Date.now() + ext, baseType);
        await chatSend({ video: up.url, videoDur: secs });
      }catch(e){ console.warn('video send', e); toast(e && e.message === 'too-big' ? 'الفيديو كبير — خليه أقصر' : 'الفيديو ما اتبعتش — جرّب تاني'); }
    };
    try{ rec.start(1000); }catch(e){ chatCam.recActive = false; chatCam.rec = null; toast('تعذر بدء تسجيل الفيديو'); return; }
    const shoot = document.getElementById('chatCamShoot'); if(shoot) shoot.classList.add('rec');
    const tm = document.getElementById('chatCamTimer');
    const tick = ()=>{
      if(!chatCam || !chatCam.recActive) return;
      const secs = Math.round((Date.now() - chatCam.startedAt) / 1000);
      if(tm) tm.textContent = '● ' + chatFmtDur(secs);
      if(secs >= 25) chatCamStopRec();
    };
    tick();
    chatCam.timer = setInterval(tick, 500);
    const loop = ()=>{ if(!chatCam || !chatCam.recActive) return; chatCamDrawFrame(); chatCam.raf = requestAnimationFrame(loop); };
    chatCam.raf = requestAnimationFrame(loop);
  }
  function renderChat(){
    const box = document.getElementById('chatList');
    if(!box) return;
    if(!currentUser){ box.innerHTML = ''; return; }
    const prevScrollTop = box.scrollTop;
    const uid = chatMeUid();
    const isMgr = currentUser.role === 'manager';
    const dm = chatDm;
    const allMsgs = chatVisibleMsgs();
    const sEl = document.getElementById('chatSearch');
    const sq = sEl ? norm(sEl.value || '') : '';
    const list = sq ? allMsgs.filter(m=> norm((m.text || '') + ' ' + (m.name || '') + (m.img ? ' صورة' : '') + (m.video ? ' فيديو' : '') + (m.audio ? ' صوتية' : '')).includes(sq)) : allMsgs;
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
      const videoHtml = m.video ? `<video class="chat-video" src="${escapeHtml(m.video)}" controls playsinline preload="metadata"></video>` : '';
      const voiceHtml = m.audio ? `<div class="chat-voice" data-src="${escapeHtml(m.audio)}" data-dur="${Number(m.audioDur) || 0}"><button type="button" class="chat-voice-btn" aria-label="تشغيل الرسالة الصوتية" title="تشغيل">▶</button><span class="chat-voice-mic">🎙</span><span class="chat-voice-main"><span class="chat-voice-bar"><i></i></span><span class="chat-voice-dur">${m.audioDur ? chatFmtDur(m.audioDur) : '0:00'}</span></span></div>` : '';
      const mediaHtml = (m.img || m.audio || m.video || fileHtml) ? `<div class="chat-media">${m.img ? `<img class="chat-img" src="${escapeHtml(m.img)}" alt="صورة" data-mid="${escapeHtml(m.id)}" loading="lazy" decoding="async">` : ''}${videoHtml}${voiceHtml}${fileHtml}</div>` : '';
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
          ${m.text ? `<div class="chat-text${chatEmojiOnly(m.text) ? ' emoji-only' : ''}">${chatLinkify(m.text || '')}</div>` : ''}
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
    chatBindGestures(box);
    if(nearBottom) box.scrollTop = box.scrollHeight;
    else box.scrollTop = prevScrollTop;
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
  }
  function dzStopChat(){
    if(dzChatUnsub){ try{ dzChatUnsub(); }catch(e){} dzChatUnsub = null; }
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
    if(!text && !ex.img && !ex.audio && !ex.video && !ex.file) return;
    if(!chatCanUse()){ toast('الشات مش متاح لدورك'); return; }
    const blk = govWriteBlocked('chat'); if(blk){ toast(blk); return; }
    const uid = currentUser.uid || currentUser.id;
    // وضع التعديل: تحديث نص رسالة أنا صاحبها
    if(chatEditId && !ex.img && !ex.audio && !ex.video && !ex.file){
      const em = chatMsgs.find(x=> x.id === chatEditId);
      chatEditId = null;
      if(!em){ try{ renderReplyBar(); }catch(e){} return; }
      if(!text){ toast('اكتب نص الرسالة'); try{ renderReplyBar(); }catch(e){} return; }
      const nt = text.slice(0, 1000), oldText = em.text || '', hadEdited = em.editedAt || 0;
      em.text = nt; em.editedAt = Date.now();
      inp.value = ''; inp.style.height = '';
      chatComposeSync();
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
    if(ex.video){ rec.video = String(ex.video).slice(0, 600); rec.videoDur = Number(ex.videoDur) || 0; }
    if(ex.audio){ rec.audio = ex.audio; rec.audioDur = Number(ex.audioDur) || 0; if(ex.audioMime) rec.audioMime = String(ex.audioMime).slice(0, 60); }
    if(ex.file && ex.file.url){ rec.file = { name: String(ex.file.name || 'ملف').slice(0, 120), url: String(ex.file.url).slice(0, 600), type: String(ex.file.type || 'application/octet-stream').slice(0, 100), size: Number(ex.file.size) || 0 }; }
    if(target){ rec.to = target.uid; rec.toName = target.name || ''; rec.members = [uid, target.uid]; }
    if(rt) rec.replyTo = { id: rt.id, name: rt.name, text: chatSnippet(rt.text, 200) };
    inp.value = '';
    inp.style.height = '';
    chatComposeSync();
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
        const dur = Math.min(300, Math.round((Date.now() - st.startedAt) / 1000));
        if(!st.chunks.length){ toast('التسجيل فاضي'); return; }
        const fullType = rec.mimeType || mime || 'audio/webm';
        const baseType = fullType.split(';')[0] || 'audio/webm';
        const blob = new Blob(st.chunks, { type: baseType });
        if(!blob.size){ toast('التسجيل فاضي'); return; }
        if(dur < 1){ toast('التسجيل قصير جدًا'); return; }
        if(blob.size > 5.5 * 1024 * 1024){ toast('التسجيل طويل جدًا — خليه أقصر'); return; }
        try{
          let src = '';
          if(dzPushWorkerBase()){
            try{
              toast('جاري رفع التسجيل…');
              const up = await chatUploadBlob(blob, 'voice-' + Date.now() + (baseType === 'audio/mp4' ? '.m4a' : '.webm'), baseType);
              src = up.url;
            }catch(e){ console.warn('voice upload', e); src = ''; }
          }
          if(!src){
            const dataUrl = await chatBlobToDataUrl(blob);
            if(dataUrl.length > 640000) throw new Error('too-big');
            src = dataUrl;
          }
          await chatSend({ audio: src, audioDur: dur, audioMime: baseType });
        }catch(e){ console.warn('audio send', e); toast(e && e.message === 'too-big' ? 'التسجيل طويل — خليه أقصر' : 'تعذر إرسال التسجيل'); }
      };
      try{ rec.start(); }catch(e){ try{ st.stream.getTracks().forEach(t=>t.stop()); }catch(e2){} chatRec = null; toast('تعذر بدء التسجيل'); return; }
      chatRecSetUi(true, 0);
      st.timer = setInterval(()=>{
        const secs = Math.round((Date.now() - st.startedAt) / 1000);
        chatRecSetUi(true, secs);
        if(secs >= 300) chatRecStop(false);
      }, 500);
    }).catch(e=>{
      console.warn('mic', e);
      toast(e && e.name === 'NotAllowedError' ? 'لازم تسمح بالميكروفون' : 'تعذر الوصول للميكروفون');
    });
  }
  function chatDataUrlToBlob(dataUrl){
    try{
      const p = String(dataUrl || '').split(',');
      if(p.length < 2) return null;
      const mime = (p[0].match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
      const bin = atob(p[1]);
      const u = new Uint8Array(bin.length);
      for(let i=0;i<bin.length;i++) u[i] = bin.charCodeAt(i);
      return new Blob([u], { type: mime });
    }catch(e){ return null; }
  }
  async function chatImgSend(dataUrl){
    try{
      if(dzPushWorkerBase()){
        const blob = chatDataUrlToBlob(dataUrl);
        if(blob && blob.size > 0){
          const up = await chatUploadBlob(blob, 'img-' + Date.now() + '.jpg', 'image/jpeg');
          if(up && up.url){ await chatSend({ img: up.url }); return; }
        }
      }
    }catch(e){ console.warn('img upload', e); }
    if(String(dataUrl || '').length > 620000){ toast('الصورة ما اترفعتش — جرّب تاني'); return; }
    await chatSend({ img: dataUrl });
  }
  async function chatUploadBlob(blob, name, type){
    const base = dzPushWorkerBase();
    if(!base) throw new Error('no-worker');
    const dataUrl = await chatBlobToDataUrl(blob);
    const data = String(dataUrl).split(',')[1] || '';
    if(!data) throw new Error('empty');
    if(data.length > 7800000) throw new Error('too-big');
    const res = await fetch(base + '/upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name, type: type || 'application/octet-stream', data: data }) });
    const j = await res.json().catch(()=> null);
    if(!res.ok || !j || !j.ok || !j.url) throw new Error((j && j.error) || ('http ' + res.status));
    return { url: j.url, name: j.name || name, type: j.type || type, size: Number(j.size) || blob.size || 0 };
  }
  async function chatFileUpload(file){
    if(!file) return;
    const max = 5.5 * 1024 * 1024;
    if(file.size > max){ toast('الملف كبير — أقصى حجم 5.5 ميجا'); return; }
    if(!dzPushWorkerBase()){ toast('إرسال الملفات محتاج سيرفر الإشعارات — شوف docs/push-worker-setup.md'); return; }
    const name = String(file.name || 'file').slice(0, 120);
    toast('جاري رفع الملف…');
    try{
      const up = await chatUploadBlob(file, name, file.type || 'application/octet-stream');
      await chatSend({ file: { name: up.name, url: up.url, type: up.type || file.type || 'application/octet-stream', size: up.size || file.size || 0 } });
      toast('تم إرسال الملف ✅');
    }catch(e){ console.warn('file upload', e); toast(e && e.message === 'too-big' ? 'الملف كبير — أقصى حجم 5.5 ميجا' : 'الملف ما اترفعش — جرّب تاني أو ملف أصغر'); }
  }
  async function chatVideoUpload(file){
    if(!file) return;
    if(!/^video\//.test(file.type || '')){ toast('اختار ملف فيديو'); return; }
    if(file.size > 5.5 * 1024 * 1024){ toast('الفيديو كبير — أقصى حجم 5.5 ميجا (سجّل فيديو أقصر)'); return; }
    if(!dzPushWorkerBase()){ toast('إرسال الفيديوهات محتاج سيرفر الإشعارات — شوف docs/push-worker-setup.md'); return; }
    toast('جاري رفع الفيديو…');
    try{
      const type = /^video\/(mp4|webm)/.test(file.type) ? file.type : 'video/mp4';
      const up = await chatUploadBlob(file, String(file.name || 'video.mp4').slice(0, 120), type);
      await chatSend({ video: up.url, videoDur: 0 });
      toast('تم إرسال الفيديو ✅');
    }catch(e){ console.warn('video upload', e); toast(e && e.message === 'too-big' ? 'الفيديو كبير — خليه أقصر' : 'الفيديو ما اترفعش — جرّب فيديو أقصر أو أصغر'); }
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
  function chatComposeSync(){
    const comp = document.getElementById('chatCompose');
    const inp = document.getElementById('chatInput');
    if(comp && inp) comp.classList.toggle('has-text', !!(inp.value || '').trim());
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
      inp.addEventListener('input', ()=>{ chatAutoGrow(inp); chatComposeSync(); try{ if((inp.value || '').trim()) dzTypingPing(); else dzTypingStop(); }catch(e){} });
    }
    if(emojiRow && !emojiRow.dataset.ready){
      emojiRow.dataset.ready = '1';
      ['😀','😃','😄','😁','😆','😅','😂','🤣','😊','😇','🙂','🙃','😉','😍','🥰','😘','😋','😛','😜','🤪','🤓','😎','🥳','😏','😒','😞','😔','😟','😕','🙁','😣','😖','😫','😩','🥺','😢','😭','😤','😠','😡','🤯','😳','🥵','🥶','😱','😨','😰','😥','😓','🤗','🤔','🤭','🤫','😶','😐','😑','😬','🙄','😮','😲','🥱','😴','🤤','😵','🤢','🤮','🤧','😷','🤒','🤕','🤠','😈','👿','🤡','💩','👻','💀','👽','🤖','🙈','🙉','🙊','👍','👎','👌','✌️','🤞','🤟','🤘','🤙','👈','👉','👆','👇','☝️','✋','🤚','👋','🤝','🙏','💪','👏','🙌','❤️','🧡','💛','💚','💙','💜','🖤','🤍','💔','💕','💖','💯','🔥','✨','🎉','🎊','🎈','🎁','🌹','🌸','🌻','🌟','☀️','🌙','⚡','✅','❌','⚠️','❗','❓','💤','💬','👀','🧠','🦷','💉','💊','🏥','💰','📅','⏰','📌','📎','🎙','🎬','📷'].forEach(em=>{
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = em; b.setAttribute('aria-label', 'إضافة إيموجي');
        b.addEventListener('click', ()=>{
          if(chatReactTarget){ const rid = chatReactTarget; chatReactTarget = null; chatCloseEmojiRow(); chatReact(rid, em); return; }
          if(!inp) return;
          const at = inp.selectionStart != null ? inp.selectionStart : inp.value.length;
          inp.value = inp.value.slice(0, at) + em + inp.value.slice(at);
          try{ inp.focus(); inp.setSelectionRange(at + em.length, at + em.length); }catch(e){}
          chatAutoGrow(inp); chatComposeSync();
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
        chatAutoGrow(inp); chatComposeSync();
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
    const videoFile = document.getElementById('chatVideoFile');
    const imgMenu = document.getElementById('chatImgMenu');
    const imgCam = document.getElementById('chatImgCam');
    const imgGal = document.getElementById('chatImgGal');
    const videoPick = document.getElementById('chatVideoPick');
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
      try{ const dataUrl = await chatImgToDataUrl(f); await chatImgSend(dataUrl); }
      catch(e){ console.warn('img send', e); toast(e && e.message === 'too-big' ? 'الصورة كبيرة — جرب صورة أصغر' : 'تعذر قراءة الصورة'); }
    };
    if(imgBtn && imgMenu) imgBtn.addEventListener('click', e=>{ e.stopPropagation(); chatImgMenuToggle(!imgMenu.classList.contains('open')); });
    if(imgCam) imgCam.addEventListener('click', ()=>{ chatImgMenuToggle(false); chatCamOpen('photo'); });
    if(imgGal && imgFile) imgGal.addEventListener('click', ()=>{ chatImgMenuToggle(false); imgFile.click(); });
    if(imgFile) imgFile.addEventListener('change', ()=> chatImgPicked(imgFile));
    if(videoPick && videoFile) videoPick.addEventListener('click', ()=>{ chatImgMenuToggle(false); videoFile.click(); });
    if(videoFile) videoFile.addEventListener('change', ()=>{ const f = videoFile.files && videoFile.files[0]; videoFile.value = ''; if(f) chatVideoUpload(f); });
    const reactBar = document.getElementById('chatReactBar');
    if(reactBar){
      reactBar.addEventListener('click', e=>{
        const b = (e.target && e.target.closest) ? e.target.closest('button') : null;
        if(!b) return;
        const id = reactBar.dataset.id;
        if(b.dataset.more){ chatReactBarHide(); chatPickReact(id); return; }
        if(b.dataset.emoji){ chatReactBarHide(); chatReact(id, b.dataset.emoji); }
      });
    }
    document.addEventListener('pointerdown', e=>{
      const bar = document.getElementById('chatReactBar');
      if(bar && bar.classList.contains('open') && !bar.contains(e.target)) chatReactBarHide();
    }, true);
    const camModal = document.getElementById('chatCamModal');
    if(camModal){
      const camClose = document.getElementById('chatCamClose'); if(camClose) camClose.addEventListener('click', chatCamClose);
      const camFlip = document.getElementById('chatCamFlip'); if(camFlip) camFlip.addEventListener('click', ()=>{ if(!chatCam || chatCam.recActive) return; chatCam.facing = chatCam.facing === 'user' ? 'environment' : 'user'; chatCamRenderFx(); chatCamStartStream(); });
      const camShoot = document.getElementById('chatCamShoot'); if(camShoot) camShoot.addEventListener('click', ()=>{ if(!chatCam) return; if(chatCam.mode === 'video'){ if(chatCam.recActive) chatCamStopRec(); else chatCamStartRec(); } else chatCamCapture(); });
      const camMode = document.getElementById('chatCamMode'); if(camMode) camMode.addEventListener('click', ()=>{ if(!chatCam || chatCam.recActive) return; chatCam.mode = chatCam.mode === 'video' ? 'photo' : 'video'; chatCamStartStream(); });
      const camFx = document.getElementById('chatCamEffects'); if(camFx) camFx.addEventListener('click', e=>{ const b = (e.target && e.target.closest) ? e.target.closest('button[data-fx]') : null; if(!b || !chatCam || chatCam.recActive) return; chatCam.fxId = b.dataset.fx; camFx.dataset.fx = chatCam.fxId; chatCamRenderFx(); });
      const camGal = document.getElementById('chatCamGallery'); if(camGal) camGal.addEventListener('click', ()=>{ chatCamClose(); if(imgGal) imgGal.click(); });
    }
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
    const pushTestBtn = document.getElementById('chatPushTestBtn');
    if(pushTestBtn) pushTestBtn.addEventListener('click', ()=>{ chatCloseMoreMenu(); dzPushSelfTest(true).catch(function(){}); });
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
      listBox.addEventListener('scroll', ()=>{ jumpBtn.classList.toggle('on', (listBox.scrollHeight - listBox.scrollTop - listBox.clientHeight) > 260); chatReactBarHide(); });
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
    document.addEventListener('visibilitychange', ()=>{
      if(document.visibilityState === 'visible' && currentUser && activeViewName() === 'chat') chatMarkSeen();
      if(document.visibilityState === 'visible' && currentUser){ try{ dzSyncTomorrowPlan(); }catch(e){} try{ dzCloudBackupAuto(); }catch(e){} }
    });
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
    let offlineP = null;
    try{ offlineP = dzStopPresence(); }catch(e){}
    try{ dzStopChat(); }catch(e){}
    try{ dzSetAppBadge(0); }catch(e){}
    if(dzNotifTimer){ clearInterval(dzNotifTimer); dzNotifTimer = null; }
    return offlineP;
  }

  // ---------- إشعارات Web Push (والتطبيق مقفول) عبر Cloudflare Worker ----------
  // رابط الـ Worker بعد النشر (شوف docs/push-worker-setup.md). فاضي = الإشعارات الخلفية متوقفة.
  let DZ_PUSH_WORKER = 'https://dz-push.ahmed-abdallah-said1991.workers.dev';
  function dzPushSupported(){
    return !!(typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined');
  }
  function dzPushWorkerBase(){ return String(DZ_PUSH_WORKER || '').replace(/\/+$/, ''); }
  function dzPushIsIOS(){ try{ return /iP(hone|ad|od)/.test(navigator.platform || '') || (/Mac/.test(navigator.platform || '') && (navigator.maxTouchPoints || 0) > 1); }catch(e){ return false; } }
  function dzPushStandalone(){ try{ return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }catch(e){ return false; } }
  function dzPushTimeout(p, ms, msg){
    return new Promise(function(resolve, reject){
      const t = setTimeout(function(){ reject(new Error(msg || 'timeout')); }, ms || 10000);
      Promise.resolve(p).then(function(v){ clearTimeout(t); resolve(v); }, function(e){ clearTimeout(t); reject(e); });
    });
  }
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
    await dzPushTakePending();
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
  /* الـ Service Worker بيحفظ الاشتراك الجديد في الكاش لو المتصفح غيّر الاشتراك والتطبيق مقفول */
  async function dzPushTakePending(){
    try{
      if(typeof caches === 'undefined') return;
      const c = await caches.open('dz-push');
      const r = await c.match('pending-sub');
      if(!r) return;
      let p = null; try{ p = await r.json(); }catch(e){}
      try{ await c.delete('pending-sub'); }catch(e){}
      if(!p || !p.endpoint || !p.p256dh || !p.auth) return;
      if(!currentUser || currentUser.role === 'lab') return;
      await dzPushSave({ toJSON: function(){ return p; } });
    }catch(e){}
  }
  /* إشعار تجريبي للجهاز ده — ولو الاشتراك مات عند خدمة الإشعارات (410) يجدده ويسجله ويبعت تاني */
  async function dzPushSelfTest(showToast){
    if(!dzPushSupported()){
      if(showToast) toast(dzPushIsIOS() && !dzPushStandalone() ? 'الإشعارات على الآيفون محتاجة تضيف التطبيق على الشاشة الرئيسية الأول' : 'المتصفح ده مش بيدعم إشعارات الخلفية');
      return false;
    }
    if(!dzPushWorkerBase()){ if(showToast) toast('سيرفر الإشعارات مش متظبط'); return false; }
    if(!currentUser){ if(showToast) toast('سجّل الدخول الأول'); return false; }
    let perm = Notification.permission;
    if(perm === 'default'){ try{ perm = await Notification.requestPermission(); }catch(e){} }
    if(perm !== 'granted'){
      if(showToast) toast(perm === 'denied' ? 'الإشعارات مقفولة للتطبيق ده — اسمح بيها من إعدادات المتصفح' : 'لازم تسمح بالإشعارات من المتصفح');
      return false;
    }
    if(showToast) toast('جاري اختبار الإشعارات…');
    const sendOne = async (sub)=>{
      const j = sub.toJSON ? sub.toJSON() : sub;
      const one = { endpoint: j.endpoint, p256dh: j.keys && j.keys.p256dh, auth: j.keys && j.keys.auth };
      const res = await dzPushTimeout(fetch(dzPushWorkerBase() + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '🔔 اختبار الإشعارات — Dental Zone', body: 'الإشعارات شغالة على الجهاز ده ✅', tag: 'dz-push-test', url: './?open=chat', subs: [one] }) }), 15000, 'net');
      const out = await res.json().catch(()=> null);
      return (out && out.results && out.results[0]) || null;
    };
    try{
      let reg;
      try{ reg = await dzPushTimeout(navigator.serviceWorker.ready, 8000, 'sw'); }
      catch(e){
        /* مفيش service worker شغال — نجرب نسجله ونستنى */
        try{ await navigator.serviceWorker.register('./sw.js'); reg = await dzPushTimeout(navigator.serviceWorker.ready, 8000, 'sw'); }
        catch(e2){ if(showToast) toast('التطبيق محتاج يتحدث — اقفله وافتحه تاني وجرب'); return false; }
      }
      let sub = await reg.pushManager.getSubscription();
      if(!sub){
        const key = await dzPushVapidKey(true);
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: dzPushB64ToBytes(key) });
      }
      if(!sub){ if(showToast) toast('تعذر تجهيز الاشتراك'); return false; }
      await dzPushSave(sub);
      const r0 = await sendOne(sub);
      if(r0 && r0.gone){
        try{ await sub.unsubscribe(); }catch(e){}
        const key = await dzPushVapidKey(true);
        const sub2 = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: dzPushB64ToBytes(key) });
        const saved = sub2 ? await dzPushSave(sub2) : false;
        if(sub2 && saved){
          const r2 = await sendOne(sub2);
          const ok2 = !!(r2 && r2.ok);
          if(showToast) toast(ok2 ? 'الاشتراك كان قديم — اتجدد وبعتنا إشعار تجريبي ✅' : 'اتجدد الاشتراك — جرّب تاني');
          try{ renderPushUi(); }catch(e){}
          return ok2;
        }
        if(showToast) toast('تعذر تجديد الاشتراك — راجع أذونات الإشعارات');
        return false;
      }
      const ok = !!(r0 && r0.ok);
      if(showToast) toast(ok ? 'بعتنالك إشعار تجريبي — شوفه ✅' : 'الإشعار ما اتبعتش — راجع أذونات الإشعارات والنت');
      return ok;
    }catch(e){ console.warn('push self test', e); if(showToast) toast(e && e.message === 'net' ? 'سيرفر الإشعارات مش بيرد — جرب تاني' : 'تعذر اختبار الإشعارات'); return false; }
  }
  async function dzPushAfterLogin(){
    await dzPushEnsure();
    try{ await dzPushSweep(); }catch(e){}
    try{ renderPushUi(); }catch(e){}
    try{
      if(Notification.permission === 'granted' && localStorage.getItem('dz_push_checked') !== '1'){
        localStorage.setItem('dz_push_checked', '1');
        dzPushSelfTest(false);
      }
    }catch(e){}
    try{ dzSyncTomorrowPlan(); }catch(e){}
    try{ dzCloudBackupAuto(); }catch(e){}
  }
  async function dzPushEnable(){
    if(!dzPushSupported()){ toast(dzPushIsIOS() && !dzPushStandalone() ? 'الإشعارات على الآيفون محتاجة تضيف التطبيق على الشاشة الرئيسية الأول' : 'المتصفح ده مش بيدعم إشعارات الخلفية'); return false; }
    if(!dzPushWorkerBase()){ toast('الإشعارات والتطبيق مقفول محتاجة إعداد سيرفر الإشعارات الأول — شوف docs/push-worker-setup.md'); return false; }
    let perm = Notification.permission;
    if(perm === 'default'){ try{ perm = await Notification.requestPermission(); }catch(e){} }
    if(perm !== 'granted'){ toast(perm === 'denied' ? 'الإشعارات مقفولة للتطبيق ده — اسمح بيها من إعدادات المتصفح' : 'لازم تسمح بالإشعارات من المتصفح'); try{ renderPushUi(); }catch(e){} return false; }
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
      try{ await dzPushSelfTest(false); }catch(e){}
      toast('تم تفعيل الإشعارات ✅ بعتنالك إشعار تجريبي — لو ما وصلش شوف أذونات الإشعارات في المتصفح');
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
    const tb = document.getElementById('chatPushTestBtn');
    const show = !!(currentUser && currentUser.role !== 'lab' && allowedTabs().includes('chat'));
    if(pb){ pb.style.display = show ? '' : 'none'; if(show) dzPushRenderPriv(); }
    if(tb) tb.style.display = show ? '' : 'none';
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
      out.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth, docId: d.id, uid: s.uid || '' });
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
      const one = { endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth };
      try{
        return fetch(base + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({}, msg, { subs: [one] })) })
          .then(r=>{
            if(r && r.ok){
              okAny = true;
              return r.json().then(out=>{
                const g = out && out.results && out.results[0];
                /* 410/404 = الاشتراك مات عند خدمة الإشعارات — لو بتاع الجهاز ده نمسح مستنده ونجدد الاشتراك */
                if(g && g.gone && s.docId && s.uid === chatMeUid()) dzPushOwnDead(s.docId);
              }).catch(()=>{});
            }
          }).catch(()=>{});
      }catch(e){ return Promise.resolve(); }
    }));
    return okAny;
  }
  /* اشتراك الجهاز ده مات (410/404): يمسح مستنده من pushSubs ويعمل اشتراك جديد لو الإذن لسه مفتوح */
  async function dzPushOwnDead(docId){
    try{
      if(docId && currentUser && clinicCode){
        try{ await clinicRef().collection('pushSubs').doc(docId).delete(); }catch(e){}
      }
      let perm = 'default';
      try{ perm = Notification.permission; }catch(e){}
      if(perm !== 'granted' || !dzPushSupported()) return;
      const reg = await navigator.serviceWorker.ready;
      const oldSub = await reg.pushManager.getSubscription();
      if(oldSub){ try{ await oldSub.unsubscribe(); }catch(e){} }
      const key = await dzPushVapidKey(true);
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: dzPushB64ToBytes(key) });
      if(sub) await dzPushSave(sub);
    }catch(e){ console.warn('push own dead', e); }
  }
  /* فحص دوري (مرة كل يوم لكل جهاز): يحدّث اشتراك الجهاز ده، ولو الإذن اتقفل يمسح مستنده */
  async function dzPushSweep(){
    try{
      if(!dzPushWorkerBase() || !currentUser || currentUser.role === 'lab') return;
      const key = 'dz_push_sweep_' + (clinicCode || '');
      const today = govToday();
      try{ if(localStorage.getItem(key) === today) return; localStorage.setItem(key, today); }catch(e){}
      if(!dzPushSupported()) return;
      let perm = 'default';
      try{ perm = Notification.permission; }catch(e){}
      if(perm === 'denied'){ await dzPushRemoveDoc(); return; }
      if(perm === 'granted'){
        const sub = await dzPushCurrentSub();
        if(sub) await dzPushSave(sub); else await dzPushEnsure();
      }
    }catch(e){ console.warn('push sweep', e); }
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
      const bodyTxt = chatSnippet(rec.text || (rec.img ? '📷 صورة' : rec.video ? '🎬 فيديو' : rec.audio ? '🎙 رسالة صوتية' : (rec.file && rec.file.name ? ('📎 ' + rec.file.name) : '')), 140);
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
    dzNotifTimer = setInterval(()=>{ try{ dzFireTomorrowNotif(false); }catch(e){} try{ dzFireDailySummary(false); }catch(e){} try{ dzSyncTomorrowPlan(); }catch(e){} try{ dzPushSweep(); }catch(e){} try{ dzCloudBackupAuto(); }catch(e){} }, 30*60*1000);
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
  window.dzPushSelfTest = dzPushSelfTest;
  window.dzPushInstr = dzPushInstr;
  window.dzStockLowAfterChange = dzStockLowAfterChange;
  window.dzSyncTomorrowPlan = dzSyncTomorrowPlan;
  window.dzPushSweep = dzPushSweep;
  window.renderNotifBtn = renderNotifBtn;
  window.dzEnableNotif = dzEnableNotif;
  window.dzScheduleNotifCheck = dzScheduleNotifCheck;
  window.__dzRealtimeLoaded = true;
})();
