/**
 * Fixed Deposit (FD) calculation engine:
 * - Maturity date calculation (start_date + tenure_months)
 * - Cumulative (monthly/quarterly/yearly compounding) & payout (simple interest) maturity amounts
 * - Status evaluation as of ref_date (matured_due, maturing_soon <= 30d, active, renewed, closed)
 * - CSV / pasted text table parser for bulk FD import
 */
(function (global) {
  "use strict";

  const Engine = global.RDEngine;

  function addMonthsISO(isoDate, months) {
    const parsed = Engine.parseDateFlexible(isoDate) || Engine.todayISO();
    const [y0, m0, d0] = parsed.split("-").map(Number);
    const total = y0 * 12 + (m0 - 1) + Number(months || 0);
    const y = Math.floor(total / 12);
    const m = (total % 12) + 1;
    const maxDay = new Date(y, m, 0).getDate();
    const pad2 = (n) => String(n).padStart(2, "0");
    return `${y}-${pad2(m)}-${pad2(Math.min(d0, maxDay))}`;
  }

  function diffDaysISO(fromISO, toISO) {
    const [y1, m1, d1] = fromISO.split("-").map(Number);
    const [y2, m2, d2] = toISO.split("-").map(Number);
    const t1 = Date.UTC(y1, m1 - 1, d1);
    const t2 = Date.UTC(y2, m2 - 1, d2);
    return Math.round((t2 - t1) / 86400000);
  }

  const PAYOUT_PERIODS_PER_YEAR = {
    monthly_payout: 12,
    quarterly_payout: 4,
    half_yearly_payout: 2,
    yearly_payout: 1,
  };

  const COMP_FREQ_MAP = {
    monthly: 12,
    quarterly: 4,
    half_yearly: 2,
    yearly: 1,
  };

  function calculateMaturityAmount(
    principal,
    annualRate,
    tenureMonths,
    compounding = "quarterly",
    payoutType = "cumulative"
  ) {
    const p = Math.max(0, Number(principal) || 0);
    const r = Math.max(0, Number(annualRate) || 0) / 100;
    const years = Math.max(0, Number(tenureMonths) || 0) / 12;
    if (p <= 0 || years <= 0) return Math.round(p * 100) / 100;
    if (PAYOUT_PERIODS_PER_YEAR[payoutType] || compounding === "simple") {
      return Math.round(p * (1 + r * years) * 100) / 100;
    }
    const freq = COMP_FREQ_MAP[compounding] || 4;
    return Math.round(p * Math.pow(1 + r / freq, freq * years) * 100) / 100;
  }

  function describeCalculation(
    principal,
    annualRate,
    tenureMonths,
    compounding = "quarterly",
    payoutType = "cumulative",
    customMaturityAmount = 0
  ) {
    const p = Math.max(0, Number(principal) || 0);
    const ratePct = Math.max(0, Number(annualRate) || 0);
    const r = ratePct / 100;
    const months = Math.max(1, Number(tenureMonths) || 12);
    const years = months / 12;
    const autoMaturity = calculateMaturityAmount(p, ratePct, months, compounding, payoutType);
    const finalMaturity = customMaturityAmount > 0 ? Number(customMaturityAmount) : autoMaturity;
    const interest = Math.round(Math.max(0, finalMaturity - p) * 100) / 100;
    const payoutFreq = PAYOUT_PERIODS_PER_YEAR[payoutType] || 0;
    const isSimpleOrPayout = Boolean(payoutFreq) || compounding === "simple";
    const n = payoutFreq || COMP_FREQ_MAP[compounding] || 4;
    const periods = Math.max(1, Math.round(years * n * 100) / 100);
    const periodicPayout = payoutFreq && p > 0 ? Math.round(((p * r) / payoutFreq) * 100) / 100 : 0;
    const effectiveYieldPct =
      p > 0 && years > 0 ? Math.round(((interest / p) / years) * 10000) / 100 : 0;

    return {
      principal: p,
      ratePct,
      months,
      years: Math.round(years * 100) / 100,
      compounding,
      payoutType,
      isSimpleOrPayout,
      freqPerYear: n,
      periods,
      autoMaturity,
      finalMaturity,
      isCustomOverride: customMaturityAmount > 0 && Math.abs(customMaturityAmount - autoMaturity) >= 0.01,
      interest,
      periodicPayout,
      payoutFreq,
      effectiveYieldPct,
    };
  }

  function distributeFds(rawFds, refDateISO) {
    const refDate = Engine.parseDateFlexible(refDateISO) || Engine.todayISO();
    const enriched = (rawFds || []).map((f) => {
      const startDate = Engine.parseDateFlexible(f.start_date) || refDate;
      const tenure = Math.max(1, Number(f.tenure_months) || 12);
      const rate = Number(f.interest_rate != null ? f.interest_rate : 7.1);
      const compounding = String(f.compounding || "quarterly").toLowerCase();
      const payoutType = String(f.payout_type || "cumulative").toLowerCase();
      const matDate = Engine.parseDateFlexible(f.maturity_date) || addMonthsISO(startDate, tenure);
      const principal = Number(f.principal_amount) || 0;
      const matAmt =
        f.maturity_amount && Number(f.maturity_amount) > 0
          ? Number(f.maturity_amount)
          : calculateMaturityAmount(principal, rate, tenure, compounding, payoutType);
      const daysLeft = diffDaysISO(refDate, matDate);
      const totalDays = Math.max(1, diffDaysISO(startDate, matDate));
      const elapsedDays = Math.max(0, Math.min(totalDays, diffDaysISO(startDate, refDate)));
      const progressPct = Math.round((elapsedDays / totalDays) * 100);

      const baseStatus = String(f.status || "active").toLowerCase();
      let computedStatus = baseStatus;
      if (baseStatus !== "closed" && baseStatus !== "renewed") {
        if (daysLeft < 0) computedStatus = "matured_due";
        else if (daysLeft <= 30) computedStatus = "maturing_soon";
        else computedStatus = "active";
      }

      return {
        ...f,
        start_date: startDate,
        maturity_date: matDate,
        tenure_months: tenure,
        interest_rate: rate,
        compounding,
        payout_type: payoutType,
        principal_amount: principal,
        maturity_amount: matAmt,
        expected_interest: Math.round(Math.max(0, matAmt - principal) * 100) / 100,
        days_to_maturity: daysLeft,
        progress_pct: progressPct,
        computed_status: computedStatus,
        auto_renew: Boolean(f.auto_renew),
      };
    });

    enriched.sort((a, b) => {
      const rank = { matured_due: 0, maturing_soon: 1, active: 2, renewed: 3, closed: 4 };
      const ra = rank[a.computed_status] ?? 5;
      const rb = rank[b.computed_status] ?? 5;
      if (ra !== rb) return ra - rb;
      return a.maturity_date.localeCompare(b.maturity_date);
    });

    const activePool = enriched.filter((f) => f.computed_status !== "closed");
    const maturingSoonOrDue = enriched.filter(
      (f) => f.computed_status === "maturing_soon" || f.computed_status === "matured_due"
    );
    const totalPrincipal = activePool.reduce((s, f) => s + f.principal_amount, 0);
    const totalMaturity = activePool.reduce((s, f) => s + f.maturity_amount, 0);
    const totalInterest = Math.max(0, totalMaturity - totalPrincipal);
    const maturingValue = maturingSoonOrDue.reduce((s, f) => s + f.maturity_amount, 0);
    const avgRate = activePool.length
      ? Math.round((activePool.reduce((s, f) => s + f.interest_rate, 0) / activePool.length) * 100) / 100
      : 0;

    return {
      refDate,
      allFds: enriched,
      maturingSoonOrDue,
      summary: {
        totalFds: enriched.length,
        activeCount: enriched.filter((f) => f.computed_status === "active").length,
        maturingSoonCount: enriched.filter((f) => f.computed_status === "maturing_soon").length,
        maturedDueCount: enriched.filter((f) => f.computed_status === "matured_due").length,
        closedCount: enriched.filter((f) => f.computed_status === "closed").length,
        renewedCount: enriched.filter((f) => f.computed_status === "renewed").length,
        totalPrincipal: Math.round(totalPrincipal * 100) / 100,
        totalMaturity: Math.round(totalMaturity * 100) / 100,
        totalInterest: Math.round(totalInterest * 100) / 100,
        maturingValue: Math.round(maturingValue * 100) / 100,
        avgRate,
      },
    };
  }

  function parseFdTextTable(text) {
    const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const records = [];
    for (const line of lines) {
      if (/^(fd\s*no|account\s*no|holder)/i.test(line)) continue;
      const parts = line.includes("\t") ? line.split("\t") : line.split(",");
      if (parts.length < 4) continue;
      const fdNo = parts[0].trim();
      const holderName = parts[1].trim();
      const bankBranch = parts.length >= 6 ? parts[2].trim() : "";
      const offset = parts.length >= 6 ? 3 : 2;
      const principal = Engine.parseAmount(parts[offset]);
      const rate = parseFloat(String(parts[offset + 1] || "7.1").replace(/[^0-9.]/g, "")) || 7.1;
      const tenure = Math.max(1, parseInt(String(parts[offset + 2] || "12").replace(/[^0-9]/g, ""), 10) || 12);
      const startDate = Engine.parseDateFlexible(parts[offset + 3]) || Engine.todayISO();
      const matDate = parts[offset + 4] ? Engine.parseDateFlexible(parts[offset + 4]) : addMonthsISO(startDate, tenure);
      if (!fdNo || !holderName || principal <= 0) continue;
      records.push({
        fd_no: fdNo,
        holder_name: holderName,
        bank_branch: bankBranch,
        principal_amount: principal,
        interest_rate: rate,
        tenure_months: tenure,
        start_date: startDate,
        maturity_date: matDate || addMonthsISO(startDate, tenure),
        compounding: "quarterly",
        payout_type: "cumulative",
        status: "active",
      });
    }
    return { records };
  }

  global.FDEngine = {
    addMonthsISO,
    diffDaysISO,
    calculateMaturityAmount,
    describeCalculation,
    distributeFds,
    parseFdTextTable,
  };
})(window);
