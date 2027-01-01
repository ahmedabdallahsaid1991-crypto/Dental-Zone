/* Dental Zone — محرك التقارير المالية (منطق خالص بدون DOM)
   بيستخدمه التطبيق (window.DzFinance) واختبارات tools/test.mjs.
   المصدر الوحيد للأرقام: الإيصالات (المدفوع بتاريخ الإيصال) + شغل المعمل المعتمد + التسويات + المصروفات. */
(function () {
  'use strict';
  const CONT_PREFIX = 'دفعة إضافية — ';

  /* إيصال استكمال: له groupId وvalue = 0 (دفعة إضافية على إيصال أصلي) */
  function isContinuationEntry(e) { return !!e.groupId && Number(e.value) === 0; }

  /* بنود الإيصال (للتوزيع والعدّ). إيصال الاستكمال بيتوزّع على بنود الإيصال الأصلي ومش بيتعدّ كتنفيذ جديد. */
  function reportLinesFor(entries, e) {
    const cont = isContinuationEntry(e);
    const root = cont ? (entries || []).find(x => x.id === e.groupId) : null;
    const base = root || e;
    if (base.items && base.items.length) {
      const tot = base.items.reduce((s, i) => s + (Number(i.value) || 0), 0);
      return base.items.map(i => ({
        name: i.name,
        qty: Number(i.qty) || 1,
        w: tot > 0 ? (Number(i.value) || 0) / tot : 1 / base.items.length,
        category: i.category || ''
      }));
    }
    const nm = (cont && !root) ? String(e.proc || '').replace(CONT_PREFIX, '') : (base.proc || '—');
    return [{ name: nm, qty: 1, w: 1, category: '' }];
  }

  /* data = { entries, labWork, adjustments, expenses, labPays, doctorNames, services, getSplits, isCountedWork, normName } */
  function computeFinancialReport(data, f) {
    data = data || {};
    f = f || {};
    const entries = data.entries || [];
    const allWork = data.labWork || [];
    const adjustments = data.adjustments || [];
    const expenses = data.expenses || [];
    const labPaysAll = data.labPays || [];
    const names = data.doctorNames || [];
    const services = data.services || [];
    const getSplits = data.getSplits || (() => ({ checkup: { doctor: 0, me: 0, hospital: 100 }, crown: { doctor: 0, me: 0, hospital: 100 } }));
    const isCountedWork = data.isCountedWork || (() => true);
    const normName = data.normName || (s => String(s || ''));

    const inRange = d => (!f.from || d >= f.from) && (!f.to || d <= f.to);
    const scoped = entries.filter(e => inRange(e.date));
    const labWork = allWork.filter(w => isCountedWork(w) && inRange(w.date));
    const adjs = adjustments.filter(a => inRange(a.date));
    const exps = expenses.filter(x => inRange(x.date));
    const labPays = labPaysAll.filter(p => inRange(p.date));
    const isClinicType = t => t === 'كشف' || t === 'اجراءات';

    const totalCrownsGrossAll = scoped.filter(e => e.type === 'تركيبات').reduce((s, e) => s + e.paid, 0);
    const totalLabCostAll = labWork.reduce((s, w) => s + w.total, 0);
    const perDoc = {};
    names.forEach(n => { perDoc[n] = { checkupAmt: 0, crownGross: 0, attributedLab: 0, sp: getSplits(n) }; });
    scoped.forEach(e => {
      const d = perDoc[e.doctor]; if (!d) return;
      if (isClinicType(e.type)) d.checkupAmt += e.paid; else if (e.type === 'تركيبات') d.crownGross += e.paid;
    });
    let attributedTotal = 0;
    labWork.forEach(w => { if (w.doctor && perDoc[w.doctor]) { perDoc[w.doctor].attributedLab += w.total; attributedTotal += w.total; } });
    const unattributed = totalLabCostAll - attributedTotal;
    names.forEach(n => {
      const d = perDoc[n];
      d.labCost = d.attributedLab + (totalCrownsGrossAll > 0 ? (d.crownGross / totalCrownsGrossAll) * unattributed : 0);
      d.crownNet = d.crownGross - d.labCost;
      d.netRatio = d.crownGross > 0 ? d.crownNet / d.crownGross : 0;
      d.docFromCheckup = d.checkupAmt * d.sp.checkup.doctor / 100;
      d.docFromCrown = d.crownNet * d.sp.crown.doctor / 100;
      d.adj = adjs.filter(a => a.doctorName === n).reduce((s, a) => s + a.amount, 0);
    });
    const docSel = f.doctor ? names.filter(n => n === f.doctor) : names;
    const docEntries = scoped.filter(e => !f.doctor || e.doctor === f.doctor);

    // ---- التقرير المختصر (بدون فلتر نوع/تصنيف) ----
    const incomeClinic = docEntries.filter(e => isClinicType(e.type)).reduce((s, e) => s + e.paid, 0);
    const incomeCrowns = docEntries.filter(e => e.type === 'تركيبات').reduce((s, e) => s + e.paid, 0);
    const labCost = f.doctor ? docSel.reduce((s, n) => s + perDoc[n].labCost, 0) : totalLabCostAll;
    const netCrowns = incomeCrowns - labCost;
    const sum = {
      incomeClinic, incomeCrowns, labCost, netCrowns,
      totalIncome: incomeClinic + incomeCrowns,
      netIncomeAfterLab: incomeClinic + netCrowns,
      docShareClinic: docSel.reduce((s, n) => s + perDoc[n].docFromCheckup, 0),
      docShareCrown: docSel.reduce((s, n) => s + perDoc[n].docFromCrown, 0),
      adjTotal: docSel.reduce((s, n) => s + perDoc[n].adj, 0),
      expensesTotal: f.doctor ? null : exps.reduce((s, x) => s + x.amount, 0),
      labPaid: f.doctor ? null : labPays.reduce((s, p) => s + p.amount, 0),
      receiptsCount: docEntries.length
    };
    sum.dues = sum.docShareClinic + sum.docShareCrown + sum.adjTotal;
    sum.netProfit = sum.totalIncome - sum.labCost - (sum.expensesTotal || 0) - sum.dues;

    // ---- التقرير المفصل (فلتر: طبيب، تاريخ، نوع، تصنيف) ----
    const catMap = {};
    services.forEach(s => { if (s.category) catMap[normName(s.name)] = s.category; });
    const rowsMap = {};
    scoped.forEach(e => {
      if (f.doctor && e.doctor !== f.doctor) return;
      if (f.type && e.type !== f.type) return;
      const cont = isContinuationEntry(e);
      const d = perDoc[e.doctor];
      const isCrown = e.type === 'تركيبات';
      reportLinesFor(entries, e).forEach(L => {
        const category = L.category || catMap[normName(L.name)] || 'غير مصنّف';
        if (f.service && L.name !== f.service) return;
        const key = L.name + '|' + e.type;
        const r = rowsMap[key] || (rowsMap[key] = { name: L.name, type: e.type, category, count: 0, revenue: 0, share: 0, pct: null });
        const alloc = e.paid * L.w;
        r.revenue += alloc;
        if (!cont) r.count += L.qty;
        if (d) {
          r.share += isCrown ? alloc * d.netRatio * d.sp.crown.doctor / 100 : alloc * d.sp.checkup.doctor / 100;
          if (f.doctor) r.pct = isCrown ? d.sp.crown.doctor : d.sp.checkup.doctor;
        }
      });
    });
    const rows = Object.values(rowsMap).sort((a, b) => b.revenue - a.revenue);
    const det = {
      count: rows.reduce((s, r) => s + r.count, 0),
      revenue: rows.reduce((s, r) => s + r.revenue, 0),
      share: rows.reduce((s, r) => s + r.share, 0)
    };
    const adjApplies = !f.type && !f.category;
    det.adj = adjApplies ? sum.adjTotal : 0;
    det.dues = det.share + det.adj;
    return { filters: f, sum, rows, det, perDoc };
  }

  const api = { CONT_PREFIX, isContinuationEntry, reportLinesFor, computeFinancialReport };
  if (typeof window !== 'undefined') window.DzFinance = api;
})();
