/* Dental Zone — وحدة قراءة الإيصال (OCR) وصور الإيصال والعارض
   تُحمَّل عند الحاجة (تبويب الإضافة/صور الإيصال) من js/app.min.js عبر dzLoadOcr().
   بتشارك الحالة مع النواة من خلال خصائص window اللي بتتعرّف في app.js. */
(function(){
  // ---------- Receipt OCR (قراءة الإيصال بالصورة) ----------
  // القراءة بتتم على الجهاز نفسه (الصورة ما بتتبعتش لأي مكان ولا بتتخزن). النتيجة بتتحط في نموذج "إضافة عملية"
  // وبتفضل غير محفوظة لحد ما المستخدم يراجعها ويأكد.
  function ocrNormalizeText(t){
    return String(t||'')
      .replace(/[٠-٩]/g, d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
      .replace(/[۰-۹]/g, d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
      .replace(/٫/g, ',').replace(/٬/g, ',')
      .replace(/[\u064B-\u0652\u0640]/g, '')
      .replace(/[ \t\u00A0]+/g, ' ');
  }
  function ocrNum(s){
    if(s===undefined || s===null) return NaN;
    const m = String(s).trim().replace(/\s/g,'').match(/^([\d.,]*?)(?:[.,](\d{2}))?$/);
    if(!m || !m[1] && !m[2]) return NaN;
    return parseFloat((m[1].replace(/[.,]/g,'') || '0') + '.' + (m[2] || '00'));
  }
  const OCR_CROWN_RE = /تلبيس|كراون|زيركون|كوبري|بورسل|معمل|سمار|مسمار|طقم|تركيب/;
  function parseReceiptText(raw, ctx){
    ctx = ctx || {};
    const text = ocrNormalizeText(raw);
    const lines = text.split('\n').map(l=>l.trim()).filter(Boolean);
    const joined = lines.join('\n');
    const out = { receipt:'', date:'', medNum:'', patientName:'', phone:'', amount:null, type:'', doctorText:'', doctor:'', items:[], continuation:false, previousPaid:null, totalPaid:null, remaining:null, warnings:[] };

    // رقم الإيصال
    let m = joined.match(/(?:ايصال|إيصال)\s*استلام\s*نقد\S*\s*رقم\s*[:：]?\s*(\d{3,8})/) || joined.match(/نقد\S*\s*رقم\s*[:：]?\s*(\d{3,8})/);
    if(!m){ for(const l of lines.slice(0,8)){ const mm = l.match(/رقم\s*[:：]?\s*(\d{4,6})(?!\d)/); if(mm){ m = mm; break; } } }
    if(m) out.receipt = m[1];

    // التاريخ (أول تاريخ في أعلى الإيصال)
    const mkDate = (y,mo,d)=>{ y=+y; mo=+mo; d=+d; return (mo>=1&&mo<=12&&d>=1&&d<=31) ? `${y}-${String(mo).padStart(2,'0')}-${String(d).padStart(2,'0')}` : ''; };
    for(const l of lines.slice(0,16)){
      let mm = l.match(/(20\d{2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})/);
      if(mm){ const d = mkDate(mm[1],mm[2],mm[3]); if(d){ out.date = d; break; } }
      mm = l.match(/(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(20\d{2})/);
      if(mm){ const d = mkDate(mm[3],mm[2],mm[1]); if(d){ out.date = d; break; } }
    }

    // الرقم الطبي + اسم المريض ("وصلنا من: 22205 - الاسم")
    const nameRe = /(?<!\d)(\d{3,7})(?!\d)\s*[-–—ـ]\s*([\u0600-\u06FF][\u0600-\u06FF\s]{3,90})/;
    for(const l of lines){ const mm = l.match(nameRe); if(mm){ out.medNum = mm[1]; out.patientName = mm[2].replace(/\s+/g,' ').trim(); break; } }
    if(!out.patientName){
      const i = lines.findIndex(l=>/وصلنا|من\s*[:：]/.test(l));
      if(i>=0){ const mm = lines.slice(i, i+3).join(' ').match(/(?<!\d)(\d{3,7})(?!\d)\s+([\u0600-\u06FF][\u0600-\u06FF\s]{5,90})/); if(mm){ out.medNum = mm[1]; out.patientName = mm[2].replace(/\s+/g,' ').trim(); } }
    }
    // هاتف المريض: من سطر بيانات المريض بس — مش من تليفونات العيادة اللي في أول الإيصال
    const phoneRe = /(?<!\d)01[0125]\d{8}(?!\d)/;
    const piLine = out.medNum ? lines.findIndex(l=> new RegExp('(?<!\\d)' + out.medNum + '(?!\\d)').test(l)) : -1;
    if(piLine >= 0){ for(const l of lines.slice(piLine, piLine+5)){ const mm = l.match(phoneRe); if(mm){ out.phone = mm[0]; break; } } }
    if(!out.phone){ for(const l of lines){ if(/(هاتف|تليفون|موبايل|جوال|محمول)\s*المريض/.test(l)){ const mm = l.match(phoneRe); if(mm){ out.phone = mm[0]; break; } } } }
    if(!out.phone && out.medNum){ for(const l of lines){ if(l.includes(out.medNum) && /هاتف|تليفون|موبايل|جوال|محمول/.test(l)){ const mm = l.match(phoneRe); if(mm){ out.phone = mm[0]; break; } } } }

    // المبلغ المدفوع في الإيصال ده ("مبلغ وقدره")
    let am = joined.match(/قدره\s*[:：]?\s*([\d.,]+)/);
    if(!am){ const l = lines.find(x=>/EGP/i.test(x) && /\d+[.,]\d{2}/.test(x)); if(l) am = l.match(/(\d+[.,]\d{2})/); }
    if(am) out.amount = ocrNum(am[1]);

    // إجماليات آخر الإيصال (للمراجعة فقط)
    const tp = joined.match(/(?:اجمالي\s*)?المدفوع\s*[:：]?\s*([\d.,]+)/g);
    if(tp){ const last = tp[tp.length-1].match(/([\d.,]+)\s*$/); if(last) out.totalPaid = ocrNum(last[1]); }
    const rem = joined.match(/(?:المتبقي|النهائي)[^\n\d]*([\d.,]+)/); if(rem) out.remaining = ocrNum(rem[1]);
    const prev = joined.match(/سابق\S*\s*[:：]?\s*([\d.,]+)/) || joined.match(/لحالات[^\n\d]*([\d.,]+)/); if(prev) out.previousPaid = ocrNum(prev[1]);

    // النوع من "الترتيب: 13 كشف / 9 عمل اجراء"
    const ty = joined.match(/الترتيب\s*[:：]?\s*\d+\s*(كشف|عمل)/);
    if(ty) out.type = ty[1]==='كشف' ? 'كشف' : 'اجراءات';

    // الطبيب
    const dr = joined.match(/الطبيب\s*[:：]?\s*([^\n]+)/);
    if(dr){
      out.doctorText = dr[1].replace(/[|:]+/g,' ').replace(/\s+/g,' ').trim();
      if(ctx.doctorNames && ctx.normName){
        const compact = s => ctx.normName(s).replace(/\s+/g,'').replace(/^د\.?/,'');
        const a = compact(out.doctorText); let best = null, bs = 0;
        ctx.doctorNames.forEach(n=>{ const b = compact(n); let s = 0; if(a && b && (a.startsWith(b) || b.startsWith(a))) s = 1; else if(ctx.nameSimilarity) s = ctx.nameSimilarity(a,b); if(s>bs){ bs = s; best = n; } });
        if(best && bs>=0.8) out.doctor = best;
      }
    }

    // البنود: بين رأس الجدول وإجماليات المريض
    let start = lines.findIndex(l=>/الخدمة/.test(l)); if(start<0) start = lines.findIndex(l=>/ذلك\s*قيمة/.test(l));
    let end = lines.findIndex((l,i)=> i>start && /مبلغ\s*المريض|حساب\s*المريض|المريض\s*[:：]|المدفوع|مبلغ\s*وقدره/.test(l));
    if(end<0) end = lines.length;
    const region = start>=0 ? lines.slice(start+1, end) : [];
    const numRe = /\d+[.,]\d{2}(?!\d)/g;
    let buffer = [];
    region.forEach(line=>{
      if(/^[-_=.\s]+$/.test(line)) return;
      if(/الحركة|العدد|الاجمالي/.test(line) && !(line.match(numRe)||[]).length) return;
      const nums = (line.match(numRe)||[]);
      const clean = line.replace(numRe,' ').replace(/(^|\s)ا?ضاف[ةه](?=\s|$)/g,' ').replace(/[|:؛_]+/g,' ').replace(/\s*-\s*/g,' ').replace(/\s+/g,' ').trim();
      const isCont = /يستكمل|استكمال/.test(line);
      if(nums.length>=2){
        const vals = nums.map(ocrNum);
        const qtyCands = vals.filter(v=>v>0 && v<=20 && Number.isInteger(v));
        let qty = qtyCands.length ? Math.min(...qtyCands) : 1;
        let rest = vals.slice(); const qi = rest.indexOf(qty); if(qi>=0) rest.splice(qi,1);
        const total = rest.length ? rest[rest.length-1] : 0;
        const name = (buffer.join(' ') + ' ' + clean).replace(/\s+/g,' ').trim();
        buffer = [];
        out.items.push({ name, qty, total, cont: isCont });
      } else if(nums.length===1){
        const name = (buffer.join(' ') + ' ' + clean).replace(/\s+/g,' ').trim(); buffer = [];
        out.items.push({ name, qty:1, total: ocrNum(nums[0]), cont: isCont, uncertain:true });
      } else if(isCont && out.items.length){
        out.items[out.items.length-1].cont = true;
      } else if(clean){
        buffer.push(clean);
      }
    });
    out.items.forEach(it=>{ if(/يستكمل|استكمال/.test(it.name)){ it.cont = true; } it.name = it.name.replace(/\(?\s*(يستكمل|استكمال)\s*\)?/g,' ').replace(/[()]/g,' ').replace(/\s+/g,' ').trim(); });
    out.items = out.items.filter(it=> !( /^عمل\s*اجراء$/.test(it.name) && !it.total ) && it.name);

    // ---- بدائل لما قراءة العربي تفشل: الأرقام اللاتينية + قائمة الأسعار (كل اللي بيتخمّن بيتعلّم "مقترح") ----
    const dlines = ocrNormalizeText(ctx.digitsText || '').split('\n').map(l=>l.trim()).filter(Boolean);
    const all = joined + '\n' + dlines.join('\n');
    const guessed = [];
    if(!out.phone){ for(const l of dlines){ if(/(هاتف|تليفون|موبايل|جوال|محمول)\s*المريض/.test(l)){ const p2 = l.match(/01[0125]\d{8}/); if(p2){ out.phone = p2[0]; break; } } } }
    if(!out.medNum){ const mm = all.match(/(?<![\d,.\/])(\d{3,7})(?![\d,.\/])\s*[-–—]/); if(mm){ out.medNum = mm[1]; guessed.push('medNum'); } }
    if(!out.receipt){
      for(const l of dlines.slice(0,12)){
        const toks = l.match(/(?<![\d,.\/])\d{4,6}(?![\d,.\/])(?!\s*[-–—])/g) || [];
        const t = toks.find(x=>x!==out.medNum);
        if(t){ out.receipt = t; guessed.push('receipt'); break; }
      }
    }
    if(!out.date){
      const mm = all.match(/(20\d{2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})/);
      if(mm){ const d = mkDate(mm[1],mm[2],mm[3]); if(d){ out.date = d; guessed.push('date'); } }
    }
    if(!out.patientName && out.medNum){
      const mn = joined.match(new RegExp('(?<!\\d)' + out.medNum + '(?!\\d)\\s*[-–—ـ]?\\s*([\\u0600-\\u06FF][\\u0600-\\u06FF\\s]{3,90})'));
      if(mn){ out.patientName = mn[1].replace(/\s+/g,' ').trim(); guessed.push('patientName'); }
    }
    if(out.amount===null || isNaN(out.amount)){
      const freq = {};
      (all.match(/(?<!\d)\d{1,6}[.,]\d{2}(?!\d)/g)||[]).map(ocrNum).filter(v=>v>1).forEach(v=>{ freq[v] = (freq[v]||0) + 1; });
      const keys = Object.keys(freq).map(Number).sort((a,b)=> freq[b]-freq[a] || a-b);
      if(keys.length){ out.amount = keys[0]; guessed.push('amount'); }
    }
    if(!out.items.some(it=>it.total>0) && !out.continuation && ctx.services && ctx.services.length && out.amount!==null && !isNaN(out.amount)){
      const nraw = ctx.normName ? ctx.normName(all) : all;
      const hits = ctx.services.filter(s=>{ const n = ctx.normName ? ctx.normName(s.name) : s.name; return n.length>=4 && nraw.includes(n); });
      const hitSum = hits.reduce((s,x)=>s+Number(x.price||0),0);
      if(hits.length && Math.abs(hitSum - out.amount) < 0.01){
        out.items = hits.map(s=>({ name:s.name, qty:1, total:Number(s.price)||0, suggested:true })); guessed.push('items');
      } else {
        const byPrice = ctx.services.filter(s=>Math.abs(Number(s.price)-out.amount) < 0.01);
        if(byPrice.length===1){ out.items = [{ name:byPrice[0].name, qty:1, total:Number(byPrice[0].price), suggested:true }]; guessed.push('items'); }
        else if(byPrice.length>1){ out.warnings.push('أكتر من خدمة سعرها ' + out.amount + ' (' + byPrice.slice(0,4).map(s=>s.name).join('، ') + ') — اختار الإجراء بإيدك'); }
      }
    }
    // اسم المريض: نقطع أي كلمة عنوان جاية بعده على نفس السطر (هاتف/الطبيب/الترتيب…)
    if(out.patientName) out.patientName = out.patientName.replace(/\s+(هاتف|تليفون|موبايل|الطبيب|الترتيب|التاريخ|الاجمالي|الخدمة)\s*.*$/, '').trim();
    out.guessed = guessed;
    out.continuation = out.items.some(it=>it.cont);
    return ocrAddWarnings(out);
  }
  // النوع + التحذيرات + المجموع — بتتنادى من القراءة المحلية ومن قراءة الذكاء الاصطناعي
  function ocrAddWarnings(out){
    out.guessed = out.guessed || [];
    out.warnings = out.warnings || [];
    if(!out.continuation) out.continuation = out.items.some(it=>it.cont);
    if(!out.type){
      if(out.items.length && out.items.every(it=>/^كشف/.test(it.name))) out.type = 'كشف';
      else if(out.items.some(it=>OCR_CROWN_RE.test(it.name))) out.type = 'تركيبات';
      else if(out.items.length) out.type = 'اجراءات';
    } else if(out.type==='اجراءات' && out.items.some(it=>OCR_CROWN_RE.test(it.name))){ out.type = 'تركيبات'; }
    if(out.aiNumbers){
      if(!out.receipt) out.warnings.push('رقم الإيصال ما اتقراش');
      if(!out.medNum) out.warnings.push('الرقم الطبي ما اتقراش');
      out.itemsSum = 0;
      return out;
    }
    // تحذيرات
    if(!out.receipt) out.warnings.push('رقم الإيصال ما اتقراش');
    if(!out.date) out.warnings.push('التاريخ ما اتقراش');
    if(!out.patientName) out.warnings.push('اسم المريض ما اتقراش');
    if(!out.medNum) out.warnings.push('الرقم الطبي ما اتقراش');
    if(out.amount===null || isNaN(out.amount)) out.warnings.push('المبلغ المدفوع ما اتقراش');
    if(!out.items.length) out.warnings.push('بنود الإيصال ما اتقرتش');
    if(out.guessed && out.guessed.length){ const L = { receipt:'رقم الإيصال', medNum:'الرقم الطبي', date:'التاريخ', patientName:'اسم المريض', amount:'المبلغ', items:'البنود (من قائمة الأسعار)' }; out.warnings.push('قراءة غير مؤكدة (اتخمّنت من الأرقام): ' + out.guessed.map(k=>L[k]||k).join('، ') + ' — راجعها كويس'); }
    if(out.items.some(it=>it.uncertain)) out.warnings.push('بعض البنود اتقرت بشكل غير مؤكد (عدد/سعر ناقص)');
    const itemsSum = out.items.reduce((s,it)=>s+it.total,0);
    if(!out.continuation && out.amount!==null && !isNaN(out.amount) && out.items.length && Math.abs(itemsSum - out.amount) > 0.009) out.warnings.push(`مجموع البنود (${itemsSum}) مش مطابق للمبلغ المقروء (${out.amount})`);
    out.itemsSum = itemsSum;
    return out;
  }

  // ----- واجهة القراءة -----
  function clearOcrState(){
    ocrState.active = false; ocrState.phone = '';
    const box = document.getElementById('ocrReview'); if(box){ box.style.display = 'none'; box.innerHTML = ''; }
    const pr = document.getElementById('ocrProgress'); if(pr){ pr.style.display = 'none'; pr.innerHTML = ''; }
    document.querySelectorAll('.ocr-flag').forEach(el=>el.classList.remove('ocr-flag'));
  }
  function loadTesseractLib(){
    return new Promise((resolve,reject)=>{
      if(window.Tesseract) return resolve(window.Tesseract);
      const urls = [
        'https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/5.1.1/tesseract.min.js',
        'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
        'https://unpkg.com/tesseract.js@5.1.1/dist/tesseract.min.js'
      ];
      let i = 0;
      const tryNext = ()=>{
        if(i >= urls.length) return reject(new Error('load-failed'));
        const s = document.createElement('script');
        s.src = urls[i++];
        s.onload = ()=> window.Tesseract ? resolve(window.Tesseract) : tryNext();
        s.onerror = tryNext;
        document.head.appendChild(s);
      };
      tryNext();
    });
  }
  // بندور على منطقة الورق (أفتح منطقة كبيرة متصلة) في الصورة عشان نقصها.
  // الصور اللي فيها الإيصال وسط خلفية غامقة أو ترابيزة كانت بتضيّع نص الصورة على الفاضي
  // والخط يفضل صغير — القص + التكبير بيخلّي القراءة أدق بكتير.
  function ocrPaperBox(d, w, h){
    const step = Math.max(1, Math.round(Math.max(w,h)/700));
    const sw = Math.ceil(w/step), sh = Math.ceil(h/step);
    const gray = new Uint8Array(sw*sh);
    const hist = new Uint32Array(256);
    for(let y=0;y<sh;y++){
      for(let x=0;x<sw;x++){
        const i = ((y*step)*w + (x*step))*4;
        const g = (d[i]*0.299 + d[i+1]*0.587 + d[i+2]*0.114)|0;
        gray[y*sw+x] = g; hist[g]++;
      }
    }
    // عتبة أوتسو تلقائيًا
    const tot = sw*sh;
    let sum = 0; for(let v=0;v<256;v++) sum += v*hist[v];
    let sumB = 0, wB = 0, best = 0, thr = 128;
    for(let v=0;v<256;v++){
      wB += hist[v]; if(!wB) continue;
      const wF = tot - wB; if(!wF) break;
      sumB += v*hist[v];
      const mB = sumB/wB, mF = (sum - sumB)/wF;
      const between = wB*wF*(mB-mF)*(mB-mF);
      if(between > best){ best = between; thr = v; }
    }
    // أول/آخر عمود وصف فيهم ورق كفاية (مش شرط يكونوا متصلين — أسطر الكتابة بتقطع الورق بس مش بتلغيه)
    let xa = -1, xb = -1, ya = -1, yb = -1;
    for(let x=0;x<sw;x++){ let c=0; for(let y=0;y<sh;y++){ if(gray[y*sw+x] > thr) c++; } if(c > sh*0.04){ if(xa<0) xa=x; xb=x; } }
    for(let y=0;y<sh;y++){ let c=0; for(let x=0;x<sw;x++){ if(gray[y*sw+x] > thr) c++; } if(c > sw*0.04){ if(ya<0) ya=y; yb=y; } }
    if(xa < 0 || ya < 0) return null;
    if((xb-xa+1) < sw*0.2 || (yb-ya+1) < sh*0.2) return null;
    let X0 = xa*step, X1 = (xb+1)*step, Y0 = ya*step, Y1 = (yb+1)*step;
    // لو الورق مالي الصورة خلاص، مفيش داعي للقص
    if((X1-X0) > w*0.94 && (Y1-Y0) > h*0.94) return null;
    const mx = Math.round((X1-X0)*0.03), my = Math.round((Y1-Y0)*0.03);
    X0 = Math.max(0, X0-mx); Y0 = Math.max(0, Y0-my); X1 = Math.min(w, X1+mx); Y1 = Math.min(h, Y1+my);
    if((X1-X0) < w*0.15 || (Y1-Y0) < h*0.15) return null;
    return { x:X0, y:Y0, w:X1-X0, h:Y1-Y0 };
  }
  // تجهيز الصورة: قص الورق + تكبير + تدرج رمادي + تباين، عشان القراءة تبقى أدق على الموبايل
  async function ocrPrepareImage(file){
    let bmp = null;
    try{ bmp = await createImageBitmap(file, { imageOrientation:'from-image' }); }catch(e){}
    if(!bmp){
      bmp = await new Promise((res,rej)=>{ const img = new Image(); img.onload = ()=>res(img); img.onerror = rej; img.src = URL.createObjectURL(file); });
    }
    // صورة شغل مؤقتة مش أكبر من 2600 بكسل عشان القص يبقى دقيق
    const w0 = bmp.width, h0 = bmp.height;
    const pre = Math.min(1, 2600/Math.max(w0,h0));
    const rawCv = document.createElement('canvas'); rawCv.width = Math.round(w0*pre); rawCv.height = Math.round(h0*pre);
    const rctx = rawCv.getContext('2d'); rctx.drawImage(bmp, 0, 0, rawCv.width, rawCv.height);
    const rimg = rctx.getImageData(0,0,rawCv.width,rawCv.height); const rd = rimg.data;
    for(let i=0;i<rd.length;i+=4){ const g = (rd[i]*0.299 + rd[i+1]*0.587 + rd[i+2]*0.114)|0; rd[i]=rd[i+1]=rd[i+2]=g; }
    let box = null;
    try{ box = ocrPaperBox(rd, rawCv.width, rawCv.height); }catch(e){ box = null; }
    const cropped = !!box;
    if(!box) box = { x:0, y:0, w:rawCv.width, h:rawCv.height };
    // نكبّر لحد ما أطول ضلع يبقى حوالي 2000 بكسل (الخط الصغير بيبان أحسن بكتير للتيسيركت)
    const long0 = Math.max(box.w, box.h);
    const scale = cropped ? Math.min(2.6, Math.max(1, 2000/long0)) : Math.min(1.6, Math.max(1, 2000/long0));
    const cv = document.createElement('canvas');
    cv.width = Math.round(box.w*scale); cv.height = Math.round(box.h*scale);
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(rawCv, box.x, box.y, box.w, box.h, 0, 0, cv.width, cv.height);
    const img = ctx.getImageData(0,0,cv.width,cv.height); const d = img.data;
    const hist = new Uint32Array(256);
    for(let i=0;i<d.length;i+=4){ const g = (d[i]*0.299 + d[i+1]*0.587 + d[i+2]*0.114)|0; d[i]=d[i+1]=d[i+2]=g; hist[g]++; }
    const total = cv.width*cv.height; let acc=0, lo=0, hi=255;
    // قص ٠٫٥٪ من الطرفين (مع الرجوع للمدى الفعلي لو ضيق) — نفس منطق النسخة القديمة
    for(let v=0;v<256;v++){ acc+=hist[v]; if(acc>=total*0.005){ lo=v; break; } }
    acc=0; for(let v=255;v>=0;v--){ acc+=hist[v]; if(acc>=total*0.005){ hi=v; break; } }
    if(hi-lo < 24){ lo=0; for(let v=0;v<256;v++){ if(hist[v]){ lo=v; break; } } hi=255; for(let v=255;v>=0;v--){ if(hist[v]){ hi=v; break; } } }
    const span = Math.max(1, hi-lo);
    for(let i=0;i<d.length;i+=4){ const g = Math.max(0, Math.min(255, ((d[i]-lo)*255/span)|0)); d[i]=d[i+1]=d[i+2]=g; }
    ctx.putImageData(img,0,0);
    return cv;
  }
  function markOcr(el){
    if(!el) return;
    el.classList.add('ocr-flag');
    el.addEventListener('input', ()=>el.classList.remove('ocr-flag'), { once:true });
    el.addEventListener('change', ()=>el.classList.remove('ocr-flag'), { once:true });
  }
  function ocrFindContinuationGroup(p, name){
    if(!p) return null;
    const mine = entries.filter(e=>e.patientId===p.id);
    const groups = {};
    mine.forEach(e=>{ const k = groupKeyOf(e); (groups[k] = groups[k] || { key:k, members:[], root:null }).members.push(e); if(!e.groupId) groups[k].root = e; });
    let best = null, bs = 0;
    Object.values(groups).forEach(g=>{
      const remaining = g.members.reduce((s,e)=>s+(e.value-(e.discount||0)-e.paid),0);
      if(remaining <= 0.009) return;
      const root = g.root || g.members[0];
      const a = normName(root.proc), b = normName(name);
      const s = (a.includes(b) || b.includes(a)) ? 1 : nameSimilarity(root.proc, name);
      if(s>bs){ bs = s; best = g; }
    });
    return (best && bs>=0.6) ? best : null;
  }
  function applyOcrToForm(P, rawText){
    if(editingId){ toast('اقفل وضع التعديل الأول'); return; }
    ocrState.applying = true; resetForm(); ocrState.applying = false;
    const notes = [];
    const set = (id,val)=>{ const el = document.getElementById(id); el.value = val; markOcr(el); };
    if(P.medNum) set('fMedNum', P.medNum);
    const owner = P.medNum ? patientByMedNum(P.medNum) : null;
    if(owner){
      set('fPatient', owner.name);
      if(P.patientName && nameSimilarity(owner.name, P.patientName) < 0.6) notes.push(`الاسم المقروء "${P.patientName}" مختلف عن المسجّل بالرقم الطبي ده ("${owner.name}")`);
    } else if(P.patientName){ set('fPatient', P.patientName); }
    updatePatientStatus(); updateMedNumStatus(false);
    if(P.date) set('fDate', P.date);
    if(P.date){ const diff = (Date.now() - new Date(P.date).getTime())/86400000; if(diff > 45 || diff < -1) notes.push('تاريخ الإيصال مختلف عن النهارده — اتأكد منه'); }
    if(P.doctor) set('fDoctor', P.doctor); else if(P.doctorText) notes.push(`الطبيب المقروء "${P.doctorText}" مش مطابق لأي طبيب مسجّل — اختاره بإيدك`);
    if(P.type) set('fType', P.type);
    if(P.receipt) set('fReceipt', P.receipt);
    if(P.phone) set('fPhone', P.phone);
    const paid = (P.amount!==null && !isNaN(P.amount)) ? P.amount : null;
    const p = owner || patients.find(x=>normName(x.name)===normName(document.getElementById('fPatient').value));
    if(P.continuation && P.items.length){
      const it = P.items[0];
      const g = ocrFindContinuationGroup(p, it.name);
      if(g){
        startContinuePayment(g.key);
        if(paid!==null) set('fPaid', paid);
        if(P.receipt) set('fReceipt', P.receipt);
        if(P.date) set('fDate', P.date);
        notes.push('الإيصال استكمال — اتربط بالإجراء السابق: ' + (g.root||g.members[0]).proc);
      } else {
        set('fProc', 'دفعة إضافية — ' + it.name); fValue.value = 0; if(paid!==null) set('fPaid', paid);
        notes.push('الإيصال استكمال لإجراء سابق ("' + it.name + '") ومعرفتش أربطه تلقائيًا — لو عايز تربطه اختار الإجراء من قائمة المريض تحت الاسم');
      }
    } else if(P.items.length){
      cartItems = P.items.slice(0,-1).map(it=>({ name: it.name, value: it.total, qty: it.qty, unitPrice: it.qty ? it.total/it.qty : it.total }));
      renderCartList();
      const last = P.items[P.items.length-1];
      set('fProc', last.name); set('fQty', last.qty); set('fValue', last.qty ? (Math.round(last.total/last.qty*100)/100) : last.total);
      if(paid!==null) set('fPaid', paid);
    } else if(paid!==null){ set('fPaid', paid); }
    if(P.service && !P.items.length && !P.continuation) set('fProc', P.service);
    if(P.total!==null && !isNaN(P.total) && !P.items.length && !P.continuation){ const fv=document.getElementById('fValue'); if(fv && (fv.value==='' || fv.value==null)) set('fValue', P.total); }
    if(typeof checkReceiptDuplicate==='function') checkReceiptDuplicate();
    if(P.receipt && entries.some(e=>String(e.receipt)===String(P.receipt))) notes.push('رقم الإيصال ' + P.receipt + ' متسجّل قبل كده — راجع احتمال التكرار');
    ocrState.active = true; ocrState.phone = P.phone || '';
    const box = document.getElementById('ocrReview'); box.style.display = 'block';
    box.innerHTML = `
      <div style="font-weight:900;color:var(--gold);margin-bottom:6px;">${P.ai ? '📷 البيانات اتقرت بالذكاء الاصطناعي (Gemini) — راجعها وكمّل الباقي بإيدك' : '📷 البيانات اتقرت من الإيصال — راجعها قبل الحفظ'}</div>
      <div class="stat-sub">${P.aiNumbers ? 'القراءة الذكية تقرا: رقم الإيصال · الرقم الطبي · اسم المريض · هاتف المريض · الخدمة · التاريخ · المدفوع · الإجمالي. كمّل الطبيب والباقي بإيدك.' : 'الخانات الملوّنة بالأصفر اتملت من الصورة. عدّل أي خطأ، وبعدها أكّد المراجعة.'}</div>
      ${[...P.warnings, ...notes].map(w=>`<div class="stat-sub" style="color:var(--rose);margin-top:4px;">⚠️ ${escapeHtml(w)}</div>`).join('')}
      ${(P.items||[]).some(i=>i.suggested) ? '<div class="stat-sub" style="margin-top:4px;">💡 البنود اتقترحت من قائمة الأسعار بالمبلغ — اتأكد إنها الإجراءات الفعلية.</div>' : ''}
      ${P.phone ? `<div class="stat-sub" style="margin-top:4px;">رقم هاتف المريض المقروء: ${escapeHtml(P.phone)} (اتحط في خانة الهاتف — عدّله لو غلط)</div>` : ''}
      <label style="display:flex;gap:8px;align-items:center;margin:10px 0 4px;font-weight:700;"><input type="checkbox" id="ocrConfirm"> راجعت البيانات وهي مطابقة للإيصال</label>
      <details style="margin-top:6px;"><summary class="stat-sub" style="cursor:pointer;">النص الخام اللي اتقرا من الصورة</summary><pre style="white-space:pre-wrap;font-size:11px;direction:rtl;">${escapeHtml(rawText||'')}</pre></details>
      <button type="button" class="btn-mini" id="ocrDiscardBtn" style="margin-top:8px;">إلغاء القراءة ومسح النموذج</button>`;
    document.getElementById('ocrDiscardBtn').addEventListener('click', ()=>{ resetForm(); clearOcrState(); });
    box.scrollIntoView({ behavior:'smooth', block:'start' });
  }
  let ocrRunToken = 0;
  let ocrCurWorker = null;
  function ocrSetProgress(text){
    const prog = document.getElementById('ocrProgress');
    if(!prog) return;
    if(!text){ prog.style.display = 'none'; prog.innerHTML = ''; return; }
    prog.style.display = 'block';
    if(!prog.querySelector('#ocrProgText')){
      prog.innerHTML = '<div class="stat-sub" id="ocrProgText"></div><button type="button" class="btn-mini" id="ocrCancelBtn" style="margin-top:6px;">إيقاف القراءة</button>';
      const cb = document.getElementById('ocrCancelBtn');
      if(cb) cb.addEventListener('click', ocrCancelRead);
    }
    const t = document.getElementById('ocrProgText');
    if(t) t.textContent = text;
  }
  function ocrCancelRead(){
    ocrRunToken++;
    if(ocrCurWorker){ try{ ocrCurWorker.terminate(); }catch(e){} ocrCurWorker = null; }
    ocrSetProgress('');
    if(!ocrState.active) toast('تم إيقاف القراءة — كمّل البيانات بإيدك أو جرّب صورة تانية');
  }
  // ----- قراءة بالذكاء الاصطناعي (Gemini) عبر الـ Worker — بموافقة المستخدم بس -----
  function ocrAiConsentOn(){
    const cb = document.getElementById('ocrAiConsent');
    return !!(cb && cb.checked && dzPushWorkerBase());
  }
  function ocrAiToDataUrl(canvas){
    try{
      let cv = canvas;
      const long = Math.max(canvas.width, canvas.height);
      // ١٦٠٠ بكسل + جودة ٠٫٨٢ = صورة أخف (~٤٠٪ أصغر) → رد أسرع من Gemini
      if(long > 1600){
        const k = 1600/long;
        cv = document.createElement('canvas'); cv.width = Math.round(canvas.width*k); cv.height = Math.round(canvas.height*k);
        const c = cv.getContext('2d'); c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high';
        c.drawImage(canvas, 0, 0, cv.width, cv.height);
      }
      return cv.toDataURL('image/jpeg', 0.82);
    }catch(e){ return ''; }
  }
  // بيرجع fields أو null لو القراءة بالذكاء الاصطناعي مش متظبطة (503) — وبيرمي في حالة خطأ شبكة
  async function ocrAiRead(canvas){
    const image = ocrAiToDataUrl(canvas);
    if(!image) return null;
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = ctrl ? setTimeout(()=>{ try{ ctrl.abort(); }catch(e){} }, 180000) : null;
    try{
      const res = await fetch(dzPushWorkerBase() + '/ocr', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ image: image }), signal: ctrl ? ctrl.signal : undefined });
      if(res.status === 503) return null;
      if(!res.ok) throw new Error('ocr http ' + res.status);
      const data = await res.json();
      if(!data || data.error || !data.fields) throw new Error((data && data.error) || 'bad ocr response');
      return data.fields;
    } finally { if(timer) clearTimeout(timer); }
  }
  // تحويل حقول الـ AI (أرقام فقط: رقم الإيصال، الرقم الطبي، هاتف المريض) لنفس شكل نتيجة parseReceiptText
  function aiFieldsToParsed(F, ctx){
    F = (F && typeof F === 'object') ? F : {};
    const out = { receipt:'', date:'', medNum:'', patientName:'', phone:'', service:'', amount:null, total:null, type:'', doctorText:'', doctor:'', items:[], continuation:false, previousPaid:null, totalPaid:null, remaining:null, warnings:[], guessed:[], ai:true, aiNumbers:true };
    const str = v => (v===null || v===undefined) ? '' : String(v).trim();
    out.receipt = str(F.receipt).replace(/[^\d]/g,'').slice(0,8);
    out.medNum = str(F.medNum).replace(/[^\d]/g,'').slice(0,7);
    const ph = str(F.phone).replace(/[^\d]/g,'');
    if(/^01[0125]\d{8}$/.test(ph)) out.phone = ph;
    out.patientName = str(F.name).replace(/[\d]/g,'').replace(/[-–—ـ_.]/g,' ').replace(/[^\u0600-\u06FF\s]/g,'').replace(/\s+/g,' ').trim().slice(0,80);
    out.service = str(F.service).replace(/[\d]/g,'').replace(/[-–—ـ_.،,]/g,' ').replace(/[^\u0600-\u06FF\s]/g,'').replace(/\s+/g,' ').trim().slice(0,80);
    const dt = str(F.date).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if(dt && +dt[1] >= 2000 && +dt[1] <= 2100 && +dt[2] >= 1 && +dt[2] <= 12 && +dt[3] >= 1 && +dt[3] <= 31){
      out.date = dt[1] + '-' + ('0' + dt[2]).slice(-2) + '-' + ('0' + dt[3]).slice(-2);
    }
    const money = v => { const t = str(v).replace(/[^\d.]/g,''); if(!t) return null; const n = Number(t); return (isFinite(n) && n >= 0 && n <= 10000000) ? Math.round(n*100)/100 : null; };
    out.amount = money(F.paid);
    out.total = money(F.total);
    return ocrAddWarnings(out);
  }
  async function runReceiptOcr(file){
    const tok = ++ocrRunToken;
    clearOcrState();
    try{
      ocrSetProgress('جاري تجهيز الصورة…');
      const canvas = await ocrPrepareImage(file);
      if(tok !== ocrRunToken) return;
      // القراءة بالذكاء الاصطناعي الأول (لو المستخدم موافق) — ولو فشلت نرجع للقراءة المحلية
      if(ocrAiConsentOn()){
        try{
          ocrSetProgress('جاري قراءة أرقام الإيصال بالذكاء الاصطناعي (Gemini)… ممكن تاخد لحد دقيقة');
          const F = await ocrAiRead(canvas);
          if(tok !== ocrRunToken) return;
          if(F){
            ocrSetProgress('');
            const P = aiFieldsToParsed(F, {});
            const rawShow = [typeof F.name === 'string' && F.name.trim() ? ('اسم المريض: ' + F.name.trim()) : '', typeof F.service === 'string' && F.service.trim() ? ('الخدمة: ' + F.service.trim()) : '', typeof F.date === 'string' && F.date.trim() ? ('التاريخ: ' + F.date.trim()) : '', typeof F.paid === 'string' && F.paid.trim() ? ('المدفوع: ' + F.paid.trim()) : '', typeof F.total === 'string' && F.total.trim() ? ('الإجمالي: ' + F.total.trim()) : '', typeof F.text === 'string' ? F.text : ''].filter(Boolean).join('\n');
            applyOcrToForm(P, rawShow);
            if(photoState.dataUrl) showPhotoPreview(photoState.dataUrl, 'الصورة هتتحفظ مع العملية');
            return;
          }
        }catch(e){ ocrCurWorker = null; if(tok !== ocrRunToken) return; console.warn('AI OCR failed', e); }
        if(tok !== ocrRunToken) return;
        // القراءة الذكية أرقام فقط — لو مش متاحة منرجعش لقراءة العربي المحلية (بتطلع غلط)، نطلب الإدخال اليدوي
        ocrSetProgress('');
        toast('قراءة الأرقام بالذكاء الاصطناعي مش متاحة دلوقتي — اكتب البيانات بإيدك');
        if(photoState.dataUrl) showPhotoPreview(photoState.dataUrl, 'الصورة هتتحفظ مع العملية');
        return;
      }
      ocrSetProgress('جاري تحميل أداة القراءة (أول مرة بس، محتاجة إنترنت)…');
      const T = await loadTesseractLib();
      if(tok !== ocrRunToken) return;
      const logger = label => m=>{ if(tok !== ocrRunToken) return; if(m && m.status){ const pct = (typeof m.progress==='number') ? (' ' + Math.round(m.progress*100) + '٪') : ''; ocrSetProgress(label + ': ' + m.status + pct); } };
      // المرحلة ١: الأرقام (رقم الإيصال، الرقم الطبي، الهاتف) — دقيقة جدًا وسريعة
      let digitsText = '';
      try{
        if(T.createWorker){
          const w1 = await T.createWorker('eng', 1, { logger: logger('قراءة الأرقام') });
          if(tok !== ocrRunToken){ try{ await w1.terminate(); }catch(e){} return; }
          ocrCurWorker = w1;
          try{ await w1.setParameters({ tessedit_char_whitelist:'0123456789-/:.,', tessedit_pageseg_mode: String((T.PSM && T.PSM.SINGLE_BLOCK) || 6) }); }catch(e){}
          const r1 = await w1.recognize(canvas); digitsText = (r1 && r1.data && r1.data.text) || '';
          try{ await w1.terminate(); }catch(e){}
          ocrCurWorker = null;
        }
      }catch(e){ ocrCurWorker = null; console.warn('digits pass failed', e); }
      if(tok !== ocrRunToken) return;
      // المرحلة ٢: النص العربي (الاسم، الخدمات، المبالغ)
      // PSM 4 (عمود نص متغيّر الأحجام) بدل الوضع التلقائي: التلقائي كان بيرمي بلوك الجدول
      // (الخدمة/العدد/الاجمالي) فبنود الإيصال ما كانتش بتتقرا خالص.
      const w2 = await T.createWorker('ara+eng', 1, { logger: logger('قراءة النص العربي') });
      if(tok !== ocrRunToken){ try{ await w2.terminate(); }catch(e){} return; }
      ocrCurWorker = w2;
      let raw = '';
      try{
        try{ await w2.setParameters({ tessedit_pageseg_mode: String((T.PSM && T.PSM.SINGLE_COLUMN) || 4) }); }catch(e){}
        const res = await w2.recognize(canvas);
        raw = (res && res.data && res.data.text) || '';
        // لو المخرَج قليل جدًا جرّب وضع «بلوك واحد» (أحيانًا بيقرا الإيصال الطويل أحسن)
        if(raw.replace(/\s/g,'').length < 30){
          try{ await w2.setParameters({ tessedit_pageseg_mode: String((T.PSM && T.PSM.SINGLE_BLOCK) || 6) }); }catch(e){}
          const res2 = await w2.recognize(canvas);
          const raw2 = (res2 && res2.data && res2.data.text) || '';
          if(raw2.replace(/\s/g,'').length > raw.replace(/\s/g,'').length) raw = raw2;
        }
      } finally { try{ await w2.terminate(); }catch(e){} ocrCurWorker = null; }
      ocrSetProgress('');
      if(tok !== ocrRunToken) return;
      if(!raw.trim() && !digitsText.trim()){ toast('الصورة مش واضحة — جرّب صورة أقرب ومن غير لمعة، أو اكتب البيانات بإيدك'); return; }
      const P = parseReceiptText(raw, { doctorNames: doctors.map(d=>d.name), normName, nameSimilarity, digitsText, services });
      applyOcrToForm(P, raw + (digitsText ? ('\n\n----- مرحلة الأرقام -----\n' + digitsText) : ''));
      if(photoState.dataUrl) showPhotoPreview(photoState.dataUrl, 'الصورة هتتحفظ مع العملية');
    }catch(e){
      ocrCurWorker = null;
      ocrSetProgress('');
      if(tok !== ocrRunToken) return;
      console.error('ocr failed', e);
      toast(e && e.message==='load-failed' ? 'تعذر تحميل أداة القراءة — اتأكد من الإنترنت أو سجّل الإيصال يدويًا' : 'تعذرت قراءة الصورة — جرّب صورة أوضح أو سجّل الإيصال يدويًا');
    }
  }
  // ---------- /Receipt OCR ----------


  // ---------- صورة الإيصال (كاميرا / اختيار صورة) ----------
  // الصورة بتتحفظ مع الإيصال في مستند منفصل (kv) عشان مستند الإيصال يفضل صغير، والبيانات بتتقرا منها
  // (OCR) وبتتملا في النموذج لمراجعة المستخدم قبل الحفظ.
  function photoKey(id){ return 'dz-' + clinicCode + '-rphoto-' + id; }
  function clearPhotoState(){
    photoLoadToken++;
    photoState.dataUrl = ''; photoState.removed = false;
    const box = document.getElementById('photoPreview');
    if(box){ box.style.display = 'none'; box.innerHTML = ''; }
  }
  function showPhotoPreview(dataUrl, note){
    const box = document.getElementById('photoPreview');
    if(!box) return;
    if(!dataUrl){ box.style.display = 'none'; box.innerHTML = ''; return; }
    box.style.display = 'block';
    box.innerHTML = `
      <img src="${dataUrl}" alt="صورة الإيصال" style="width:100%;max-height:220px;object-fit:contain;border-radius:8px;border:1px solid var(--line);background:#000;">
      <div style="display:flex;gap:10px;align-items:center;justify-content:space-between;margin-top:8px;">
        <span class="stat-sub">${escapeHtml(note||'الصورة هتتحفظ مع العملية')}</span>
        <button type="button" class="btn-mini" id="photoRemoveBtn">مسح الصورة</button>
      </div>`;
    const rb = document.getElementById('photoRemoveBtn');
    if(rb) rb.addEventListener('click', ()=>{
      photoState.dataUrl = ''; photoState.removed = true;
      showPhotoPreview('', '');
    });
  }
  // تصغير + ضغط الصورة قبل الحفظ (الصور من الموبايل بتبقى ميجابايتات)
  function compressPhoto(file, maxSide, quality){
    return new Promise(resolve=>{
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = ()=>{
        try{
          const w0 = img.naturalWidth || 1, h0 = img.naturalHeight || 1;
          const scale = Math.min(1, (maxSide||1600)/Math.max(w0,h0));
          const cv = document.createElement('canvas');
          cv.width = Math.max(1, Math.round(w0*scale)); cv.height = Math.max(1, Math.round(h0*scale));
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          URL.revokeObjectURL(url);
          resolve(cv.toDataURL('image/jpeg', quality||0.75));
        }catch(e){ URL.revokeObjectURL(url); resolve(''); }
      };
      img.onerror = ()=>{ URL.revokeObjectURL(url); resolve(''); };
      img.src = url;
    });
  }
  async function setReceiptPhoto(file){
    if(!file) return;
    if(file.type && !/^image\//.test(file.type)){ toast('اختار صورة (JPG أو PNG)'); return; }
    let d = '';
    for(const q of [0.78, 0.6, 0.45]){
      d = await compressPhoto(file, 1600, q);
      if(!d || d.length <= 420000) break;
    }
    if(!d){ toast('تعذر تجهيز الصورة — جرّب صورة تانية، أو سجّل العملية من غير صورة'); return; }
    photoState.dataUrl = d; photoState.removed = false;
    const wasEditing = !!editingId;
    showPhotoPreview(d, wasEditing ? 'الصورة هتتحفظ مع العملية' : 'جاري قراءة الإيصال…');
    if(!wasEditing) runReceiptOcr(file);
  }
  async function uploadReceiptPhoto(){
    if(!photoState.dataUrl) return null;
    const id = 'p' + genId();
    try{
      await window.storage.set(photoKey(id), photoState.dataUrl, SHARED);
      return { id, at: new Date().toISOString(), size: photoState.dataUrl.length };
    }catch(e){ console.error('photo save failed', e); return null; }
  }
  async function loadReceiptPhoto(id){
    try{ const r = await window.storage.get(photoKey(id), SHARED); return r ? r.value : ''; }catch(e){ console.error('photo load failed', e); return ''; }
  }
  async function openEntryPhoto(entryId){
    const e = entries.find(x=>x.id===entryId);
    if(!e || !e.photo || !e.photo.id){ toast('مفيش صورة محفوظة للإيصال ده'); return; }
    const modal = document.getElementById('photoModal');
    const img = document.getElementById('photoModalImg');
    const note = document.getElementById('photoModalNote');
    if(!modal || !img || !note) return;
    img.removeAttribute('src'); img.style.display = 'none';
    note.textContent = 'جاري تحميل الصورة…';
    modal.style.display = 'flex';
    const d = await loadReceiptPhoto(e.photo.id);
    if(!d){ note.textContent = 'الصورة مش موجودة أو تعذر تحميلها — اتأكد من النت وجرّب تاني'; return; }
    img.src = d; img.style.display = 'block';
    note.textContent = `${e.patient||''} · ${e.date||''}${e.receipt?(' · إيصال '+e.receipt):''}`;
  }
  function bindPhotoModal(){
    const modal = document.getElementById('photoModal');
    if(!modal) return;
    const close = ()=>{ modal.style.display = 'none'; const img = document.getElementById('photoModalImg'); if(img){ img.removeAttribute('src'); img.style.display='none'; } };
    const btn = document.getElementById('photoModalClose'); if(btn) btn.addEventListener('click', close);
    modal.addEventListener('click', ev=>{ if(ev.target === modal) close(); });
  }
  // ---------- عارض صور بزووم (فواتير المعمل) ----------
  const dzImgView = { bound:false, scale:1, tx:0, ty:0, pinch:null, drag:null, moved:false, lastTap:0 };
  function dzImgApply(){
    const img = document.getElementById('dzImgViewerImg');
    const pct = document.getElementById('dzZoomPct');
    if(!img) return;
    if(dzImgView.scale <= 1.001){ dzImgView.scale = 1; dzImgView.tx = 0; dzImgView.ty = 0; }
    img.style.transform = 'translate(' + dzImgView.tx + 'px,' + dzImgView.ty + 'px) scale(' + dzImgView.scale + ')';
    if(pct) pct.textContent = Math.round(dzImgView.scale * 100) + '%';
  }
  function dzImgSetScale(s){
    dzImgView.scale = Math.max(1, Math.min(5, s));
    if(dzImgView.scale <= 1.001){ dzImgView.scale = 1; dzImgView.tx = 0; dzImgView.ty = 0; }
    dzImgApply();
  }
  function openDzImageViewer(src, name){
    const modal = document.getElementById('dzImgViewer');
    const img = document.getElementById('dzImgViewerImg');
    if(!modal || !img || !src) return;
    const nm = document.getElementById('dzImgViewerName');
    if(nm) nm.textContent = name || '';
    dzImgView.scale = 1; dzImgView.tx = 0; dzImgView.ty = 0;
    img.removeAttribute('src');
    img.src = src;
    modal.classList.add('show');
    dzImgApply();
  }
  function closeDzImageViewer(){
    const modal = document.getElementById('dzImgViewer');
    const img = document.getElementById('dzImgViewerImg');
    if(modal) modal.classList.remove('show');
    if(img) img.removeAttribute('src');
  }
  function bindDzImgViewer(){
    const modal = document.getElementById('dzImgViewer');
    if(!modal || dzImgView.bound) return;
    dzImgView.bound = true;
    const stage = document.getElementById('dzImgStage');
    document.getElementById('dzImgViewerClose').addEventListener('click', closeDzImageViewer);
    document.getElementById('dzZoomIn').addEventListener('click', ()=> dzImgSetScale(dzImgView.scale * 1.25));
    document.getElementById('dzZoomOut').addEventListener('click', ()=> dzImgSetScale(dzImgView.scale / 1.25));
    document.getElementById('dzZoomReset').addEventListener('click', ()=> dzImgSetScale(1));
    const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    stage.addEventListener('touchstart', ev=>{
      if(ev.touches.length === 2){
        dzImgView.pinch = { d: dist(ev.touches) || 1, s: dzImgView.scale };
        dzImgView.drag = null; dzImgView.moved = true;
        ev.preventDefault(); return;
      }
      if(ev.touches.length === 1){
        const t = ev.touches[0];
        dzImgView.drag = { x: t.clientX, y: t.clientY, tx: dzImgView.tx, ty: dzImgView.ty };
        dzImgView.moved = false;
        ev.preventDefault();
      }
    }, { passive:false });
    stage.addEventListener('touchmove', ev=>{
      if(dzImgView.pinch && ev.touches.length === 2){
        ev.preventDefault();
        dzImgView.scale = Math.max(1, Math.min(5, dzImgView.pinch.s * (dist(ev.touches) / dzImgView.pinch.d)));
        if(dzImgView.scale <= 1.001){ dzImgView.scale = 1; dzImgView.tx = 0; dzImgView.ty = 0; }
        dzImgApply(); return;
      }
      if(dzImgView.drag && ev.touches.length === 1 && dzImgView.scale > 1.001){
        ev.preventDefault();
        const t = ev.touches[0];
        const dx = t.clientX - dzImgView.drag.x, dy = t.clientY - dzImgView.drag.y;
        if(Math.abs(dx) + Math.abs(dy) > 6) dzImgView.moved = true;
        dzImgView.tx = dzImgView.drag.tx + dx; dzImgView.ty = dzImgView.drag.ty + dy;
        stage.classList.add('dz-dragging');
        dzImgApply();
      }
    }, { passive:false });
    const tEnd = ev=>{
      if(ev.touches.length < 2) dzImgView.pinch = null;
      if(ev.touches.length === 1 && dzImgView.drag){
        const t = ev.touches[0];
        dzImgView.drag = { x: t.clientX, y: t.clientY, tx: dzImgView.tx, ty: dzImgView.ty };
        return;
      }
      if(ev.touches.length === 0){
        const wasDrag = !!dzImgView.drag;
        dzImgView.drag = null;
        stage.classList.remove('dz-dragging');
        if(!dzImgView.moved && wasDrag){
          const now = Date.now();
          if(now - dzImgView.lastTap < 320){ dzImgSetScale(dzImgView.scale > 1.001 ? 1 : 2); dzImgView.lastTap = 0; }
          else dzImgView.lastTap = now;
        }
      }
    };
    stage.addEventListener('touchend', tEnd);
    stage.addEventListener('touchcancel', tEnd);
    stage.addEventListener('mousedown', ev=>{
      if(dzImgView.scale <= 1.001) return;
      ev.preventDefault();
      const start = { x: ev.clientX, y: ev.clientY, tx: dzImgView.tx, ty: dzImgView.ty };
      stage.classList.add('dz-dragging');
      const mm = e2=>{ dzImgView.tx = start.tx + (e2.clientX - start.x); dzImgView.ty = start.ty + (e2.clientY - start.y); dzImgApply(); };
      const mu = ()=>{ stage.classList.remove('dz-dragging'); window.removeEventListener('mousemove', mm); window.removeEventListener('mouseup', mu); };
      window.addEventListener('mousemove', mm); window.addEventListener('mouseup', mu);
    });
    stage.addEventListener('wheel', ev=>{
      ev.preventDefault();
      dzImgSetScale(dzImgView.scale * (ev.deltaY < 0 ? 1.15 : 1 / 1.15));
    }, { passive:false });
    modal.addEventListener('click', ev=>{ if(ev.target === modal || ev.target === stage) closeDzImageViewer(); });
    const img = document.getElementById('dzImgViewerImg');
    if(img) img.addEventListener('error', ()=>{ const nm = document.getElementById('dzImgViewerName'); if(nm) nm.textContent = 'تعذر عرض الصورة'; });
  }
  // ---------- /صورة الإيصال ----------

  document.getElementById('ocrPickBtn').addEventListener('click', ()=> document.getElementById('ocrFile').click());
  document.getElementById('ocrFile').addEventListener('change', e=>{ const f = e.target.files[0]; e.target.value = ''; if(f) ocrEditOpen(f); });
  // موافقة قراءة الإيصال بالذكاء الاصطناعي — بتفضل محفوظة على الجهاز
  const ocrAiConsentEl = document.getElementById('ocrAiConsent');
  if(ocrAiConsentEl){
    try{ if(localStorage.getItem('dzOcrAiConsent') === '1') ocrAiConsentEl.checked = true; }catch(e){}
    ocrAiConsentEl.addEventListener('change', ()=>{ try{ localStorage.setItem('dzOcrAiConsent', ocrAiConsentEl.checked ? '1' : '0'); }catch(e){} });
  }
  // ---------- محرر صورة الإيصال (كاميرا / معرض): قص + تدوير + قلب ----------
  const ocrCamState = { stream:null, raf:0, box:null };
  const ocrEdit = { work:null };
  function camShow(id, on){ const el = document.getElementById(id); if(el) el.style.display = on ? 'block' : 'none'; }
  // الكاميرا الخلفية الأول (exact) عشان ما يفتحش الكاميرا الأمامية (السيلفي)
  async function ocrCamGetStream(){
    const md = navigator.mediaDevices;
    const size = { width:{ ideal:1920 }, height:{ ideal:1080 } };
    const tries = [
      { facingMode:{ exact:'environment' }, width:size.width, height:size.height },
      { facingMode:'environment', width:size.width, height:size.height },
      { facingMode:{ ideal:'environment' }, width:size.width, height:size.height },
      { width:size.width, height:size.height }
    ];
    let lastErr = null;
    for(const video of tries){
      try{ return await md.getUserMedia({ video, audio:false }); }
      catch(e){
        lastErr = e;
        if(e && (e.name==='NotAllowedError' || e.name==='SecurityError' || e.name==='NotFoundError')) break;
      }
    }
    throw lastErr || new Error('camera');
  }
  async function ocrCamOpen(){
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){ toast('المتصفح ده مش بيدعم الكاميرا — استخدم رفع صورة'); return; }
    try{
      ocrCamState.stream = await ocrCamGetStream();
      const v = document.getElementById('ocrCamVideo');
      if(v){ v.srcObject = ocrCamState.stream; try{ await v.play(); }catch(e){} }
      camShow('ocrCamModal', true);
      // المعاينة بترسم الصورة الخام زي ما هي (من غير أي قلب مرايا)
      cancelAnimationFrame(ocrCamState.raf);
      const loop = ()=>{
        const vid = document.getElementById('ocrCamVideo'), cv = document.getElementById('ocrCamPreview');
        if(!ocrCamState.stream || !vid || !cv) return;
        const w = window.innerWidth, h = window.innerHeight;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const tw = Math.round(w*dpr), th = Math.round(h*dpr);
        if(cv.width !== tw || cv.height !== th){ cv.width = tw; cv.height = th; }
        const ctx = cv.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
        if(vid.videoWidth && vid.videoHeight){
          const s = Math.min(w/vid.videoWidth, h/vid.videoHeight);
          const dw = vid.videoWidth*s, dh = vid.videoHeight*s;
          ctx.drawImage(vid, (w-dw)/2, (h-dh)/2, dw, dh);
        }
        ocrCamState.raf = requestAnimationFrame(loop);
      };
      loop();
    }catch(e){
      ocrCamState.stream = null;
      const m = (e && (e.name==='NotAllowedError')) ? 'المتصفح مش سامح بالكاميرا — اسمح بالوصول من إعدادات الموقع' : 'مش قادر أفتح الكاميرا — استخدم رفع صورة';
      toast(m);
    }
  }
  function ocrCamClose(){
    cancelAnimationFrame(ocrCamState.raf); ocrCamState.raf = 0;
    if(ocrCamState.stream){ try{ ocrCamState.stream.getTracks().forEach(t=>t.stop()); }catch(e){} ocrCamState.stream = null; }
    const v = document.getElementById('ocrCamVideo'); if(v) v.srcObject = null;
    camShow('ocrCamModal', false);
  }
  function ocrCamShot(){
    const v = document.getElementById('ocrCamVideo');
    if(!v || !v.videoWidth){ toast('الكاميرا لسه بتفتح — جرّب تاني'); return; }
    const cv = document.createElement('canvas'); cv.width = v.videoWidth; cv.height = v.videoHeight;
    cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
    cv.toBlob(b=>{
      if(!b){ toast('تعذر التصوير — جرّب تاني'); return; }
      ocrCamClose();
      ocrEditOpen(b);
    }, 'image/jpeg', 0.92);
  }
  // فتح محرر الصورة (من الكاميرا أو من المعرض)
  async function ocrEditOpen(blob){
    if(!blob) return;
    if(blob.type && !/^image\//.test(blob.type)){ toast('اختار صورة (JPG أو PNG)'); return; }
    let bmp = null;
    try{ bmp = await createImageBitmap(blob, { imageOrientation:'from-image' }); }catch(e){}
    if(!bmp){
      try{
        bmp = await new Promise((res, rej)=>{
          const im = new Image(); const u = URL.createObjectURL(blob);
          im.onload = ()=>{ try{ URL.revokeObjectURL(u); }catch(e){} res(im); };
          im.onerror = ()=>{ try{ URL.revokeObjectURL(u); }catch(e){} rej(new Error('decode')); };
          im.src = u;
        });
      }catch(e){ toast('تعذر فتح الصورة — جرّب صورة تانية'); return; }
    }
    const w0 = bmp.width || bmp.naturalWidth || 0, h0 = bmp.height || bmp.naturalHeight || 0;
    if(!w0 || !h0){ toast('تعذر فتح الصورة — جرّب صورة تانية'); return; }
    // نسخة شغل بحد أقصى ٢٤٠٠ بكسل عشان التعديل يبقى سريع وخفيف على الموبايل
    const k = Math.min(1, 2400/Math.max(w0, h0));
    const work = document.createElement('canvas');
    work.width = Math.max(1, Math.round(w0*k)); work.height = Math.max(1, Math.round(h0*k));
    work.getContext('2d').drawImage(bmp, 0, 0, work.width, work.height);
    try{ if(bmp.close) bmp.close(); }catch(e){}
    ocrEdit.work = work;
    ocrCamState.box = null;
    camShow('ocrCropModal', true);
    ocrEditShow();
  }
  function ocrEditShow(){
    const pv = document.getElementById('ocrCropImg');
    const work = ocrEdit.work;
    if(!pv || !work) return;
    pv.width = work.width; pv.height = work.height;
    pv.getContext('2d').drawImage(work, 0, 0);
    requestAnimationFrame(()=>{ const m = document.getElementById('ocrCropModal'); if(m && m.style.display==='block') ocrEditResetBox(); });
  }
  function ocrEditResetBox(){
    const pv = document.getElementById('ocrCropImg');
    const r = pv ? pv.getBoundingClientRect() : null;
    if(!r || !r.width || !r.height) return;
    // البداية: الصورة كلها — المستخدم يقص بنفسه لو حابب
    ocrCamState.box = { x:0, y:0, w:r.width, h:r.height };
    ocrCropRender();
  }
  function ocrEditTransform(kind){
    const src = ocrEdit.work; if(!src) return;
    const w = src.width, h = src.height;
    const turn = (kind === 'rotL' || kind === 'rotR');
    const cv = document.createElement('canvas');
    cv.width = turn ? h : w; cv.height = turn ? w : h;
    const ctx = cv.getContext('2d');
    if(kind === 'rotR'){ ctx.translate(cv.width, 0); ctx.rotate(Math.PI/2); }
    else if(kind === 'rotL'){ ctx.translate(0, cv.height); ctx.rotate(-Math.PI/2); }
    else if(kind === 'flipH'){ ctx.translate(cv.width, 0); ctx.scale(-1, 1); }
    else if(kind === 'flipV'){ ctx.translate(0, cv.height); ctx.scale(1, -1); }
    ctx.drawImage(src, 0, 0);
    ocrEdit.work = cv;
    ocrEditShow();
  }
  function ocrCropRender(){
    const img = document.getElementById('ocrCropImg');
    const box = document.getElementById('ocrCropBox');
    if(!img || !box || !ocrCamState.box) return;
    const r = img.getBoundingClientRect();
    const b = ocrCamState.box;
    box.style.left = (r.left + b.x) + 'px';
    box.style.top = (r.top + b.y) + 'px';
    box.style.width = b.w + 'px';
    box.style.height = b.h + 'px';
  }
  function ocrCropCancel(){
    camShow('ocrCropModal', false);
    ocrEdit.work = null;
    ocrCamState.box = null;
  }
  function ocrCropUse(){
    const pv = document.getElementById('ocrCropImg');
    const b = ocrCamState.box;
    const work = ocrEdit.work;
    if(!pv || !b || !work) return;
    const r = pv.getBoundingClientRect();
    if(!r.width || !r.height) return;
    const sx = work.width / r.width, sy = work.height / r.height;
    const x = Math.max(0, Math.round(b.x*sx)), y = Math.max(0, Math.round(b.y*sy));
    const w = Math.min(work.width - x, Math.max(1, Math.round(b.w*sx)));
    const h = Math.min(work.height - y, Math.max(1, Math.round(b.h*sy)));
    if(!w || !h){ toast('حدد جزء من الصورة الأول'); return; }
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(work, x, y, w, h, 0, 0, w, h);
    cv.toBlob(bl=>{
      if(!bl){ toast('تعذر قص الصورة — جرّب تاني'); return; }
      camShow('ocrCropModal', false);
      ocrEdit.work = null; ocrCamState.box = null;
      setReceiptPhoto(new File([bl], 'receipt.jpg', { type:'image/jpeg' }));
    }, 'image/jpeg', 0.92);
  }
  function bindOcrCam(){
    const camBtn = document.getElementById('ocrCamBtn'); if(camBtn) camBtn.addEventListener('click', ocrCamOpen);
    const shot = document.getElementById('ocrCamShot'); if(shot) shot.addEventListener('click', ocrCamShot);
    const close = document.getElementById('ocrCamClose'); if(close) close.addEventListener('click', ocrCamClose);
    const cu = document.getElementById('ocrCropUse'); if(cu) cu.addEventListener('click', ocrCropUse);
    const cc = document.getElementById('ocrCropCancel'); if(cc) cc.addEventListener('click', ocrCropCancel);
    [['ocrEditRotL','rotL'], ['ocrEditRotR','rotR'], ['ocrEditFlipH','flipH'], ['ocrEditFlipV','flipV']].forEach(p=>{
      const el = document.getElementById(p[0]);
      if(el) el.addEventListener('click', ()=> ocrEditTransform(p[1]));
    });
    const box = document.getElementById('ocrCropBox');
    if(box){
      let drag = null;
      const start = (corner, ev)=>{ ev.preventDefault(); drag = { corner, x:ev.clientX, y:ev.clientY, b:Object.assign({}, ocrCamState.box) }; };
      box.querySelectorAll('[data-corner]').forEach(h=>{
        h.addEventListener('pointerdown', ev=>start(h.dataset.corner, ev));
      });
      box.addEventListener('pointerdown', ev=>{ if(ev.target===box) start('move', ev); });
      window.addEventListener('pointermove', ev=>{
        if(!drag || !ocrCamState.box) return;
        const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
        const r = document.getElementById('ocrCropImg').getBoundingClientRect();
        const min = 60; let b = { x:drag.b.x, y:drag.b.y, w:drag.b.w, h:drag.b.h };
        if(drag.corner==='move'){ b.x = Math.max(0, Math.min(r.width-b.w, drag.b.x+dx)); b.y = Math.max(0, Math.min(r.height-b.h, drag.b.y+dy)); }
        if(drag.corner==='nw'){ b.x = Math.max(0, Math.min(drag.b.x+drag.b.w-min, drag.b.x+dx)); b.y = Math.max(0, Math.min(drag.b.y+drag.b.h-min, drag.b.y+dy)); b.w = drag.b.w - (b.x-drag.b.x); b.h = drag.b.h - (b.y-drag.b.y); }
        if(drag.corner==='ne'){ const w = Math.max(min, Math.min(r.width-drag.b.x, drag.b.w+dx)); b.w = w; b.y = Math.max(0, Math.min(drag.b.y+drag.b.h-min, drag.b.y+dy)); b.h = drag.b.h - (b.y-drag.b.y); }
        if(drag.corner==='sw'){ b.x = Math.max(0, Math.min(drag.b.x+drag.b.w-min, drag.b.x+dx)); b.w = drag.b.w - (b.x-drag.b.x); b.h = Math.max(min, Math.min(r.height-drag.b.y, drag.b.h+dy)); }
        if(drag.corner==='se'){ b.w = Math.max(min, Math.min(r.width-drag.b.x, drag.b.w+dx)); b.h = Math.max(min, Math.min(r.height-drag.b.y, drag.b.h+dy)); }
        ocrCamState.box = b; ocrCropRender();
      });
      window.addEventListener('pointerup', ()=>{ drag = null; });
    }
    window.addEventListener('resize', ()=>{ if(document.getElementById('ocrCropModal').style.display==='block') ocrCropRender(); });
  }
  // الأزرار دي في آخر الصفحة (بعد السكريبت)، فبنربطها بعد ما الصفحة تخلص تحميل
  if(document.readyState==='loading'){ document.addEventListener('DOMContentLoaded', bindOcrCam); } else { bindOcrCam(); }
  if(document.readyState==='loading'){ document.addEventListener('DOMContentLoaded', bindPhotoModal); } else { bindPhotoModal(); }
  if(document.readyState==='loading'){ document.addEventListener('DOMContentLoaded', bindDzImgViewer); } else { bindDzImgViewer(); }
  // ---------- /كاميرا الإيصال ----------
  // ---- التصدير للنواة ----
  window.clearOcrState = clearOcrState;
  window.clearPhotoState = clearPhotoState;
  window.showPhotoPreview = showPhotoPreview;
  window.uploadReceiptPhoto = uploadReceiptPhoto;
  window.loadReceiptPhoto = loadReceiptPhoto;
  window.openEntryPhoto = openEntryPhoto;
  window.openDzImageViewer = openDzImageViewer;
  window.__dzOcrLoaded = true;
})();
