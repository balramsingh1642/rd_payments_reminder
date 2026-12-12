/**
 * Core 60-month RD installment rules, half-month cycle logic (01-15 vs 16-End),
 * account number masking (all except last 3 digits), and status distributor.
 */
(function (global) {
  "use strict";

  const MAX_INSTALLMENTS = 60;
  const CYCLE_FIRST_HALF = "01-15";
  const CYCLE_SECOND_HALF = "16-END";
  const DEFAULT_INTEREST_RATE = 6.7;

  const MONTH_MAP = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
  };

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function lastDayOfMonth(year, month) {
    return new Date(year, month, 0).getDate();
  }

  function toISODate(y, m, d) {
    const safeDay = Math.min(d, lastDayOfMonth(y, m));
    return `${y}-${pad2(m)}-${pad2(safeDay)}`;
  }

  function todayISO() {
    const now = new Date();
    return toISODate(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  function parseDateFlexible(value) {
    if (!value) return null;
    if (value instanceof Date && !isNaN(value.getTime())) {
      return toISODate(value.getFullYear(), value.getMonth() + 1, value.getDate());
    }
    const raw = String(value).trim();
    if (!raw) return null;

    let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) {
      return toISODate(Number(m[1]), Number(m[2]), Number(m[3]));
    }

    m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
    if (m) {
      return toISODate(Number(m[3]), Number(m[2]), Number(m[1]));
    }

    m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})$/);
    if (m) {
      const mo = Number(m[2]);
      const d = Number(m[1]);
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        return toISODate(2000 + Number(m[3]), mo, d);
      }
    }

    m = raw.match(/^(\d{1,2})[-\s/.]([A-Za-z]{3,9})[-\s/.](\d{2,4})$/);
    if (m) {
      const mo = MONTH_MAP[m[2].toLowerCase()];
      let yr = Number(m[3]);
      if (yr < 100) yr += 2000;
      if (mo) return toISODate(yr, mo, Number(m[1]));
    }

    m = raw.match(/^([A-Za-z]{3,9})[-\s/](\d{4})$/);
    if (m) {
      const mo = MONTH_MAP[m[1].toLowerCase()];
      if (mo) return toISODate(Number(m[2]), mo, 15);
    }

    return null;
  }

  function splitISO(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return { y, m, d };
  }

  function daysBetween(isoA, isoB) {
    const a = splitISO(isoA);
    const b = splitISO(isoB);
    const utcA = Date.UTC(a.y, a.m - 1, a.d);
    const utcB = Date.UTC(b.y, b.m - 1, b.d);
    return Math.round((utcB - utcA) / 86400000);
  }

  function inferCycle(nextDueISO, openingISO, explicitCycle) {
    if (explicitCycle === CYCLE_FIRST_HALF || explicitCycle === CYCLE_SECOND_HALF) {
      return explicitCycle;
    }
    const ref = openingISO || nextDueISO;
    if (!ref) return CYCLE_FIRST_HALF;
    const { d } = splitISO(ref);
    return d <= 15 ? CYCLE_FIRST_HALF : CYCLE_SECOND_HALF;
  }

  function cycleDueDateForMonth(year, month, cycle) {
    if (cycle === CYCLE_FIRST_HALF) {
      return toISODate(year, month, 15);
    }
    return toISODate(year, month, lastDayOfMonth(year, month));
  }

  function advanceDueDate(currentDueISO, months, cycle) {
    const { y, m } = splitISO(currentDueISO);
    const total = y * 12 + (m - 1) + months;
    const targetY = Math.floor(total / 12);
    const targetM = (total % 12) + 1;
    return cycleDueDateForMonth(targetY, targetM, cycle);
  }

  /**
   * Mask all characters/digits of account number except the last 3 digits.
   */
  function maskAccountNumber(accountNo, masked = true) {
    const s = String(accountNo || "").trim();
    if (!masked || s.length <= 3) return s;
    return "•".repeat(s.length - 3) + s.slice(-3);
  }

  function parseMonthsPaid(val) {
    if (val === null || val === undefined || val === "") return 0;
    if (typeof val === "number" && !isNaN(val)) {
      return Math.max(0, Math.min(MAX_INSTALLMENTS, Math.trunc(val)));
    }
    const m = String(val).match(/(\d+)/);
    if (!m) return 0;
    return Math.max(0, Math.min(MAX_INSTALLMENTS, Number(m[1])));
  }

  function parseAmount(val) {
    if (typeof val === "number" && !isNaN(val)) return Math.max(0, val);
    const m = String(val || "").match(/(\d[\d,]*(?:\.\d+)?)/);
    if (!m) return 0;
    const num = Number(m[1].replace(/,/g, ""));
    return isNaN(num) ? 0 : Math.max(0, num);
  }

  function estimateMaturityValue(denomination, annualRate = DEFAULT_INTEREST_RATE, totalMonths = MAX_INSTALLMENTS) {
    if (denomination <= 0) return 0;
    const rQuarter = annualRate / 100 / 4;
    let total = 0;
    for (let k = 1; k <= totalMonths; k++) {
      const quartersRemaining = (totalMonths + 1 - k) / 3;
      total += denomination * Math.pow(1 + rQuarter, quartersRemaining);
    }
    return Math.round(total * 100) / 100;
  }

  function classifyAccount(account, refDateISO = null, interestRate = DEFAULT_INTEREST_RATE) {
    const today = parseDateFlexible(refDateISO) || todayISO();
    const tParts = splitISO(today);

    const monthsPaid = parseMonthsPaid(account.months_paid);
    const denomination = parseAmount(account.denomination);
    const openingISO = parseDateFlexible(account.opening_date);
    let dueISO = parseDateFlexible(account.next_due_date);
    const cycle = inferCycle(dueISO, openingISO, account.cycle);

    if (!dueISO) {
      dueISO = cycleDueDateForMonth(tParts.y, tParts.m, cycle);
    }

    const rawParts = splitISO(dueISO);
    const effectiveDueISO = cycleDueDateForMonth(rawParts.y, rawParts.m, cycle);
    const dParts = splitISO(effectiveDueISO);
    const remainingMonths = Math.max(0, MAX_INSTALLMENTS - monthsPaid);
    const totalDeposited = Math.round(denomination * monthsPaid * 100) / 100;
    const totalPrincipalTarget = Math.round(denomination * MAX_INSTALLMENTS * 100) / 100;
    const estMaturity = estimateMaturityValue(denomination, interestRate, MAX_INSTALLMENTS);
    const estInterest = Math.round(Math.max(0, estMaturity - totalPrincipalTarget) * 100) / 100;

    const monthsDiff = (dParts.y - tParts.y) * 12 + (dParts.m - tParts.m);

    let status, statusLabel, isPending, pendingMonths, advanceMonths, daysDelta;

    if (monthsPaid >= MAX_INSTALLMENTS) {
      status = "matured";
      statusLabel = "Matured (60/60)";
      isPending = false;
      pendingMonths = 0;
      advanceMonths = 0;
      daysDelta = 0;
    } else if (effectiveDueISO < today) {
      status = "overdue";
      statusLabel = "Overdue";
      isPending = true;
      daysDelta = daysBetween(effectiveDueISO, today);
      const currentCycleDue = cycleDueDateForMonth(tParts.y, tParts.m, cycle);
      const rawBehind =
        (tParts.y - dParts.y) * 12 +
        (tParts.m - dParts.m) +
        (today >= currentCycleDue || dParts.m === tParts.m ? 1 : 0);
      pendingMonths = Math.min(remainingMonths, Math.max(1, rawBehind));
      advanceMonths = 0;
    } else if (monthsDiff === 0) {
      status = "pending";
      statusLabel = cycle === CYCLE_FIRST_HALF ? "Pending (Due 15th)" : "Pending (Due Month-End)";
      isPending = true;
      pendingMonths = 1;
      advanceMonths = 0;
      daysDelta = daysBetween(today, effectiveDueISO);
    } else if (monthsDiff === 1) {
      status = "paid_on_time";
      statusLabel = "Paid (On Time)";
      isPending = false;
      pendingMonths = 0;
      advanceMonths = 0;
      daysDelta = daysBetween(today, effectiveDueISO);
    } else {
      status = "advance";
      advanceMonths = monthsDiff - 1;
      statusLabel = `Advance (+${advanceMonths} mo)`;
      isPending = false;
      pendingMonths = 0;
      daysDelta = daysBetween(today, effectiveDueISO);
    }

    return {
      ...account,
      account_no: String(account.account_no || "").trim(),
      account_name: String(account.account_name || "").trim(),
      denomination,
      months_paid: monthsPaid,
      remaining_months: remainingMonths,
      next_due_date: dueISO,
      opening_date: openingISO,
      cycle,
      cycle_label: cycle === CYCLE_FIRST_HALF ? "01–15 (Before 15th)" : "16–End (Before Month-End)",
      status,
      status_label: statusLabel,
      is_pending: isPending,
      pending_months: pendingMonths,
      pending_amount: Math.round(denomination * pendingMonths * 100) / 100,
      advance_months: advanceMonths,
      days_delta: daysDelta,
      total_deposited: totalDeposited,
      total_principal_target: totalPrincipalTarget,
      est_maturity_value: estMaturity,
      est_interest_earned: estInterest,
    };
  }

  function applyPayment(account, installmentsCount = 1, paymentDateISO = null) {
    const payDate = parseDateFlexible(paymentDateISO) || todayISO();
    const monthsPaid = parseMonthsPaid(account.months_paid);
    if (monthsPaid >= MAX_INSTALLMENTS) {
      throw new Error("Account has already completed all 60 installments.");
    }
    const remaining = MAX_INSTALLMENTS - monthsPaid;
    const count = Math.min(remaining, Math.max(1, Math.trunc(Number(installmentsCount) || 1)));
    const denomination = parseAmount(account.denomination);
    const openingISO = parseDateFlexible(account.opening_date);
    let dueISO = parseDateFlexible(account.next_due_date);
    const cycle = inferCycle(dueISO, openingISO, account.cycle);
    if (!dueISO) {
      const p = splitISO(payDate);
      dueISO = cycleDueDateForMonth(p.y, p.m, cycle);
    }

    const rawDParts = splitISO(dueISO);
    const effectiveDueISO = cycleDueDateForMonth(rawDParts.y, rawDParts.m, cycle);
    const dParts = splitISO(effectiveDueISO);
    const pParts = splitISO(payDate);
    let timeliness = "on_time";
    if (payDate > effectiveDueISO) {
      timeliness = "late";
    } else if (count > 1 || dParts.y > pParts.y || (dParts.y === pParts.y && dParts.m > pParts.m)) {
      timeliness = "advance";
    }

    const newMonthsPaid = monthsPaid + count;
    const newDueISO = advanceDueDate(dueISO, count, cycle);
    const amountPaid = Math.round(denomination * count * 100) / 100;

    const updated = {
      ...account,
      months_paid: newMonthsPaid,
      next_due_date: newDueISO,
      cycle,
      last_payment_date: payDate,
      last_payment_timeliness: timeliness,
    };

    const paymentRecord = {
      id: Date.now() + Math.floor(Math.random() * 1000),
      account_id: account.id,
      account_no: String(account.account_no || "").trim(),
      account_name: String(account.account_name || "").trim(),
      denomination,
      installments_paid: count,
      amount_paid: amountPaid,
      from_month: monthsPaid + 1,
      to_month: newMonthsPaid,
      due_date_covered: dueISO,
      new_next_due_date: newDueISO,
      payment_date: payDate,
      timeliness,
      cycle,
    };

    return { updated, paymentRecord };
  }

  /**
   * Architectural Data Distributor:
   * Takes normalized accounts + payments and distributes them into dashboard metrics,
   * Pending tab buckets, Received/Advance buckets, and All Account buckets.
   */
  function distributeData(rawAccounts, payments = [], refDateISO = null, interestRate = DEFAULT_INTEREST_RATE) {
    const today = parseDateFlexible(refDateISO) || todayISO();
    const currentMonthPrefix = today.slice(0, 7);

    const allAccounts = rawAccounts.map((acc) => classifyAccount(acc, today, interestRate));
    const pendingAccounts = allAccounts.filter((a) => a.is_pending);
    const overdueAccounts = pendingAccounts.filter((a) => a.status === "overdue");
    const pendingFirstHalf = pendingAccounts.filter((a) => a.cycle === CYCLE_FIRST_HALF);
    const pendingSecondHalf = pendingAccounts.filter((a) => a.cycle === CYCLE_SECOND_HALF);

    const paidOnTimeAccounts = allAccounts.filter((a) => a.status === "paid_on_time");
    const advanceAccounts = allAccounts.filter((a) => a.status === "advance");
    const maturedAccounts = allAccounts.filter((a) => a.status === "matured");
    const clearedAccounts = [...paidOnTimeAccounts, ...advanceAccounts, ...maturedAccounts];

    const firstHalfAll = allAccounts.filter((a) => a.cycle === CYCLE_FIRST_HALF && a.status !== "matured");
    const secondHalfAll = allAccounts.filter((a) => a.cycle === CYCLE_SECOND_HALF && a.status !== "matured");

    const sumDenom = (list) => list.reduce((s, a) => s + a.denomination, 0);
    const sumPendingAmt = (list) => list.reduce((s, a) => s + a.pending_amount, 0);

    const paymentsThisMonth = payments.filter((p) => String(p.payment_date || "").startsWith(currentMonthPrefix));
    const totalReceivedAll = payments.reduce((s, p) => s + Number(p.amount_paid || 0), 0);
    const totalReceivedThisMonth = paymentsThisMonth.reduce((s, p) => s + Number(p.amount_paid || 0), 0);
    const totalAdvanceReceived = payments
      .filter((p) => p.timeliness === "advance")
      .reduce((s, p) => s + Number(p.amount_paid || 0), 0);

    const activeAccounts = allAccounts.filter((a) => a.status !== "matured");
    const expectedMonthly = sumDenom(activeAccounts);

    return {
      refDate: today,
      allAccounts,
      pendingAccounts,
      overdueAccounts,
      pendingFirstHalf,
      pendingSecondHalf,
      paidOnTimeAccounts,
      advanceAccounts,
      maturedAccounts,
      clearedAccounts,
      payments,
      paymentsThisMonth,
      summary: {
        totalAccounts: allAccounts.length,
        activeAccounts: activeAccounts.length,
        maturedCount: maturedAccounts.length,
        pendingCount: pendingAccounts.length,
        overdueCount: overdueAccounts.length,
        pendingAmount: sumPendingAmt(pendingAccounts),
        paidOnTimeCount: paidOnTimeAccounts.length,
        advanceCount: advanceAccounts.length,
        totalReceivedAll,
        totalReceivedThisMonth,
        totalAdvanceReceived,
        expectedMonthly,
        totalDepositedAll: allAccounts.reduce((s, a) => s + a.total_deposited, 0),
        cycles: {
          firstHalf: {
            total: firstHalfAll.length,
            pending: pendingFirstHalf.length,
            overdue: pendingFirstHalf.filter((a) => a.status === "overdue").length,
            cleared: firstHalfAll.filter((a) => !a.is_pending).length,
            pendingAmount: sumPendingAmt(pendingFirstHalf),
            expectedAmount: sumDenom(firstHalfAll),
          },
          secondHalf: {
            total: secondHalfAll.length,
            pending: pendingSecondHalf.length,
            overdue: pendingSecondHalf.filter((a) => a.status === "overdue").length,
            cleared: secondHalfAll.filter((a) => !a.is_pending).length,
            pendingAmount: sumPendingAmt(pendingSecondHalf),
            expectedAmount: sumDenom(secondHalfAll),
          },
        },
      },
    };
  }

  function formatINR(num) {
    const val = Number(num || 0);
    return "₹" + val.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  function formatDisplayDate(iso) {
    if (!iso) return "—";
    const parsed = parseDateFlexible(iso);
    if (!parsed) return iso;
    const { y, m, d } = splitISO(parsed);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${pad2(d)}-${months[m - 1]}-${y}`;
  }

  global.RDEngine = {
    MAX_INSTALLMENTS,
    CYCLE_FIRST_HALF,
    CYCLE_SECOND_HALF,
    DEFAULT_INTEREST_RATE,
    todayISO,
    parseDateFlexible,
    inferCycle,
    cycleDueDateForMonth,
    advanceDueDate,
    maskAccountNumber,
    parseMonthsPaid,
    parseAmount,
    estimateMaturityValue,
    classifyAccount,
    applyPayment,
    distributeData,
    formatINR,
    formatDisplayDate,
  };
})(window);
