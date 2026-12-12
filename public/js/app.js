(function () {
  "use strict";

  const Engine = window.RDEngine;
  const FdEngine = window.FDEngine;
  const PdfParser = window.RDPdfParser;
  const Connector = window.RDDataConnector;
  const AppLock = window.RDAppLock;
  const I18n = window.RDI18n;
  const t = (key, vars) => I18n.t(key, vars);

  const MASK_PREF_KEY = "rd_tracker_mask_enabled_v1";
  const THEME_PREF_KEY = "rd_tracker_theme_v1";
  const DEMO_DONE_KEY = "rd_tracker_demo_done_v1";

  const state = {
    activeModule: "rd",
    activeTab: "dashboard",
    maskEnabled: localStorage.getItem(MASK_PREF_KEY) !== "false",
    theme: localStorage.getItem(THEME_PREF_KEY) === "dark" ? "dark" : "light",
    lang: I18n.getLang(),
    connectionMode: "local",
    refDate: Engine.todayISO(),
    rawAccounts: [],
    payments: [],
    lots: [],
    rawFds: [],
    settings: { interest_rate: Engine.DEFAULT_INTEREST_RATE },
    distributed: null,
    fdDistributed: null,
    // Tab filters
    pendingFilter: "all",
    pendingSearch: "",
    selectedPendingIds: new Set(),
    receivedView: "ledger",
    receivedTimeliness: "all",
    receivedSearch: "",
    allStatusFilter: "all",
    allCycleFilter: "all",
    allSearch: "",
    fdFilter: "all",
    fdSearch: "",
    // Import buffer
    parsedImportRecords: [],
    parsedImportLabel: "Master Schedule Import",
    parsedPaidUpdates: [],
    parsedPaidLabel: "Paid Update Lot",
    parsedFdImportRecords: [],
    inspectedLotId: null,
    // Auth & demo session state
    isDemoSession: false,
    hasExistingData: false,
  };

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  function formatAcctNo(accNo) {
    return Engine.maskAccountNumber(accNo, state.maskEnabled);
  }

  function cycleBadge(cycle) {
    if (cycle === Engine.CYCLE_FIRST_HALF) {
      return `<span class="pill pill-blue">${esc(t("badge.cycle1"))}</span>`;
    }
    return `<span class="pill pill-purple">${esc(t("badge.cycle2"))}</span>`;
  }

  function statusBadge(acc) {
    switch (acc.status) {
      case "overdue":
        return `<span class="pill pill-danger">${esc(t("badge.overdue", { days: acc.days_delta }))}</span>`;
      case "pending":
        return `<span class="pill pill-warn">${esc(acc.days_delta === 0 ? t("badge.dueToday") : t("badge.dueIn", { days: acc.days_delta }))}</span>`;
      case "paid_on_time":
        return `<span class="pill pill-ok">${esc(t("badge.paidOnTime"))}</span>`;
      case "advance":
        return `<span class="pill pill-indigo">${esc(t("badge.advance", { months: acc.advance_months }))}</span>`;
      case "matured":
        return `<span class="pill pill-teal">${esc(t("badge.matured"))}</span>`;
      default:
        return `<span class="pill">${esc(acc.status_label)}</span>`;
    }
  }

  function timelinessBadge(tVal) {
    if (tVal === "advance") return `<span class="pill pill-indigo">${esc(t("badge.timelyAdvance"))}</span>`;
    if (tVal === "late") return `<span class="pill pill-warn">${esc(t("badge.timelyLate"))}</span>`;
    return `<span class="pill pill-ok">${esc(t("badge.timelyOnTime"))}</span>`;
  }

  function rebuildDistribution() {
    state.distributed = Engine.distributeData(
      state.rawAccounts,
      state.payments,
      state.refDate,
      state.settings.interest_rate
    );
    state.fdDistributed = FdEngine ? FdEngine.distributeFds(state.rawFds, state.refDate) : null;
  }

  let refreshAdminWorkspaceHook = null;

  function syncRoleWorkspaceUI() {
    const isAdmin = AppLock.isAuthenticated() && AppLock.isAdmin();
    const switcher = $("moduleSwitcher");
    const modRd = $("module-rd");
    const modFd = $("module-fd");
    const modAdmin = $("module-admin");
    const rdActions = $("rdTopActions");
    const fdActions = $("fdTopActions");
    const dateWrap = $("dateControlWrap");
    const maskBtn = $("maskToggleBtn");
    const openUsersBtn = $("openUsersBtn");
    const emptyRd = $("emptyOnboarding");
    const emptyFd = $("fdEmptyOnboarding");
    const demoBanner = $("demoBanner");

    if (isAdmin) {
      if (switcher) switcher.classList.add("hidden");
      if (modRd) modRd.classList.add("hidden");
      if (modFd) modFd.classList.add("hidden");
      if (modAdmin) modAdmin.classList.remove("hidden");
      if (rdActions) rdActions.classList.add("hidden");
      if (fdActions) fdActions.classList.add("hidden");
      if (dateWrap) dateWrap.classList.add("hidden");
      if (maskBtn) maskBtn.classList.add("hidden");
      if (openUsersBtn) openUsersBtn.classList.add("hidden");
      if (emptyRd) emptyRd.classList.add("hidden");
      if (emptyFd) emptyFd.classList.add("hidden");
      if (demoBanner) demoBanner.classList.add("hidden");
      return;
    }

    if (modAdmin) modAdmin.classList.add("hidden");
    if (switcher) switcher.classList.remove("hidden");
    if (dateWrap) dateWrap.classList.remove("hidden");
    if (maskBtn) maskBtn.classList.remove("hidden");
    if (openUsersBtn) openUsersBtn.classList.remove("hidden");
    const isFd = state.activeModule === "fd";
    $("modBtnRd").classList.toggle("active", !isFd);
    $("modBtnRd").setAttribute("aria-selected", isFd ? "false" : "true");
    $("modBtnFd").classList.toggle("active", isFd);
    $("modBtnFd").setAttribute("aria-selected", isFd ? "true" : "false");
    if (modRd) modRd.classList.toggle("hidden", isFd);
    if (modFd) modFd.classList.toggle("hidden", !isFd);
    if (rdActions) rdActions.classList.toggle("hidden", isFd);
    if (fdActions) fdActions.classList.toggle("hidden", !isFd);
  }

  async function refreshData() {
    if (AppLock.isAuthenticated() && AppLock.isAdmin()) {
      state.rawAccounts = [];
      state.payments = [];
      state.lots = [];
      state.rawFds = [];
      state.distributed = null;
      state.fdDistributed = null;
      renderAll();
      if (typeof refreshAdminWorkspaceHook === "function") {
        await refreshAdminWorkspaceHook();
      }
      return;
    }
    const data = await Connector.loadAll(state.refDate);
    state.rawAccounts = data.accounts || [];
    state.payments = data.payments || [];
    state.lots = data.lots || [];
    state.rawFds = data.fdAccounts || [];
    state.settings = data.settings || { interest_rate: Engine.DEFAULT_INTEREST_RATE };
    rebuildDistribution();
    renderAll();
  }

  function formatLotTimestamp(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString(I18n.getLocale(), {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      });
    } catch (_) {
      return iso;
    }
  }

  function applyTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
    const metaTheme = $("metaThemeColor");
    if (metaTheme) {
      metaTheme.setAttribute("content", state.theme === "dark" ? "#0b1120" : "#0f766e");
    }
    try {
      localStorage.setItem(THEME_PREF_KEY, state.theme);
    } catch (_) {}
    updateThemeToggleUI();
  }

  function updateThemeToggleUI() {
    const btn = $("themeToggleBtn");
    const icon = $("themeToggleIcon");
    const lbl = $("themeToggleLabel");
    if (!btn) return;
    const isDark = state.theme === "dark";
    btn.setAttribute("aria-pressed", isDark ? "true" : "false");
    if (icon) icon.textContent = isDark ? "🌙" : "☀️";
    if (lbl) lbl.textContent = isDark ? t("ctrl.themeNight") : t("ctrl.themeDay");
  }

  function updateLangSwitcherUI() {
    const enBtn = $("langEnBtn");
    const hiBtn = $("langHiBtn");
    if (enBtn) enBtn.classList.toggle("active", state.lang === "en");
    if (hiBtn) hiBtn.classList.toggle("active", state.lang === "hi");
  }

  function updateConnectionBadgeUI() {
    const badge = $("connectionBadge");
    if (!badge) return;
    if (state.connectionMode === "api") {
      badge.textContent = t("conn.sqlite");
      badge.className = "conn-badge api";
    } else {
      badge.textContent = t("conn.local");
      badge.className = "conn-badge local";
    }
  }

  function switchLanguage(lang) {
    state.lang = I18n.setLang(lang);
    updateLangSwitcherUI();
    updateConnectionBadgeUI();
    renderAll();
    const lotsModal = $("lotsModal");
    if (lotsModal && !lotsModal.classList.contains("hidden")) {
      $("lotsListBody").dispatchEvent(new CustomEvent("rerender-lots"));
    }
  }

  function hasCompletedDemo() {
    try {
      return localStorage.getItem(DEMO_DONE_KEY) === "true";
    } catch (_) {
      return false;
    }
  }

  function markDemoCompleted() {
    try {
      localStorage.setItem(DEMO_DONE_KEY, "true");
    } catch (_) {}
  }

  function clearDemoCompleted() {
    try {
      localStorage.removeItem(DEMO_DONE_KEY);
    } catch (_) {}
  }

  function shouldShowFirstTimeSampleOptions() {
    return (
      !AppLock.isEnabled() &&
      !state.hasExistingData &&
      !hasCompletedDemo() &&
      state.rawAccounts.length === 0 &&
      state.lots.length === 0
    );
  }

  function requireAuthenticated() {
    if (AppLock.isAuthenticated()) return true;
    AppLock.showSignupGate({
      allowDemo: !state.hasExistingData && !state.isDemoSession && !hasCompletedDemo(),
      reason: t("auth.loginRequiredMsg"),
    });
    showToast(t("auth.loginRequiredToast"));
    return false;
  }

  function enterDemoMode() {
    if (AppLock.isEnabled() || state.hasExistingData || hasCompletedDemo()) {
      AppLock.showSignupGate({ allowDemo: false, reason: t("auth.loginRequiredMsg") });
      return;
    }
    markDemoCompleted();
    state.isDemoSession = true;
    const demo = buildDemoRecords().map((r, idx) => ({ ...r, id: idx + 1 }));
    state.rawAccounts = demo;
    state.payments = [];
    state.lots = [];
    state.rawFds = buildDemoFdRecords().map((f, idx) => ({ ...f, id: idx + 1 }));
    AppLock.hideGate();
    rebuildDistribution();
    renderAll();
    showToast(t("toast.demoLoaded", { count: demo.length }));
  }

  function exitDemoToLogin(reason = "") {
    state.isDemoSession = false;
    state.rawAccounts = [];
    state.payments = [];
    state.lots = [];
    state.rawFds = [];
    rebuildDistribution();
    renderAll();
    AppLock.showSignupGate({
      allowDemo: false,
      reason: reason || t("auth.loginRequiredMsg"),
    });
  }

  function updateSampleOptionsVisibility() {
    const showSample = shouldShowFirstTimeSampleOptions();
    const heroDemo = $("heroDemoBtn");
    const heroSamplePdf = $("heroSamplePdfBtn");
    const importDemo = $("importDemoActions");
    if (heroDemo) heroDemo.classList.toggle("hidden", !showSample);
    if (heroSamplePdf) heroSamplePdf.classList.toggle("hidden", !showSample);
    if (importDemo) importDemo.classList.toggle("hidden", !showSample);
  }

  function updateLockButtonUI() {
    const lbl = $("appLockBtnLabel");
    const usersCount = $("usersCountBadge");
    const userBadge = $("currentUserBadge");
    const logoutBtn = $("logoutBtn");
    if (!lbl || !AppLock) return;
    const enabled = AppLock.isEnabled();
    const isAuth = AppLock.isAuthenticated();
    lbl.textContent = enabled ? t("ctrl.lockNow") : t("ctrl.setLock");
    if (usersCount) usersCount.textContent = AppLock.getUsers().length;
    if (logoutBtn) logoutBtn.classList.toggle("hidden", !isAuth);
    if (userBadge) {
      const curUser = AppLock.getCurrentUser();
      if (enabled && !AppLock.locked && curUser) {
        const baseName = curUser.displayName || curUser.userId;
        userBadge.textContent = t("ctrl.signedInUser", { user: curUser.role === "admin" ? `${baseName} · Admin` : baseName });
        userBadge.classList.remove("hidden");
      } else {
        userBadge.classList.add("hidden");
      }
    }
    syncRoleWorkspaceUI();
    updateSampleOptionsVisibility();
  }

  async function handleLogout() {
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
    state.isDemoSession = false;
    state.rawAccounts = [];
    state.payments = [];
    state.lots = [];
    state.rawFds = [];
    state.distributed = null;
    state.fdDistributed = null;
    await AppLock.logout(t("lock.reasonLoggedOut"));
    updateLockButtonUI();
    showToast(t("toast.loggedOut"));
  }

  function requireAdmin() {
    if (!requireAuthenticated()) return false;
    if (!AppLock.isAdmin()) {
      showToast(t("err.adminRequired"));
      return false;
    }
    return true;
  }

  function requireDestructivePermission() {
    return requireAuthenticated();
  }

  function updateMaskToggleUI() {
    const btn = $("maskToggleBtn");
    const lbl = $("maskToggleLabel");
    btn.setAttribute("aria-pressed", state.maskEnabled ? "true" : "false");
    lbl.textContent = state.maskEnabled ? t("ctrl.maskOn") : t("ctrl.maskOff");
  }

  function switchModule(modName) {
    if (AppLock.isAuthenticated() && AppLock.isAdmin()) return;
    state.activeModule = modName === "fd" ? "fd" : "rd";
    syncRoleWorkspaceUI();
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      const isActive = b.dataset.tab === tabName;
      b.classList.toggle("active", isActive);
      b.setAttribute("aria-selected", isActive ? "true" : "false");
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    });
  }

  function fdStatusBadge(fd) {
    switch (fd.computed_status) {
      case "matured_due":
        return `<span class="pill pill-danger">${esc(t("fd.badgeDue", { days: Math.abs(fd.days_to_maturity) }))}</span>`;
      case "maturing_soon":
        return `<span class="pill pill-warn">${esc(fd.days_to_maturity === 0 ? t("fd.badgeToday") : t("fd.badgeSoon", { days: fd.days_to_maturity }))}</span>`;
      case "renewed":
        return `<span class="pill pill-indigo">${esc(t("fd.badgeRenewed"))}</span>`;
      case "closed":
        return `<span class="pill">${esc(t("fd.badgeClosed"))}</span>`;
      default:
        return `<span class="pill pill-ok">${esc(t("fd.badgeActive", { days: fd.days_to_maturity }))}</span>`;
    }
  }

  function getFilteredFds(fdDist) {
    if (!fdDist) return [];
    const q = state.fdSearch.trim().toLowerCase();
    return fdDist.allFds.filter((f) => {
      if (state.fdFilter === "closed_pool") {
        if (f.computed_status !== "closed" && f.computed_status !== "renewed") return false;
      } else if (state.fdFilter !== "all" && f.computed_status !== state.fdFilter) {
        return false;
      }
      if (!q) return true;
      return (
        f.fd_no.toLowerCase().includes(q) ||
        f.holder_name.toLowerCase().includes(q) ||
        (f.bank_branch || "").toLowerCase().includes(q) ||
        (f.nominee || "").toLowerCase().includes(q)
      );
    });
  }

  function renderFdModule() {
    const fdDist = state.fdDistributed;
    if (!fdDist) return;
    const s = fdDist.summary;
    $("modBadgeFd").textContent = s.totalFds;
    $("fdEmptyOnboarding").classList.toggle("hidden", s.totalFds > 0 || state.isDemoSession);

    $("fdKpiTotal").textContent = s.totalFds;
    $("fdKpiTotalSub").textContent = t("fd.kpiTotalSub", {
      active: s.activeCount + s.maturingSoonCount + s.maturedDueCount,
      closed: s.closedCount + s.renewedCount,
    });
    $("fdKpiPrincipal").textContent = Engine.formatINR(s.totalPrincipal);
    $("fdKpiPrincipalSub").textContent = t("fd.kpiPrincipalSub", { rate: s.avgRate });
    $("fdKpiMaturity").textContent = Engine.formatINR(s.totalMaturity);
    $("fdKpiInterestSub").textContent = t("fd.kpiInterestSub", { interest: Engine.formatINR(s.totalInterest) });
    $("fdKpiMaturingCount").textContent = s.maturingSoonCount + s.maturedDueCount;
    $("fdKpiMaturingSub").textContent = t("fd.kpiMaturingSub", { value: Engine.formatINR(s.maturingValue) });

    document.querySelectorAll("#fdFilterChips .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.fdFilter === state.fdFilter);
    });

    const rows = getFilteredFds(fdDist);
    const tbody = $("fdTableBody");
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-row">${esc(t("fd.emptyRow"))}</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map((f) => {
        const isClosed = f.computed_status === "closed";
        return `
        <tr>
          <td class="mono-num" data-label="${esc(t("fd.thNo"))}">${esc(formatAcctNo(f.fd_no))}</td>
          <td data-label="${esc(t("fd.thHolder"))}"><strong>${esc(f.holder_name)}</strong>${f.nominee ? `<div class="muted-text" style="font-size:11px;">Nom: ${esc(f.nominee)}</div>` : ""}</td>
          <td data-label="${esc(t("fd.thBank"))}">${esc(f.bank_branch || "—")}</td>
          <td class="num" data-label="${esc(t("fd.thPrincipal"))}">${Engine.formatINR(f.principal_amount)}</td>
          <td class="mono-num" data-label="${esc(t("fd.thRateTenure"))}">${f.interest_rate}% · ${f.tenure_months}m</td>
          <td class="mono-num" data-label="${esc(t("fd.thMaturityDate"))}">${Engine.formatDisplayDate(f.maturity_date)}</td>
          <td class="num" data-label="${esc(t("fd.thMaturityAmt"))}"><strong>${Engine.formatINR(f.maturity_amount)}</strong><div class="muted-text" style="font-size:11px;">+${Engine.formatINR(f.expected_interest)}</div></td>
          <td data-label="${esc(t("th.status"))}">${fdStatusBadge(f)}</td>
          <td class="right actions-cell" data-label="${esc(t("th.actions"))}">
            <div class="action-group">
              ${!isClosed ? `<button class="btn btn-sm btn-primary" data-fd-renew="${f.id}" type="button">${esc(t("fd.btnRenew"))}</button>` : ""}
              ${!isClosed ? `<button class="btn btn-sm btn-secondary" data-fd-close="${f.id}" type="button">${esc(t("fd.btnClose"))}</button>` : ""}
              <button class="btn btn-sm btn-ghost" data-fd-edit="${f.id}" type="button">${esc(t("btn.edit"))}</button>
              <button class="btn btn-sm btn-danger-outline" data-fd-delete="${f.id}" type="button">${esc(t("btn.del"))}</button>
            </div>
          </td>
        </tr>`;
      })
      .join("");
  }

  function renderAll() {
    updateMaskToggleUI();
    updateThemeToggleUI();
    updateLangSwitcherUI();
    updateConnectionBadgeUI();
    updateLockButtonUI();

    if (AppLock.isAuthenticated() && AppLock.isAdmin()) {
      if (typeof refreshAdminWorkspaceHook === "function") {
        refreshAdminWorkspaceHook();
      }
      return;
    }

    const d = state.distributed;
    if (!d) return;

    const demoBanner = $("demoBanner");
    if (demoBanner) {
      demoBanner.classList.toggle("hidden", !(state.isDemoSession && !AppLock.isAuthenticated()));
    }
    $("modBadgeRd").textContent = d.summary.totalAccounts;
    $("emptyOnboarding").classList.toggle("hidden", d.allAccounts.length > 0 || state.isDemoSession);
    $("tabBadgePending").textContent = d.summary.pendingCount;
    $("tabBadgeReceived").textContent = d.payments.length;
    $("tabBadgeAll").textContent = d.summary.totalAccounts;
    $("lotsCountBadge").textContent = state.lots.length;

    renderLatestLotBanner();
    renderDashboard(d);
    renderPendingTab(d);
    renderReceivedTab(d);
    renderAllAccountsTab(d);
    renderFdModule();
  }

  function renderLatestLotBanner() {
    const panel = $("latestLotPanel");
    if (!panel) return;
    if (!state.lots.length) {
      panel.classList.add("hidden");
      return;
    }
    const latest = state.lots[0];
    const pill = $("latestLotTypePill");
    const isPaid = latest.lot_type === "paid_update";
    pill.textContent = isPaid ? t("lot.typePaid") : t("lot.typeMaster");
    pill.className = `pill ${isPaid ? "pill-indigo" : "pill-blue"}`;
    $("latestLotMeta").textContent = t("lot.latestMeta", {
      label: latest.label,
      time: formatLotTimestamp(latest.uploaded_at),
      count: latest.record_count,
      amount: Engine.formatINR(latest.total_amount),
    });
    panel.classList.remove("hidden");
  }

  function renderDashboard(d) {
    const s = d.summary;
    $("kpiTotalAccounts").textContent = s.totalAccounts;
    $("kpiTotalSub").textContent = t("kpi.totalSub", { active: s.activeAccounts, matured: s.maturedCount });

    $("kpiPendingCount").textContent = s.pendingCount;
    $("kpiPendingSub").textContent = t("kpi.pendingSub", {
      amount: Engine.formatINR(s.pendingAmount),
      overdue: s.overdueCount,
    });

    $("kpiReceivedMonth").textContent = Engine.formatINR(s.totalReceivedThisMonth);
    $("kpiReceivedSub").textContent = t("kpi.receivedSub", {
      count: d.paymentsThisMonth.length,
      allTime: Engine.formatINR(s.totalReceivedAll),
    });

    $("kpiClearedCount").textContent = s.paidOnTimeCount + s.advanceCount;
    $("kpiClearedSub").textContent = t("kpi.clearedSub", { onTime: s.paidOnTimeCount, advance: s.advanceCount });

    // Cycle cards
    const c1 = s.cycles.firstHalf;
    $("c1Total").textContent = c1.total;
    $("c1Pending").textContent = c1.pending;
    $("c1Overdue").textContent = c1.overdue;
    $("c1Cleared").textContent = c1.cleared;
    const c1Pct = c1.total > 0 ? Math.round((c1.cleared / c1.total) * 100) : 0;
    $("c1Pct").textContent = `${c1Pct}%`;
    $("c1Bar").style.width = `${c1Pct}%`;
    $("c1AmtText").textContent = t("cycle.pendingAmount", {
      pending: Engine.formatINR(c1.pendingAmount),
      expected: Engine.formatINR(c1.expectedAmount),
    });

    const c2 = s.cycles.secondHalf;
    $("c2Total").textContent = c2.total;
    $("c2Pending").textContent = c2.pending;
    $("c2Overdue").textContent = c2.overdue;
    $("c2Cleared").textContent = c2.cleared;
    const c2Pct = c2.total > 0 ? Math.round((c2.cleared / c2.total) * 100) : 0;
    $("c2Pct").textContent = `${c2Pct}%`;
    $("c2Bar").style.width = `${c2Pct}%`;
    $("c2AmtText").textContent = t("cycle.pendingAmount", {
      pending: Engine.formatINR(c2.pendingAmount),
      expected: Engine.formatINR(c2.expectedAmount),
    });

    // Status buckets
    $("totalDepositedSummary").textContent = t("status.principalHeld", { amount: Engine.formatINR(s.totalDepositedAll) });
    $("bOverdue").textContent = s.overdueCount;
    $("bPending").textContent = s.pendingCount - s.overdueCount;
    $("bPaid").textContent = s.paidOnTimeCount;
    $("bAdvance").textContent = s.advanceCount;
    $("bMatured").textContent = s.maturedCount;

    // Priority pending preview (top 6)
    const priority = [...d.pendingAccounts]
      .sort((a, b) => a.next_due_date.localeCompare(b.next_due_date))
      .slice(0, 6);

    const tbody = $("dashPendingBody");
    if (!priority.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-row">${esc(t("dash.noPending"))}</td></tr>`;
      return;
    }

    tbody.innerHTML = priority
      .map(
        (acc) => `
      <tr>
        <td data-label="${esc(t("th.accountNo"))}" class="mono-num">${esc(formatAcctNo(acc.account_no))}</td>
        <td data-label="${esc(t("th.accountName"))}"><strong>${esc(acc.account_name)}</strong></td>
        <td data-label="${esc(t("th.cycle"))}">${cycleBadge(acc.cycle)}</td>
        <td data-label="${esc(t("th.denomination"))}" class="num">${Engine.formatINR(acc.denomination)}</td>
        <td data-label="${esc(t("th.monthPaid"))}" class="mono-num">${acc.months_paid} / 60</td>
        <td data-label="${esc(t("th.nextDueDate"))}" class="mono-num">${Engine.formatDisplayDate(acc.next_due_date)}</td>
        <td data-label="${esc(t("th.status"))}">${statusBadge(acc)}</td>
        <td data-label="${esc(t("th.quickAction"))}" class="right">
          <button class="btn btn-sm btn-primary" data-pay-id="${acc.id}" type="button">${esc(t("btn.pay"))}</button>
        </td>
      </tr>`
      )
      .join("");
  }

  function getFilteredPending(d) {
    const q = state.pendingSearch.trim().toLowerCase();
    return d.pendingAccounts
      .filter((acc) => {
        if (state.pendingFilter === "overdue" && acc.status !== "overdue") return false;
        if (state.pendingFilter === "01-15" && acc.cycle !== Engine.CYCLE_FIRST_HALF) return false;
        if (state.pendingFilter === "16-END" && acc.cycle !== Engine.CYCLE_SECOND_HALF) return false;
        if (q) {
          return (
            acc.account_name.toLowerCase().includes(q) ||
            acc.account_no.toLowerCase().includes(q)
          );
        }
        return true;
      })
      .sort((a, b) => a.next_due_date.localeCompare(b.next_due_date));
  }

  function renderPendingTab(d) {
    // Sync active filter chip UI
    document.querySelectorAll("#pendingFilterChips .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.filter === state.pendingFilter);
    });

    const rows = getFilteredPending(d);
    const validIds = new Set(rows.map((r) => r.id));
    for (const id of [...state.selectedPendingIds]) {
      if (!validIds.has(id)) state.selectedPendingIds.delete(id);
    }

    const bulkBar = $("bulkBar");
    bulkBar.classList.toggle("hidden", state.selectedPendingIds.size === 0);
    $("bulkSelectedText").innerHTML = t("pending.selectedCount", {
      count: `<strong id="bulkSelectedCount">${state.selectedPendingIds.size}</strong>`,
    });
    const allChecked = rows.length > 0 && rows.every((r) => state.selectedPendingIds.has(r.id));
    $("pendingSelectAll").checked = allChecked;
    const mobileSelectAll = $("pendingSelectAllMobile");
    if (mobileSelectAll) mobileSelectAll.checked = allChecked;

    const tbody = $("pendingTableBody");
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="empty-row">${esc(t("pending.empty"))}</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map(
        (acc) => `
      <tr>
        <td data-label="${esc(t("th.select"))}" class="check-col">
          <input type="checkbox" class="pending-check" data-id="${acc.id}" ${state.selectedPendingIds.has(acc.id) ? "checked" : ""} />
        </td>
        <td data-label="${esc(t("th.accountNo"))}" class="mono-num">${esc(formatAcctNo(acc.account_no))}</td>
        <td data-label="${esc(t("th.accountName"))}"><strong>${esc(acc.account_name)}</strong></td>
        <td data-label="${esc(t("th.cycle"))}">${cycleBadge(acc.cycle)}</td>
        <td data-label="${esc(t("th.denomination"))}" class="num">${Engine.formatINR(acc.denomination)}</td>
        <td data-label="${esc(t("th.paidUpto"))}" class="mono-num">${acc.months_paid} / 60</td>
        <td data-label="${esc(t("th.nextDueDate"))}" class="mono-num">${Engine.formatDisplayDate(acc.next_due_date)}</td>
        <td data-label="${esc(t("th.dueOverdue"))}">${statusBadge(acc)}</td>
        <td data-label="${esc(t("th.pendingAmt"))}" class="num"><strong>${Engine.formatINR(acc.pending_amount)}</strong> <span class="muted-text">(${acc.pending_months}m)</span></td>
        <td data-label="${esc(t("th.action"))}" class="right">
          <button class="btn btn-sm btn-primary" data-pay-id="${acc.id}" type="button">${esc(t("btn.markPaid"))}</button>
        </td>
      </tr>`
      )
      .join("");
  }

  function renderReceivedTab(d) {
    const s = d.summary;
    $("recTotalAll").textContent = Engine.formatINR(s.totalReceivedAll);
    $("recTxnCount").textContent = t("rec.txnCount", { count: d.payments.length });

    const monthInst = d.paymentsThisMonth.reduce((sum, p) => sum + Number(p.installments_paid || 1), 0);
    $("recThisMonth").textContent = Engine.formatINR(s.totalReceivedThisMonth);
    $("recThisMonthSub").textContent = t("rec.thisMonthSub", { count: monthInst });

    $("recAdvanceTotal").textContent = Engine.formatINR(s.totalAdvanceReceived);
    $("recAdvanceCount").textContent = t("rec.advanceCount", { count: s.advanceCount });

    const isLedger = state.receivedView === "ledger";
    $("receivedLedgerWrap").classList.toggle("hidden", !isLedger);
    $("receivedClearedWrap").classList.toggle("hidden", isLedger);
    $("receivedTimelinessFilter").classList.toggle("hidden", !isLedger);

    document.querySelectorAll("#receivedViewSwitch .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.view === state.receivedView);
    });

    const q = state.receivedSearch.trim().toLowerCase();

    if (isLedger) {
      const filtered = d.payments.filter((p) => {
        if (state.receivedTimeliness !== "all" && p.timeliness !== state.receivedTimeliness) return false;
        if (q) {
          return (
            String(p.account_name || "").toLowerCase().includes(q) ||
            String(p.account_no || "").toLowerCase().includes(q)
          );
        }
        return true;
      });

      const tbody = $("receivedLedgerBody");
      if (!filtered.length) {
        tbody.innerHTML = `<tr><td colspan="10" class="empty-row">${esc(t("rec.emptyLedger"))}</td></tr>`;
        return;
      }

      tbody.innerHTML = filtered
        .map((p) => {
          const rangeLabel = p.from_month === p.to_month ? `M${p.to_month}` : `M${p.from_month}–M${p.to_month}`;
          return `
          <tr>
            <td data-label="${esc(t("th.paymentDate"))}" class="mono-num">${Engine.formatDisplayDate(p.payment_date)}</td>
            <td data-label="${esc(t("th.accountNo"))}" class="mono-num">${esc(formatAcctNo(p.account_no))}</td>
            <td data-label="${esc(t("th.accountName"))}"><strong>${esc(p.account_name)}</strong></td>
            <td data-label="${esc(t("th.cycle"))}">${cycleBadge(p.cycle)}</td>
            <td data-label="${esc(t("th.denomination"))}" class="num">${Engine.formatINR(p.denomination)}</td>
            <td data-label="${esc(t("th.installments"))}" class="mono-num">${p.installments_paid} (${rangeLabel}/60)</td>
            <td data-label="${esc(t("th.amountReceived"))}" class="num"><strong>${Engine.formatINR(p.amount_paid)}</strong></td>
            <td data-label="${esc(t("th.newNextDue"))}" class="mono-num">${Engine.formatDisplayDate(p.new_next_due_date)}</td>
            <td data-label="${esc(t("th.timeliness"))}">${timelinessBadge(p.timeliness)}</td>
            <td data-label="${esc(t("th.referenceNote"))}" class="muted-text mono-num">${esc(p.note || "—")}</td>
          </tr>`;
        })
        .join("");
    } else {
      const cleared = d.clearedAccounts.filter((acc) => {
        if (!q) return true;
        return (
          acc.account_name.toLowerCase().includes(q) ||
          acc.account_no.toLowerCase().includes(q)
        );
      });

      const tbody = $("receivedClearedBody");
      if (!cleared.length) {
        tbody.innerHTML = `<tr><td colspan="8" class="empty-row">${esc(t("rec.emptyCleared"))}</td></tr>`;
        return;
      }

      tbody.innerHTML = cleared
        .map(
          (acc) => `
        <tr>
          <td data-label="${esc(t("th.accountNo"))}" class="mono-num">${esc(formatAcctNo(acc.account_no))}</td>
          <td data-label="${esc(t("th.accountName"))}"><strong>${esc(acc.account_name)}</strong></td>
          <td data-label="${esc(t("th.cycle"))}">${cycleBadge(acc.cycle)}</td>
          <td data-label="${esc(t("th.denomination"))}" class="num">${Engine.formatINR(acc.denomination)}</td>
          <td data-label="${esc(t("th.paidUpto"))}" class="mono-num">${acc.months_paid} / 60</td>
          <td data-label="${esc(t("th.totalDeposited"))}" class="num">${Engine.formatINR(acc.total_deposited)}</td>
          <td data-label="${esc(t("th.nextRdDueFull"))}" class="mono-num">${Engine.formatDisplayDate(acc.next_due_date)}</td>
          <td data-label="${esc(t("th.status"))}">${statusBadge(acc)}</td>
        </tr>`
        )
        .join("");
    }
  }

  function getFilteredAllAccounts(d) {
    const q = state.allSearch.trim().toLowerCase();
    return d.allAccounts.filter((acc) => {
      if (state.allStatusFilter !== "all" && acc.status !== state.allStatusFilter) return false;
      if (state.allCycleFilter !== "all" && acc.cycle !== state.allCycleFilter) return false;
      if (q) {
        return (
          acc.account_name.toLowerCase().includes(q) ||
          acc.account_no.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }

  function renderAllAccountsTab(d) {
    document.querySelectorAll("#allStatusChips .chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.status === state.allStatusFilter);
    });
    $("allCycleFilter").value = state.allCycleFilter;

    const rows = getFilteredAllAccounts(d);
    const tbody = $("allTableBody");
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="empty-row">${esc(t("all.empty"))}</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map((acc) => {
        const pct = Math.round((acc.months_paid / Engine.MAX_INSTALLMENTS) * 100);
        const canPay = acc.months_paid < Engine.MAX_INSTALLMENTS;
        return `
        <tr>
          <td data-label="${esc(t("th.accountNo"))}" class="mono-num">${esc(formatAcctNo(acc.account_no))}</td>
          <td data-label="${esc(t("th.accountName"))}"><strong>${esc(acc.account_name)}</strong></td>
          <td data-label="${esc(t("th.cycle"))}">${cycleBadge(acc.cycle)}</td>
          <td data-label="${esc(t("th.denomination"))}" class="num">${Engine.formatINR(acc.denomination)}</td>
          <td data-label="${esc(t("th.progress60"))}">
            <div class="progress-cell">
              <div class="progress-bar mini"><div class="progress-fill" style="width:${pct}%"></div></div>
              <span class="mono-num">${acc.months_paid}/60</span>
            </div>
          </td>
          <td data-label="${esc(t("th.deposited"))}" class="num">${Engine.formatINR(acc.total_deposited)}</td>
          <td data-label="${esc(t("th.nextRdDue"))}" class="mono-num">${acc.status === "matured" ? esc(t("label.completed")) : Engine.formatDisplayDate(acc.next_due_date)}</td>
          <td data-label="${esc(t("th.estMaturity"))}" class="num" title="${esc(t("label.estInterest", { amount: Engine.formatINR(acc.est_interest_earned) }))}">${Engine.formatINR(acc.est_maturity_value)}</td>
          <td data-label="${esc(t("th.status"))}">${statusBadge(acc)}</td>
          <td data-label="${esc(t("th.actions"))}" class="right">
            <div class="action-group">
              ${canPay ? `<button class="btn btn-sm btn-primary" data-pay-id="${acc.id}" type="button">${esc(t("btn.pay"))}</button>` : ""}
              <button class="btn btn-sm btn-ghost" data-edit-id="${acc.id}" type="button">${esc(t("btn.edit"))}</button>
              <button class="btn btn-sm btn-danger-outline" data-delete-id="${acc.id}" type="button">${esc(t("btn.del"))}</button>
            </div>
          </td>
        </tr>`;
      })
      .join("");
  }

  // --- Modals ---
  let modalZCounter = 100;
  function openModal(id) {
    const el = $(id);
    if (!el) return;
    modalZCounter += 1;
    el.style.zIndex = String(modalZCounter);
    el.classList.remove("hidden");
  }

  function closeModal(id) {
    const el = $(id);
    if (!el) return;
    el.classList.add("hidden");
  }

  function openAccountModal(account = null) {
    $("accountForm").reset();
    if (account) {
      $("accountModalTitle").textContent = t("accModal.editTitle");
      $("accFormId").value = account.id;
      $("accFormNo").value = account.account_no;
      $("accFormName").value = account.account_name;
      $("accFormDenom").value = account.denomination;
      $("accFormMonths").value = account.months_paid;
      $("accFormDueDate").value = account.next_due_date;
      $("accFormCycle").value = account.cycle || "auto";
      $("accFormNotes").value = account.notes || "";
    } else {
      $("accountModalTitle").textContent = t("accModal.addTitle");
      $("accFormId").value = "";
      $("accFormDueDate").value = Engine.cycleDueDateForMonth(
        Number(state.refDate.slice(0, 4)),
        Number(state.refDate.slice(5, 7)),
        Engine.CYCLE_FIRST_HALF
      );
      $("accFormCycle").value = "auto";
    }
    openModal("accountModal");
  }

  function updatePayPreview() {
    const id = Number($("payAccId").value);
    const acc = state.distributed.allAccounts.find((a) => a.id === id);
    if (!acc) return;

    const maxRem = Engine.MAX_INSTALLMENTS - acc.months_paid;
    const countInput = $("payCount");
    countInput.max = String(maxRem);
    const count = Math.min(maxRem, Math.max(1, Number(countInput.value) || 1));
    const payDate = $("payDate").value || state.refDate;

    const { updated, paymentRecord } = Engine.applyPayment(acc, count, payDate);
    $("paySummaryBox").innerHTML = `
      <div><span class="muted-text">${esc(t("payModal.amountDue"))}</span><br/><strong>${Engine.formatINR(paymentRecord.amount_paid)}</strong></div>
      <div><span class="muted-text">${esc(t("payModal.timeliness"))}</span><br/>${timelinessBadge(paymentRecord.timeliness)}</div>
      <div><span class="muted-text">${esc(t("payModal.monthsProgress"))}</span><br/><strong class="mono-num">${updated.months_paid} / 60</strong></div>
      <div><span class="muted-text">${esc(t("payModal.newNextDue"))}</span><br/><strong class="mono-num">${updated.months_paid >= 60 ? esc(t("badge.matured")) : Engine.formatDisplayDate(updated.next_due_date)}</strong></div>
    `;
  }

  function openPayModal(accountId) {
    const acc = state.distributed.allAccounts.find((a) => a.id === accountId);
    if (!acc) return;
    if (acc.months_paid >= Engine.MAX_INSTALLMENTS) {
      showToast(t("toast.alreadyMatured"));
      return;
    }
    $("payAccId").value = acc.id;
    $("payModalSub").textContent = `${acc.account_name} · ${formatAcctNo(acc.account_no)} (${Engine.formatINR(acc.denomination)}/mo)`;
    $("payCount").value = String(Math.max(1, acc.pending_months || 1));
    $("payDate").value = state.refDate;
    $("payNote").value = "";
    updatePayPreview();
    openModal("payModal");
  }

  // --- Import Logic ---
  function setImportPreview(res) {
    state.parsedImportRecords = res.records || [];
    const statusEl = $("importParseStatus");
    const previewWrap = $("importPreviewWrap");
    const diagWrap = $("importDiagnosticWrap");
    const diagPre = $("importRawPreview");
    const confirmBtn = $("confirmImportBtn");

    const rawLines = res.raw_preview && res.raw_preview.length ? res.raw_preview : res.skipped_rows || [];
    const hasDiag = rawLines.length > 0 && (!state.parsedImportRecords.length || (res.skipped_rows && res.skipped_rows.length > 0));
    if (hasDiag) {
      diagPre.textContent = rawLines.join("\n");
      diagWrap.classList.remove("hidden");
    } else {
      diagPre.textContent = "";
      diagWrap.classList.add("hidden");
    }

    if (!state.parsedImportRecords.length) {
      previewWrap.classList.add("hidden");
      confirmBtn.disabled = true;
      const engineHint = res.extractor_used ? ` via ${res.extractor_used}` : "";
      statusEl.textContent = t("import.zeroRows", {
        total: res.total_rows_scanned || 0,
        engine: engineHint,
      });
      return;
    }

    const engineHint = res.extractor_used ? ` [${res.extractor_used}]` : "";
    statusEl.textContent = t("import.parsedRows", {
      count: state.parsedImportRecords.length,
      total: res.total_rows_scanned,
      engine: engineHint,
    });
    $("importPreviewCount").textContent = t("import.rowsReady", { count: state.parsedImportRecords.length });
    $("importPreviewBody").innerHTML = state.parsedImportRecords
      .slice(0, 100)
      .map(
        (r) => `
      <tr>
        <td class="mono-num">${esc(formatAcctNo(r.account_no))}</td>
        <td>${esc(r.account_name)}</td>
        <td>${cycleBadge(r.cycle)}</td>
        <td class="num">${Engine.formatINR(r.denomination)}</td>
        <td class="mono-num">${r.months_paid} / 60</td>
        <td class="mono-num">${Engine.formatDisplayDate(r.next_due_date)}</td>
      </tr>`
      )
      .join("");
    previewWrap.classList.remove("hidden");
    confirmBtn.disabled = false;
  }

  async function handleImportFile(file) {
    if (!requireAuthenticated()) return;
    if (!file) return;
    state.parsedImportLabel = file.name || "Master PDF Import";
    $("importParseStatus").textContent = t("import.parsing", { name: file.name });
    $("importDiagnosticWrap").classList.add("hidden");
    try {
      const head = await file.slice(0, 8).text();
      const isPdf =
        file.name.toLowerCase().endsWith(".pdf") ||
        file.type === "application/pdf" ||
        head.startsWith("%PDF");
      if (isPdf) {
        const res = await Connector.parsePdfFile(file);
        setImportPreview(res);
      } else {
        const text = await file.text();
        const res = await Connector.parseText(text);
        setImportPreview(res);
      }
    } catch (err) {
      $("importParseStatus").textContent = `Error: ${err.message}`;
    }
  }

  function buildDemoRecords() {
    const ref = state.refDate;
    const [y, m] = ref.split("-").map(Number);
    const pad2 = (n) => String(n).padStart(2, "0");
    const lastDay = new Date(y, m, 0).getDate();
    const prevM = m === 1 ? 12 : m - 1;
    const prevY = m === 1 ? y - 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    const nextY = m === 12 ? y + 1 : y;
    const advM = ((m + 1) % 12) + 1;
    const advY = m + 2 > 12 ? y + 1 : y;

    return [
      { account_no: "020045123456", account_name: "Ramesh Kumar Sharma", denomination: 1000, months_paid: 18, next_due_date: `${y}-${pad2(m)}-15`, cycle: "01-15" },
      { account_no: "020045129821", account_name: "Priya Verma", denomination: 2500, months_paid: 24, next_due_date: `${y}-${pad2(m)}-${pad2(lastDay)}`, cycle: "16-END" },
      { account_no: "020045134019", account_name: "Amitabh Patel", denomination: 1500, months_paid: 11, next_due_date: `${prevY}-${pad2(prevM)}-15`, cycle: "01-15" },
      { account_no: "020045138211", account_name: "Meera Joshi", denomination: 3000, months_paid: 42, next_due_date: `${prevY}-${pad2(prevM)}-${pad2(new Date(prevY, prevM, 0).getDate())}`, cycle: "16-END" },
      { account_no: "020045147704", account_name: "Sunita Devi", denomination: 2000, months_paid: 32, next_due_date: `${nextY}-${pad2(nextM)}-15`, cycle: "01-15" },
      { account_no: "020045158832", account_name: "Vikram Singh", denomination: 5000, months_paid: 45, next_due_date: `${advY}-${pad2(advM)}-${pad2(new Date(advY, advM, 0).getDate())}`, cycle: "16-END" },
      { account_no: "020045169910", account_name: "Kavita Nair", denomination: 1000, months_paid: 60, next_due_date: `${prevY}-${pad2(prevM)}-15`, cycle: "01-15" },
    ];
  }

  function buildDemoFdRecords() {
    const ref = state.refDate;
    const addDays = (iso, d) => {
      const [y, m, day] = iso.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, day + d));
      return dt.toISOString().slice(0, 10);
    };
    return [
      { fd_no: "FD-2025-8801", holder_name: "Ramesh Kumar Sharma", bank_branch: "India Post TD", principal_amount: 100000, interest_rate: 7.5, compounding: "quarterly", payout_type: "cumulative", tenure_months: 12, start_date: addDays(ref, -355), maturity_date: addDays(ref, 10), nominee: "Sunita Sharma", auto_renew: true, status: "active" },
      { fd_no: "FD-2024-4412", holder_name: "Priya Verma", bank_branch: "SBI Main Branch", principal_amount: 250000, interest_rate: 7.1, compounding: "quarterly", payout_type: "cumulative", tenure_months: 24, start_date: addDays(ref, -735), maturity_date: addDays(ref, -5), nominee: "Anil Verma", auto_renew: false, status: "active" },
      { fd_no: "FD-2026-9104", holder_name: "Amitabh Patel", bank_branch: "HDFC Bank", principal_amount: 150000, interest_rate: 7.25, compounding: "quarterly", payout_type: "cumulative", tenure_months: 36, start_date: addDays(ref, -120), maturity_date: addDays(ref, 975), nominee: "Meera Patel", auto_renew: true, status: "active" },
      { fd_no: "FD-2023-3309", holder_name: "Kavita Nair", bank_branch: "Post Office MIS/TD", principal_amount: 80000, interest_rate: 7.4, compounding: "quarterly", payout_type: "quarterly_payout", tenure_months: 36, start_date: addDays(ref, -1100), maturity_date: addDays(ref, -5), status: "renewed" },
    ];
  }

  async function loadDemoDataset() {
    if (AppLock.isAuthenticated()) {
      showToast(t("auth.loginRequiredToast"));
      return;
    }
    if (!shouldShowFirstTimeSampleOptions()) {
      requireAuthenticated();
      return;
    }
    enterDemoMode();
    closeModal("importModal");
  }

  // --- CSV / JSON Exports ---
  function downloadBlob(filename, content, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function toCsvCell(val) {
    const s = String(val ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportAccountsCsv(accounts, filename) {
    const headers = [
      "Account No",
      "Account Name",
      "Cycle",
      "Denomination",
      "Month Paid Upto",
      "Remaining Months",
      "Next RD Installment Due Date",
      "Total Deposited",
      "Status",
    ];
    const lines = [headers.join(",")];
    for (const a of accounts) {
      lines.push(
        [
          formatAcctNo(a.account_no),
          a.account_name,
          a.cycle,
          a.denomination,
          a.months_paid,
          a.remaining_months,
          a.next_due_date,
          a.total_deposited,
          a.status_label,
        ]
          .map(toCsvCell)
          .join(",")
      );
    }
    downloadBlob(filename, lines.join("\n"), "text/csv;charset=utf-8");
  }

  function exportPaymentsCsv(payments, filename) {
    const headers = [
      "Payment Date",
      "Account No",
      "Account Name",
      "Cycle",
      "Denomination",
      "Installments Paid",
      "Amount Received",
      "From Month",
      "To Month",
      "New Next Due Date",
      "Timeliness",
    ];
    const lines = [headers.join(",")];
    for (const p of payments) {
      lines.push(
        [
          p.payment_date,
          formatAcctNo(p.account_no),
          p.account_name,
          p.cycle,
          p.denomination,
          p.installments_paid,
          p.amount_paid,
          p.from_month,
          p.to_month,
          p.new_next_due_date,
          p.timeliness,
        ]
          .map(toCsvCell)
          .join(",")
      );
    }
    downloadBlob(filename, lines.join("\n"), "text/csv;charset=utf-8");
  }

  // --- Event Binding ---
  function bindEvents() {
    // Module Switcher (RD vs FD)
    $("modBtnRd").addEventListener("click", () => switchModule("rd"));
    $("modBtnFd").addEventListener("click", () => switchModule("fd"));

    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    // Language & Theme switchers
    $("langEnBtn").addEventListener("click", () => {
      if (state.lang === "en") return;
      switchLanguage("en");
      showToast(t("toast.langSwitched"));
    });
    $("langHiBtn").addEventListener("click", () => {
      if (state.lang === "hi") return;
      switchLanguage("hi");
      showToast(t("toast.langSwitched"));
    });

    $("themeToggleBtn").addEventListener("click", () => {
      const next = state.theme === "dark" ? "light" : "dark";
      applyTheme(next);
      showToast(next === "dark" ? t("toast.themeNight") : t("toast.themeDay"));
    });

    // Mask toggle
    $("maskToggleBtn").addEventListener("click", () => {
      state.maskEnabled = !state.maskEnabled;
      localStorage.setItem(MASK_PREF_KEY, String(state.maskEnabled));
      renderAll();
      showToast(state.maskEnabled ? t("toast.masked") : t("toast.unmasked"));
    });

    // Reference date
    $("refDateInput").value = state.refDate;
    $("refDateInput").addEventListener("change", (e) => {
      state.refDate = e.target.value || Engine.todayISO();
      rebuildDistribution();
      renderAll();
    });

    // Dashboard jump buttons
    document.querySelectorAll("[data-jump-pending]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.pendingFilter = btn.dataset.jumpPending;
        switchTab("pending");
        renderPendingTab(state.distributed);
      });
    });

    document.querySelectorAll("[data-jump-all]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.allStatusFilter = btn.dataset.jumpAll;
        switchTab("all");
        renderAllAccountsTab(state.distributed);
      });
    });

    // Pending tab filters & bulk
    $("pendingFilterChips").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      state.pendingFilter = chip.dataset.filter;
      state.selectedPendingIds.clear();
      renderPendingTab(state.distributed);
    });

    $("pendingSearch").addEventListener("input", (e) => {
      state.pendingSearch = e.target.value;
      renderPendingTab(state.distributed);
    });

    const toggleSelectAllPending = (checked) => {
      const rows = getFilteredPending(state.distributed);
      if (checked) {
        rows.forEach((r) => state.selectedPendingIds.add(r.id));
      } else {
        state.selectedPendingIds.clear();
      }
      renderPendingTab(state.distributed);
    };

    $("pendingSelectAll").addEventListener("change", (e) => {
      toggleSelectAllPending(e.target.checked);
    });
    if ($("pendingSelectAllMobile")) {
      $("pendingSelectAllMobile").addEventListener("change", (e) => {
        toggleSelectAllPending(e.target.checked);
      });
    }

    $("pendingTableBody").addEventListener("change", (e) => {
      const cb = e.target.closest(".pending-check");
      if (!cb) return;
      const id = Number(cb.dataset.id);
      if (cb.checked) state.selectedPendingIds.add(id);
      else state.selectedPendingIds.delete(id);
      renderPendingTab(state.distributed);
    });

    $("bulkClearBtn").addEventListener("click", () => {
      state.selectedPendingIds.clear();
      renderPendingTab(state.distributed);
    });

    $("bulkPayBtn").addEventListener("click", async () => {
      if (!requireAuthenticated()) return;
      const ids = [...state.selectedPendingIds];
      if (!ids.length) return;
      const res = await Connector.bulkPay(ids, 1, state.refDate, "Bulk collection", state.refDate);
      state.selectedPendingIds.clear();
      await refreshData();
      showToast(t("toast.bulkPaid", { count: res.processed }));
    });

    // Received tab
    $("receivedViewSwitch").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      state.receivedView = chip.dataset.view;
      renderReceivedTab(state.distributed);
    });

    $("receivedTimelinessFilter").addEventListener("change", (e) => {
      state.receivedTimeliness = e.target.value;
      renderReceivedTab(state.distributed);
    });

    $("receivedSearch").addEventListener("input", (e) => {
      state.receivedSearch = e.target.value;
      renderReceivedTab(state.distributed);
    });

    // All Accounts tab
    $("allStatusChips").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      state.allStatusFilter = chip.dataset.status;
      renderAllAccountsTab(state.distributed);
    });

    $("allCycleFilter").addEventListener("change", (e) => {
      state.allCycleFilter = e.target.value;
      renderAllAccountsTab(state.distributed);
    });

    $("allSearch").addEventListener("input", (e) => {
      state.allSearch = e.target.value;
      renderAllAccountsTab(state.distributed);
    });

    // Delegated Pay / Edit / Delete buttons across tables
    document.body.addEventListener("click", async (e) => {
      const payBtn = e.target.closest("[data-pay-id]");
      if (payBtn) {
        if (!requireAuthenticated()) return;
        openPayModal(Number(payBtn.dataset.payId));
        return;
      }

      const editBtn = e.target.closest("[data-edit-id]");
      if (editBtn) {
        if (!requireAuthenticated()) return;
        const acc = state.distributed.allAccounts.find((a) => a.id === Number(editBtn.dataset.editId));
        if (acc) openAccountModal(acc);
        return;
      }

      const delBtn = e.target.closest("[data-delete-id]");
      if (delBtn) {
        if (!requireDestructivePermission()) return;
        const id = Number(delBtn.dataset.deleteId);
        const acc = state.distributed.allAccounts.find((a) => a.id === id);
        if (acc && confirm(t("confirm.deleteAccount", { name: acc.account_name, no: formatAcctNo(acc.account_no) }))) {
          await Connector.deleteAccount(id);
          await AppLock.logAudit("rd_account_deleted", acc.account_no, acc.account_name);
          await refreshData();
          showToast(t("toast.accDeleted"));
        }
        return;
      }

      const closeBtn = e.target.closest("[data-close-modal]");
      if (closeBtn) {
        closeModal(closeBtn.dataset.closeModal);
      }
    });

    // Account Add/Edit Modal
    $("openAddModalBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      openAccountModal();
    });
    $("accountForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!requireAuthenticated()) return;
      const idVal = $("accFormId").value;
      const cycleVal = $("accFormCycle").value;
      const dueDate = $("accFormDueDate").value;
      const payload = {
        id: idVal ? Number(idVal) : undefined,
        account_no: $("accFormNo").value.trim(),
        account_name: $("accFormName").value.trim(),
        denomination: Number($("accFormDenom").value),
        months_paid: Number($("accFormMonths").value),
        next_due_date: dueDate,
        cycle: cycleVal === "auto" ? Engine.inferCycle(dueDate) : cycleVal,
        notes: $("accFormNotes").value.trim(),
      };
      await Connector.upsertAccount(payload, state.refDate);
      closeModal("accountModal");
      await refreshData();
      if (!$("lotsModal").classList.contains("hidden")) {
        renderLotsList();
        if (state.inspectedLotId) await inspectLot(state.inspectedLotId);
      }
      showToast(idVal ? t("toast.accUpdated") : t("toast.accAdded"));
    });

    // Pay Modal
    $("payCount").addEventListener("input", updatePayPreview);
    $("payDate").addEventListener("change", updatePayPreview);
    $("payForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!requireAuthenticated()) return;
      const id = Number($("payAccId").value);
      const count = Number($("payCount").value);
      const payDate = $("payDate").value;
      const note = $("payNote").value;
      await Connector.recordPayment(id, count, payDate, note, state.refDate);
      closeModal("payModal");
      await refreshData();
      showToast(t("toast.payRecorded"));
    });

    // Import Modal
    const openImport = () => {
      if (!requireAuthenticated()) return;
      state.parsedImportRecords = [];
      $("importPreviewWrap").classList.add("hidden");
      $("importDiagnosticWrap").classList.add("hidden");
      $("confirmImportBtn").disabled = true;
      $("importParseStatus").textContent = "";
      $("pasteImportText").value = "";
      updateSampleOptionsVisibility();
      openModal("importModal");
    };
    $("copyRawToPasteBtn").addEventListener("click", async () => {
      const rawText = $("importRawPreview").textContent || "";
      $("pasteImportText").value = rawText;
      const res = await Connector.parseText(rawText);
      setImportPreview(res);
      showToast(t("toast.rawCopied"));
    });
    $("openImportBtn").addEventListener("click", openImport);
    $("heroImportBtn").addEventListener("click", openImport);

    $("browseFileBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      $("fileImportInput").click();
    });
    $("fileImportInput").addEventListener("change", (e) => {
      handleImportFile(e.target.files[0]);
      e.target.value = "";
    });

    const dz = $("dropzone");
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      if (e.dataTransfer.files.length) handleImportFile(e.dataTransfer.files[0]);
    });

    $("parsePastedBtn").addEventListener("click", async () => {
      if (!requireAuthenticated()) return;
      state.parsedImportLabel = "Pasted Master Data";
      const text = $("pasteImportText").value;
      const res = await Connector.parseText(text);
      setImportPreview(res);
    });

    $("confirmImportBtn").addEventListener("click", async () => {
      if (!requireAuthenticated()) return;
      if (!state.parsedImportRecords.length) return;
      const mode = document.querySelector('input[name="importMode"]:checked').value;
      const res = await Connector.importAccounts(state.parsedImportRecords, mode, state.refDate, state.parsedImportLabel);
      await AppLock.logAudit("rd_import", state.parsedImportLabel, `${res.imported} imported (${mode})`);
      closeModal("importModal");
      await refreshData();
      showToast(t("toast.imported", { count: res.imported }));
    });

    const dlSamplePdf = () => {
      const blob = PdfParser.generateSamplePdfBlob(state.refDate);
      downloadBlob("sample_rd_schedule.pdf", blob, "application/pdf");
      showToast(t("toast.samplePdf"));
    };
    $("downloadSamplePdfBtn").addEventListener("click", dlSamplePdf);
    $("heroSamplePdfBtn").addEventListener("click", dlSamplePdf);
    $("loadDemoDataBtn").addEventListener("click", loadDemoDataset);
    $("heroDemoBtn").addEventListener("click", loadDemoDataset);

    // Paid Installments Update Modal
    function setPaidUpdatePreview(res) {
      state.parsedPaidUpdates = res.updates || [];
      const statusEl = $("paidParseStatus");
      const previewWrap = $("paidPreviewWrap");
      const diagWrap = $("paidDiagnosticWrap");
      const diagPre = $("paidRawPreview");
      const confirmBtn = $("confirmPaidUpdateBtn");

      const rawLines = res.raw_preview || [];
      if (!state.parsedPaidUpdates.length && rawLines.length) {
        diagPre.textContent = rawLines.join("\n");
        diagWrap.classList.remove("hidden");
      } else {
        diagPre.textContent = "";
        diagWrap.classList.add("hidden");
      }

      if (!state.parsedPaidUpdates.length) {
        previewWrap.classList.add("hidden");
        confirmBtn.disabled = true;
        statusEl.textContent = t("paidModal.zeroRows", { total: res.total_rows_scanned || 0 });
        return;
      }

      const accMap = new Map(state.rawAccounts.map((a) => [a.account_no, a]));
      const dupSet = new Set(
        state.payments.map((p) => `${p.account_no}|${p.payment_date}|${Math.round(Number(p.amount_paid || 0) * 100)}`)
      );
      const createMissing = $("paidCreateMissing").checked;
      const skipDup = $("paidSkipDuplicates").checked;

      let readyCount = 0;
      const rowsHtml = state.parsedPaidUpdates
        .slice(0, 150)
        .map((u) => {
          const existing = accMap.get(u.account_no);
          const payDate = u.payment_date || state.refDate;
          const denom = existing ? Number(existing.denomination) : Number(u.denomination || 0);
          const count = Math.max(1, Number(u.installments_paid || 1));
          const amt = u.total_deposit || denom * count;
          const isDup = dupSet.has(`${u.account_no}|${payDate}|${Math.round(denom * count * 100)}`);

          let matchBadge;
          if (u.is_success === false) {
            matchBadge = `<span class="pill pill-danger">${esc(t("paidModal.skipStatus", { status: u.status }))}</span>`;
          } else if (skipDup && isDup) {
            matchBadge = `<span class="pill">${esc(t("paidModal.dupSkip"))}</span>`;
          } else if (existing) {
            const nextMo = Math.min(60, Number(existing.months_paid) + count);
            matchBadge = `<span class="pill pill-ok">${esc(t("paidModal.match", { from: existing.months_paid, to: nextMo }))}</span>`;
            readyCount++;
          } else if (createMissing) {
            matchBadge = `<span class="pill pill-indigo">${esc(t("paidModal.createPay"))}</span>`;
            readyCount++;
          } else {
            matchBadge = `<span class="pill pill-warn">${esc(t("paidModal.notInMaster"))}</span>`;
          }

          return `
          <tr>
            <td class="mono-num">${esc(formatAcctNo(u.account_no))}</td>
            <td>${esc(u.account_name)}</td>
            <td class="num">${Engine.formatINR(amt)}</td>
            <td class="mono-num">+${count}</td>
            <td class="mono-num">${Engine.formatDisplayDate(payDate)}</td>
            <td class="mono-num">${esc(u.aslaas_no || "—")}</td>
            <td>${matchBadge}</td>
          </tr>`;
        })
        .join("");

      const engineHint = res.extractor_used ? ` [${res.extractor_used}]` : "";
      statusEl.textContent = t("paidModal.detected", {
        count: state.parsedPaidUpdates.length,
        engine: engineHint,
      });
      $("paidPreviewCount").textContent = t("paidModal.readyCount", {
        ready: readyCount,
        total: state.parsedPaidUpdates.length,
      });
      $("paidPreviewBody").innerHTML = rowsHtml;
      previewWrap.classList.remove("hidden");
      confirmBtn.disabled = state.parsedPaidUpdates.length === 0;
    }

    async function handlePaidFile(file) {
      if (!requireAuthenticated()) return;
      if (!file) return;
      state.parsedPaidLabel = file.name || "Paid Update Lot";
      $("paidParseStatus").textContent = t("import.parsing", { name: file.name });
      $("paidDiagnosticWrap").classList.add("hidden");
      try {
        const head = await file.slice(0, 8).text();
        const isPdf =
          file.name.toLowerCase().endsWith(".pdf") ||
          file.type === "application/pdf" ||
          head.startsWith("%PDF");
        const res = isPdf ? await Connector.parsePaidPdfFile(file) : await Connector.parsePaidText(await file.text());
        setPaidUpdatePreview(res);
      } catch (err) {
        $("paidParseStatus").textContent = `Error: ${err.message}`;
      }
    }

    const openPaidModal = () => {
      if (!requireAuthenticated()) return;
      state.parsedPaidUpdates = [];
      $("paidPreviewWrap").classList.add("hidden");
      $("paidDiagnosticWrap").classList.add("hidden");
      $("confirmPaidUpdateBtn").disabled = true;
      $("paidParseStatus").textContent = "";
      $("paidPasteText").value = "";
      openModal("paidUpdateModal");
    };
    $("openPaidUpdateBtn").addEventListener("click", openPaidModal);
    $("pendingPaidUploadBtn").addEventListener("click", openPaidModal);

    $("paidBrowseBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      $("paidFileInput").click();
    });
    $("paidFileInput").addEventListener("change", (e) => {
      handlePaidFile(e.target.files[0]);
      e.target.value = "";
    });

    const pdz = $("paidDropzone");
    pdz.addEventListener("dragover", (e) => {
      e.preventDefault();
      pdz.classList.add("dragover");
    });
    pdz.addEventListener("dragleave", () => pdz.classList.remove("dragover"));
    pdz.addEventListener("drop", (e) => {
      e.preventDefault();
      pdz.classList.remove("dragover");
      if (e.dataTransfer.files.length) handlePaidFile(e.dataTransfer.files[0]);
    });

    $("paidParseTextBtn").addEventListener("click", async () => {
      if (!requireAuthenticated()) return;
      state.parsedPaidLabel = "Pasted Paid Lot";
      const res = await Connector.parsePaidText($("paidPasteText").value);
      setPaidUpdatePreview(res);
    });

    $("paidSkipDuplicates").addEventListener("change", () => {
      if (state.parsedPaidUpdates.length) setPaidUpdatePreview({ updates: state.parsedPaidUpdates });
    });
    $("paidCreateMissing").addEventListener("change", () => {
      if (state.parsedPaidUpdates.length) setPaidUpdatePreview({ updates: state.parsedPaidUpdates });
    });

    $("confirmPaidUpdateBtn").addEventListener("click", async () => {
      if (!requireAuthenticated()) return;
      if (!state.parsedPaidUpdates.length) return;
      const res = await Connector.applyPaidUpdates(
        state.parsedPaidUpdates,
        {
          createMissing: $("paidCreateMissing").checked,
          skipDuplicates: $("paidSkipDuplicates").checked,
          label: state.parsedPaidLabel,
        },
        state.refDate
      );
      closeModal("paidUpdateModal");
      await AppLock.logAudit("rd_paid_update", state.parsedPaidLabel, `${res.applied} applied`);
      await refreshData();
      showToast(
        t("toast.paidApplied", { applied: res.applied }) +
          (res.skipped_duplicate ? t("toast.dupSkipped", { count: res.skipped_duplicate }) : "") +
          (res.skipped_missing ? t("toast.notInMasterSkipped", { count: res.skipped_missing }) : "")
      );
    });

    // Lots History & Rollback Modal
    function renderLotsList() {
      const tbody = $("lotsListBody");
      if (!state.lots.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="empty-row">${esc(t("lotsModal.empty"))}</td></tr>`;
        $("lotInspectorWrap").classList.add("hidden");
        return;
      }
      tbody.innerHTML = state.lots
        .map((lot) => {
          const isPaid = lot.lot_type === "paid_update";
          const pill = isPaid
            ? `<span class="pill pill-indigo">${esc(t("lot.typePaid"))}</span>`
            : `<span class="pill pill-blue">${esc(t("lot.typeMaster"))}</span>`;
          return `
          <tr>
            <td class="mono-num">${esc(formatLotTimestamp(lot.uploaded_at))}</td>
            <td>${pill}</td>
            <td><strong>${esc(lot.label)}</strong></td>
            <td class="mono-num">${lot.record_count}</td>
            <td class="num">${Engine.formatINR(lot.total_amount)}</td>
            <td class="right">
              <div class="action-group">
                <button class="btn btn-sm btn-secondary" data-inspect-lot="${lot.id}" type="button">${esc(t("btn.checkEdit"))}</button>
                <button class="btn btn-sm btn-danger-outline" data-delete-lot="${lot.id}" type="button">${esc(t("btn.deleteLot"))}</button>
              </div>
            </td>
          </tr>`;
        })
        .join("");
    }

    async function inspectLot(lotId) {
      state.inspectedLotId = lotId;
      const lot = await Connector.getLotDetails(lotId, state.refDate);
      const wrap = $("lotInspectorWrap");
      const head = $("lotInspectorHead");
      const body = $("lotInspectorBody");
      $("lotInspectorTitle").textContent = t("lotsModal.rowsTitle", { label: lot.label, count: lot.items.length });
      $("lotInspectorSub").textContent = formatLotTimestamp(lot.uploaded_at);

      if (!lot.items.length) {
        head.innerHTML = "";
        body.innerHTML = `<tr><td class="empty-row">${esc(t("lotsModal.emptyItems"))}</td></tr>`;
        wrap.classList.remove("hidden");
        return;
      }

      if (lot.lot_type === "paid_update") {
        head.innerHTML = `
          <tr>
            <th>${esc(t("th.accountNo"))}</th>
            <th>${esc(t("th.accountName"))}</th>
            <th>${esc(t("th.instShort"))}</th>
            <th class="num">${esc(t("th.amount"))}</th>
            <th>${esc(t("th.paidDate"))}</th>
            <th>${esc(t("th.referenceNote"))}</th>
            <th class="right">${esc(t("th.actions"))}</th>
          </tr>`;
        body.innerHTML = lot.items
          .map(
            (p) => `
          <tr>
            <td class="mono-num">${esc(formatAcctNo(p.account_no))}</td>
            <td>${esc(p.account_name)}</td>
            <td class="mono-num">${p.installments_paid} (M${p.to_month}/60)</td>
            <td class="num">${Engine.formatINR(p.amount_paid)}</td>
            <td class="mono-num">${Engine.formatDisplayDate(p.payment_date)}</td>
            <td class="mono-num muted-text">${esc(p.note || "—")}</td>
            <td class="right">
              <div class="action-group">
                <button class="btn btn-sm btn-ghost" data-edit-pay="${p.id}" type="button">${esc(t("btn.edit"))}</button>
                <button class="btn btn-sm btn-danger-outline" data-revert-pay="${p.id}" type="button">${esc(t("btn.revert"))}</button>
              </div>
            </td>
          </tr>`
          )
          .join("");
      } else {
        head.innerHTML = `
          <tr>
            <th>${esc(t("th.accountNo"))}</th>
            <th>${esc(t("th.accountName"))}</th>
            <th class="num">${esc(t("th.denomination"))}</th>
            <th>${esc(t("th.paidUpto"))}</th>
            <th>${esc(t("th.nextDueDate"))}</th>
            <th class="right">${esc(t("th.action"))}</th>
          </tr>`;
        body.innerHTML = lot.items
          .map(
            (a) => `
          <tr>
            <td class="mono-num">${esc(formatAcctNo(a.account_no))}</td>
            <td>${esc(a.account_name)}</td>
            <td class="num">${Engine.formatINR(a.denomination)}</td>
            <td class="mono-num">${a.months_paid} / 60</td>
            <td class="mono-num">${Engine.formatDisplayDate(a.next_due_date)}</td>
            <td class="right">
              <button class="btn btn-sm btn-ghost" data-edit-id="${a.id}" type="button">${esc(t("btn.edit"))}</button>
            </td>
          </tr>`
          )
          .join("");
      }
      wrap.classList.remove("hidden");
    }

    async function openLotsModal(autoInspectId = null) {
      renderLotsList();
      $("lotInspectorWrap").classList.add("hidden");
      openModal("lotsModal");
      if (autoInspectId) {
        await inspectLot(autoInspectId);
      }
    }

    async function handleDeleteLot(lotId) {
      if (!requireDestructivePermission()) return;
      const lot = state.lots.find((l) => l.id === lotId);
      const label = lot ? lot.label : `Lot #${lotId}`;
      if (!confirm(t("confirm.deleteLot", { label }))) return;
      const res = await Connector.deleteLot(lotId);
      await AppLock.logAudit("lot_deleted", label, `Reverted ${res.reverted} record(s)`);
      await refreshData();
      renderLotsList();
      $("lotInspectorWrap").classList.add("hidden");
      showToast(t("toast.lotDeleted", { count: res.reverted }));
    }

    $("lotsListBody").addEventListener("rerender-lots", async () => {
      renderLotsList();
      if (state.inspectedLotId) await inspectLot(state.inspectedLotId);
    });

    $("openLotsBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      openLotsModal(state.lots[0]?.id || null);
    });
    $("latestLotInspectBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      if (state.lots[0]) openLotsModal(state.lots[0].id);
    });
    $("latestLotDeleteBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      if (state.lots[0]) handleDeleteLot(state.lots[0].id);
    });

    $("lotsListBody").addEventListener("click", async (e) => {
      const inspBtn = e.target.closest("[data-inspect-lot]");
      if (inspBtn) {
        await inspectLot(Number(inspBtn.dataset.inspectLot));
        return;
      }
      const delLotBtn = e.target.closest("[data-delete-lot]");
      if (delLotBtn) {
        await handleDeleteLot(Number(delLotBtn.dataset.deleteLot));
      }
    });

    $("lotInspectorBody").addEventListener("click", async (e) => {
      const editPayBtn = e.target.closest("[data-edit-pay]");
      if (editPayBtn) {
        const payId = Number(editPayBtn.dataset.editPay);
        const pay = state.payments.find((p) => p.id === payId);
        if (pay) {
          $("editPayId").value = pay.id;
          $("editPaymentSub").textContent = `${pay.account_name} · ${formatAcctNo(pay.account_no)}`;
          $("editPayCount").value = pay.installments_paid;
          $("editPayDate").value = pay.payment_date;
          $("editPayNote").value = pay.note || "";
          openModal("editPaymentModal");
        }
        return;
      }
      const revPayBtn = e.target.closest("[data-revert-pay]");
      if (revPayBtn) {
        if (!requireDestructivePermission()) return;
        const payId = Number(revPayBtn.dataset.revertPay);
        if (!confirm(t("confirm.revertPay"))) return;
        await Connector.revertDeletePayment(payId);
        await AppLock.logAudit("payment_reverted", String(payId), "Payment reverted from lot inspector");
        await refreshData();
        renderLotsList();
        if (state.inspectedLotId) await inspectLot(state.inspectedLotId);
        showToast(t("toast.payReverted"));
      }
    });

    $("editPaymentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const payId = Number($("editPayId").value);
      await Connector.updatePayment(
        payId,
        {
          installmentsCount: Number($("editPayCount").value),
          paymentDate: $("editPayDate").value,
          note: $("editPayNote").value,
        },
        state.refDate
      );
      closeModal("editPaymentModal");
      await refreshData();
      renderLotsList();
      if (state.inspectedLotId) await inspectLot(state.inspectedLotId);
      showToast(t("toast.payUpdated"));
    });

    // Security & App Lock (Multi-User)
    let secBioStatus = { supported: false, ipBlocked: false, reason: "" };
    let secAddingNew = false;

    function syncSecurityFormMode(rawUserId, resetInputs = false) {
      const normId = String(rawUserId || "").trim().toLowerCase();
      const targetUser = AppLock.getUser(normId);
      const isExisting = Boolean(targetUser) && !secAddingNew;
      const isAdmin = !AppLock.isEnabled() || AppLock.isAdmin();
      const bioSupported = secBioStatus.supported;
      const bioRegisteredHere = isExisting ? AppLock.hasBiometric(targetUser.userId) : false;
      const bioAnyForUser = isExisting ? AppLock.hasAnySyncedBiometric(targetUser.userId) : false;

      if (resetInputs) {
        $("secDisplayNameInput").value = targetUser ? (targetUser.displayName || "") : "";
        $("secCurrentPasswordInput").value = "";
        $("secPasswordInput").value = "";
        $("secPasswordConfirm").value = "";
        $("secRecoveryQuestion").value = targetUser ? (targetUser.recoveryQuestion || "") : "";
        $("secRecoveryAnswer").value = "";
      }

      const catEl = $("secCategorySelect");
      const catWrap = $("secCategoryWrap");
      if (catEl) {
        catEl.value = targetUser ? targetUser.role : "user";
        catEl.disabled = AppLock.isEnabled() && !isAdmin;
      }
      if (catWrap) {
        catWrap.classList.toggle("hidden", AppLock.isEnabled() && !isAdmin);
      }

      $("secCurrentPasswordWrap").classList.toggle("hidden", !isExisting);
      $("secCurrentPasswordInput").required = isExisting;
      $("secNewPasswordLabel").textContent = isExisting ? t("sec.newPwd") : t("sec.appPwd");
      $("secPasswordInput").required = !isExisting;
      $("secPasswordConfirm").required = !isExisting;
      $("secSubmitBtn").textContent = isExisting
        ? t("sec.updatePwdRec")
        : (AppLock.isEnabled() ? t("sec.saveNewUser") : t("sec.saveEnable"));

      $("secRemoveBioBtn").classList.toggle("hidden", !bioAnyForUser);
      $("secRegisterBioBtn").textContent = bioRegisteredHere ? t("sec.reRegBio") : t("sec.addBio");
      $("secRegisterBioBtn").disabled = !bioSupported;
      if (!bioSupported && secBioStatus.reason) {
        $("secRegisterBioBtn").title = secBioStatus.reason;
      }

      document.querySelectorAll("#secUsersList .user-row-item").forEach((el) => {
        el.classList.toggle("active", el.dataset.userId === normId);
      });
    }

    function renderSecurityUsersList(selectedUserId) {
      const users = AppLock.getUsers();
      const wrap = $("secUsersWrap");
      const listEl = $("secUsersList");
      const isAdmin = AppLock.isAdmin();
      const addNewBtn = $("secAddNewUserBtn");
      const openAdminBtn = $("secOpenAdminBtn");
      if (!wrap || !listEl) return;
      if (addNewBtn) addNewBtn.classList.toggle("hidden", AppLock.isEnabled() && !isAdmin);
      if (openAdminBtn) openAdminBtn.classList.toggle("hidden", !isAdmin);
      if (AppLock.isEnabled() && !isAdmin) {
        wrap.classList.add("hidden");
        return;
      }
      wrap.classList.remove("hidden");
      if (!users.length) {
        listEl.innerHTML = `<p class="muted-text" style="margin:2px 0;">${esc(t("sec.usersEmpty"))}</p>`;
        return;
      }
      const activeId = AppLock.getCurrentUserId();
      listEl.innerHTML = users
        .map((u) => {
          const fpCount = (u.webauthnCredentials || []).length;
          const isCur = u.userId === activeId;
          const isSel = u.userId === selectedUserId;
          return `
          <div class="user-row-item ${isSel ? "active" : ""}" data-user-id="${esc(u.userId)}">
            <div class="user-row-meta">
              <strong class="mono-num">${esc(u.userId)}</strong>
              ${u.displayName && u.displayName !== u.userId ? `<span class="muted-text">(${esc(u.displayName)})</span>` : ""}
              <span class="pill ${u.role === "admin" ? "pill-blue" : ""}">${esc(u.role === "admin" ? "Admin" : "User")}</span>
              ${u.disabled ? `<span class="pill pill-danger">${esc(t("admin.statusSuspended"))}</span>` : ""}
              ${isCur ? `<span class="pill pill-ok">${esc(t("ctrl.signedInUser", { user: u.userId }))}</span>` : ""}
              ${fpCount > 0 ? `<span class="pill pill-indigo">${esc(t("sec.bioCountShort", { count: fpCount }))}</span>` : ""}
            </div>
            <div class="action-group">
              <button class="btn btn-sm btn-ghost" data-select-sec-user="${esc(u.userId)}" type="button">${esc(t("btn.edit"))}</button>
              ${users.length > 1 ? `<button class="btn btn-sm btn-danger-outline" data-remove-sec-user="${esc(u.userId)}" type="button">${esc(t("btn.del"))}</button>` : ""}
            </div>
          </div>`;
        })
        .join("");
    }

    async function openSecurityModal(selectedUserId = null) {
      secAddingNew = false;
      await AppLock.syncFromServer({ lockIfNewlyEnabled: false });
      const enabled = AppLock.isEnabled();
      const isAdmin = !enabled || AppLock.isAdmin();
      const users = AppLock.getUsers();
      const bioCount = AppLock.getBiometricCount();
      const bioAnySynced = AppLock.hasAnySyncedBiometric();
      secBioStatus = await AppLock.getBiometricStatus();

      const targetId = isAdmin
        ? (selectedUserId || AppLock.getCurrentUserId() || (users[0] && users[0].userId) || "admin")
        : AppLock.getCurrentUserId();
      $("secUserIdInput").value = targetId;
      $("secUserIdInput").readOnly = enabled && !isAdmin;
      $("secValidationMsg").classList.add("hidden");
      $("secRecoveryKeyBox").classList.add("hidden");

      const ipBox = $("secIpSwitchBox");
      if (ipBox) {
        ipBox.classList.toggle("hidden", !secBioStatus.ipBlocked);
        if (secBioStatus.localhostUrl) {
          $("secLocalhostLink").href = secBioStatus.localhostUrl;
        }
      }

      $("secDisableLockBtn").classList.toggle("hidden", !enabled || !isAdmin);
      renderSecurityUsersList(targetId);
      syncSecurityFormMode(targetId, true);

      const bioStateText = bioAnySynced
        ? `<span class="pill pill-indigo">${esc(t("sec.registeredCount", { count: bioCount }))}</span>`
        : (secBioStatus.supported ? esc(t("sec.available")) : (secBioStatus.ipBlocked ? `<span class="pill pill-warn">${esc(t("sec.needsLocalhost"))}</span>` : esc(t("sec.unavailable"))));

      const lockState = enabled ? `<span class="pill pill-ok">${esc(t("sec.enabled"))}</span>` : `<span class="pill">${esc(t("sec.off"))}</span>`;
      const userCountText = esc(t("sec.userCount", { count: users.length }));

      $("securityStatusBox").innerHTML = !isAdmin
        ? `<div>${esc(t("sec.selfProfileOnly"))}</div>`
        : `
        <div>${t("sec.statusLine", { lockState, userCount: userCountText, bioState: bioStateText })}</div>
        <div class="muted-text" style="margin-top:4px;">${t("sec.statusIdle")}</div>
      `;
      openModal("securityModal");
    }

    $("secUserIdInput").addEventListener("input", (e) => {
      syncSecurityFormMode(e.target.value, false);
    });

    $("secAddNewUserBtn").addEventListener("click", () => {
      secAddingNew = true;
      $("secUserIdInput").value = "";
      $("secDisplayNameInput").value = "";
      $("secCurrentPasswordInput").value = "";
      $("secPasswordInput").value = "";
      $("secPasswordConfirm").value = "";
      $("secRecoveryQuestion").value = "";
      $("secRecoveryAnswer").value = "";
      $("secValidationMsg").classList.add("hidden");
      $("secRecoveryKeyBox").classList.add("hidden");
      syncSecurityFormMode("", false);
      $("secUserIdInput").focus();
    });

    $("secUsersList").addEventListener("click", async (e) => {
      const selBtn = e.target.closest("[data-select-sec-user]");
      if (selBtn) {
        secAddingNew = false;
        const uid = selBtn.dataset.selectSecUser;
        $("secUserIdInput").value = uid;
        syncSecurityFormMode(uid, true);
        return;
      }
      const remBtn = e.target.closest("[data-remove-sec-user]");
      if (remBtn) {
        const uid = remBtn.dataset.removeSecUser;
        if (!confirm(t("confirm.removeUser", { user: uid }))) return;
        try {
          await AppLock.removeUser(uid);
          updateLockButtonUI();
          await openSecurityModal();
          showToast(t("toast.userRemoved", { user: uid }));
        } catch (err) {
          $("secValidationMsg").textContent = err.message;
          $("secValidationMsg").classList.remove("hidden");
        }
      }
    });

    $("openUsersBtn").addEventListener("click", () => {
      if (!AppLock.isAuthenticated()) {
        AppLock.showSignupGate({ allowDemo: false, reason: t("auth.loginRequiredMsg") });
        return;
      }
      openSecurityModal();
    });
    $("appLockBtn").addEventListener("click", () => {
      if (AppLock.isEnabled()) {
        AppLock.lock(t("lock.reasonManual"));
      } else {
        AppLock.showSignupGate({ allowDemo: false, reason: t("auth.loginRequiredMsg") });
      }
    });
    if ($("logoutBtn")) {
      $("logoutBtn").addEventListener("click", handleLogout);
    }
    $("openSecurityFromSettingsBtn").addEventListener("click", () => {
      closeModal("settingsModal");
      openSecurityModal();
    });

    $("secCopyKeyBtn").addEventListener("click", async () => {
      const key = $("secRecoveryKeyText").textContent;
      if (key && navigator.clipboard) {
        await navigator.clipboard.writeText(key);
        showToast(t("toast.keyCopied"));
      }
    });

    $("securityForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const targetId = $("secUserIdInput").value.trim().toLowerCase();
      const displayName = $("secDisplayNameInput").value.trim();
      const selectedRole = $("secCategorySelect") ? $("secCategorySelect").value : "user";
      const existingUser = AppLock.getUser(targetId);
      const curPwd = $("secCurrentPasswordInput").value;
      const p1 = $("secPasswordInput").value;
      const p2 = $("secPasswordConfirm").value;
      const recQ = $("secRecoveryQuestion").value.trim();
      const recA = $("secRecoveryAnswer").value.trim();
      const msgEl = $("secValidationMsg");
      msgEl.classList.add("hidden");

      try {
        if (!targetId) throw new Error(t("err.enterUserId"));
        if (AppLock.isEnabled() && !AppLock.isAdmin() && targetId !== AppLock.getCurrentUserId()) {
          throw new Error(t("err.adminRequired"));
        }
        let result;
        if (existingUser && !secAddingNew) {
          if (!curPwd) {
            throw new Error(t("err.enterCurPwd"));
          }
          const roleArg = AppLock.isAdmin() ? selectedRole : existingUser.role;
          if (p1 || p2) {
            if (p1.length < 4) throw new Error(t("err.newPwdLen"));
            if (p1 !== p2) throw new Error(t("err.newPwdMismatch"));
            result = await AppLock.changePassword(curPwd, p1, {
              userId: targetId,
              displayName: displayName || existingUser.displayName,
              role: roleArg,
              recoveryQuestion: recQ || null,
              recoveryAnswer: recA || null,
            });
          } else {
            const ok = await AppLock.verifyPassword(curPwd, targetId);
            if (!ok) throw new Error(t("err.curPwdWrong"));
            const nameChanged = displayName && displayName !== existingUser.displayName;
            const roleChanged = AppLock.isAdmin() && selectedRole !== existingUser.role;
            if ((!recQ || recA.length < 2) && !nameChanged && !roleChanged) {
              throw new Error(t("err.pwdOrRec"));
            }
            result = await AppLock.setPassword(curPwd, {
              userId: targetId,
              displayName: displayName || existingUser.displayName,
              role: roleArg,
              enableLock: true,
              recoveryQuestion: recQ || existingUser.recoveryQuestion || null,
              recoveryAnswer: recA.length >= 2 ? recA : null,
              rotateRecoveryKey: false,
            });
          }
        } else {
          if (AppLock.isReservedAdminId(targetId)) throw new Error(t("err.reservedAdminId"));
          if (existingUser) throw new Error(t("err.userExists", { user: targetId }));
          if (p1.length < 4) throw new Error(t("err.pwdLen"));
          if (p1 !== p2) throw new Error(t("err.pwdMismatch"));
          result = await AppLock.setPassword(p1, {
            userId: targetId,
            displayName: displayName || targetId,
            role: selectedRole,
            enableLock: true,
            recoveryQuestion: recQ || null,
            recoveryAnswer: recA || null,
            createOnly: true,
          });
          secAddingNew = false;
        }

        updateLockButtonUI();
        renderSecurityUsersList(targetId);
        syncSecurityFormMode(targetId, true);
        if (result && result.recoveryKey) {
          $("secRecoveryKeyText").textContent = result.recoveryKey;
          $("secRecoveryKeyBox").classList.remove("hidden");
          showToast(t("toast.pwdSavedCopyKey"));
        } else {
          closeModal("securityModal");
          showToast(t("toast.secUpdated"));
        }
      } catch (err) {
        msgEl.textContent = err.message;
        msgEl.classList.remove("hidden");
      }
    });

    $("secRegisterBioBtn").addEventListener("click", async () => {
      const msgEl = $("secValidationMsg");
      msgEl.classList.add("hidden");
      const targetId = $("secUserIdInput").value.trim().toLowerCase();
      const displayName = $("secDisplayNameInput").value.trim();
      try {
        if (!targetId) throw new Error(t("err.enterUserId"));
        if (!AppLock.getUser(targetId)) {
          const p1 = $("secPasswordInput").value;
          const p2 = $("secPasswordConfirm").value;
          if (p1.length < 4 || p1 !== p2) {
            msgEl.textContent = t("err.bioNeedPwd");
            msgEl.classList.remove("hidden");
            return;
          }
          const recQ = $("secRecoveryQuestion").value.trim();
          const recA = $("secRecoveryAnswer").value.trim();
          const res = await AppLock.setPassword(p1, {
            userId: targetId,
            displayName: displayName || targetId,
            enableLock: true,
            recoveryQuestion: recQ || null,
            recoveryAnswer: recA || null,
          });
          if (res && res.recoveryKey) {
            $("secRecoveryKeyText").textContent = res.recoveryKey;
            $("secRecoveryKeyBox").classList.remove("hidden");
          }
        }
        await AppLock.registerBiometric(targetId);
        updateLockButtonUI();
        await openSecurityModal(targetId);
        showToast(t("toast.bioAdded"));
      } catch (err) {
        msgEl.textContent = err.message;
        msgEl.classList.remove("hidden");
      }
    });

    $("secRemoveBioBtn").addEventListener("click", async () => {
      const targetId = $("secUserIdInput").value.trim().toLowerCase();
      if (!confirm(t("confirm.removeBio"))) return;
      await AppLock.removeBiometric(targetId || null);
      await openSecurityModal(targetId || null);
      showToast(t("toast.bioRemoved"));
    });

    async function handleDisableAppLock() {
      if (!requireAdmin()) return false;
      if (!confirm(t("confirm.disableLock"))) return false;
      await AppLock.disableLock();
      updateLockButtonUI();
      closeModal("securityModal");
      showToast(t("toast.lockDisabled"));
      state.hasExistingData = state.rawAccounts.length > 0 || state.lots.length > 0;
      AppLock.showSignupGate({ allowDemo: !state.hasExistingData && !hasCompletedDemo() });
      return true;
    }

    $("secDisableLockBtn").addEventListener("click", handleDisableAppLock);

    // --- Admin Control Center ---
    let adminActiveTab = "users";
    let adminResetTargetUid = "";
    let adminCategoryFilter = "all";
    let adminUserSearchText = "";
    let adminAuditFilter = "all";
    let adminAuditSearchText = "";

    function switchAdminTab(tabName) {
      adminActiveTab = tabName === "security" ? "security" : "users";
      document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.adminTab === adminActiveTab);
      });
      $("adminPaneUsers").classList.toggle("hidden", adminActiveTab !== "users");
      $("adminPaneSecurity").classList.toggle("hidden", adminActiveTab !== "security");
    }

    function renderAdminUsers() {
      const users = AppLock.getUsers();
      const activeId = AppLock.getCurrentUserId();
      const admins = users.filter((u) => u.role === "admin" && !u.disabled).length;
      const suspended = users.filter((u) => u.disabled).length;
      const bioTotal = users.reduce((s, u) => s + (u.webauthnCredentials ? u.webauthnCredentials.length : 0), 0);

      $("adminKpiTotalUsers").textContent = users.length;
      $("adminKpiAdmins").textContent = admins;
      $("adminKpiSuspended").textContent = suspended;
      $("adminKpiBio").textContent = bioTotal;
      $("adminStorageNotice").textContent =
        state.connectionMode === "api" ? t("admin.storageSqlite") : t("admin.storageLocal");

      document.querySelectorAll("#adminUserCategoryFilter .chip").forEach((c) => {
        c.classList.toggle("active", c.dataset.adminCat === adminCategoryFilter);
      });

      const uq = adminUserSearchText.trim().toLowerCase();
      const filteredUsers = users.filter((u) => {
        if (adminCategoryFilter === "blocked" && !u.disabled) return false;
        if ((adminCategoryFilter === "admin" || adminCategoryFilter === "user") && u.role !== adminCategoryFilter) return false;
        if (!uq) return true;
        return u.userId.toLowerCase().includes(uq) || (u.displayName || "").toLowerCase().includes(uq);
      });

      const tbody = $("adminUsersTableBody");
      tbody.innerHTML = filteredUsers
        .map((u) => {
          const isCur = u.userId === activeId;
          const isAdm = u.role === "admin";
          const fpCount = (u.webauthnCredentials || []).length;
          const lastLogin = u.lastLoginAt ? formatLotTimestamp(new Date(u.lastLoginAt).toISOString()) : t("admin.never");
          const rolePill = isAdm
            ? `<span class="pill pill-blue">${esc(t("admin.roleAdmin"))}</span>`
            : `<span class="pill">${esc(t("admin.roleUser"))}</span>`;
          const statusPill = u.disabled
            ? `<span class="pill pill-danger">${esc(t("admin.statusSuspended"))}</span>`
            : `<span class="pill pill-ok">${esc(t("admin.statusActive"))}</span>`;
          const loginStats = t("admin.loginStats", { count: Number(u.loginCount || 0) });
          const failBadge = Number(u.failedAttempts || 0) > 0
            ? ` <span class="pill pill-warn">${esc(t("admin.failedCount", { count: u.failedAttempts }))}</span>`
            : "";
          const devInfo = [u.lastDevice, fpCount > 0 ? t("admin.bioCount", { count: fpCount }) : ""].filter(Boolean).join(" · ");

          return `
          <tr>
            <td class="mono-num"><strong>${esc(u.userId)}</strong>${isCur ? ` <span class="pill pill-ok">You</span>` : ""}</td>
            <td>${esc(u.displayName || u.userId)}</td>
            <td>${rolePill}</td>
            <td>${statusPill}${u.blockReason && u.disabled ? `<div class="muted-text" style="font-size:11px;">${esc(u.blockReason)}</div>` : ""}</td>
            <td><div>${esc(loginStats)}${failBadge}</div><div class="muted-text" style="font-size:11px;">${esc(devInfo || t("admin.bioNone"))}</div></td>
            <td class="mono-num muted-text">${esc(lastLogin)}</td>
            <td class="right">
              <div class="action-group">
                <button class="btn btn-sm ${u.disabled ? "btn-primary" : "btn-danger-outline"}" data-admin-toggle-suspend="${esc(u.userId)}" type="button">${esc(u.disabled ? t("admin.btnUnblock") : t("admin.btnBlock"))}</button>
                <button class="btn btn-sm btn-ghost" data-admin-force-logout="${esc(u.userId)}" type="button">${esc(t("admin.btnForceLogout"))}</button>
                <button class="btn btn-sm btn-ghost" data-admin-toggle-role="${esc(u.userId)}" type="button">${esc(isAdm ? t("admin.btnMakeUser") : t("admin.btnMakeAdmin"))}</button>
                <button class="btn btn-sm btn-secondary" data-admin-reset-pwd="${esc(u.userId)}" type="button">${esc(t("admin.btnResetPwd"))}</button>
                <button class="btn btn-sm btn-ghost" data-admin-user-logs="${esc(u.userId)}" type="button">${esc(t("admin.btnViewLogs"))}</button>
                ${fpCount > 0 ? `<button class="btn btn-sm btn-ghost" data-admin-clear-bio="${esc(u.userId)}" type="button">${esc(t("admin.btnClearBio"))}</button>` : ""}
                ${users.length > 1 ? `<button class="btn btn-sm btn-danger-outline" data-admin-del-user="${esc(u.userId)}" type="button">${esc(t("btn.del"))}</button>` : ""}
              </div>
            </td>
          </tr>`;
        })
        .join("");
    }

    function getFilteredAuditEvents() {
      const audit = AppLock.getAuditLog();
      const q = adminAuditSearchText.trim().toLowerCase();
      return audit.filter((ev) => {
        if (adminAuditFilter === "auth" && !["user_created", "login_password", "login_biometric", "password_updated", "user_logout"].includes(ev.action)) {
          return false;
        }
        if (adminAuditFilter === "alerts" && !["login_failed", "login_blocked", "auto_blocked", "user_blocked", "admin_force_logout"].includes(ev.action)) {
          return false;
        }
        if (adminAuditFilter === "admin" && !["user_blocked", "user_unblocked", "admin_user_updated", "admin_password_reset", "admin_force_logout", "user_removed", "policy_updated", "biometric_removed"].includes(ev.action)) {
          return false;
        }
        if (!q) return true;
        return (
          (ev.actor || "").toLowerCase().includes(q) ||
          (ev.target || "").toLowerCase().includes(q) ||
          (ev.action || "").toLowerCase().includes(q) ||
          (ev.device || "").toLowerCase().includes(q) ||
          (ev.detail || "").toLowerCase().includes(q)
        );
      });
    }

    async function renderAdminSecurity() {
      const users = AppLock.getUsers();
      const admins = AppLock.getAdmins();
      const bioStatus = await AppLock.getBiometricStatus();
      const bioCount = AppLock.getBiometricCount();
      const allowSelfSignup = AppLock.isSelfSignupAllowed();

      const checks = [
        {
          label: t("admin.healthLockLabel"),
          ok: AppLock.isEnabled(),
          detail: t("admin.healthLockOk", { count: users.length }),
        },
        {
          label: t("admin.healthAdminLabel"),
          ok: admins.length > 0,
          detail: t("admin.healthAdminOk", { count: admins.length }),
        },
        {
          label: t("admin.healthBioLabel"),
          ok: bioStatus.supported && bioCount > 0,
          detail: bioCount > 0
            ? t("admin.healthBioOk", { count: bioCount })
            : (bioStatus.supported ? t("admin.healthBioReady") : t("admin.healthBioWarn", { reason: bioStatus.reason || "HTTP" })),
        },
        {
          label: t("admin.healthSignupLabel"),
          ok: true,
          detail: allowSelfSignup ? t("admin.healthSignupOpen") : t("admin.healthSignupClosed"),
        },
      ];

      $("adminHealthList").innerHTML = checks
        .map(
          (c) => `
          <div class="health-item">
            <div>
              <strong>${esc(c.label)}</strong>
              <div class="muted-text">${esc(c.detail)}</div>
            </div>
            <span class="pill ${c.ok ? "pill-ok" : "pill-warn"}">${esc(c.ok ? t("admin.healthOk") : t("admin.healthWarn"))}</span>
          </div>`
        )
        .join("");

      $("adminIdleTimeoutSelect").value = String(AppLock.getInactivityMinutes());
      $("adminMaxFailedSelect").value = String(AppLock.getMaxFailedAttempts());
      $("adminAllowSelfSignupCheck").checked = allowSelfSignup;

      const allAudit = AppLock.getAuditLog();
      $("adminSecLogCount").textContent = allAudit.length;

      document.querySelectorAll("#adminAuditFilterChips .chip").forEach((c) => {
        c.classList.toggle("active", c.dataset.auditFilter === adminAuditFilter);
      });

      const filteredAudit = getFilteredAuditEvents();
      const auditEl = $("adminAuditList");
      const activeId = AppLock.getCurrentUserId();
      if (!filteredAudit.length) {
        auditEl.innerHTML = `<p class="muted-text" style="margin: 4px 0;">${esc(t("admin.auditEmpty"))}</p>`;
      } else {
        auditEl.innerHTML = filteredAudit
          .slice(0, 80)
          .map((ev) => {
            const isAlert = ["login_failed", "login_blocked", "auto_blocked", "user_blocked"].includes(ev.action);
            const subjectId = ev.target && AppLock.getUser(ev.target) ? ev.target : (AppLock.getUser(ev.actor) ? ev.actor : "");
            const subjectUser = subjectId ? AppLock.getUser(subjectId) : null;
            const canControlSubject = Boolean(subjectUser && subjectUser.userId !== activeId);
            const devHost = [ev.device, ev.host, ev.ip, ev.tz].filter(Boolean).join(" · ");
            const roleTag = ev.role ? `<span class="pill ${ev.role === "admin" ? "pill-blue" : ""}">${esc(ev.role)}</span>` : "";
            const controlsHtml = canControlSubject
              ? `
                <button class="btn btn-sm ${subjectUser.disabled ? "btn-primary" : "btn-danger-outline"}" data-log-toggle-block="${esc(subjectUser.userId)}" type="button">${esc(subjectUser.disabled ? t("admin.btnUnblock") : t("admin.btnBlock"))}</button>
                <button class="btn btn-sm btn-ghost" data-log-force-logout="${esc(subjectUser.userId)}" type="button">${esc(t("admin.btnForceLogout"))}</button>
                <button class="btn btn-sm btn-secondary" data-log-reset-pwd="${esc(subjectUser.userId)}" type="button">${esc(t("admin.btnResetPwd"))}</button>
              `
              : "";
            return `
            <div class="audit-row ${isAlert ? "is-alert" : ""}">
              <div class="audit-meta">
                <span class="pill ${isAlert ? "pill-danger" : "pill-indigo"}">${esc(ev.action)}</span>
                <strong class="mono-num">${esc(ev.actor)}</strong>
                ${roleTag}
                ${ev.target && ev.target !== ev.actor ? `<span class="mono-num">→ ${esc(ev.target)}</span>` : ""}
                ${devHost ? `<span class="muted-text">[${esc(devHost)}]</span>` : ""}
                ${ev.detail ? `<span class="muted-text">${esc(ev.detail)}</span>` : ""}
              </div>
              <div class="audit-right">
                ${controlsHtml}
                <span class="mono-num muted-text">${esc(formatLotTimestamp(new Date(ev.ts).toISOString()))}</span>
              </div>
            </div>`;
          })
          .join("");
      }
    }

    async function openAdminWorkspace(initialTab = null) {
      if (!AppLock.isAuthenticated() || !AppLock.isAdmin()) return;
      await AppLock.syncFromServer({ lockIfNewlyEnabled: false });
      $("adminPwdResetBox").classList.add("hidden");
      $("adminResetKeyResult").classList.add("hidden");
      $("adminCreateUserErr").classList.add("hidden");
      adminResetTargetUid = "";
      if (initialTab) switchAdminTab(initialTab);
      else switchAdminTab(adminActiveTab);
      renderAdminUsers();
      await renderAdminSecurity();
    }

    refreshAdminWorkspaceHook = openAdminWorkspace;

    document.addEventListener("app-lock-synced", async () => {
      updateLockButtonUI();
      if (AppLock.isAuthenticated() && AppLock.isAdmin()) {
        renderAdminUsers();
        await renderAdminSecurity();
      }
    });
    if ($("secOpenAdminBtn")) {
      $("secOpenAdminBtn").addEventListener("click", () => {
        closeModal("securityModal");
        openAdminWorkspace("users");
      });
    }

    document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchAdminTab(btn.dataset.adminTab));
    });

    $("adminUsersTableBody").addEventListener("click", async (e) => {
      if (!requireAdmin()) return;
      const roleBtn = e.target.closest("[data-admin-toggle-role]");
      if (roleBtn) {
        const uid = roleBtn.dataset.adminToggleRole;
        const user = AppLock.getUser(uid);
        if (!user) return;
        try {
          await AppLock.adminUpdateUser(uid, { role: user.role === "admin" ? "user" : "admin" });
          updateLockButtonUI();
          renderAdminUsers();
          await renderAdminSecurity();
          showToast(t("admin.toastUserUpdated", { user: uid }));
        } catch (err) {
          showToast(err.message);
        }
        return;
      }

      const suspBtn = e.target.closest("[data-admin-toggle-suspend]");
      if (suspBtn) {
        const uid = suspBtn.dataset.adminToggleSuspend;
        const user = AppLock.getUser(uid);
        if (!user) return;
        try {
          const nextDisabled = !user.disabled;
          await AppLock.adminUpdateUser(uid, { disabled: nextDisabled });
          updateLockButtonUI();
          renderAdminUsers();
          await renderAdminSecurity();
          showToast(t(nextDisabled ? "admin.toastUserBlocked" : "admin.toastUserUnblocked", { user: uid }));
        } catch (err) {
          showToast(err.message);
        }
        return;
      }

      const forceLogoutBtn = e.target.closest("[data-admin-force-logout]");
      if (forceLogoutBtn) {
        const uid = forceLogoutBtn.dataset.adminForceLogout;
        try {
          await AppLock.forceLogoutUser(uid);
          renderAdminUsers();
          await renderAdminSecurity();
          showToast(t("admin.toastForceLogout", { user: uid }));
        } catch (err) {
          showToast(err.message);
        }
        return;
      }

      const logsBtn = e.target.closest("[data-admin-user-logs]");
      if (logsBtn) {
        const uid = logsBtn.dataset.adminUserLogs;
        adminAuditFilter = "all";
        adminAuditSearchText = uid;
        $("adminAuditSearch").value = uid;
        switchAdminTab("security");
        await renderAdminSecurity();
        return;
      }

      const resetBtn = e.target.closest("[data-admin-reset-pwd]");
      if (resetBtn) {
        adminResetTargetUid = resetBtn.dataset.adminResetPwd;
        $("adminResetTargetLabel").textContent = t("admin.resetTitleFor", { user: adminResetTargetUid });
        $("adminResetNewPwd").value = "";
        $("adminResetKeyResult").classList.add("hidden");
        $("adminPwdResetBox").classList.remove("hidden");
        $("adminResetNewPwd").focus();
        return;
      }

      const clearBioBtn = e.target.closest("[data-admin-clear-bio]");
      if (clearBioBtn) {
        const uid = clearBioBtn.dataset.adminClearBio;
        if (!confirm(t("confirm.removeBio"))) return;
        await AppLock.removeBiometric(uid);
        renderAdminUsers();
        await renderAdminSecurity();
        showToast(t("toast.bioRemoved"));
        return;
      }

      const delBtn = e.target.closest("[data-admin-del-user]");
      if (delBtn) {
        const uid = delBtn.dataset.adminDelUser;
        if (!confirm(t("confirm.removeUser", { user: uid }))) return;
        try {
          await AppLock.removeUser(uid);
          updateLockButtonUI();
          renderAdminUsers();
          await renderAdminSecurity();
          showToast(t("toast.userRemoved", { user: uid }));
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    $("adminResetCancelBtn").addEventListener("click", () => {
      adminResetTargetUid = "";
      $("adminPwdResetBox").classList.add("hidden");
    });

    $("adminResetConfirmBtn").addEventListener("click", async () => {
      if (!requireAdmin() || !adminResetTargetUid) return;
      const pwd = $("adminResetNewPwd").value;
      try {
        const res = await AppLock.adminResetUserPassword(adminResetTargetUid, pwd);
        if (res && res.recoveryKey) {
          $("adminResetKeyCode").textContent = res.recoveryKey;
          $("adminResetKeyResult").classList.remove("hidden");
        }
        await renderAdminSecurity();
        showToast(t("admin.toastPwdReset", { user: adminResetTargetUid }));
      } catch (err) {
        showToast(err.message);
      }
    });

    $("adminCopyResetKeyBtn").addEventListener("click", async () => {
      const key = $("adminResetKeyCode").textContent;
      if (key && navigator.clipboard) {
        await navigator.clipboard.writeText(key);
        showToast(t("toast.keyCopied"));
      }
    });

    $("adminUserCategoryFilter").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-admin-cat]");
      if (!chip) return;
      adminCategoryFilter = chip.dataset.adminCat;
      renderAdminUsers();
    });
    $("adminUserSearch").addEventListener("input", (e) => {
      adminUserSearchText = e.target.value;
      renderAdminUsers();
    });

    $("adminAuditFilterChips").addEventListener("click", async (e) => {
      const chip = e.target.closest("[data-audit-filter]");
      if (!chip) return;
      adminAuditFilter = chip.dataset.auditFilter;
      await renderAdminSecurity();
    });
    $("adminAuditSearch").addEventListener("input", async (e) => {
      adminAuditSearchText = e.target.value;
      await renderAdminSecurity();
    });
    $("adminAuditList").addEventListener("click", async (e) => {
      if (!requireAdmin()) return;
      const blkBtn = e.target.closest("[data-log-toggle-block]");
      if (blkBtn) {
        const uid = blkBtn.dataset.logToggleBlock;
        const u = AppLock.getUser(uid);
        if (!u) return;
        try {
          const nextDisabled = !u.disabled;
          await AppLock.adminUpdateUser(uid, { disabled: nextDisabled });
          updateLockButtonUI();
          renderAdminUsers();
          await renderAdminSecurity();
          showToast(t(nextDisabled ? "admin.toastUserBlocked" : "admin.toastUserUnblocked", { user: uid }));
        } catch (err) {
          showToast(err.message);
        }
        return;
      }
      const kickBtn = e.target.closest("[data-log-force-logout]");
      if (kickBtn) {
        const uid = kickBtn.dataset.logForceLogout;
        try {
          await AppLock.forceLogoutUser(uid);
          renderAdminUsers();
          await renderAdminSecurity();
          showToast(t("admin.toastForceLogout", { user: uid }));
        } catch (err) {
          showToast(err.message);
        }
        return;
      }
      const resetBtn = e.target.closest("[data-log-reset-pwd]");
      if (resetBtn) {
        const uid = resetBtn.dataset.logResetPwd;
        adminResetTargetUid = uid;
        $("adminResetTargetLabel").textContent = t("admin.resetTitleFor", { user: uid });
        $("adminResetNewPwd").value = "";
        $("adminResetKeyResult").classList.add("hidden");
        $("adminPwdResetBox").classList.remove("hidden");
        switchAdminTab("users");
        $("adminResetNewPwd").focus();
      }
    });
    $("adminExportAuditBtn").addEventListener("click", () => {
      if (!requireAdmin()) return;
      const events = getFilteredAuditEvents();
      const headers = ["Timestamp", "Action", "Actor", "Role", "Target", "Device", "Host", "IP", "Timezone", "Detail"];
      const lines = [headers.join(",")];
      for (const ev of events) {
        lines.push([
          new Date(ev.ts).toISOString(),
          ev.action,
          ev.actor,
          ev.role || "",
          ev.target || "",
          ev.device || "",
          ev.host || "",
          ev.ip || "",
          ev.tz || "",
          ev.detail || "",
        ].map(toCsvCell).join(","));
      }
      downloadBlob("rd_security_audit_logs.csv", lines.join("\n"), "text/csv;charset=utf-8");
    });

    $("adminCreateUserForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!requireAdmin()) return;
      const errEl = $("adminCreateUserErr");
      errEl.classList.add("hidden");
      const uid = $("adminNewUserId").value.trim().toLowerCase();
      const displayName = $("adminNewDisplayName").value.trim();
      const role = $("adminNewRole").value;
      const p1 = $("adminNewPassword").value;
      const p2 = $("adminNewConfirm").value;
      try {
        if (!uid) throw new Error(t("err.enterUserId"));
        if (AppLock.isReservedAdminId(uid)) throw new Error(t("err.reservedAdminId"));
        if (AppLock.getUser(uid)) throw new Error(t("err.userExists", { user: uid }));
        if (p1.length < 4) throw new Error(t("err.pwdLen"));
        if (p1 !== p2) throw new Error(t("err.pwdMismatch"));
        const res = await AppLock.setPassword(p1, {
          userId: uid,
          displayName: displayName || uid,
          role,
          enableLock: true,
          rotateRecoveryKey: true,
          createOnly: true,
        });
        $("adminCreateUserForm").reset();
        updateLockButtonUI();
        renderAdminUsers();
        await renderAdminSecurity();
        if (res && res.recoveryKey) {
          $("adminResetTargetLabel").textContent = uid;
          $("adminResetKeyCode").textContent = res.recoveryKey;
          $("adminResetKeyResult").classList.remove("hidden");
          $("adminPwdResetBox").classList.remove("hidden");
        }
        showToast(t("admin.toastUserCreated", { user: uid }));
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      }
    });

    $("adminSavePolicyBtn").addEventListener("click", async () => {
      if (!requireAdmin()) return;
      const mins = Number($("adminIdleTimeoutSelect").value);
      const maxFail = Number($("adminMaxFailedSelect").value);
      const allowSignup = $("adminAllowSelfSignupCheck").checked;
      await AppLock.setSecurityPolicy({
        inactivityMinutes: mins,
        allowSelfSignup: allowSignup,
        maxFailedAttempts: maxFail,
      });
      await renderAdminSecurity();
      showToast(t("admin.toastPolicySaved"));
    });

    $("adminLockNowBtn").addEventListener("click", () => {
      AppLock.lock(t("lock.reasonManual"));
    });
    if ($("adminLogoutBtn")) {
      $("adminLogoutBtn").addEventListener("click", handleLogout);
    }

    $("adminBackupJsonBtn").addEventListener("click", () => {
      if (!requireAdmin()) return;
      $("exportJsonBackupBtn").click();
    });

    $("adminDisableLockBtn").addEventListener("click", handleDisableAppLock);

    $("adminClearAuditBtn").addEventListener("click", async () => {
      if (!requireAdmin()) return;
      if (!confirm(t("admin.confirmClearAudit"))) return;
      await AppLock.clearAuditLog();
      await renderAdminSecurity();
      showToast(t("admin.toastAuditCleared"));
    });

    // First-time Sign Up & Demo Mode controls
    $("demoDownloadPdfBtn").addEventListener("click", dlSamplePdf);
    $("demoExitBtn").addEventListener("click", () => {
      exitDemoToLogin(t("auth.loginRequiredMsg"));
    });
    $("demoSignInBtn").addEventListener("click", () => {
      AppLock.showSignupGate({ allowDemo: false, reason: t("auth.loginRequiredMsg") });
    });
    $("lockTryDemoBtn").addEventListener("click", () => {
      enterDemoMode();
    });

    $("signupCopyKeyBtn").addEventListener("click", async () => {
      const key = $("signupRecoveryKeyText").textContent;
      if (key && navigator.clipboard) {
        await navigator.clipboard.writeText(key);
        showToast(t("toast.keyCopied"));
      }
    });

    function switchAuthOverlayTab(mode) {
      const isSignup = mode === "signup";
      const tabLogin = $("authTabLogin");
      const tabSignup = $("authTabSignup");
      const signupPane = $("lockSignupPane");
      const unlockPane = $("lockUnlockPane");
      const forgotPane = $("lockForgotPane");
      const modeTabs = $("authModeTabs");
      const titleEl = $("lockOverlayTitle");

      if (modeTabs) modeTabs.classList.remove("hidden");
      if (tabLogin) {
        tabLogin.classList.toggle("active", !isSignup);
        tabLogin.setAttribute("aria-selected", isSignup ? "false" : "true");
      }
      if (tabSignup) {
        tabSignup.classList.toggle("active", isSignup);
        tabSignup.setAttribute("aria-selected", isSignup ? "true" : "false");
      }
      if (forgotPane) forgotPane.classList.add("hidden");
      if (signupPane) signupPane.classList.toggle("hidden", !isSignup);
      if (unlockPane) unlockPane.classList.toggle("hidden", isSignup);

      if (isSignup) {
        if (titleEl) titleEl.textContent = t("signup.title");
        const signupCat = $("signupCategorySelect");
        if (signupCat) {
          const hasAdm = AppLock.hasAdminCredentials();
          const admOpt = signupCat.querySelector('option[value="admin"]');
          if (admOpt) admOpt.disabled = hasAdm;
          if (hasAdm) signupCat.value = "user";
        }
        const signupErr = $("signupErrorText");
        if (signupErr) {
          const blocked = AppLock.isEnabled() && !AppLock.isSelfSignupAllowed();
          signupErr.textContent = blocked ? t("err.selfSignupDisabled") : "";
        }
        const recStep = $("signupRecoveryStep");
        const formEl = $("lockSignupForm");
        if (formEl && recStep && recStep.classList.contains("hidden")) {
          formEl.classList.remove("hidden");
        }
        const demoWrap = $("signupDemoWrap");
        if (demoWrap) {
          const allowDemo = !AppLock.isEnabled() && !state.hasExistingData && !hasCompletedDemo();
          demoWrap.classList.toggle("hidden", !allowDemo);
        }
        if ($("signupUserIdInput")) $("signupUserIdInput").focus();
      } else {
        if (titleEl) titleEl.textContent = t("lock.title");
        const reasonEl = $("lockReasonText");
        if (reasonEl) {
          reasonEl.textContent = AppLock.getUsers().length > 0 ? t("lock.reasonDefault") : t("auth.noUsersLoginHint");
        }
        if ($("lockErrorText")) $("lockErrorText").textContent = "";
        const bioBtn = $("lockBiometricBtn");
        if (bioBtn) bioBtn.classList.toggle("hidden", !AppLock.hasBiometric());
        if ($("lockUserIdInput")) $("lockUserIdInput").focus();
      }
    }

    if ($("authTabLogin")) {
      $("authTabLogin").addEventListener("click", () => switchAuthOverlayTab("login"));
    }
    if ($("authTabSignup")) {
      $("authTabSignup").addEventListener("click", () => switchAuthOverlayTab("signup"));
    }

    $("signupContinueBtn").addEventListener("click", async () => {
      state.isDemoSession = false;
      if ($("authModeTabs")) $("authModeTabs").classList.remove("hidden");
      AppLock.hideGate();
      await refreshData();
      updateLockButtonUI();
    });

    $("lockSignupForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("signupErrorText");
      errEl.textContent = "";
      const rawName = $("signupUserIdInput").value.trim();
      const uid = rawName.toLowerCase().replace(/\s+/g, ".").replace(/[^a-z0-9._-]/g, "");
      const displayName = rawName;
      const role = $("signupCategorySelect") ? $("signupCategorySelect").value : "admin";
      const p1 = $("signupPasswordInput").value;
      const p2 = $("signupConfirmInput").value;
      const recQ = $("signupRecQuestionInput").value.trim();
      const recA = $("signupRecAnswerInput").value.trim();

      try {
        if (AppLock.isEnabled() && !AppLock.isSelfSignupAllowed()) {
          throw new Error(t("err.selfSignupDisabled"));
        }
        if (!uid) throw new Error(t("err.enterUserId"));
        if (AppLock.isReservedAdminId(uid)) throw new Error(t("err.reservedAdminId"));
        if (AppLock.getUser(uid)) throw new Error(t("err.userExists", { user: uid }));
        if (p1.length < 4) throw new Error(t("err.pwdLen"));
        if (p1 !== p2) throw new Error(t("err.pwdMismatch"));
        const res = await AppLock.setPassword(p1, {
          userId: uid,
          displayName: displayName || uid,
          role,
          enableLock: true,
          recoveryQuestion: recQ || null,
          recoveryAnswer: recA || null,
          rotateRecoveryKey: true,
          createOnly: true,
          selfSignup: true,
        });
        AppLock.locked = false;
        state.isDemoSession = false;
        updateLockButtonUI();
        if (res && res.recoveryKey) {
          $("signupRecoveryKeyText").textContent = res.recoveryKey;
          if ($("authModeTabs")) $("authModeTabs").classList.add("hidden");
          $("lockSignupForm").classList.add("hidden");
          $("signupDemoWrap").classList.add("hidden");
          $("signupRecoveryStep").classList.remove("hidden");
          showToast(t("toast.pwdSavedCopyKey"));
        } else {
          AppLock.hideGate();
          await refreshData();
          showToast(t("toast.unlockedAs", { user: displayName || uid }));
        }
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    $("lockUserIdInput").addEventListener("input", (e) => {
      const matched = AppLock.getUser(e.target.value.trim());
      if (matched && $("lockCategorySelect")) {
        $("lockCategorySelect").value = matched.role;
      }
    });

    $("lockUnlockForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("lockErrorText");
      const cat = $("lockCategorySelect") ? $("lockCategorySelect").value : "";
      try {
        const user = await AppLock.unlockWithPassword(
          $("lockPasswordInput").value,
          $("lockUserIdInput").value,
          cat
        );
        errEl.textContent = "";
        showToast(t("toast.unlockedAs", { user: user.displayName || user.userId }));
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    $("lockBiometricBtn").addEventListener("click", async () => {
      const errEl = $("lockErrorText");
      const cat = $("lockCategorySelect") ? $("lockCategorySelect").value : "";
      try {
        const typedId = $("lockUserIdInput").value.trim() || null;
        const user = await AppLock.unlockWithBiometric(typedId, cat);
        errEl.textContent = "";
        showToast(t("toast.unlockedAs", { user: user.displayName || user.userId }));
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    // Forgot Password inside Lock Screen Overlay
    let forgotBioVerified = false;
    let forgotBioUserId = "";

    function refreshForgotFields(uid) {
      const hasBio = AppLock.hasBiometric(uid || null);
      const hasQ = AppLock.hasRecoveryQuestion(uid);
      const hasKey = AppLock.hasRecoveryKey(uid);

      $("forgotUseBioBtn").classList.toggle("hidden", !hasBio);
      if (forgotBioVerified) {
        $("forgotQuestionWrap").classList.add("hidden");
        $("forgotKeyWrap").classList.add("hidden");
        $("forgotNewPwdWrap").classList.remove("hidden");
        $("forgotSubmitBtn").classList.remove("hidden");
        return;
      }
      $("forgotQuestionWrap").classList.toggle("hidden", !hasQ);
      if (hasQ) $("forgotQuestionLabel").textContent = AppLock.getRecoveryQuestion(uid);
      $("forgotKeyWrap").classList.toggle("hidden", !hasKey);

      const hasAnyField = hasQ || hasKey;
      $("forgotNewPwdWrap").classList.toggle("hidden", !hasAnyField);
      $("forgotSubmitBtn").classList.toggle("hidden", !hasAnyField);
    }

    function openForgotPane() {
      forgotBioVerified = false;
      forgotBioUserId = "";
      if ($("authModeTabs")) $("authModeTabs").classList.add("hidden");
      $("lockUnlockPane").classList.add("hidden");
      $("lockForgotPane").classList.remove("hidden");
      $("forgotErrorText").textContent = "";
      const uid = $("lockUserIdInput").value.trim() || AppLock.getDefaultUserIdForPrompt();
      $("forgotUserIdInput").value = uid;
      $("forgotAnswerInput").value = "";
      $("forgotKeyInput").value = "";
      $("forgotNewPassword").value = "";
      $("forgotConfirmPassword").value = "";
      refreshForgotFields(uid);
    }

    $("forgotUserIdInput").addEventListener("input", (e) => {
      forgotBioVerified = false;
      forgotBioUserId = "";
      refreshForgotFields(e.target.value.trim());
    });

    $("lockForgotOpenBtn").addEventListener("click", openForgotPane);
    $("forgotBackBtn").addEventListener("click", () => {
      $("lockForgotPane").classList.add("hidden");
      if ($("authModeTabs")) $("authModeTabs").classList.remove("hidden");
      $("lockUnlockPane").classList.remove("hidden");
      $("lockErrorText").textContent = "";
    });

    $("forgotUseBioBtn").addEventListener("click", async () => {
      const errEl = $("forgotErrorText");
      try {
        const typedId = $("forgotUserIdInput").value.trim() || null;
        const res = await AppLock.verifyBiometricAssertion(typedId);
        forgotBioVerified = true;
        forgotBioUserId = res.user.userId;
        $("forgotUserIdInput").value = forgotBioUserId;
        errEl.textContent = "";
        refreshForgotFields(forgotBioUserId);
        $("forgotNewPassword").focus();
        showToast(t("toast.bioVerified"));
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    $("forgotForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("forgotErrorText");
      const uid = $("forgotUserIdInput").value.trim();
      const p1 = $("forgotNewPassword").value;
      const p2 = $("forgotConfirmPassword").value;
      if (p1.length < 4) {
        errEl.textContent = t("err.newPwdLen");
        return;
      }
      if (p1 !== p2) {
        errEl.textContent = t("err.pwdMismatch");
        return;
      }

      try {
        let res;
        if (forgotBioVerified) {
          res = await AppLock.setPassword(p1, {
            userId: forgotBioUserId || uid,
            enableLock: true,
            rotateRecoveryKey: true,
          });
          AppLock.locked = false;
          AppLock._applyLockDOM();
        } else {
          if (!uid) throw new Error(t("err.enterUserId"));
          const ans = $("forgotAnswerInput").value.trim();
          const key = $("forgotKeyInput").value.trim();
          if (AppLock.hasRecoveryQuestion(uid) && ans) {
            res = await AppLock.resetForgottenPassword({ userId: uid, method: "question", answer: ans, newPassword: p1 });
          } else if (AppLock.hasRecoveryKey(uid) && key) {
            res = await AppLock.resetForgottenPassword({ userId: uid, method: "key", recoveryKey: key, newPassword: p1 });
          } else {
            throw new Error(t("err.forgotNeedMethod"));
          }
        }
        updateLockButtonUI();
        if (res && res.recoveryKey) {
          showToast(t("toast.pwdResetKey", { key: res.recoveryKey }));
        } else {
          showToast(t("toast.pwdResetUnlocked"));
        }
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    $("forgotEmergencyResetBtn").addEventListener("click", async () => {
      if (!confirm(t("confirm.emergencyReset"))) {
        return;
      }
      await Connector.clearAllLocalOrReplace();
      await AppLock.disableLock({ emergency: true });
      clearDemoCompleted();
      state.hasExistingData = false;
      state.isDemoSession = false;
      updateLockButtonUI();
      await refreshData();
      AppLock.showSignupGate({ allowDemo: true });
      showToast(t("toast.emergencyCleared"));
    });

    // Exports
    $("exportPendingCsvBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      exportAccountsCsv(getFilteredPending(state.distributed), "rd_pending_accounts.csv");
    });
    $("exportReceivedCsvBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      if (state.receivedView === "ledger") {
        exportPaymentsCsv(state.distributed.payments, "rd_received_payments.csv");
      } else {
        exportAccountsCsv(state.distributed.clearedAccounts, "rd_cleared_advance_accounts.csv");
      }
    });
    $("exportAllCsvBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      exportAccountsCsv(getFilteredAllAccounts(state.distributed), "rd_all_accounts.csv");
    });

    // Settings Modal
    $("openSettingsBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      $("settingInterestRate").value = state.settings.interest_rate;
      $("settingThemeSelect").value = state.theme;
      $("settingLangSelect").value = state.lang;
      openModal("settingsModal");
    });

    $("saveSettingsBtn").addEventListener("click", async () => {
      const rate = Number($("settingInterestRate").value);
      const nextTheme = $("settingThemeSelect").value;
      const nextLang = $("settingLangSelect").value;
      state.settings = await Connector.updateSettings({ interest_rate: rate });
      applyTheme(nextTheme);
      if (nextLang !== state.lang) {
        switchLanguage(nextLang);
      }
      closeModal("settingsModal");
      rebuildDistribution();
      renderAll();
      showToast(t("toast.settingsSaved"));
    });

    $("exportJsonBackupBtn").addEventListener("click", () => {
      const backup = {
        exported_at: new Date().toISOString(),
        settings: state.settings,
        accounts: state.rawAccounts,
        payments: state.payments,
        fd_accounts: state.rawFds,
      };
      downloadBlob("rd_fd_ledger_backup.json", JSON.stringify(backup, null, 2), "application/json");
    });

    // --- FD Management Events ---
    let fdMatManualOverride = false;

    function getFdPeriodLabel(payoutType) {
      switch (payoutType) {
        case "monthly_payout": return t("fd.periodMonth");
        case "quarterly_payout": return t("fd.periodQuarter");
        case "half_yearly_payout": return t("fd.periodHalfYear");
        case "yearly_payout": return t("fd.periodYear");
        default: return "";
      }
    }

    function updateFdCalcPreview({ recalcMatDate = false, fromManualAmt = false } = {}) {
      const principal = Number($("fdFormPrincipal").value) || 0;
      const rate = Number($("fdFormRate").value) || 0;
      const tenure = Math.max(1, Number($("fdFormTenure").value) || 12);
      const start = $("fdFormStartDate").value || state.refDate;
      const comp = $("fdFormCompounding").value;
      const payout = $("fdFormPayout").value;
      if (recalcMatDate || !$("fdFormMaturityDate").value) {
        $("fdFormMaturityDate").value = FdEngine.addMonthsISO(start, tenure);
      }

      const customInput = fromManualAmt || fdMatManualOverride ? Number($("fdFormMaturityAmt").value) : 0;
      const calc = FdEngine.describeCalculation(principal, rate, tenure, comp, payout, customInput);

      if (!fromManualAmt && !fdMatManualOverride) {
        $("fdFormMaturityAmt").value = principal > 0 ? calc.autoMaturity.toFixed(2) : "";
      }

      const matDateStr = Engine.formatDisplayDate($("fdFormMaturityDate").value);
      const formulaText = calc.isSimpleOrPayout
        ? t("fd.calcSimpleFormula", {
            principal: Engine.formatINR(calc.principal),
            rate: calc.ratePct,
            years: calc.years,
            autoAmt: Engine.formatINR(calc.autoMaturity),
          })
        : t("fd.calcCompFormula", {
            principal: Engine.formatINR(calc.principal),
            rate: calc.ratePct,
            n: calc.freqPerYear,
            periods: calc.periods,
            autoAmt: Engine.formatINR(calc.autoMaturity),
          });

      const payoutLine = calc.payoutFreq > 0
        ? `<div>${esc(t("fd.calcPayoutLine", {
            payout: Engine.formatINR(calc.periodicPayout),
            period: getFdPeriodLabel(calc.payoutType),
            principal: Engine.formatINR(calc.principal),
          }))}</div>`
        : "";

      const customLine = calc.isCustomOverride
        ? `<div class="muted-text">${esc(t("fd.calcCustomNote", { autoAmt: Engine.formatINR(calc.autoMaturity) }))}</div>`
        : "";

      $("fdCalcPreviewBox").innerHTML = `
        <div class="fd-calc-breakdown">
          <strong>${esc(t("fd.calcHeading", { date: matDateStr }))}</strong>
          <div class="fd-calc-formula">${esc(formulaText)}</div>
          ${payoutLine}
          <div><strong>${esc(t("fd.calcMaturityLine", {
            amt: Engine.formatINR(calc.finalMaturity),
            interest: Engine.formatINR(calc.interest),
            yield: calc.effectiveYieldPct,
          }))}</strong></div>
          ${customLine}
        </div>
      `;
    }

    function openFdModal(fd = null) {
      $("fdFormId").value = fd ? fd.id : "";
      $("fdModalTitle").textContent = fd ? t("fd.modalEditTitle") : t("fd.modalAddTitle");
      $("fdFormNo").value = fd ? fd.fd_no : "";
      $("fdFormHolder").value = fd ? fd.holder_name : "";
      $("fdFormBank").value = fd ? (fd.bank_branch || "") : "";
      $("fdFormPrincipal").value = fd ? fd.principal_amount : "";
      $("fdFormRate").value = fd ? fd.interest_rate : 7.1;
      $("fdFormTenure").value = fd ? fd.tenure_months : 12;
      $("fdFormStartDate").value = fd ? fd.start_date : state.refDate;
      $("fdFormMaturityDate").value = fd ? fd.maturity_date : FdEngine.addMonthsISO(state.refDate, 12);
      $("fdFormCompounding").value = fd ? fd.compounding : "quarterly";
      $("fdFormPayout").value = fd ? fd.payout_type : "cumulative";
      $("fdFormStatus").value = fd ? (fd.status || "active") : "active";
      $("fdFormNominee").value = fd ? (fd.nominee || "") : "";
      $("fdFormAutoRenew").checked = fd ? Boolean(fd.auto_renew) : false;
      $("fdFormNotes").value = fd ? (fd.notes || "") : "";

      if (fd) {
        const autoAmt = FdEngine.calculateMaturityAmount(
          fd.principal_amount,
          fd.interest_rate,
          fd.tenure_months,
          fd.compounding,
          fd.payout_type
        );
        fdMatManualOverride = fd.maturity_amount > 0 && Math.abs(Number(fd.maturity_amount) - autoAmt) >= 0.01;
        $("fdFormMaturityAmt").value = Number(fd.maturity_amount || autoAmt).toFixed(2);
      } else {
        fdMatManualOverride = false;
        $("fdFormMaturityAmt").value = "";
      }
      updateFdCalcPreview({ recalcMatDate: false, fromManualAmt: false });
      openModal("fdModal");
    }

    $("openAddFdModalBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      openFdModal();
    });
    $("fdHeroAddBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      openFdModal();
    });

    ["fdFormPrincipal", "fdFormRate", "fdFormCompounding", "fdFormPayout"].forEach((id) => {
      $(id).addEventListener("input", () => updateFdCalcPreview({ recalcMatDate: false, fromManualAmt: false }));
      $(id).addEventListener("change", () => updateFdCalcPreview({ recalcMatDate: false, fromManualAmt: false }));
    });
    $("fdFormMaturityAmt").addEventListener("input", () => {
      fdMatManualOverride = Boolean($("fdFormMaturityAmt").value.trim());
      updateFdCalcPreview({ recalcMatDate: false, fromManualAmt: true });
    });
    $("fdRecalcBtn").addEventListener("click", () => {
      fdMatManualOverride = false;
      updateFdCalcPreview({ recalcMatDate: false, fromManualAmt: false });
    });
    ["fdFormStartDate", "fdFormTenure"].forEach((id) => {
      $(id).addEventListener("change", () => updateFdCalcPreview({ recalcMatDate: true, fromManualAmt: false }));
      $(id).addEventListener("input", () => updateFdCalcPreview({ recalcMatDate: true, fromManualAmt: false }));
    });

    $("fdForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!requireAuthenticated()) return;
      const idVal = $("fdFormId").value;
      const payload = {
        id: idVal ? Number(idVal) : undefined,
        fd_no: $("fdFormNo").value.trim(),
        holder_name: $("fdFormHolder").value.trim(),
        bank_branch: $("fdFormBank").value.trim(),
        principal_amount: Number($("fdFormPrincipal").value),
        interest_rate: Number($("fdFormRate").value),
        tenure_months: Number($("fdFormTenure").value),
        start_date: $("fdFormStartDate").value,
        maturity_date: $("fdFormMaturityDate").value,
        compounding: $("fdFormCompounding").value,
        payout_type: $("fdFormPayout").value,
        maturity_amount: $("fdFormMaturityAmt").value ? Number($("fdFormMaturityAmt").value) : 0,
        status: $("fdFormStatus").value,
        nominee: $("fdFormNominee").value.trim(),
        auto_renew: $("fdFormAutoRenew").checked,
        notes: $("fdFormNotes").value.trim(),
      };
      await Connector.upsertFdAccount(payload, state.refDate);
      await AppLock.logAudit(idVal ? "fd_updated" : "fd_created", payload.fd_no, payload.holder_name);
      closeModal("fdModal");
      await refreshData();
      showToast(idVal ? t("fd.toastUpdated") : t("fd.toastAdded"));
    });

    $("fdFilterChips").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-fd-filter]");
      if (!chip) return;
      state.fdFilter = chip.dataset.fdFilter;
      renderFdModule();
    });
    $("fdSearch").addEventListener("input", (e) => {
      state.fdSearch = e.target.value;
      renderFdModule();
    });

    $("exportFdCsvBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      const headers = ["FD No", "Holder Name", "Bank/Branch", "Principal", "Rate %", "Tenure Months", "Start Date", "Maturity Date", "Maturity Value", "Status", "Nominee"];
      const lines = [headers.join(",")];
      for (const f of getFilteredFds(state.fdDistributed)) {
        lines.push([formatAcctNo(f.fd_no), f.holder_name, f.bank_branch, f.principal_amount, f.interest_rate, f.tenure_months, f.start_date, f.maturity_date, f.maturity_amount, f.computed_status, f.nominee || ""].map(toCsvCell).join(","));
      }
      downloadBlob("fd_accounts.csv", lines.join("\n"), "text/csv;charset=utf-8");
    });

    function updateFdRenewPreview() {
      const id = Number($("fdRenewId").value);
      const fd = state.fdDistributed && state.fdDistributed.allFds.find((f) => f.id === id);
      if (!fd) return;
      const start = $("fdRenewStart").value || state.refDate;
      const tenure = Math.max(1, Number($("fdRenewTenure").value) || 12);
      const rate = Number($("fdRenewRate").value) || fd.interest_rate;
      const incInt = $("fdRenewIncludeInterest").checked;
      const principal = incInt ? fd.maturity_amount : fd.principal_amount;
      const nextMatDate = FdEngine.addMonthsISO(start, tenure);
      const nextMatAmt = FdEngine.calculateMaturityAmount(principal, rate, tenure, fd.compounding, fd.payout_type);
      $("fdRenewPreviewBox").textContent = t("fd.renewPreview", {
        principal: Engine.formatINR(principal),
        date: Engine.formatDisplayDate(nextMatDate),
        amt: Engine.formatINR(nextMatAmt),
      });
    }

    ["fdRenewStart", "fdRenewTenure", "fdRenewRate", "fdRenewIncludeInterest"].forEach((id) => {
      $(id).addEventListener("input", updateFdRenewPreview);
      $(id).addEventListener("change", updateFdRenewPreview);
    });

    $("fdRenewForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!requireAuthenticated()) return;
      const id = Number($("fdRenewId").value);
      await Connector.renewFdAccount(
        id,
        {
          startDate: $("fdRenewStart").value,
          tenureMonths: Number($("fdRenewTenure").value),
          interestRate: Number($("fdRenewRate").value),
          includeInterest: $("fdRenewIncludeInterest").checked,
        },
        state.refDate
      );
      await AppLock.logAudit("fd_renewed", String(id), "FD renewed");
      closeModal("fdRenewModal");
      await refreshData();
      showToast(t("fd.toastRenewed"));
    });

    $("fdTableBody").addEventListener("click", async (e) => {
      const renewBtn = e.target.closest("[data-fd-renew]");
      if (renewBtn) {
        if (!requireAuthenticated()) return;
        const fd = state.fdDistributed.allFds.find((f) => f.id === Number(renewBtn.dataset.fdRenew));
        if (!fd) return;
        $("fdRenewId").value = fd.id;
        $("fdRenewSub").textContent = `${fd.holder_name} · ${formatAcctNo(fd.fd_no)}`;
        $("fdRenewStart").value = fd.maturity_date || state.refDate;
        $("fdRenewTenure").value = fd.tenure_months || 12;
        $("fdRenewRate").value = fd.interest_rate || 7.1;
        $("fdRenewIncludeInterest").checked = true;
        updateFdRenewPreview();
        openModal("fdRenewModal");
        return;
      }
      const closeBtn = e.target.closest("[data-fd-close]");
      if (closeBtn) {
        if (!requireAuthenticated()) return;
        const fd = state.fdDistributed.allFds.find((f) => f.id === Number(closeBtn.dataset.fdClose));
        if (fd && confirm(t("fd.confirmClose", { name: fd.holder_name, no: formatAcctNo(fd.fd_no) }))) {
          await Connector.upsertFdAccount({ ...fd, status: "closed" }, state.refDate);
          await AppLock.logAudit("fd_closed", fd.fd_no, fd.holder_name);
          await refreshData();
          showToast(t("fd.toastClosed"));
        }
        return;
      }
      const editBtn = e.target.closest("[data-fd-edit]");
      if (editBtn) {
        if (!requireAuthenticated()) return;
        const fd = state.fdDistributed.allFds.find((f) => f.id === Number(editBtn.dataset.fdEdit));
        if (fd) openFdModal(fd);
        return;
      }
      const delBtn = e.target.closest("[data-fd-delete]");
      if (delBtn) {
        if (!requireDestructivePermission()) return;
        const fd = state.fdDistributed.allFds.find((f) => f.id === Number(delBtn.dataset.fdDelete));
        if (fd && confirm(t("fd.confirmDelete", { name: fd.holder_name, no: formatAcctNo(fd.fd_no) }))) {
          await Connector.deleteFdAccount(fd.id);
          await AppLock.logAudit("fd_deleted", fd.fd_no, fd.holder_name);
          await refreshData();
          showToast(t("fd.toastDeleted"));
        }
      }
    });

    const openFdImport = () => {
      if (!requireAuthenticated()) return;
      state.parsedFdImportRecords = [];
      $("fdPasteText").value = "";
      $("fdImportStatus").textContent = "";
      $("fdConfirmImportBtn").disabled = true;
      openModal("fdImportModal");
    };
    $("openFdImportBtn").addEventListener("click", openFdImport);
    $("fdHeroImportBtn").addEventListener("click", openFdImport);

    function setFdImportPreview(text) {
      const res = FdEngine.parseFdTextTable(text);
      state.parsedFdImportRecords = res.records || [];
      $("fdConfirmImportBtn").disabled = state.parsedFdImportRecords.length === 0;
      $("fdImportStatus").textContent = state.parsedFdImportRecords.length
        ? t("fd.importParsed", { count: state.parsedFdImportRecords.length })
        : t("fd.importZero");
    }

    $("fdBrowseBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      $("fdFileInput").click();
    });
    $("fdFileInput").addEventListener("change", async (e) => {
      if (!requireAuthenticated()) return;
      const f = e.target.files[0];
      if (f) {
        const text = await f.text();
        $("fdPasteText").value = text;
        setFdImportPreview(text);
      }
      e.target.value = "";
    });
    const fdz = $("fdDropzone");
    fdz.addEventListener("dragover", (e) => { e.preventDefault(); fdz.classList.add("dragover"); });
    fdz.addEventListener("dragleave", () => fdz.classList.remove("dragover"));
    fdz.addEventListener("drop", async (e) => {
      e.preventDefault();
      fdz.classList.remove("dragover");
      if (!requireAuthenticated()) return;
      if (e.dataTransfer.files.length) {
        const text = await e.dataTransfer.files[0].text();
        $("fdPasteText").value = text;
        setFdImportPreview(text);
      }
    });
    $("fdParseBtn").addEventListener("click", () => {
      if (!requireAuthenticated()) return;
      setFdImportPreview($("fdPasteText").value);
    });
    $("fdConfirmImportBtn").addEventListener("click", async () => {
      if (!requireAuthenticated() || !state.parsedFdImportRecords.length) return;
      const res = await Connector.importFdAccounts(state.parsedFdImportRecords, "merge", state.refDate);
      await AppLock.logAudit("fd_import", "CSV/Text", `${res.imported} imported`);
      closeModal("fdImportModal");
      await refreshData();
      showToast(t("fd.toastImported", { count: res.imported }));
    });

    $("clearAllDataBtn").addEventListener("click", async () => {
      if (!requireDestructivePermission()) return;
      if (!confirm(t("confirm.clearAll"))) return;
      await Connector.clearAllLocalOrReplace();
      await AppLock.logAudit("rd_all_cleared", "all_accounts", "Cleared all RD data");
      closeModal("settingsModal");
      await refreshData();
      if (!$("module-admin").classList.contains("hidden")) {
        await renderAdminSecurity();
      }
      showToast(t("toast.allCleared"));
    });
  }

  async function boot() {
    applyTheme(state.theme);
    I18n.setLang(state.lang);
    updateLangSwitcherUI();

    let lastLoadedIdentity = null;
    AppLock.setConnector(Connector);
    AppLock.setOnStateChange(async (isLocked) => {
      updateLockButtonUI();
      if (isLocked) {
        if (!AppLock.getCurrentUserId()) {
          lastLoadedIdentity = null;
        }
        return;
      }
      if (AppLock.isAuthenticated()) {
        const curId = `${AppLock.getCurrentUserId() || ""}:${(AppLock.getCurrentUser() && AppLock.getCurrentUser().role) || ""}`;
        if (curId !== lastLoadedIdentity || AppLock.isAdmin()) {
          lastLoadedIdentity = curId;
          state.isDemoSession = false;
          await refreshData();
        }
      }
    });

    AppLock.init();
    state.connectionMode = await Connector.init();
    updateConnectionBadgeUI();
    await AppLock.syncFromServer({ lockIfNewlyEnabled: true, force: true });
    updateLockButtonUI();
    bindEvents();

    if (AppLock.isEnabled()) {
      // Data will load automatically once the user unlocks
      if (!AppLock.locked) {
        lastLoadedIdentity = `${AppLock.getCurrentUserId() || ""}:${(AppLock.getCurrentUser() && AppLock.getCurrentUser().role) || ""}`;
        await refreshData();
      }
    } else {
      const existing = await Connector.loadAll(state.refDate);
      state.hasExistingData =
        (existing.accounts && existing.accounts.length > 0) ||
        (existing.lots && existing.lots.length > 0) ||
        (existing.fdAccounts && existing.fdAccounts.length > 0);
      AppLock.showSignupGate({ allowDemo: !state.hasExistingData && !hasCompletedDemo() });
    }
  }

  boot();
})();
