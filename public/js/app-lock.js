/**
 * App Lock Manager:
 * - Password (SHA-256) + Change Password + Recovery Question/Key + Forgot Password reset
 * - Fingerprint / Touch ID (WebAuthn platform authenticator) multi-device synced credentials
 * - Syncs lock config, password hash, recovery info, and biometric credentials via SQLite backend
 * - Blurs & blocks the entire background app when locked (locks on refresh & after 3 min idle)
 */
(function (global) {
  "use strict";

  const LOCK_STORAGE_KEY = "rd_tracker_lock_v1";
  const LAST_USER_KEY = "rd_tracker_last_user_v1";
  const INACTIVITY_MS = 3 * 60 * 1000; // 3 minutes
  const SYNC_INTERVAL_MS = 15 * 1000; // throttle background sync checks

  function normalizeUserId(uid) {
    return String(uid || "").trim().toLowerCase();
  }

  function isValidUserId(uid) {
    return /^[a-z0-9._-]{2,32}$/.test(normalizeUserId(uid));
  }

  function tr(key, fallback, vars) {
    if (global.RDI18n && typeof global.RDI18n.t === "function") {
      const val = global.RDI18n.t(key, vars);
      if (val && val !== key) return val;
    }
    return fallback;
  }

  function bufToB64Url(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function b64UrlToBuf(str) {
    const pad = "=".repeat((4 - (str.length % 4)) % 4);
    const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  function fallbackHash(text) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return "fb_" + (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(str);
    }
    const enc = unescape(encodeURIComponent(str));
    const arr = new Uint8Array(enc.length);
    for (let i = 0; i < enc.length; i++) arr[i] = enc.charCodeAt(i);
    return arr;
  }

  function sha256Pure(str) {
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    const msg = utf8Bytes(str);
    const bitLen = msg.length * 8;
    const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLen);
    buf.set(msg);
    buf[msg.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));

    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach((val, idx) => outView.setUint32(idx * 4, val, false));
    return bufToB64Url(out.buffer);
  }

  async function hashSecret(secret, salt) {
    const input = `${salt}:${secret}`;
    if (global.crypto && global.crypto.subtle) {
      const digest = await global.crypto.subtle.digest("SHA-256", utf8Bytes(input));
      return bufToB64Url(digest);
    }
    return sha256Pure(input);
  }

  async function verifySecretHash(secret, salt, expectedHash) {
    if (!expectedHash || !salt) return false;
    const input = `${salt}:${secret}`;
    if (String(expectedHash).startsWith("fb_")) {
      return fallbackHash(input) === expectedHash;
    }
    const computed = await hashSecret(secret, salt);
    return computed === expectedHash;
  }

  function detectDeviceLabel() {
    const nav = global.navigator || (typeof navigator !== "undefined" ? navigator : null);
    const ua = (nav && nav.userAgent) || "";
    let os = "Device";
    if (/iPhone/i.test(ua)) os = "iPhone";
    else if (/iPad/i.test(ua)) os = "iPad";
    else if (/Android/i.test(ua)) os = "Android";
    else if (/Macintosh|Mac OS/i.test(ua)) os = "Mac";
    else if (/Windows/i.test(ua)) os = "Windows";
    else if (/Linux/i.test(ua)) os = "Linux";

    let browser = "";
    if (/Edg\//i.test(ua)) browser = "Edge";
    else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = "Chrome";
    else if (/Firefox\//i.test(ua)) browser = "Firefox";
    else if (/Safari\//i.test(ua)) browser = "Safari";

    return browser ? `${os} (${browser})` : os;
  }

  function detectTimezone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch (_) {
      return "";
    }
  }

  function randomSalt() {
    if (global.crypto && global.crypto.getRandomValues) {
      const arr = new Uint8Array(16);
      global.crypto.getRandomValues(arr);
      return bufToB64Url(arr.buffer);
    }
    return String(Date.now()) + "_" + Math.random().toString(36).slice(2);
  }

  function generateRecoveryKey() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const pick = (n) => {
      let s = "";
      for (let i = 0; i < n; i++) {
        if (global.crypto && global.crypto.getRandomValues) {
          const arr = new Uint32Array(1);
          global.crypto.getRandomValues(arr);
          s += chars[arr[0] % chars.length];
        } else {
          s += chars[Math.floor(Math.random() * chars.length)];
        }
      }
      return s;
    };
    return `RD-${pick(4)}-${pick(4)}`;
  }

  function migrateConfig(raw) {
    const cfg = raw && typeof raw === "object" ? { ...raw } : { enabled: false, updatedAt: 0 };
    if (!Array.isArray(cfg.users)) cfg.users = [];
    if (!cfg.users.length && cfg.passwordHash && cfg.salt) {
      const legacyCreds = Array.isArray(cfg.webauthnCredentials)
        ? cfg.webauthnCredentials
        : (cfg.webauthnCredId ? [{ id: cfg.webauthnCredId, rpId: "", label: "Device", addedAt: 0 }] : []);
      cfg.users = [{
        userId: "admin",
        displayName: "Admin",
        role: "admin",
        disabled: false,
        salt: cfg.salt,
        passwordHash: cfg.passwordHash,
        recoveryQuestion: cfg.recoveryQuestion || "",
        recoverySalt: cfg.recoverySalt || "",
        recoveryAnswerHash: cfg.recoveryAnswerHash || "",
        recoveryKeySalt: cfg.recoveryKeySalt || "",
        recoveryKeyHash: cfg.recoveryKeyHash || "",
        webauthnCredentials: legacyCreds,
        createdAt: cfg.updatedAt || Date.now(),
        updatedAt: cfg.updatedAt || Date.now(),
        lastLoginAt: 0,
        failedAttempts: 0,
      }];
    }
    cfg.users = cfg.users
      .filter((u) => u && normalizeUserId(u.userId))
      .map((u) => ({
        ...u,
        userId: normalizeUserId(u.userId),
        displayName: String(u.displayName || u.userId).trim(),
        role: u.role === "admin" ? "admin" : "user",
        disabled: Boolean(u.disabled),
        blockedAt: Number(u.blockedAt || 0),
        blockReason: String(u.blockReason || ""),
        sessionEpoch: Number(u.sessionEpoch || 0),
        loginCount: Number(u.loginCount || 0),
        lastDevice: String(u.lastDevice || ""),
        lastLoginAt: Number(u.lastLoginAt || 0),
        failedAttempts: Number(u.failedAttempts || 0),
        webauthnCredentials: Array.isArray(u.webauthnCredentials) ? u.webauthnCredentials.filter((c) => c && c.id) : [],
      }));
    if (cfg.users.length > 0 && !cfg.users.some((u) => u.role === "admin" && !u.disabled)) {
      const fallbackAdmin = cfg.users.find((u) => !u.disabled) || cfg.users[0];
      fallbackAdmin.role = "admin";
      fallbackAdmin.disabled = false;
    }
    const mins = Number(cfg.inactivityMinutes);
    cfg.inactivityMinutes = Number.isFinite(mins) && mins >= 0 ? mins : 3;
    cfg.restrictDestructiveToAdmin = cfg.restrictDestructiveToAdmin !== false;
    cfg.allowSelfSignup = cfg.allowSelfSignup !== false;
    const maxFail = Number(cfg.maxFailedAttempts);
    cfg.maxFailedAttempts = Number.isFinite(maxFail) && maxFail >= 0 ? maxFail : 5;
    cfg.auditLog = Array.isArray(cfg.auditLog) ? cfg.auditLog.slice(0, 200) : [];
    return cfg;
  }

  class AppLockManager {
    constructor() {
      this.config = this._loadConfig();
      this.currentUserId = this.getLastUserId();
      this.locked = Boolean(this.config.enabled && this.config.users.length > 0);
      this.lastActivityAt = Date.now();
      this.lastSyncAt = 0;
      this._listenersBound = false;
      this._onStateChange = null;
      this._connector = null;
    }

    setConnector(connector) {
      this._connector = connector;
    }

    getLastUserId() {
      try {
        return normalizeUserId(localStorage.getItem(LAST_USER_KEY) || "");
      } catch (_) {
        return "";
      }
    }

    setLastUserId(uid) {
      const norm = normalizeUserId(uid);
      try {
        if (norm) localStorage.setItem(LAST_USER_KEY, norm);
        else localStorage.removeItem(LAST_USER_KEY);
      } catch (_) {}
    }

    _loadConfig() {
      try {
        const raw = localStorage.getItem(LOCK_STORAGE_KEY);
        return migrateConfig(raw ? JSON.parse(raw) : { enabled: false, updatedAt: 0, users: [] });
      } catch (_) {
        return migrateConfig({ enabled: false, updatedAt: 0, users: [] });
      }
    }

    _saveConfigLocal(cfg) {
      this.config = migrateConfig(cfg);
      try {
        localStorage.setItem(LOCK_STORAGE_KEY, JSON.stringify(this.config));
      } catch (_) {}
    }

    async _saveConfig(cfg) {
      const migrated = migrateConfig(cfg);
      const next = {
        ...migrated,
        updatedAt: Date.now(),
      };
      this._saveConfigLocal(next);
      if (this._connector && this._connector.mode === "api") {
        try {
          await this._connector.saveAppLockConfig(next);
          this.lastSyncAt = Date.now();
        } catch (_) {
          // Local copy remains saved even if offline
        }
      }
    }

    _usersFingerprint(cfg) {
      return (cfg.users || [])
        .map((u) => `${u.userId}:${u.passwordHash || ""}:${u.disabled ? 1 : 0}:${u.sessionEpoch || 0}`)
        .sort()
        .join("|");
    }

    async syncFromServer({ lockIfNewlyEnabled = false, force = false } = {}) {
      if (!this._connector || this._connector.mode !== "api") return false;
      const now = Date.now();
      if (!force && now - this.lastSyncAt < 3000) return false;
      this.lastSyncAt = now;

      let remoteRaw;
      try {
        remoteRaw = await this._connector.getAppLockConfig();
      } catch (_) {
        return false;
      }
      if (!remoteRaw || typeof remoteRaw !== "object") return false;
      const remote = migrateConfig(remoteRaw);

      const local = this.config || migrateConfig({ enabled: false, updatedAt: 0 });
      const remoteTs = Number(remote.updatedAt || 0);
      const localTs = Number(local.updatedAt || 0);
      const remoteHasAuth = Boolean(remote.enabled && remote.users.length > 0);
      const localHasAuth = Boolean(local.enabled && local.users.length > 0);

      if (remoteTs > localTs || (!localTs && remoteHasAuth)) {
        const prevSig = this._usersFingerprint(local);
        const wasEnabled = this.isEnabled();
        this._saveConfigLocal(remote);

        if (remoteHasAuth) {
          const nextSig = this._usersFingerprint(this.config);
          const usersChanged = prevSig && nextSig !== prevSig;
          const activeUser = this.currentUserId ? this.getUser(this.currentUserId) : null;
          const activeMissing = Boolean(this.currentUserId && !activeUser);
          const activeDisabled = Boolean(activeUser && activeUser.disabled);
          if (!wasEnabled || usersChanged || activeMissing || activeDisabled || lockIfNewlyEnabled) {
            this.locked = true;
            this._applyLockDOM(
              activeDisabled
                ? tr("err.userSuspended", "This account has been suspended by an Administrator.")
                : (usersChanged || activeMissing
                    ? tr("lock.reasonRemoteUpdate", "Security settings updated on another device.")
                    : tr("lock.reasonBoot", "App is locked. Verify password or fingerprint to continue."))
            );
          } else if (this._onStateChange) {
            this._onStateChange(this.locked);
          }
          try {
            if (typeof CustomEvent !== "undefined" && typeof document !== "undefined") {
              document.dispatchEvent(new CustomEvent("app-lock-synced"));
            }
          } catch (_) {}
        } else {
          this.locked = false;
          this._applyLockDOM();
        }
        return true;
      }

      if (localTs > remoteTs && (localHasAuth || local.updatedAt > 0)) {
        try {
          await this._connector.saveAppLockConfig(local);
        } catch (_) {}
      }
      return false;
    }

    isEnabled() {
      return Boolean(this.config.enabled && this.config.users.length > 0);
    }

    isAuthenticated() {
      return this.isEnabled() && !this.locked;
    }

    getUsers() {
      return this.config.users || [];
    }

    getUser(userId) {
      const norm = normalizeUserId(userId);
      if (!norm) return null;
      const users = this.getUsers();
      const direct = users.find((u) => u.userId === norm);
      if (direct) return direct;
      const slug = norm.replace(/\s+/g, ".").replace(/[^a-z0-9._-]/g, "");
      if (slug) {
        const bySlug = users.find((u) => u.userId === slug);
        if (bySlug) return bySlug;
      }
      const byDisplay = users.filter((u) => String(u.displayName || "").trim().toLowerCase() === norm);
      return byDisplay.length === 1 ? byDisplay[0] : null;
    }

    getCurrentUser() {
      if (!this.isEnabled() || this.locked) return null;
      const u = this.getUser(this.currentUserId) || this.getUsers()[0] || null;
      return u && !u.disabled ? u : null;
    }

    getCurrentUserId() {
      const u = this.getCurrentUser();
      return u ? u.userId : "";
    }

    isAdmin(userId = null) {
      const u = userId ? this.getUser(userId) : this.getCurrentUser();
      return Boolean(u && u.role === "admin" && !u.disabled);
    }

    getAdmins() {
      return this.getUsers().filter((u) => u.role === "admin" && !u.disabled);
    }

    hasAdminCredentials() {
      return this.getUsers().some((u) => u.role === "admin");
    }

    isReservedAdminId(userId) {
      return normalizeUserId(userId) === "admin" && (this.hasAdminCredentials() || Boolean(this.getUser("admin")));
    }

    getInactivityMinutes() {
      const mins = Number(this.config.inactivityMinutes);
      return Number.isFinite(mins) && mins >= 0 ? mins : 3;
    }

    isDestructiveRestrictedToAdmin() {
      return this.config.restrictDestructiveToAdmin !== false;
    }

    isSelfSignupAllowed() {
      return this.config.allowSelfSignup !== false;
    }

    getMaxFailedAttempts() {
      const m = Number(this.config.maxFailedAttempts);
      return Number.isFinite(m) && m >= 0 ? m : 5;
    }

    getAuditLog() {
      return Array.isArray(this.config.auditLog) ? this.config.auditLog : [];
    }

    _withAuditEntry(cfg, action, target = "", detail = "", actorOverride = null, extra = {}) {
      const actorId = actorOverride || this.getCurrentUserId() || "system";
      const actorObj = (cfg.users || []).find((u) => u.userId === actorId) || this.getUser(actorId);
      const entry = {
        ts: Date.now(),
        actor: actorId,
        action: String(action || "event"),
        target: String(target || ""),
        detail: String(detail || ""),
        device: extra.device || detectDeviceLabel(),
        host: extra.host || ((global.location && global.location.hostname) || "local"),
        role: extra.role || (actorObj ? actorObj.role : ""),
        ip: extra.ip || "",
        tz: extra.tz || detectTimezone(),
      };
      const prev = Array.isArray(cfg.auditLog) ? cfg.auditLog : [];
      return {
        ...cfg,
        auditLog: [entry, ...prev].slice(0, 200),
      };
    }

    async logAudit(action, target = "", detail = "", actorOverride = null, extra = {}) {
      await this._saveConfig(this._withAuditEntry(this.config, action, target, detail, actorOverride, extra));
    }

    async clearAuditLog() {
      if (this.isEnabled() && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      await this._saveConfig({
        ...this.config,
        auditLog: [],
      });
    }

    async setSecurityPolicy({ inactivityMinutes, restrictDestructiveToAdmin, allowSelfSignup, maxFailedAttempts } = {}) {
      if (this.isEnabled() && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      const nextMins = Number(inactivityMinutes);
      const validMins = Number.isFinite(nextMins) && nextMins >= 0 ? nextMins : this.getInactivityMinutes();
      const nextMaxFail = Number(maxFailedAttempts);
      const validMaxFail = Number.isFinite(nextMaxFail) && nextMaxFail >= 0 ? nextMaxFail : this.getMaxFailedAttempts();
      const nextRestrict =
        typeof restrictDestructiveToAdmin === "boolean"
          ? restrictDestructiveToAdmin
          : this.isDestructiveRestrictedToAdmin();
      const nextSelfSignup =
        typeof allowSelfSignup === "boolean"
          ? allowSelfSignup
          : this.isSelfSignupAllowed();
      const nextCfg = this._withAuditEntry(
        {
          ...this.config,
          inactivityMinutes: validMins,
          restrictDestructiveToAdmin: nextRestrict,
          allowSelfSignup: nextSelfSignup,
          maxFailedAttempts: validMaxFail,
        },
        "policy_updated",
        "security",
        `idle=${validMins}m, selfSignup=${nextSelfSignup}, maxFail=${validMaxFail}`
      );
      await this._saveConfig(nextCfg);
    }

    getDefaultUserIdForPrompt() {
      const last = this.getLastUserId();
      if (last && this.getUser(last)) return last;
      const users = this.getUsers();
      return users.length === 1 ? users[0].userId : "";
    }

    getBiometricCredentials(userId = null) {
      const users = userId ? [this.getUser(userId)].filter(Boolean) : this.getUsers();
      const out = [];
      for (const u of users) {
        for (const c of u.webauthnCredentials || []) {
          if (c && c.id) out.push({ ...c, userId: u.userId });
        }
      }
      return out;
    }

    getMatchingBiometricCredentials(userId = null) {
      const host = (global.location && global.location.hostname) || "localhost";
      return this.getBiometricCredentials(userId).filter((c) => !c.rpId || c.rpId === host);
    }

    hasBiometric(userId = null) {
      return this.getMatchingBiometricCredentials(userId).length > 0;
    }

    hasAnySyncedBiometric(userId = null) {
      return this.getBiometricCredentials(userId).length > 0;
    }

    getBiometricCount(userId = null) {
      return this.getBiometricCredentials(userId).length;
    }

    hasRecoveryQuestion(userId = null) {
      const u = userId ? this.getUser(userId) : (this.getUser(this.getDefaultUserIdForPrompt()) || this.getUsers()[0]);
      return Boolean(u && u.recoveryQuestion && u.recoveryAnswerHash);
    }

    getRecoveryQuestion(userId = null) {
      const u = userId ? this.getUser(userId) : (this.getUser(this.getDefaultUserIdForPrompt()) || this.getUsers()[0]);
      return (u && u.recoveryQuestion) || "";
    }

    hasRecoveryKey(userId = null) {
      const u = userId ? this.getUser(userId) : (this.getUser(this.getDefaultUserIdForPrompt()) || this.getUsers()[0]);
      return Boolean(u && u.recoveryKeyHash);
    }

    isIpHost() {
      const h = (global.location && global.location.hostname) || "";
      return h === "127.0.0.1" || h === "::1" || h === "[::1]";
    }

    getLocalhostSwitchUrl() {
      if (!global.location) return null;
      const port = global.location.port ? `:${global.location.port}` : "";
      return `http://localhost${port}${global.location.pathname || "/"}`;
    }

    async getBiometricStatus() {
      if (this.isIpHost()) {
        return {
          supported: false,
          ipBlocked: true,
          localhostUrl: this.getLocalhostSwitchUrl(),
          reason: `WebAuthn Fingerprint requires http://localhost${global.location.port ? ":" + global.location.port : ""} (not ${global.location.hostname}).`,
        };
      }
      if (!global.isSecureContext || !global.PublicKeyCredential || !navigator.credentials) {
        return {
          supported: false,
          ipBlocked: false,
          reason: "Fingerprint / Touch ID requires HTTPS or http://localhost.",
        };
      }
      try {
        const ok = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
        return {
          supported: ok,
          ipBlocked: false,
          reason: ok ? "" : "No platform fingerprint / Touch ID sensor detected by browser.",
        };
      } catch (_) {
        return { supported: false, ipBlocked: false, reason: "Biometric check unavailable." };
      }
    }

    async isBiometricSupported() {
      const st = await this.getBiometricStatus();
      return st.supported;
    }

    setOnStateChange(fn) {
      this._onStateChange = fn;
    }

    _applyLockDOM(reasonText = "") {
      const shell = document.querySelector(".app-shell");
      const overlay = document.getElementById("lockOverlay");
      if (!overlay) return;

      if (this.locked) {
        this._resetSignupFields();
        document.body.classList.add("app-locked");
        if (shell) {
          shell.setAttribute("aria-hidden", "true");
          shell.inert = true;
        }
        overlay.classList.remove("hidden");
        const bioBtn = document.getElementById("lockBiometricBtn");
        if (bioBtn) bioBtn.classList.toggle("hidden", !this.hasBiometric());

        const signupPane = document.getElementById("lockSignupPane");
        const unlockPane = document.getElementById("lockUnlockPane");
        const forgotPane = document.getElementById("lockForgotPane");
        const modeTabs = document.getElementById("authModeTabs");
        const tabLogin = document.getElementById("authTabLogin");
        const tabSignup = document.getElementById("authTabSignup");
        const titleEl = document.getElementById("lockOverlayTitle");
        if (titleEl) titleEl.textContent = tr("lock.title", "RD & FD Ledger Login");
        if (modeTabs) modeTabs.classList.remove("hidden");
        if (tabLogin) tabLogin.classList.add("active");
        if (tabSignup) tabSignup.classList.remove("active");
        if (signupPane) signupPane.classList.add("hidden");
        if (unlockPane) unlockPane.classList.remove("hidden");
        if (forgotPane) forgotPane.classList.add("hidden");

        const reasonEl = document.getElementById("lockReasonText");
        if (reasonEl) {
          reasonEl.textContent = reasonText || tr("lock.reasonDefault", "Enter your password or use fingerprint to unlock.");
        }
        const errEl = document.getElementById("lockErrorText");
        if (errEl) errEl.textContent = "";

        const userEl = document.getElementById("lockUserIdInput");
        const pwdEl = document.getElementById("lockPasswordInput");
        const catEl = document.getElementById("lockCategorySelect");
        if (userEl) {
          if (this._justLoggedOut) {
            userEl.value = "";
            this._justLoggedOut = false;
          } else {
            const defId = this.getDefaultUserIdForPrompt();
            if (!userEl.value.trim() && defId) userEl.value = defId;
          }
          const defUser = this.getUser(userEl.value.trim());
          if (catEl && defUser) catEl.value = defUser.role;
        }
        if (pwdEl) pwdEl.value = "";
        const focusTarget = userEl && !userEl.value.trim() ? userEl : pwdEl;
        if (focusTarget && typeof focusTarget.focus === "function") {
          setTimeout(() => focusTarget.focus(), 40);
        }
      } else {
        document.body.classList.remove("app-locked");
        if (shell) {
          shell.removeAttribute("aria-hidden");
          shell.inert = false;
        }
        overlay.classList.add("hidden");
      }

      if (this._onStateChange) this._onStateChange(this.locked);
    }

    _resetSignupFields() {
      if (typeof document === "undefined") return;
      const formEl = document.getElementById("lockSignupForm");
      if (formEl && typeof formEl.reset === "function") formEl.reset();
      for (const id of [
        "signupUserIdInput",
        "signupPasswordInput",
        "signupConfirmInput",
        "signupRecQuestionInput",
        "signupRecAnswerInput",
      ]) {
        const el = document.getElementById(id);
        if (el) el.value = "";
      }
      const signupCat = document.getElementById("signupCategorySelect");
      if (signupCat) {
        const hasAdm = this.hasAdminCredentials();
        const admOpt = signupCat.querySelector ? signupCat.querySelector('option[value="admin"]') : null;
        if (admOpt) admOpt.disabled = hasAdm;
        signupCat.value = hasAdm ? "user" : "admin";
      }
      const errEl = document.getElementById("signupErrorText");
      if (errEl) errEl.textContent = "";
    }

    showSignupGate({ allowDemo = true, reason = "" } = {}) {
      const shell = document.querySelector(".app-shell");
      const overlay = document.getElementById("lockOverlay");
      if (!overlay) return;
      this._resetSignupFields();
      document.body.classList.add("app-locked");
      if (shell) {
        shell.setAttribute("aria-hidden", "true");
        shell.inert = true;
      }
      overlay.classList.remove("hidden");

      const titleEl = document.getElementById("lockOverlayTitle");
      if (titleEl) titleEl.textContent = tr("signup.title", "Welcome to RD & FD Ledger");

      const signupPane = document.getElementById("lockSignupPane");
      const unlockPane = document.getElementById("lockUnlockPane");
      const forgotPane = document.getElementById("lockForgotPane");
      const modeTabs = document.getElementById("authModeTabs");
      const tabLogin = document.getElementById("authTabLogin");
      const tabSignup = document.getElementById("authTabSignup");
      if (modeTabs) modeTabs.classList.remove("hidden");
      if (tabLogin) tabLogin.classList.remove("active");
      if (tabSignup) tabSignup.classList.add("active");
      if (signupPane) signupPane.classList.remove("hidden");
      if (unlockPane) unlockPane.classList.add("hidden");
      if (forgotPane) forgotPane.classList.add("hidden");

      const signupCat = document.getElementById("signupCategorySelect");
      if (signupCat) {
        const hasAdm = this.hasAdminCredentials();
        const admOpt = signupCat.querySelector ? signupCat.querySelector('option[value="admin"]') : null;
        if (admOpt) admOpt.disabled = hasAdm;
        if (hasAdm) signupCat.value = "user";
      }

      const descEl = document.getElementById("lockSignupDesc");
      if (descEl) descEl.textContent = reason || tr("signup.desc", "Create your User ID and password to access RD Ledger and protect your data.");

      const formEl = document.getElementById("lockSignupForm");
      const recStep = document.getElementById("signupRecoveryStep");
      const demoWrap = document.getElementById("signupDemoWrap");
      const errEl = document.getElementById("signupErrorText");
      if (formEl) formEl.classList.remove("hidden");
      if (recStep) recStep.classList.add("hidden");
      if (demoWrap) demoWrap.classList.toggle("hidden", !allowDemo);
      if (errEl) errEl.textContent = "";

      const uidEl = document.getElementById("signupUserIdInput");
      if (uidEl && typeof uidEl.focus === "function") {
        setTimeout(() => uidEl.focus(), 40);
      }
      if (this._onStateChange) this._onStateChange(this.locked);
    }

    hideGate() {
      const shell = document.querySelector(".app-shell");
      const overlay = document.getElementById("lockOverlay");
      document.body.classList.remove("app-locked");
      if (shell) {
        shell.removeAttribute("aria-hidden");
        shell.inert = false;
      }
      if (overlay) overlay.classList.add("hidden");
      if (this._onStateChange) this._onStateChange(this.locked);
    }

    lock(reason = "") {
      if (!this.isEnabled()) return false;
      this.locked = true;
      this._applyLockDOM(reason);
      return true;
    }

    async logout(reason = "") {
      const curUser = this.getCurrentUser();
      if (curUser) {
        await this.logAudit("user_logout", curUser.userId, `Signed out (${curUser.role})`, curUser.userId, { role: curUser.role });
      }
      this.currentUserId = null;
      this.setLastUserId("");
      try {
        localStorage.removeItem(LAST_USER_KEY);
      } catch (_) {}
      const userEl = typeof document !== "undefined" ? document.getElementById("lockUserIdInput") : null;
      const pwdEl = typeof document !== "undefined" ? document.getElementById("lockPasswordInput") : null;
      if (userEl) userEl.value = "";
      if (pwdEl) pwdEl.value = "";
      if (!this.isEnabled()) {
        this.locked = false;
        this.showSignupGate({ allowDemo: false, reason: reason || tr("lock.reasonLoggedOut", "You have logged out safely.") });
        return true;
      }
      this._justLoggedOut = true;
      this.locked = true;
      this._applyLockDOM(reason || tr("lock.reasonLoggedOut", "Logged out safely. Sign in with your User ID & password."));
      return true;
    }

    async setPassword(
      newPassword,
      {
        userId = null,
        displayName = null,
        role = null,
        enableLock = true,
        recoveryQuestion = null,
        recoveryAnswer = null,
        rotateRecoveryKey = true,
        createOnly = false,
        selfSignup = false,
      } = {}
    ) {
      const targetId = normalizeUserId(userId || this.getCurrentUserId() || "admin");
      if (!isValidUserId(targetId)) {
        throw new Error(tr("err.invalidUserId", "User ID must be 2–32 chars (letters, numbers, ., _, -)."));
      }
      const pwd = String(newPassword || "");
      if (pwd.length < 4) {
        throw new Error(tr("err.pwdLen", "Password must be at least 4 characters."));
      }
      if (selfSignup && this.isEnabled() && !this.isSelfSignupAllowed()) {
        throw new Error(tr("err.selfSignupDisabled", "New user sign-up is currently disabled by Administrator."));
      }

      const users = [...this.getUsers()];
      const idx = users.findIndex((u) => u.userId === targetId);
      const isNewUser = idx < 0;
      if ((isNewUser || createOnly) && this.isReservedAdminId(targetId)) {
        throw new Error(tr("err.reservedAdminId", "Admin credentials already exist. You cannot create a new login named 'admin'."));
      }
      if (createOnly && !isNewUser) {
        throw new Error(tr("err.userExists", `User ID "${targetId}" already exists.`));
      }

      const salt = randomSalt();
      const passwordHash = await hashSecret(pwd, salt);
      const prev = idx >= 0 ? users[idx] : {};

      const canSetRole = (!this.isEnabled() || this.isAdmin()) && !(selfSignup && this.hasAdminCredentials());
      const requestedRole = canSetRole && (role === "admin" || role === "user") ? role : null;
      const nextRole =
        users.length === 0 || !users.some((u) => u.role === "admin" && !u.disabled)
          ? "admin"
          : (requestedRole || prev.role || "user");

      const nextUser = {
        ...prev,
        userId: targetId,
        displayName: String(displayName || prev.displayName || targetId).trim(),
        role: nextRole,
        disabled: Boolean(prev.disabled),
        blockedAt: Number(prev.blockedAt || 0),
        blockReason: String(prev.blockReason || ""),
        sessionEpoch: Number(prev.sessionEpoch || 0),
        loginCount: isNewUser ? 1 : Number(prev.loginCount || 0),
        lastDevice: detectDeviceLabel(),
        webauthnCredentials: Array.isArray(prev.webauthnCredentials) ? prev.webauthnCredentials : [],
        createdAt: prev.createdAt || Date.now(),
        updatedAt: Date.now(),
        lastLoginAt: prev.lastLoginAt || Date.now(),
        failedAttempts: Number(prev.failedAttempts || 0),
        salt,
        passwordHash,
      };

      if (recoveryQuestion && recoveryAnswer && String(recoveryAnswer).trim().length >= 2) {
        const recSalt = randomSalt();
        const normAns = String(recoveryAnswer).trim().toLowerCase();
        nextUser.recoveryQuestion = String(recoveryQuestion).trim();
        nextUser.recoverySalt = recSalt;
        nextUser.recoveryAnswerHash = await hashSecret(normAns, recSalt);
      }

      let plainRecoveryKey = null;
      if (rotateRecoveryKey || !nextUser.recoveryKeyHash) {
        plainRecoveryKey = generateRecoveryKey();
        const keySalt = randomSalt();
        nextUser.recoveryKeySalt = keySalt;
        nextUser.recoveryKeyHash = await hashSecret(plainRecoveryKey.toUpperCase(), keySalt);
      }

      if (idx >= 0) users[idx] = nextUser;
      else users.push(nextUser);

      const nextCfg = this._withAuditEntry(
        {
          ...this.config,
          enabled: enableLock,
          users,
        },
        isNewUser ? "user_created" : "password_updated",
        targetId,
        `role=${nextUser.role}`,
        this.getCurrentUserId() || targetId,
        { role: nextUser.role }
      );
      await this._saveConfig(nextCfg);

      if (!this.isEnabled() || !this.currentUserId || targetId === this.currentUserId) {
        this.currentUserId = targetId;
        this.setLastUserId(targetId);
      }
      this.lastActivityAt = Date.now();
      if (!enableLock) {
        this.locked = false;
        this._applyLockDOM();
      }
      return { recoveryKey: plainRecoveryKey, user: nextUser };
    }

    async adminUpdateUser(userId, { displayName, role, disabled, blockReason } = {}) {
      if (this.isEnabled() && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      const norm = normalizeUserId(userId);
      const users = [...this.getUsers()];
      const idx = users.findIndex((u) => u.userId === norm);
      if (idx < 0) throw new Error(tr("err.userNotFound", "User ID not found."));
      const cur = users[idx];
      const nextRole = role === "admin" || role === "user" ? role : cur.role;
      const nextDisabled = typeof disabled === "boolean" ? disabled : Boolean(cur.disabled);

      const activeAdminsAfter = users.filter((u, i) => {
        const r = i === idx ? nextRole : u.role;
        const d = i === idx ? nextDisabled : Boolean(u.disabled);
        return r === "admin" && !d;
      });
      if (activeAdminsAfter.length === 0) {
        throw new Error(tr("err.needOneAdmin", "At least one active Admin account must remain."));
      }

      const wasDisabled = Boolean(cur.disabled);
      users[idx] = {
        ...cur,
        displayName: displayName !== undefined ? String(displayName || cur.userId).trim() : cur.displayName,
        role: nextRole,
        disabled: nextDisabled,
        blockedAt: nextDisabled ? (cur.blockedAt || Date.now()) : 0,
        blockReason: nextDisabled
          ? String(blockReason !== undefined ? blockReason : (cur.blockReason || "Blocked by Administrator"))
          : "",
        sessionEpoch: nextDisabled && !wasDisabled ? Number(cur.sessionEpoch || 0) + 1 : Number(cur.sessionEpoch || 0),
        failedAttempts: !nextDisabled && wasDisabled ? 0 : Number(cur.failedAttempts || 0),
        updatedAt: Date.now(),
      };
      const actionName =
        nextDisabled && !wasDisabled
          ? "user_blocked"
          : (!nextDisabled && wasDisabled ? "user_unblocked" : "admin_user_updated");
      const detailParts = [`role=${nextRole}`, `status=${nextDisabled ? "blocked" : "active"}`];
      await this._saveConfig(
        this._withAuditEntry({ ...this.config, users }, actionName, norm, detailParts.join(", "))
      );
      return users[idx];
    }

    async forceLogoutUser(userId) {
      if (this.isEnabled() && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      const norm = normalizeUserId(userId);
      const users = [...this.getUsers()];
      const idx = users.findIndex((u) => u.userId === norm);
      if (idx < 0) throw new Error(tr("err.userNotFound", "User ID not found."));
      users[idx] = {
        ...users[idx],
        sessionEpoch: Number(users[idx].sessionEpoch || 0) + 1,
        updatedAt: Date.now(),
      };
      await this._saveConfig(
        this._withAuditEntry({ ...this.config, users }, "admin_force_logout", norm, "Session revoked by Admin")
      );
      if (norm === this.currentUserId) {
        this.lock(tr("lock.reasonRemoteUpdate", "Signed out by Administrator."));
      }
      return true;
    }

    async adminResetUserPassword(userId, newPassword) {
      if (this.isEnabled() && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      const norm = normalizeUserId(userId);
      const user = this.getUser(norm);
      if (!user) throw new Error(tr("err.userNotFound", "User ID not found."));
      const prevCurId = this.currentUserId;
      const res = await this.setPassword(newPassword, {
        userId: norm,
        displayName: user.displayName,
        role: user.role,
        enableLock: true,
        rotateRecoveryKey: true,
      });
      this.currentUserId = prevCurId || norm;
      if (this.currentUserId) this.setLastUserId(this.currentUserId);
      await this.logAudit("admin_password_reset", norm, "Recovery key rotated");
      return res;
    }

    async changePassword(currentPassword, newPassword, recoveryOpts = {}) {
      const targetId = normalizeUserId(recoveryOpts.userId || this.getCurrentUserId() || "admin");
      if (this.getUser(targetId)) {
        const ok = await this.verifyPassword(currentPassword, targetId);
        if (!ok) {
          throw new Error(tr("err.curPwdWrong", "Current password is incorrect."));
        }
      }
      return this.setPassword(newPassword, { enableLock: true, ...recoveryOpts, userId: targetId });
    }

    async removeUser(userId) {
      if (this.isEnabled() && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      const norm = normalizeUserId(userId);
      const users = this.getUsers();
      if (users.length <= 1) {
        throw new Error(tr("err.cannotRemoveLastUser", "Cannot remove the only user. Use Disable App Lock instead."));
      }
      const nextUsers = users.filter((u) => u.userId !== norm);
      if (nextUsers.length === users.length) return false;
      if (!nextUsers.some((u) => u.role === "admin" && !u.disabled)) {
        throw new Error(tr("err.needOneAdmin", "At least one active Admin account must remain."));
      }
      await this._saveConfig(
        this._withAuditEntry(
          {
            ...this.config,
            users: nextUsers,
          },
          "user_removed",
          norm,
          "Removed by Admin"
        )
      );
      if (this.currentUserId === norm) {
        const nextActive = nextUsers.find((u) => !u.disabled) || nextUsers[0];
        this.currentUserId = nextActive.userId;
        this.setLastUserId(this.currentUserId);
      }
      return true;
    }

    async verifyPassword(candidate, userId = null) {
      const u = this.getUser(userId || this.getCurrentUserId());
      if (!u || !u.passwordHash || !u.salt) return false;
      return verifySecretHash(String(candidate || ""), u.salt, u.passwordHash);
    }

    async verifyRecoveryAnswer(answer, userId = null) {
      const u = this.getUser(userId || this.getDefaultUserIdForPrompt());
      if (!u || !u.recoveryQuestion || !u.recoveryAnswerHash || !u.recoverySalt) return false;
      const norm = String(answer || "").trim().toLowerCase();
      if (!norm) return false;
      return verifySecretHash(norm, u.recoverySalt, u.recoveryAnswerHash);
    }

    async verifyRecoveryKey(keyInput, userId = null) {
      const u = this.getUser(userId || this.getDefaultUserIdForPrompt());
      if (!u || !u.recoveryKeyHash || !u.recoveryKeySalt) return false;
      const norm = String(keyInput || "").trim().toUpperCase();
      if (!norm) return false;
      return verifySecretHash(norm, u.recoveryKeySalt, u.recoveryKeyHash);
    }

    async unlockWithPassword(candidate, userId = null, expectedCategory = "") {
      const normId = normalizeUserId(userId || this.getDefaultUserIdForPrompt());
      if (!normId) {
        throw new Error(tr("err.enterUserId", "Please enter your User ID."));
      }
      const user = this.getUser(normId);
      if (!user) {
        await this.logAudit("login_failed", normId, "Unknown User ID", normId);
        throw new Error(tr("err.invalidLogin", "Invalid User ID or password."));
      }
      const resolvedId = user.userId;
      if (expectedCategory && (expectedCategory === "admin" || expectedCategory === "user") && user.role !== expectedCategory) {
        await this.logAudit("login_failed", resolvedId, `Category mismatch (${expectedCategory})`, resolvedId, { role: user.role });
        throw new Error(tr("err.categoryMismatch", "Selected login category (User / Admin) does not match this User ID."));
      }
      if (user.disabled) {
        await this.logAudit("login_blocked", resolvedId, user.blockReason || "Attempted login while blocked", resolvedId, { role: user.role });
        throw new Error(tr("err.userSuspended", "This account has been suspended by an Administrator."));
      }
      const ok = await this.verifyPassword(candidate, resolvedId);
      if (!ok) {
        const maxFail = this.getMaxFailedAttempts();
        const nextAttempts = Number(user.failedAttempts || 0) + 1;
        const canAutoBlock =
          maxFail > 0 &&
          nextAttempts >= maxFail &&
          (user.role !== "admin" || this.getAdmins().length > 1);
        const users = this.getUsers().map((u) => {
          if (u.userId !== resolvedId) return u;
          return {
            ...u,
            failedAttempts: nextAttempts,
            disabled: canAutoBlock ? true : Boolean(u.disabled),
            blockedAt: canAutoBlock ? Date.now() : Number(u.blockedAt || 0),
            blockReason: canAutoBlock ? `Auto-blocked after ${nextAttempts} failed attempts` : (u.blockReason || ""),
          };
        });
        await this._saveConfig(
          this._withAuditEntry(
            { ...this.config, users },
            canAutoBlock ? "auto_blocked" : "login_failed",
            resolvedId,
            canAutoBlock ? `Blocked after ${nextAttempts} failed tries` : `Wrong password (try #${nextAttempts})`,
            resolvedId,
            { role: user.role }
          )
        );
        throw new Error(
          canAutoBlock
            ? tr("err.userSuspended", "This account has been suspended by an Administrator.")
            : tr("err.invalidLogin", "Invalid User ID or password.")
        );
      }
      const dev = detectDeviceLabel();
      const users = this.getUsers().map((u) =>
        u.userId === resolvedId
          ? {
              ...u,
              failedAttempts: 0,
              lastLoginAt: Date.now(),
              lastDevice: dev,
              loginCount: Number(u.loginCount || 0) + 1,
            }
          : u
      );
      await this._saveConfig(
        this._withAuditEntry(
          { ...this.config, users },
          "login_password",
          resolvedId,
          `Unlocked via password (${user.role})`,
          resolvedId,
          { role: user.role, device: dev }
        )
      );
      this.currentUserId = user.userId;
      this.setLastUserId(user.userId);
      this.locked = false;
      this.lastActivityAt = Date.now();
      this._applyLockDOM();
      return this.getUser(user.userId) || user;
    }

    async resetForgottenPassword({ userId, method, answer, recoveryKey, newPassword }) {
      const pwd = String(newPassword || "");
      if (pwd.length < 4) {
        throw new Error(tr("err.newPwdLen", "New password must be at least 4 characters."));
      }

      let targetId = normalizeUserId(userId || "");
      if (method === "biometric") {
        const res = await this.verifyBiometricAssertion(targetId || null);
        targetId = res.user.userId;
      } else {
        if (!targetId) throw new Error(tr("err.enterUserId", "Please enter your User ID."));
        const targetUser = this.getUser(targetId);
        if (!targetUser) throw new Error(tr("err.userNotFound", "User ID not found."));
        if (targetUser.disabled) {
          throw new Error(tr("err.userSuspended", "This account has been suspended by an Administrator."));
        }
        if (method === "question") {
          const ok = await this.verifyRecoveryAnswer(answer, targetId);
          if (!ok) throw new Error(tr("err.incorrectAns", "Incorrect recovery answer."));
        } else if (method === "key") {
          const ok = await this.verifyRecoveryKey(recoveryKey, targetId);
          if (!ok) throw new Error(tr("err.invalidKey", "Invalid recovery key."));
        } else {
          throw new Error("Unsupported recovery method.");
        }
      }

      const res = await this.setPassword(pwd, { userId: targetId, enableLock: true, rotateRecoveryKey: true });
      this.currentUserId = targetId;
      this.setLastUserId(targetId);
      this.locked = false;
      this.lastActivityAt = Date.now();
      this._applyLockDOM();
      return res;
    }

    async registerBiometric(userId = null) {
      const targetId = normalizeUserId(userId || this.getCurrentUserId() || "admin");
      const user = this.getUser(targetId);
      if (!user) {
        throw new Error(tr("err.userNotFound", "User ID not found. Save the user password first."));
      }
      const status = await this.getBiometricStatus();
      if (!status.supported) {
        throw new Error(status.reason || "Fingerprint / Touch ID is unavailable here.");
      }
      const challenge = new Uint8Array(32);
      crypto.getRandomValues(challenge);
      const userIdBytes = utf8Bytes(`rd-ledger:${targetId}`);

      const host = (global.location && global.location.hostname) || "localhost";
      const cred = await navigator.credentials.create({
        publicKey: {
          challenge,
          rp: { name: "RD Ledger", id: host },
          user: {
            id: userIdBytes,
            name: targetId,
            displayName: user.displayName || targetId,
          },
          pubKeyCredParams: [
            { type: "public-key", alg: -7 },
            { type: "public-key", alg: -257 },
          ],
          authenticatorSelection: {
            authenticatorAttachment: "platform",
            userVerification: "required",
            residentKey: "preferred",
          },
          timeout: 60000,
        },
      });
      if (!cred) throw new Error("Biometric registration was cancelled.");
      const credId = bufToB64Url(cred.rawId);
      const label = detectDeviceLabel();
      const existingCreds = (user.webauthnCredentials || []).filter(
        (c) => !(c.rpId === host && c.label === label) && c.id !== credId
      );
      existingCreds.push({
        id: credId,
        rpId: host,
        label,
        addedAt: Date.now(),
      });

      const users = this.getUsers().map((u) =>
        u.userId === targetId
          ? { ...u, webauthnCredentials: existingCreds, updatedAt: Date.now() }
          : u
      );
      await this._saveConfig({
        ...this.config,
        users,
      });
      return true;
    }

    async removeBiometric(userId = null) {
      const targetId = normalizeUserId(userId || "");
      const curId = this.getCurrentUserId();
      if (this.isEnabled() && targetId && targetId !== curId && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      const users = this.getUsers().map((u) => {
        if (!targetId || u.userId === targetId) {
          return { ...u, webauthnCredentials: [], updatedAt: Date.now() };
        }
        return u;
      });
      await this._saveConfig(
        this._withAuditEntry(
          {
            ...this.config,
            users,
          },
          "biometric_removed",
          targetId || "all",
          "Cleared Touch ID / Fingerprint credentials"
        )
      );
    }

    async verifyBiometricAssertion(userId = null) {
      const normId = normalizeUserId(userId || "");
      const matching = this.getMatchingBiometricCredentials(normId || null);
      if (!matching.length) {
        throw new Error(
          normId
            ? tr("err.noBioForUser", "Fingerprint / Touch ID is not registered for this User ID.")
            : tr("err.noBio", "Fingerprint / Touch ID is not configured.")
        );
      }
      const status = await this.getBiometricStatus();
      if (!status.supported) {
        throw new Error(status.reason || "Biometric unlock is unavailable in this browser context.");
      }
      const challenge = new Uint8Array(32);
      crypto.getRandomValues(challenge);
      const assertion = await navigator.credentials.get({
        publicKey: {
          challenge,
          rpId: (global.location && global.location.hostname) || "localhost",
          allowCredentials: matching.map((c) => ({
            type: "public-key",
            id: b64UrlToBuf(c.id),
            transports: ["internal", "hybrid"],
          })),
          userVerification: "required",
          timeout: 60000,
        },
      });
      if (!assertion) throw new Error("Biometric verification failed.");
      const usedId = bufToB64Url(assertion.rawId);
      const matched = matching.find((c) => c.id === usedId) || matching[0];
      const user = this.getUser(matched.userId);
      if (!user) throw new Error(tr("err.userNotFound", "User ID not found."));
      if (user.disabled) {
        throw new Error(tr("err.userSuspended", "This account has been suspended by an Administrator."));
      }
      return { verified: true, user };
    }

    async unlockWithBiometric(userId = null, expectedCategory = "") {
      const res = await this.verifyBiometricAssertion(userId);
      if (expectedCategory && (expectedCategory === "admin" || expectedCategory === "user") && res.user.role !== expectedCategory) {
        await this.logAudit("login_failed", res.user.userId, `Category mismatch (${expectedCategory})`, res.user.userId, { role: res.user.role });
        throw new Error(tr("err.categoryMismatch", "Selected login category (User / Admin) does not match this User ID."));
      }
      const dev = detectDeviceLabel();
      const users = this.getUsers().map((u) =>
        u.userId === res.user.userId
          ? {
              ...u,
              failedAttempts: 0,
              lastLoginAt: Date.now(),
              lastDevice: dev,
              loginCount: Number(u.loginCount || 0) + 1,
            }
          : u
      );
      await this._saveConfig(
        this._withAuditEntry(
          { ...this.config, users },
          "login_biometric",
          res.user.userId,
          `Unlocked via Fingerprint (${res.user.role})`,
          res.user.userId,
          { role: res.user.role, device: dev }
        )
      );
      this.currentUserId = res.user.userId;
      this.setLastUserId(res.user.userId);
      this.locked = false;
      this.lastActivityAt = Date.now();
      this._applyLockDOM();
      return this.getUser(res.user.userId) || res.user;
    }

    async disableLock({ emergency = false } = {}) {
      if (!emergency && this.isEnabled() && !this.isAdmin()) {
        throw new Error(tr("err.adminRequired", "Administrator permission required."));
      }
      this.currentUserId = "";
      await this._saveConfig({ enabled: false, users: [], auditLog: [] });
      this.locked = false;
      this._applyLockDOM();
    }

    recordActivity() {
      if (!this.locked) {
        this.lastActivityAt = Date.now();
      }
    }

    checkInactivity() {
      if (!this.isEnabled() || this.locked) return;
      const mins = this.getInactivityMinutes();
      if (mins <= 0) return;
      if (Date.now() - this.lastActivityAt >= mins * 60 * 1000) {
        this.lock(tr("lock.reasonIdle", `Locked automatically after ${mins} minutes of inactivity.`));
      }
    }

    init() {
      if (!this._listenersBound) {
        this._listenersBound = true;
        let lastBump = 0;
        const bump = () => {
          const now = Date.now();
          if (now - lastBump > 1000) {
            lastBump = now;
            this.recordActivity();
          }
        };
        ["mousemove", "mousedown", "keydown", "touchstart", "scroll", "click"].forEach((ev) => {
          window.addEventListener(ev, bump, { passive: true });
        });
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) {
            this.checkInactivity();
            this.syncFromServer({ lockIfNewlyEnabled: false });
          }
        });
        window.addEventListener("focus", () => {
          this.checkInactivity();
          this.syncFromServer({ lockIfNewlyEnabled: false });
        });
        setInterval(() => {
          this.checkInactivity();
          if (Date.now() - this.lastSyncAt >= SYNC_INTERVAL_MS) {
            this.syncFromServer({ lockIfNewlyEnabled: false });
          }
        }, 5000);
      }

      this.lastActivityAt = Date.now();
      if (this.isEnabled()) {
        this.locked = true;
        this._applyLockDOM(tr("lock.reasonBoot", "App is locked. Verify password or fingerprint to continue."));
      } else {
        this.locked = false;
        this._applyLockDOM();
      }
    }
  }

  global.RDAppLock = new AppLockManager();
})(window);
