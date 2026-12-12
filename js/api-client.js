/**
 * Architectural Data Connector:
 * Automatically connects to Python + SQLite REST API when served via server.py,
 * and seamlessly falls back to browser localStorage when deployed statically.
 */
(function (global) {
  "use strict";

  const STORAGE_KEY_ACCOUNTS = "rd_tracker_accounts_v1";
  const STORAGE_KEY_PAYMENTS = "rd_tracker_payments_v1";
  const STORAGE_KEY_SETTINGS = "rd_tracker_settings_v1";
  const STORAGE_KEY_LOTS = "rd_tracker_lots_v1";
  const STORAGE_KEY_FDS = "rd_tracker_fd_accounts_v1";

  class DataConnector {
    constructor() {
      this.mode = "local"; // "api" or "local"
    }

    async init() {
      if (window.location.protocol === "file:") {
        this.mode = "local";
        return this.mode;
      }
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        const contentType = res.headers.get("Content-Type") || "";
        if (res.ok && contentType.includes("application/json")) {
          const data = await res.json();
          if (data && data.ok) {
            this.mode = "api";
            return this.mode;
          }
        }
      } catch (_) {
        // Static hosting or offline fallback
      }
      this.mode = "local";
      return this.mode;
    }

    _readLocal(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (_) {
        return fallback;
      }
    }

    _writeLocal(key, val) {
      localStorage.setItem(key, JSON.stringify(val));
    }

    async loadAll(refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const [accRes, payRes, lotRes, fdRes] = await Promise.all([
          fetch(`/api/accounts${q}`),
          fetch("/api/payments"),
          fetch("/api/lots"),
          fetch(`/api/fd${q}`),
        ]);
        if (!accRes.ok || !payRes.ok) throw new Error("Failed to load data from server.");
        const accData = await accRes.json();
        const payData = await payRes.json();
        const lotData = lotRes.ok ? await lotRes.json() : { lots: [] };
        const fdData = fdRes.ok ? await fdRes.json() : { fd_accounts: [] };
        return {
          accounts: accData.accounts || [],
          payments: payData.payments || [],
          lots: lotData.lots || [],
          fdAccounts: fdData.fd_accounts || [],
          settings: accData.settings || { interest_rate: global.RDEngine.DEFAULT_INTEREST_RATE },
        };
      }

      return {
        accounts: this._readLocal(STORAGE_KEY_ACCOUNTS, []),
        payments: this._readLocal(STORAGE_KEY_PAYMENTS, []),
        lots: this._readLocal(STORAGE_KEY_LOTS, []).map(({ rollback_data, ...rest }) => rest),
        fdAccounts: this._readLocal(STORAGE_KEY_FDS, []),
        settings: this._readLocal(STORAGE_KEY_SETTINGS, {
          interest_rate: global.RDEngine.DEFAULT_INTEREST_RATE,
        }),
      };
    }

    async upsertAccount(payload, refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/accounts${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to save account.");
        return data.account;
      }

      const accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
      const accNo = String(payload.account_no || "").trim();
      const idx = accounts.findIndex((a) => a.account_no === accNo || (payload.id && a.id === payload.id));
      const clean = {
        id: idx >= 0 ? accounts[idx].id : Date.now() + Math.floor(Math.random() * 1000),
        account_no: accNo,
        account_name: String(payload.account_name || "").trim(),
        denomination: global.RDEngine.parseAmount(payload.denomination),
        months_paid: global.RDEngine.parseMonthsPaid(payload.months_paid),
        next_due_date: global.RDEngine.parseDateFlexible(payload.next_due_date) || global.RDEngine.todayISO(),
        opening_date: global.RDEngine.parseDateFlexible(payload.opening_date),
        cycle: global.RDEngine.inferCycle(
          global.RDEngine.parseDateFlexible(payload.next_due_date),
          global.RDEngine.parseDateFlexible(payload.opening_date),
          payload.cycle
        ),
        notes: payload.notes || "",
        last_payment_date: idx >= 0 ? accounts[idx].last_payment_date : payload.last_payment_date || null,
        last_payment_timeliness: idx >= 0 ? accounts[idx].last_payment_timeliness : payload.last_payment_timeliness || null,
      };
      if (idx >= 0) {
        accounts[idx] = clean;
      } else {
        accounts.push(clean);
      }
      this._writeLocal(STORAGE_KEY_ACCOUNTS, accounts);
      return clean;
    }

    async importAccounts(records, mode = "merge", refDateISO, label = "Master Schedule Import") {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/accounts/import${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ records, mode, label }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Import failed.");
        return data;
      }

      if (mode === "replace") {
        this._writeLocal(STORAGE_KEY_ACCOUNTS, []);
        this._writeLocal(STORAGE_KEY_PAYMENTS, []);
        this._writeLocal(STORAGE_KEY_LOTS, []);
      }

      const prevAccounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
      const prevMap = new Map(prevAccounts.map((a) => [a.account_no, { ...a }]));
      const lotId = Date.now();

      let imported = 0;
      let totalAmt = 0;
      const errors = [];
      const rollbackItems = [];
      for (let i = 0; i < records.length; i++) {
        try {
          const rec = { ...records[i], lot_id: lotId };
          const prev = prevMap.get(String(rec.account_no || "").trim());
          const saved = await this.upsertAccount(rec, refDateISO);
          imported++;
          totalAmt += Number(saved.denomination || 0);
          rollbackItems.push(prev ? { account_no: saved.account_no, was_created: false, prev } : { account_no: saved.account_no, was_created: true });
        } catch (err) {
          errors.push(`Row ${i + 1}: ${err.message}`);
        }
      }
      if (imported > 0) {
        const lots = this._readLocal(STORAGE_KEY_LOTS, []);
        lots.unshift({
          id: lotId,
          lot_type: "master_import",
          label,
          record_count: imported,
          total_amount: Math.round(totalAmt * 100) / 100,
          summary: `${imported} account(s) imported`,
          uploaded_at: new Date().toISOString(),
          rollback_data: rollbackItems,
        });
        this._writeLocal(STORAGE_KEY_LOTS, lots);
      }
      return { imported, errors, lot_id: imported > 0 ? lotId : null };
    }

    async deleteAccount(accountId) {
      if (this.mode === "api") {
        const res = await fetch(`/api/accounts/${accountId}`, { method: "DELETE" });
        if (!res.ok) throw new Error("Failed to delete account.");
        return true;
      }
      const accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []).filter((a) => a.id !== accountId);
      const payments = this._readLocal(STORAGE_KEY_PAYMENTS, []).filter((p) => p.account_id !== accountId);
      this._writeLocal(STORAGE_KEY_ACCOUNTS, accounts);
      this._writeLocal(STORAGE_KEY_PAYMENTS, payments);
      return true;
    }

    async recordPayment(accountId, installmentsCount = 1, paymentDateISO, note = "", refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/accounts/${accountId}/pay${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            installments_count: installmentsCount,
            payment_date: paymentDateISO,
            note,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to record payment.");
        return data;
      }

      const accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
      const idx = accounts.findIndex((a) => a.id === accountId);
      if (idx < 0) throw new Error("Account not found.");

      const { updated, paymentRecord } = global.RDEngine.applyPayment(
        accounts[idx],
        installmentsCount,
        paymentDateISO
      );
      paymentRecord.note = note || "";
      accounts[idx] = updated;

      const payments = this._readLocal(STORAGE_KEY_PAYMENTS, []);
      payments.unshift(paymentRecord);

      this._writeLocal(STORAGE_KEY_ACCOUNTS, accounts);
      this._writeLocal(STORAGE_KEY_PAYMENTS, payments);
      return { account: updated, payment: paymentRecord };
    }

    async bulkPay(accountIds, installmentsCount = 1, paymentDateISO, note = "", refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/accounts/bulk-pay${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            account_ids: accountIds,
            installments_count: installmentsCount,
            payment_date: paymentDateISO,
            note,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Bulk payment failed.");
        return data;
      }

      let processed = 0;
      const errors = [];
      for (const id of accountIds) {
        try {
          await this.recordPayment(id, installmentsCount, paymentDateISO, note, refDateISO);
          processed++;
        } catch (err) {
          errors.push({ account_id: id, error: err.message });
        }
      }
      return { processed, errors };
    }

    async parsePdfFile(file) {
      const arrayBuffer = await file.arrayBuffer();
      let serverRes = null;
      if (this.mode === "api") {
        try {
          const res = await fetch("/api/parse-pdf", {
            method: "POST",
            headers: { "Content-Type": "application/pdf" },
            body: arrayBuffer,
          });
          if (res.ok) {
            serverRes = await res.json();
            if (serverRes && Array.isArray(serverRes.records) && serverRes.records.length > 0) {
              return serverRes;
            }
          }
        } catch (_) {
          // Fallback to client-side parser
        }
      }
      const clientRes = await global.RDPdfParser.parsePdfClientSide(arrayBuffer);
      if (clientRes && clientRes.records && clientRes.records.length > 0) {
        return clientRes;
      }
      return serverRes || clientRes;
    }

    async parseText(text) {
      if (this.mode === "api") {
        try {
          const res = await fetch("/api/parse-text", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text }),
          });
          if (res.ok) {
            const serverRes = await res.json();
            if (serverRes && Array.isArray(serverRes.records) && serverRes.records.length > 0) {
              return serverRes;
            }
          }
        } catch (_) {
          // Fallback to client-side parser
        }
      }
      return global.RDPdfParser.parseTextTable(text);
    }

    async updateSettings(settings) {
      if (this.mode === "api") {
        const res = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(settings),
        });
        if (res.ok) return await res.json();
      }
      this._writeLocal(STORAGE_KEY_SETTINGS, settings);
      return settings;
    }

    async parsePaidPdfFile(file) {
      const arrayBuffer = await file.arrayBuffer();
      let serverRes = null;
      if (this.mode === "api") {
        try {
          const res = await fetch("/api/parse-paid-pdf", {
            method: "POST",
            headers: { "Content-Type": "application/pdf" },
            body: arrayBuffer,
          });
          if (res.ok) {
            serverRes = await res.json();
            if (serverRes && Array.isArray(serverRes.updates) && serverRes.updates.length > 0) {
              return serverRes;
            }
          }
        } catch (_) {
          // Fallback to client-side parser
        }
      }
      const clientRes = await global.RDPdfParser.parsePaidUpdatesFromPdfClientSide(arrayBuffer);
      if (clientRes && clientRes.updates && clientRes.updates.length > 0) {
        return clientRes;
      }
      return serverRes || clientRes;
    }

    async parsePaidText(text) {
      if (this.mode === "api") {
        try {
          const res = await fetch("/api/parse-paid-text", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text }),
          });
          if (res.ok) {
            const serverRes = await res.json();
            if (serverRes && Array.isArray(serverRes.updates) && serverRes.updates.length > 0) {
              return serverRes;
            }
          }
        } catch (_) {
          // Fallback
        }
      }
      return global.RDPdfParser.parsePaidUpdatesFromText(text);
    }

    async applyPaidUpdates(updates, { createMissing = false, skipDuplicates = true, label = "Paid Update Lot" } = {}, refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/payments/bulk-import${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            updates,
            create_missing: createMissing,
            skip_duplicates: skipDuplicates,
            label,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to apply paid updates.");
        return data;
      }

      const today = refDateISO || global.RDEngine.todayISO();
      let accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
      const payments = this._readLocal(STORAGE_KEY_PAYMENTS, []);
      const lotId = Date.now();

      let applied = 0, totalAmount = 0, skippedDuplicate = 0, skippedFailed = 0, skippedMissing = 0;
      const errors = [];
      const rollbackItems = [];

      const seenKeys = new Set(
        payments.map((p) => `${p.account_no}|${p.payment_date}|${Math.round(Number(p.amount_paid || 0) * 100)}`)
      );

      for (const item of updates) {
        if (item.is_success === false) { skippedFailed++; continue; }
        const accNo = String(item.account_no || "").trim();
        if (!accNo) continue;

        const payDate = global.RDEngine.parseDateFlexible(item.payment_date) || today;
        const count = Math.max(1, Number(item.installments_paid) || 1);
        let acc = accounts.find((a) => a.account_no === accNo);
        let wasCreated = false;
        let prevSnap = null;

        if (!acc) {
          if (!createMissing) { skippedMissing++; continue; }
          wasCreated = true;
          const cycle = global.RDEngine.inferCycle(payDate);
          const [py, pm] = payDate.split("-").map(Number);
          acc = await this.upsertAccount(
            {
              account_no: accNo,
              account_name: item.account_name || accNo,
              denomination: item.denomination || (item.total_deposit ? item.total_deposit / count : 0),
              months_paid: 0,
              next_due_date: global.RDEngine.cycleDueDateForMonth(py, pm, cycle),
              cycle,
              lot_id: lotId,
            },
            refDateISO
          );
          accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
        } else {
          prevSnap = {
            id: acc.id,
            months_paid: acc.months_paid,
            next_due_date: acc.next_due_date,
            last_payment_date: acc.last_payment_date || null,
            last_payment_timeliness: acc.last_payment_timeliness || null,
          };
        }

        const expectedAmt = Math.round(Number(acc.denomination || 0) * count * 100);
        const dupKey = `${accNo}|${payDate}|${expectedAmt}`;
        if (skipDuplicates && seenKeys.has(dupKey)) {
          skippedDuplicate++;
          continue;
        }

        const noteParts = [];
        if (item.aslaas_no) noteParts.push(`ASLAAS: ${item.aslaas_no}`);
        if (Number(item.rebate) > 0) noteParts.push(`Rebate: ${item.rebate}`);
        if (Number(item.default_fee) > 0) noteParts.push(`Default fee: ${item.default_fee}`);

        try {
          const payRes = await this.recordPayment(acc.id, count, payDate, noteParts.join(" | ") || "Paid lot upload", refDateISO);
          // Attach lot_id to stored payment in localStorage
          const curPays = this._readLocal(STORAGE_KEY_PAYMENTS, []);
          const pIdx = curPays.findIndex((p) => p.id === payRes.payment.id);
          if (pIdx >= 0) {
            curPays[pIdx].lot_id = lotId;
            this._writeLocal(STORAGE_KEY_PAYMENTS, curPays);
          }
          applied++;
          totalAmount += Number(payRes.payment.amount_paid || 0);
          rollbackItems.push({ account_no: accNo, was_created: wasCreated, prev: prevSnap, payment_id: payRes.payment.id });
          seenKeys.add(dupKey);
        } catch (err) {
          errors.push(`${accNo}: ${err.message}`);
        }
      }

      if (applied > 0) {
        const lots = this._readLocal(STORAGE_KEY_LOTS, []);
        lots.unshift({
          id: lotId,
          lot_type: "paid_update",
          label,
          record_count: applied,
          total_amount: Math.round(totalAmount * 100) / 100,
          summary: `${applied} payment(s) applied`,
          uploaded_at: new Date().toISOString(),
          rollback_data: rollbackItems,
        });
        this._writeLocal(STORAGE_KEY_LOTS, lots);
      }

      return {
        applied,
        skipped_duplicate: skippedDuplicate,
        skipped_failed: skippedFailed,
        skipped_missing: skippedMissing,
        errors,
        lot_id: applied > 0 ? lotId : null,
      };
    }

    async getLotDetails(lotId, refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/lots/${lotId}${q}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to load lot details.");
        return data.lot;
      }
      const lots = this._readLocal(STORAGE_KEY_LOTS, []);
      const lot = lots.find((l) => l.id === lotId);
      if (!lot) throw new Error("Lot not found.");
      if (lot.lot_type === "paid_update") {
        const payments = this._readLocal(STORAGE_KEY_PAYMENTS, []).filter((p) => p.lot_id === lotId);
        return { ...lot, items: payments };
      }
      const accNos = new Set((lot.rollback_data || []).map((r) => r.account_no));
      const accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []).filter((a) => a.lot_id === lotId || accNos.has(a.account_no));
      return { ...lot, items: accounts };
    }

    async deleteLot(lotId) {
      if (this.mode === "api") {
        const res = await fetch(`/api/lots/${lotId}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to delete lot.");
        return data;
      }
      const lots = this._readLocal(STORAGE_KEY_LOTS, []);
      const lot = lots.find((l) => l.id === lotId);
      if (!lot) throw new Error("Lot not found.");

      let accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
      let payments = this._readLocal(STORAGE_KEY_PAYMENTS, []);
      const rb = lot.rollback_data || [];

      if (lot.lot_type === "paid_update") {
        const delPayIds = new Set(payments.filter((p) => p.lot_id === lotId).map((p) => p.id));
        for (const item of rb) {
          if (item.was_created) {
            accounts = accounts.filter((a) => a.account_no !== item.account_no);
          } else if (item.prev) {
            const idx = accounts.findIndex((a) => a.account_no === item.account_no);
            if (idx >= 0) {
              accounts[idx] = { ...accounts[idx], ...item.prev };
            }
          }
        }
        payments = payments.filter((p) => !delPayIds.has(p.id));
      } else {
        for (const item of rb) {
          if (item.was_created) {
            accounts = accounts.filter((a) => a.account_no !== item.account_no);
          } else if (item.prev) {
            const idx = accounts.findIndex((a) => a.account_no === item.account_no);
            if (idx >= 0) accounts[idx] = { ...item.prev };
          }
        }
      }

      this._writeLocal(STORAGE_KEY_ACCOUNTS, accounts);
      this._writeLocal(STORAGE_KEY_PAYMENTS, payments);
      this._writeLocal(STORAGE_KEY_LOTS, lots.filter((l) => l.id !== lotId));
      return { deleted: true, reverted: rb.length };
    }

    async updatePayment(paymentId, { installmentsCount, paymentDate, note }, refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/payments/${paymentId}${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            installments_count: installmentsCount,
            payment_date: paymentDate,
            note,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to update payment.");
        return data;
      }

      const payments = this._readLocal(STORAGE_KEY_PAYMENTS, []);
      const pIdx = payments.findIndex((p) => p.id === paymentId);
      if (pIdx < 0) throw new Error("Payment not found.");
      const pay = payments[pIdx];
      const accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
      const aIdx = accounts.findIndex((a) => a.id === pay.account_id);
      if (aIdx < 0) throw new Error("Linked account not found.");
      const acc = accounts[aIdx];

      const oldCount = Number(pay.installments_paid || 1);
      const newCountReq = installmentsCount != null ? Math.max(1, Number(installmentsCount)) : oldCount;
      const delta = newCountReq - oldCount;
      const newMonths = Math.max(0, Math.min(60, Number(acc.months_paid) + delta));
      const actualDelta = newMonths - Number(acc.months_paid);
      const finalCount = oldCount + actualDelta;
      const newDue = actualDelta !== 0 ? global.RDEngine.advanceDueDate(acc.next_due_date, actualDelta, acc.cycle) : acc.next_due_date;
      const newAmt = Math.round(Number(pay.denomination || acc.denomination) * finalCount * 100) / 100;
      const newPayDate = paymentDate || pay.payment_date;

      accounts[aIdx] = { ...acc, months_paid: newMonths, next_due_date: newDue, last_payment_date: newPayDate };
      payments[pIdx] = {
        ...pay,
        installments_paid: finalCount,
        amount_paid: newAmt,
        to_month: Number(pay.from_month) + finalCount - 1,
        new_next_due_date: newDue,
        payment_date: newPayDate,
        note: note != null ? note : pay.note,
      };
      this._writeLocal(STORAGE_KEY_ACCOUNTS, accounts);
      this._writeLocal(STORAGE_KEY_PAYMENTS, payments);
      return { payment: payments[pIdx], account: accounts[aIdx] };
    }

    async revertDeletePayment(paymentId) {
      if (this.mode === "api") {
        const res = await fetch(`/api/payments/${paymentId}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to revert payment.");
        return data;
      }

      const payments = this._readLocal(STORAGE_KEY_PAYMENTS, []);
      const pay = payments.find((p) => p.id === paymentId);
      if (!pay) throw new Error("Payment not found.");
      const accounts = this._readLocal(STORAGE_KEY_ACCOUNTS, []);
      const aIdx = accounts.findIndex((a) => a.id === pay.account_id);
      if (aIdx >= 0) {
        const acc = accounts[aIdx];
        const count = Number(pay.installments_paid || 1);
        accounts[aIdx] = {
          ...acc,
          months_paid: Math.max(0, Number(acc.months_paid) - count),
          next_due_date: global.RDEngine.advanceDueDate(acc.next_due_date, -count, acc.cycle),
        };
      }
      this._writeLocal(STORAGE_KEY_ACCOUNTS, accounts);
      this._writeLocal(STORAGE_KEY_PAYMENTS, payments.filter((p) => p.id !== paymentId));
      return { deleted: true };
    }

    async getAppLockConfig() {
      if (this.mode === "api") {
        const res = await fetch("/api/app-lock", { cache: "no-store" });
        if (!res.ok) throw new Error("Failed to load app lock settings.");
        const data = await res.json();
        return data.lock_config || { enabled: false, updatedAt: 0, webauthnCredentials: [] };
      }
      return this._readLocal("rd_tracker_lock_v1", { enabled: false, updatedAt: 0, webauthnCredentials: [] });
    }

    async saveAppLockConfig(lockConfig) {
      if (this.mode === "api") {
        const res = await fetch("/api/app-lock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lock_config: lockConfig }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to save app lock settings.");
        return data.lock_config;
      }
      this._writeLocal("rd_tracker_lock_v1", lockConfig);
      return lockConfig;
    }

    async upsertFdAccount(payload, refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/fd${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to save FD account.");
        return data.fd_account;
      }

      const fds = this._readLocal(STORAGE_KEY_FDS, []);
      const fdNo = String(payload.fd_no || "").trim();
      const idx = fds.findIndex((f) => f.fd_no === fdNo || (payload.id && f.id === payload.id));
      const start = global.RDEngine.parseDateFlexible(payload.start_date) || global.RDEngine.todayISO();
      const tenure = Math.max(1, Number(payload.tenure_months) || 12);
      const rate = Math.max(0, Math.min(25, Number(payload.interest_rate != null ? payload.interest_rate : 7.1)));
      const principal = global.RDEngine.parseAmount(payload.principal_amount);
      const compounding = String(payload.compounding || "quarterly").toLowerCase();
      const payout = String(payload.payout_type || "cumulative").toLowerCase();
      const matDate = global.RDEngine.parseDateFlexible(payload.maturity_date) || global.FDEngine.addMonthsISO(start, tenure);
      const matAmt =
        payload.maturity_amount && Number(payload.maturity_amount) > 0
          ? global.RDEngine.parseAmount(payload.maturity_amount)
          : global.FDEngine.calculateMaturityAmount(principal, rate, tenure, compounding, payout);
      const clean = {
        id: idx >= 0 ? fds[idx].id : Date.now() + Math.floor(Math.random() * 1000),
        fd_no: fdNo,
        holder_name: String(payload.holder_name || "").trim(),
        bank_branch: String(payload.bank_branch || "").trim(),
        principal_amount: principal,
        interest_rate: rate,
        compounding,
        payout_type: payout,
        tenure_months: tenure,
        start_date: start,
        maturity_date: matDate,
        maturity_amount: matAmt,
        nominee: String(payload.nominee || "").trim(),
        auto_renew: Boolean(payload.auto_renew),
        status: String(payload.status || "active").toLowerCase(),
        notes: String(payload.notes || "").trim(),
      };
      if (idx >= 0) fds[idx] = clean;
      else fds.push(clean);
      this._writeLocal(STORAGE_KEY_FDS, fds);
      return clean;
    }

    async importFdAccounts(records, mode = "merge", refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/fd/import${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ records, mode }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "FD import failed.");
        return data;
      }
      if (mode === "replace") {
        this._writeLocal(STORAGE_KEY_FDS, []);
      }
      let imported = 0;
      const errors = [];
      for (let i = 0; i < records.length; i++) {
        try {
          await this.upsertFdAccount(records[i], refDateISO);
          imported++;
        } catch (err) {
          errors.push(`Row ${i + 1}: ${err.message}`);
        }
      }
      return { imported, errors };
    }

    async deleteFdAccount(fdId) {
      if (this.mode === "api") {
        const res = await fetch(`/api/fd/${fdId}`, { method: "DELETE" });
        if (!res.ok) throw new Error("Failed to delete FD account.");
        return true;
      }
      const fds = this._readLocal(STORAGE_KEY_FDS, []).filter((f) => f.id !== fdId);
      this._writeLocal(STORAGE_KEY_FDS, fds);
      return true;
    }

    async renewFdAccount(fdId, { startDate, tenureMonths, interestRate, includeInterest = true } = {}, refDateISO) {
      if (this.mode === "api") {
        const q = refDateISO ? `?ref_date=${encodeURIComponent(refDateISO)}` : "";
        const res = await fetch(`/api/fd/${fdId}/renew${q}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            start_date: startDate,
            tenure_months: tenureMonths,
            interest_rate: interestRate,
            include_interest: includeInterest,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to renew FD account.");
        return data.fd_account;
      }
      const fds = this._readLocal(STORAGE_KEY_FDS, []);
      const cur = fds.find((f) => f.id === fdId);
      if (!cur) throw new Error("FD account not found.");
      const nextStart = startDate || cur.maturity_date || global.RDEngine.todayISO();
      const nextTenure = Math.max(1, Number(tenureMonths || cur.tenure_months || 12));
      const nextRate = interestRate != null ? Number(interestRate) : Number(cur.interest_rate || 7.1);
      const nextPrincipal = includeInterest ? Number(cur.maturity_amount || cur.principal_amount) : Number(cur.principal_amount);
      return this.upsertFdAccount(
        {
          ...cur,
          id: fdId,
          principal_amount: nextPrincipal,
          interest_rate: nextRate,
          tenure_months: nextTenure,
          start_date: nextStart,
          maturity_date: global.FDEngine.addMonthsISO(nextStart, nextTenure),
          maturity_amount: 0,
          status: "active",
        },
        refDateISO
      );
    }

    async clearAllLocalOrReplace() {
      await this.importAccounts([], "replace");
      await this.importFdAccounts([], "replace");
    }
  }

  global.RDDataConnector = new DataConnector();
})(window);
