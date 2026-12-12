"use strict";

if (typeof importScripts === "function" && !globalThis.LFilterDetector) {
  importScripts("detector.js", "diagnostics.js", "cache.js", "vendor.js", "html-source.js", "youtube-about.js", "acquisition.js", "external.js", "verification.js");
}

(() => {
  const D = globalThis.LFilterDetector;
  const W = globalThis.browser || globalThis.chrome;
  const LOCAL = "lfilter_phase1_local";
  const SESSION = "lfilter_phase1_session";
  const DOM_DIAGNOSTICS = "lfilter_dom_diagnostics";
  const SETTINGS_FAILURE = "lfilter_settings_failure";
  const HOST_PERMISSIONS_MISSING = "lfilter_host_permissions_missing";
  const PROOFS = "lfilter_proofs";
  const PROOF_TTL = 60000;
  const PROOF_LIMIT = 1000;
  const SITES = Object.keys(D.PLATFORMS);
  const X_AUTO = D.PLATFORMS.x.auto;
  const BUCKETS = ["white", "black", "once"];
  const PRIORITY = ["white", "once", "black"];
  const bool = (v) => typeof v === "boolean";
  const integer = (v) => Number.isSafeInteger(v) && v >= 0;
  const tables = () => Object.fromEntries(SITES.map((site) => [site, {}]));
  const has = D.own;
  const log = (code) => console.warn("[LFilter]", code);
  const cache = globalThis.LFilterCache.create(W.storage.local, {
    onError: (error) => log(error?.code === "CACHE_INVALID" ? "CACHE_INVALID" : "CACHE_SAVE_FAILED")
  });
  const REQUESTS = new Set(["flushStorage", "patchSettings", "applyDecision", "removeDecision",
    "saveList", "clearList", "exportData", "importData", "clearCache", "reset", "verifyTarget", "diagnostic", "editRule", "checkHostPermissions", "addXFollowingWhitelistBatch", "addYoutubeSubscribedWhitelistBatch", "requestXFinalClick"]);
  const OPERATIONAL = new Set(["researchConcurrency", "xBlacklistAction", "xWhitelistFollowing", "youtubeWhitelistChannels"]);
  const diagnostics = new Map();
  const diagnosticCodes = new Set(["keys", "selector", "body"]);
  const proofs = new Map();
  let proofsReady;
  let proofsLoaded = false;
  let proofWrites = Promise.resolve();
  const pendingRedirects = new Map();
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  const redirectFilter = { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest"], tabId: -1 };
  const HOST_ORIGINS = ["http://*/*", "https://*/*"];
  const decisionReasons = new Set(["direct", "custom_link", "custom_keyword", "external_server"]);
  const extensionBase = new URL(W.runtime.getURL("/"));
  let hostPermissionsMissing = false;
  let hostPermissionRevision = 0;
  let permissionCheckQueue = Promise.resolve();
  let circuits = {};
  let circuitReady;
  let acquisition;
  let external;
  let verification;
  let appliedResearchConcurrency = D.DEFAULTS.researchConcurrency;
  let settingsFailure = false;
  let settingsFailureReady;
  let settingsFailurePersisted;
  let failedSettingsRevision = null;
  let diagnosticsReady;
  let diagnosticWrites = Promise.resolve();

  function initSettingsFailure() {
    if (!settingsFailureReady) settingsFailureReady = W.storage.session.get(SETTINGS_FAILURE).then((stored) => {
      const marker = stored[SETTINGS_FAILURE];
      settingsFailurePersisted = marker === true || D.record(marker);
      failedSettingsRevision = integer(marker?.rev) ? marker.rev : null;
      settingsFailure = settingsFailurePersisted;
    }).catch(() => { settingsFailureReady = null; });
    return settingsFailureReady;
  }

  async function setSettingsFailure(value) {
    await initSettingsFailure();
    if (settingsFailure === value && settingsFailurePersisted === value) return;
    settingsFailure = value;
    failedSettingsRevision = value ? committed?.local.settingsCommitRev ?? null : null;
    try {
      await W.storage.session.set({ [SETTINGS_FAILURE]: value ? { rev: failedSettingsRevision } : false });
      settingsFailurePersisted = value;
      settingsFailureReady = Promise.resolve();
    } catch { log("SETTINGS_FAILURE_FLAG_SAVE_FAILED"); }
    await updateBadge();
    notifyBadgeStatus();
  }

  function initDiagnostics() {
    if (!diagnosticsReady) diagnosticsReady = Promise.all([
      W.storage.session.get(DOM_DIAGNOSTICS), W.tabs.query({}).catch(() => null)
    ]).then(([data, tabs]) => {
      const saved = data[DOM_DIAGNOSTICS];
      if (!D.record(saved)) return;
      const open = tabs && new Set(tabs.map(({ id }) => id));
      for (const [id, item] of Object.entries(saved)) {
        if ((!open || open.has(Number(id))) && integer(Number(id)) && SITES.includes(item?.site) && diagnosticCodes.has(item.code)) {
          diagnostics.set(Number(id), { site: item.site, code: item.code });
        }
      }
      void updateBadge();
    }).catch(() => { diagnosticsReady = null; });
    return diagnosticsReady;
  }

  function notifyBadgeStatus() {
    void W.runtime.sendMessage({ type: "diagnosticsUpdated" }).catch(() => {});
  }

  function badgeStatus(now = Date.now()) {
    const activeCircuits = Object.entries(circuits)
      .filter(([, until]) => Number.isFinite(until) && until > now)
      .map(([route, until]) => ({ route, until }));
    return {
      kind: settingsFailure ? "error" : activeCircuits.length ? "circuit" :
        diagnostics.size ? "dom" : null,
      activeCircuits
    };
  }

  function publishDiagnostics() {
    const saved = Object.fromEntries(diagnostics);
    diagnosticWrites = diagnosticWrites.then(() => W.storage.session.set({ [DOM_DIAGNOSTICS]: saved }))
      .catch(() => log("DIAGNOSTIC_SAVE_FAILED"));
    notifyBadgeStatus();
    return Promise.all([diagnosticWrites, updateBadge()]);
  }

  async function dropDiagnostics(id) {
    await initDiagnostics();
    if (diagnostics.delete(id)) await publishDiagnostics();
  }

  let circuitTimer = 0;

  function scheduleCircuitAlert() {
    clearTimeout(circuitTimer);
    circuitTimer = 0;
    const now = Date.now();
    const active = Object.values(circuits).filter((time) => time > now);
    if (active.length) {
      const earliest = Math.min(...active);
      void W.alarms.create("lfilter-circuit", { when: earliest });
      circuitTimer = setTimeout(() => {
        circuitTimer = 0;
        scheduleCircuitAlert();
        notifyBadgeStatus();
      }, Math.min(2147483647, Math.max(50, earliest - now + 20)));
      circuitTimer?.unref?.();
    } else {
      void W.alarms.clear("lfilter-circuit");
    }
    void updateBadge();
  }

  function initCircuits() {
    if (!circuitReady) circuitReady = W.storage.session.get("yt_circuit").then((data) => {
      circuits = D.record(data.yt_circuit) ? data.yt_circuit : {};
      scheduleCircuitAlert();
    }).catch(() => { circuitReady = null; });
    return circuitReady;
  }

  function recordCircuit({ route, retryAt }) {
    if (retryAt) circuits[route] = retryAt;
    else delete circuits[route];
    scheduleCircuitAlert();
    notifyBadgeStatus();
    void W.storage.session.set({ yt_circuit: { ...circuits } }).catch(() => log("CIRCUIT_SAVE_FAILED"));
  }

  function isPrivateIpv4(a, b, c, _d) {
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224;
  }

  function isPrivateIP(ip) {
    if (typeof ip !== "string" || !ip || ip !== ip.trim()) return true;
    if (!ip.includes(":")) {
      const parts = ip.split(".");
      if (parts.length !== 4 ||
          parts.some((p) => !/^(?:0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255)) {
        return true;
      }
      const [a, b, c, d] = parts.map(Number);
      return isPrivateIpv4(a, b, c, d);
    }

    const literal = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
    if (!/^[0-9a-f:.]+$/i.test(literal)) return true;
    let normalized;
    try {
      normalized = new URL(`http://[${literal}]/`).hostname.slice(1, -1);
    } catch {
      return true;
    }
    const sides = normalized.split("::");
    if (sides.length > 2) return true;
    const left = sides[0] ? sides[0].split(":") : [];
    const right = sides[1] ? sides[1].split(":") : [];
    const missing = sides.length === 2 ? 8 - left.length - right.length : 0;
    if (missing < 0 || (sides.length === 1 && left.length !== 8)) return true;
    const groups = sides.length === 2
      ? [...left, ...Array(missing).fill("0"), ...right]
      : left;
    if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return true;
    const words = groups.map((g) => Number.parseInt(g, 16));
    const [a, b, c, d, e, f, g, h] = words;

    if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0) {
      if (f === 0xffff) return isPrivateIpv4(g >> 8, g & 0xff, h >> 8, h & 0xff);
      return true; // :: / ::1 / 廃止済み IPv4 互換 (::/96) 等
    }
    if ((a & 0xe000) !== 0x2000) return true; // グローバルユニキャスト割り当て範囲外
    if (a === 0x3fff && (b & 0xf000) === 0) return true; // 文書用 3fff::/20
    if (a === 0x2002) return true; // 6to4
    if (a === 0x2001 && b === 0x0db8) return true; // 文書用 2001:db8::/32
    if (a === 0x2001 && b < 0x0200) {
      // 2001::/23 は IANA のグローバル到達可能な例外のみ許可する
      if (b === 1 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 &&
          h >= 1 && h <= 3) return false;
      if (b === 3 || (b === 4 && c === 0x0112)) return false;
      if ((b & 0xfff0) === 0x0020 || (b & 0xfff0) === 0x0030) return false;
      return true;
    }
    return false;
  }

  function observeRedirect(url) {
    if (pendingRedirects.has(url)) return null;
    let startedId, acceptedId, bufferedHop;
    let hopDeliver, hopTimer, hopSettled = false;
    let termDeliver, termTimer, termSettled = false;
    let ambiguous = false, tainted = false, closed = false, ipVerified = false;
    const hopReady = new Promise((resolve) => { hopDeliver = resolve; });
    const terminal = new Promise((resolve) => { termDeliver = resolve; });
    const upgradeOnly = (hop) => {
      try {
        const from = new URL(url), to = new URL(hop?.location, url);
        return from.protocol === "http:" && to.protocol === "https:" &&
          from.host === to.host && from.pathname === to.pathname && from.search === to.search;
      } catch { return false; }
    };
    const settleHop = (hop) => {
      if (hopSettled) return;
      hopSettled = true;
      clearTimeout(hopTimer);
      hopDeliver(hop);
    };
    const settleTerm = (ok) => {
      if (termSettled) return;
      termSettled = true;
      clearTimeout(termTimer);
      termDeliver(ok);
    };
    const deliverIfVerified = () => {
      if (hopSettled || bufferedHop === undefined) return;
      if (tainted) return settleHop({ ...bufferedHop, tainted: true });
      if (bufferedHop && (ipVerified || upgradeOnly(bufferedHop))) settleHop(bufferedHop);
    };
    const readHop = () => {
      if (tainted) {
        settleHop(bufferedHop ? { ...bufferedHop, tainted: true } : { tainted: true });
        return hopReady;
      }
      if (closed || ambiguous) {
        settleHop(null);
        return hopReady;
      }
      deliverIfVerified();
      hopTimer ??= setTimeout(() => settleHop(null), 500);
      return hopReady;
    };
    const slot = {
      start(id) {
        if (startedId === undefined) startedId = id;
        else if (startedId !== id) slot.taint();
      },
      matches(id) {
        return startedId === undefined || startedId === id;
      },
      verifyIp(id, ip) {
        if (acceptedId !== undefined && acceptedId !== id) {
          ambiguous = true;
          bufferedHop = null;
          if (hopTimer !== undefined) settleHop(null);
          return;
        }
        if (typeof ip !== "string" || !ip) return;
        if (isPrivateIP(ip)) return slot.taint();
        ipVerified = true;
        if (hopTimer !== undefined) deliverIfVerified();
      },
      accept(id, hop) {
        if (closed || tainted || ambiguous || hopSettled) return;
        if (acceptedId !== undefined && acceptedId !== id) {
          ambiguous = true;
          bufferedHop = null;
          if (hopTimer !== undefined) settleHop(null);
          return;
        }
        acceptedId = id;
        bufferedHop = hop;
        if (hopTimer !== undefined) deliverIfVerified();
      },
      taint() {
        tainted = true;
        settleHop(bufferedHop ? { ...bufferedHop, tainted: true } : { tainted: true });
        settleTerm(false);
      },
      isTainted() { return tainted; },
      finish(ok) {
        settleTerm(Boolean(ok) && !tainted && !closed && ipVerified);
        if (tainted) settleHop(bufferedHop ? { ...bufferedHop, tainted: true } : { tainted: true });
        else if (!ok && bufferedHop === undefined) settleHop(null);
      },
      waitForTerminal() {
        if (!hasTerminalHook) return Promise.resolve(!tainted && !closed && ipVerified);
        if (tainted || closed) { settleTerm(false); return terminal; }
        if (!termSettled) termTimer ??= setTimeout(() => settleTerm(false), 500);
        return terminal.then((ok) => ok && !tainted && !closed && ipVerified);
      },
      readHop,
      read: () => readHop().then((hop) => hop?.location ?? null),
      close: () => {
        closed = true;
        if (pendingRedirects.get(url) === slot) pendingRedirects.delete(url);
        settleHop(null);
        settleTerm(false);
      }
    };
    pendingRedirects.set(url, slot);
    return slot;
  }

  const hasTerminalHook = typeof W.webRequest.onCompleted?.addListener === "function" &&
    typeof W.webRequest.onErrorOccurred?.addListener === "function";

  async function checkHostPermissions() {
    const revision = ++hostPermissionRevision;
    const permissions = W.permissions;
    let missing = false;
    if (typeof permissions?.contains === "function") {
      try {
        missing = !(await permissions.contains({ origins: HOST_ORIGINS }));
      } catch {
        missing = true;
      }
    }
    if (revision === hostPermissionRevision) hostPermissionsMissing = missing;
    const job = permissionCheckQueue.catch(() => {}).then(async () => {
      if (revision !== hostPermissionRevision) return missing;
      let stored = false;
      try {
        ({ [HOST_PERMISSIONS_MISSING]: stored = false } =
          await W.storage.local.get(HOST_PERMISSIONS_MISSING));
      } catch { /* 読めない場合は遷移なし扱い */ }
      if (stored === true && !missing) {
        try {
          if (verification) await verification.clear();
          else await cache.clear();
        } catch {
          log("CACHE_CLEAR_FAILED");
          return missing;
        }
      }
      if (stored !== missing) {
        try { await W.storage.local.set({ [HOST_PERMISSIONS_MISSING]: missing }); }
        catch { /* フラグ保存失敗は次回に再評価 */ }
      }
      return missing;
    });
    permissionCheckQueue = job.catch(() => {});
    return job;
  }

  function syncResearchConcurrency(settings) {
    const value = D.validResearchConcurrency(settings?.researchConcurrency)
      ? settings.researchConcurrency
      : D.DEFAULTS.researchConcurrency;
    if (value === appliedResearchConcurrency) return;
    appliedResearchConcurrency = value;
    acquisition?.setResearchConcurrency?.(value);
    external?.setResearchConcurrency?.(value);
  }

  async function getAcquisition() {
    await initCircuits();
    acquisition ??= globalThis.LFilterAcquisition.create({ circuits, onCircuit: recordCircuit, observeRedirect,
      parseNote: globalThis.LFilterHTML.parseNote, researchConcurrency: appliedResearchConcurrency });
    return acquisition;
  }

  async function getVerification() {
    const acquisition = await getAcquisition();
    if (verification) return verification;
    external ??= globalThis.LFilterExternal.create({
      transport: acquisition.external,
      researchConcurrency: appliedResearchConcurrency
    });
    verification = globalThis.LFilterVerification.create({ acquisition, cache, external });
    return verification;
  }

  function problem(code, diagnosticCode, extra) {
    const error = Object.assign(new Error(code), { code, diagnosticCode });
    if (code === "STALE" && extra?.staleReason === "proof_unavailable") {
      error.staleReason = "proof_unavailable";
    }
    throw error;
  }
  async function storageStep(code, diagnosticCode, operation) {
    try { return await operation(); }
    catch { problem(code, diagnosticCode); }
  }
  function clone(value) { return structuredClone(value); }

  function freshLocal() {
    return { rev: 0, settingsRev: 0, settingsCommitRev: 0, settings: clone(D.DEFAULTS), white: tables(), black: tables(), youtubeNames: {}, pending: null };
  }
  function freshSession() {
    return { once: tables(), youtubeNames: {}, undo: null };
  }

  function sanitizePatch(patch) {
    if (!D.record(patch) || !Object.keys(patch).length) problem("INVALID");
    const clean = {};
    for (const [key, value] of Object.entries(patch)) {
      if (!has(D.DEFAULTS, key)) problem("INVALID");
      if (key === "youtubeApiKey") {
        if (typeof value !== "string" || !/^[A-Za-z0-9_-]{0,200}$/.test(value)) problem("INVALID");
        clean[key] = value;
      } else if (key === "researchConcurrency") {
        if (!D.validResearchConcurrency(value)) problem("INVALID");
        clean[key] = value;
      } else if (key === "xBlacklistAction") {
        if (!D.validXBlacklistAction(value)) problem("INVALID");
        clean[key] = value;
      } else if (!D.RULE_FIELDS.includes(key)) {
        if (!bool(value)) problem("INVALID");
        clean[key] = value;
      } else {
        if (!Array.isArray(value)) problem("INVALID");
        const result = new Set();
        for (const item of value) {
          const rule = D.cleanRule(key, item);
          if (rule === null) problem("INVALID_RULE");
          result.add(rule);
        }
        clean[key] = [...result];
      }
    }
    return clean;
  }

  function validateTables(value) {
    return D.record(value) && Object.keys(value).length === SITES.length &&
      SITES.every((site) => has(value, site) && D.record(value[site]) &&
        Object.entries(value[site]).every(([key, ts]) => D.validKey(site, key) && integer(ts)));
  }

  function youtubeNames(names, ...lists) {
    return Object.fromEntries(Object.entries(D.record(names) ? names : {}).flatMap(([key, value]) => {
      const name = D.channelName(value);
      return name && lists.some((list) => has(list.youtube, key)) ? [[key, name]] : [];
    }));
  }

  function validOpId(value) {
    return typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
  }

  function readStoredLocal(value) {
    if (value === undefined) return freshLocal();
    if (!D.record(value) || !integer(value.rev) || !integer(value.settingsRev) ||
        value.settingsRev > value.rev ||
        !validateTables(value.white) || !validateTables(value.black) ||
        !(value.pending === null || validOpId(value.pending))) problem("NOT_READY");
    const settings = sanitizePatch(value.settings);
    return { ...value, settingsCommitRev: integer(value.settingsCommitRev) && value.settingsCommitRev <= value.rev
      ? value.settingsCommitRev : 0, settings: { ...D.DEFAULTS, ...settings },
      youtubeNames: youtubeNames(value.youtubeNames, value.white, value.black) };
  }

  function readStoredSession(value) {
    if (value === undefined) return freshSession();
    if (!D.record(value) || !validateTables(value.once)) problem("NOT_READY");
    const undo = value.undo;
    if (undo !== null && (!D.record(undo) || !validOpId(undo.id) ||
        !(validateTables(undo.previous) || (D.validKey(undo.site, undo.key) &&
          (undo.before === null || integer(undo.before)))))) problem("NOT_READY");
    return { ...value, youtubeNames: youtubeNames(value.youtubeNames, value.once) };
  }

  function putLocal(value) { return W.storage.local.set({ [LOCAL]: value }); }
  function putSession(value) { return W.storage.session.set({ [SESSION]: value }); }
  let committed = null;
  let restoring = null;

  async function loadState() {
    const [a, b] = await Promise.all([
      storageStep("NOT_READY", "LOCAL_READ_FAILED", () => W.storage.local.get(LOCAL)),
      storageStep("NOT_READY", "SESSION_READ_FAILED", () => W.storage.session.get(SESSION))
    ]);
    let local = await storageStep("NOT_READY", "LOCAL_STATE_INVALID", () => readStoredLocal(a[LOCAL]));
    let session = await storageStep("NOT_READY", "SESSION_STATE_INVALID", () => readStoredSession(b[SESSION]));
    if (local.pending) {
      // local の公開データはこの時点では旧状態。session の変更だけを補償する。
      const undo = session.undo;
      if (undo?.id === local.pending) {
        session = clone(session);
        if (undo.previous) {
          session.once = undo.previous;
          session.youtubeNames = youtubeNames(undo.previousNames, session.once);
        } else {
          if (undo.before === null) delete session.once[undo.site][undo.key];
          else session.once[undo.site][undo.key] = undo.before;
          if (undo.site === "youtube") {
            const name = D.channelName(undo.beforeName);
            if (undo.before !== null && name) session.youtubeNames[undo.key] = name;
            else delete session.youtubeNames[undo.key];
          }
        }
        session.undo = null;
        await storageStep("NOT_READY", "SESSION_RECOVERY_WRITE_FAILED", () => putSession(session));
      }
      // ブラウザ終了で session が消えていれば復元しない。
      local = { ...local, pending: null };
      await storageStep("NOT_READY", "LOCAL_RECOVERY_WRITE_FAILED", () => putLocal(local));
    }
    committed = { local, session };
    syncResearchConcurrency(local.settings);
    return committed;
  }

  async function restore() {
    if (committed) return committed;
    if (!restoring) restoring = loadState().finally(() => { restoring = null; });
    return restoring;
  }

  async function commit(state, local, site = null, key = null, session = state.session) {
    if (local.white !== state.local.white || local.black !== state.local.black || local.youtubeNames !== state.local.youtubeNames) {
      local = { ...local, youtubeNames: youtubeNames(local.youtubeNames, local.white, local.black) };
    }
    try {
      if (session !== state.session) {
        const id = crypto.randomUUID();
        session.youtubeNames = youtubeNames(session.youtubeNames, session.once);
        session.undo = site && key
          ? { id, site, key, before: state.session.once[site][key] ?? null,
            beforeName: site === "youtube" ? state.session.youtubeNames[key] ?? null : null }
          : { id, previous: state.session.once, previousNames: state.session.youtubeNames };
        // 操作IDだけを local に置く。一時許可の対象・旧値は session から出さない。
        await storageStep("SAVE_FAILED", "LOCAL_WRITE_FAILED", () => putLocal({ ...state.local, pending: id }));
        await storageStep("SAVE_FAILED", "SESSION_WRITE_FAILED", () => putSession(session));
      }
      // 1キーへの書き込みが公開点。以後、残っている undo は未確定操作を示さない。
      await storageStep("SAVE_FAILED", "LOCAL_WRITE_FAILED", () => putLocal(local));
      committed = { local, session };
      syncResearchConcurrency(local.settings);
      return committed;
    } catch (error) {
      committed = null;
      try { await restore(); } catch (recoveryError) {
        problem("RECOVERY_REQUIRED", recoveryError.diagnosticCode);
      }
      problem("SAVE_FAILED", error.diagnosticCode);
    }
  }

  function current(state, site, key, aliases = []) {
    const keys = [key, ...aliases];
    return PRIORITY.find((bucket) => keys.some((value) => has(
      bucket === "once" ? state.session.once[site] : state.local[bucket][site], value
    ))) || null;
  }

  function snapshot(state, site) {
    const { local, session } = state;
    const take = (tablesBySite) => site ? tablesBySite[site] : tablesBySite;
    const { youtubeApiKey, ...publicSettings } = local.settings;
    return {
      rev: local.rev, settingsRev: local.settingsRev, settings: publicSettings,
      ...(site ? {} : { hasApiKey: Boolean(youtubeApiKey), diagnostics: [...diagnostics.values()], settingsFailure,
        badgeStatus: badgeStatus(),
        hostPermissionsMissing, youtubeNames: local.youtubeNames, onceYoutubeNames: session.youtubeNames }),
      white: take(local.white), black: take(local.black), once: take(session.once)
    };
  }

  async function notify(site, rev, sessionChanged = false) {
    const message = { type: sessionChanged ? "sessionUpdated" : "stateUpdated", site, rev };
    // URL を取得する権限は要求しない。本文・キーなしの通知を送り、受信側でサイトを絞る。
    try {
      const tabs = await W.tabs.query({});
      await Promise.allSettled(tabs.filter((tab) => Number.isInteger(tab.id)).map((tab) =>
        W.tabs.sendMessage(tab.id, message, { frameId: 0 })));
    } catch { log("TAB_NOTIFY_FAILED"); }
    try { await W.runtime.sendMessage(message); } catch { /* ポップアップ未表示 */ }
  }

  function xActionEnabled(settings) {
    return D.enabled(settings, "x") &&
      (settings.xBlacklistAction === "mute" || settings.xBlacklistAction === "block");
  }

  async function activeXActionView(preferredTabId = null) {
    try {
      if (Number.isInteger(preferredTabId) && typeof W.tabs?.get === "function") {
        const tab = await W.tabs.get(preferredTabId);
        return D.siteFor(tab?.url) === "x" ? { tabId: tab.id, url: tab.url } : null;
      }
      const [tab] = await W.tabs.query({ active: true, lastFocusedWindow: true });
      return D.siteFor(tab?.url) === "x" ? { tabId: tab.id, url: tab.url } : null;
    } catch {
      return null;
    }
  }

  const X_ACTION_TTL = 8000;
  const X_AUTO_ACTION_TTL = 30000;
  const AUTO_X_ACTION_WINDOW = 60 * 60 * 1000;
  const AUTO_X_ACTION_MAX = 20;
  const X_CLICK_TICKET = "lfilter_pending_x_click";
  let pendingXClick;

  function validXClickTicket(ticket, now = Date.now()) {
    return Boolean(
      D.record(ticket) &&
      typeof ticket.nonce === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(ticket.nonce) &&
      typeof ticket.handle === "string" && D.listKey("x", ticket.handle) === ticket.handle &&
      (ticket.action === "mute" || ticket.action === "block") &&
      bool(ticket.auto) && integer(ticket.timestamp) &&
      integer(ticket.expires) && ticket.expires > now &&
      Number.isInteger(ticket.tabId) &&
      (ticket.documentId === undefined || (typeof ticket.documentId === "string" && ticket.documentId.length > 0))
    );
  }

  async function loadXClickTicket(now = Date.now()) {
    if (pendingXClick === undefined) {
      let stored = null;
      try {
        ({ [X_CLICK_TICKET]: stored = null } = await W.storage.session.get(X_CLICK_TICKET));
      } catch {
        stored = null;
      }
      pendingXClick = validXClickTicket(stored, now) ? stored : null;
    }
    if (pendingXClick && pendingXClick.expires <= now) {
      pendingXClick = null;
      try { await W.storage.session.set({ [X_CLICK_TICKET]: null }); } catch {}
    }
    return pendingXClick;
  }

  async function saveXClickTicket(ticket) {
    await W.storage.session.set({ [X_CLICK_TICKET]: ticket });
    pendingXClick = ticket;
  }

  async function clearXClickTicket(nonce) {
    if (pendingXClick && nonce && pendingXClick.nonce !== nonce) return;
    pendingXClick = null;
    try { await W.storage.session.set({ [X_CLICK_TICKET]: null }); } catch {}
  }

  async function tabMissing(tabId) {
    if (typeof W.tabs?.get !== "function") return false;
    try {
      const tab = await W.tabs.get(tabId);
      return !tab;
    } catch {
      return true;
    }
  }

  async function settleConflictingXClick(conflicts) {
    const ticket = await loadXClickTicket();
    if (!ticket || !conflicts(ticket)) return;
    if (await tabMissing(ticket.tabId)) {
      await clearXClickTicket(ticket.nonce);
      return;
    }
    if (typeof W.tabs?.sendMessage !== "function") {
      await clearXClickTicket(ticket.nonce);
      return;
    }
    const opt = ticket.documentId ? { documentId: ticket.documentId } : { frameId: 0 };
    try {
      const ack = await withTimeout(W.tabs.sendMessage(ticket.tabId, {
        type: "revokeXFinalClick", nonce: ticket.nonce
      }, opt), 1000);
      if (ack?.revoked === true || ack?.executed === true) {
        await clearXClickTicket(ticket.nonce);
        return;
      }
    } catch (error) {
      const text = String(error?.message || "");
      if (/receiving end does not exist|no tab with id/i.test(text) || await tabMissing(ticket.tabId)) {
        await clearXClickTicket(ticket.nonce);
        return;
      }
    }
    if (ticket.expires > Date.now()) problem("RETRY_LATER");
    await clearXClickTicket(ticket.nonce);
  }

  function settingsConflictWithTicket(settings, ticket) {
    return !xActionEnabled(settings) || settings.xBlacklistAction !== ticket.action ||
      (ticket.auto && !settings[X_AUTO]);
  }

  async function requestXFinalClick(state, sender, payload) {
    if (!sender?.tab || sender.frameId !== 0) problem("FORBIDDEN");
    if (!D.record(payload)) problem("INVALID");
    const { rev, timestamp, expires, auto, handle, action, url, nonce } = payload;
    if (!integer(rev) || !integer(timestamp) || !integer(expires) || !bool(auto) ||
        typeof handle !== "string" || D.listKey("x", handle) !== handle ||
        (action !== "mute" && action !== "block") ||
        typeof url !== "string" || url.length > D.LIMIT.url ||
        typeof nonce !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) {
      problem("INVALID");
    }
    const now = Date.now();
    const { local } = state;
    if (expires <= now || D.siteFor(url) !== "x" ||
        !xActionEnabled(local.settings) || local.settings.xBlacklistAction !== action ||
        (auto && !local.settings[X_AUTO]) || !has(local.black.x, handle) ||
        local.black.x[handle] !== timestamp || local.rev < rev) {
      return { ...snapshot(state, "x"), committed: false };
    }
    if (await loadXClickTicket(now)) {
      return { ...snapshot(state, "x"), committed: false };
    }
    if (typeof W.tabs?.sendMessage !== "function") {
      return { ...snapshot(state, "x"), committed: false };
    }
    const ticket = {
      nonce, handle, action, auto, timestamp,
      expires: Math.min(expires, now + 5000),
      tabId: sender.tab.id,
      ...(typeof sender.documentId === "string" && sender.documentId ? { documentId: sender.documentId } : {})
    };
    try {
      await saveXClickTicket(ticket);
    } catch {
      return { ...snapshot(state, "x"), committed: false };
    }
    const opt = sender.documentId ? { documentId: sender.documentId } : { frameId: 0 };
    try {
      const ack = await withTimeout(W.tabs.sendMessage(sender.tab.id, {
        type: "executeXFinalClick", nonce, deadline: ticket.expires
      }, opt), 1500);
      await clearXClickTicket(nonce);
      return { ...snapshot(state, "x"), committed: Boolean(ack?.committed) };
    } catch (error) {
      const text = String(error?.message || "");
      if (/receiving end does not exist|no tab with id/i.test(text) || await tabMissing(sender.tab.id)) {
        await clearXClickTicket(nonce);
        return { ...snapshot(state, "x"), committed: false };
      }
      try {
        const revoke = await withTimeout(W.tabs.sendMessage(sender.tab.id, {
          type: "revokeXFinalClick", nonce
        }, opt), 500);
        if (revoke?.revoked === true || revoke?.executed === true) {
          await clearXClickTicket(nonce);
          return { ...snapshot(state, "x"), committed: revoke?.executed === true };
        }
      } catch {}
      return { ...snapshot(state, "x"), committed: false };
    }
  }

  async function allowAutoXAction() {
    const now = Date.now();
    try {
      const { autoXActionLog = [] } = await W.storage.session.get("autoXActionLog");
      const recent = (Array.isArray(autoXActionLog) ? autoXActionLog : [])
        .filter(t => Number.isFinite(t) && now - t < AUTO_X_ACTION_WINDOW && t <= now);
      if (recent.length >= AUTO_X_ACTION_MAX) {
        await W.storage.session.set({ autoXActionLog: recent });
        return false;
      }
      recent.push(now);
      await W.storage.session.set({ autoXActionLog: recent });
      return true;
    } catch {
      return false;
    }
  }

  async function sendXBlacklistAction(local, handle, view, auto = false, allowed = true) {
    if (!xActionEnabled(local.settings) || !Number.isInteger(view?.tabId) ||
        D.siteFor(view.url) !== "x" || D.listKey("x", handle) !== handle ||
        !has(local.black.x, handle)) return;

    const options = view.documentId ? { documentId: view.documentId } : { frameId: 0 };
    if (!allowed) {
      try {
        await W.tabs.sendMessage(view.tabId, {
          type: "xBlacklistActionSkipped",
          handle,
          url: view.url,
          action: local.settings.xBlacklistAction
        }, options);
      } catch {
        // 通知不能時は見送る。
      }
      return;
    }
    try {
      await W.tabs.sendMessage(view.tabId, {
        type: "xBlacklistAction",
        rev: local.rev,
        timestamp: local.black.x[handle],
        action: local.settings.xBlacklistAction,
        expires: Date.now() + (auto ? X_AUTO_ACTION_TTL : X_ACTION_TTL),
        handle,
        url: view.url,
        id: auto ? null : (view.id ?? null),
        auto
      }, options);
    } catch {
      // 保存は完了済み。アカウント操作だけを見送り、再送しない。
    }
  }

  async function badge(text) {
    try { await W.action?.setBadgeText?.({ text }); } catch { /* 補助通知 */ }
  }

  async function updateBadge() {
    const { kind } = badgeStatus();
    const color = { error: "#9e2f38", circuit: "#b65117", dom: "#89620e" }[kind] || "#264953";
    try {
      if (globalThis.OffscreenCanvas) {
        const canvas = new OffscreenCanvas(32, 32);
        const pen = canvas.getContext("2d");
        pen.fillStyle = color;
        pen.fillRect(2, 2, 28, 28);
        pen.fillStyle = "#ffffff";
        pen.fillRect(9, 9, 14, 3);
        pen.fillRect(12, 15, 8, 3);
        pen.fillRect(15, 21, 2, 5);
        await W.action.setIcon({ imageData: pen.getImageData(0, 0, 32, 32) });
      }
    } catch { /* badge remains available */ }
    try {
      if (kind) await W.action.setBadgeBackgroundColor({ color });
      await badge(kind ? "!" : "");
    } catch { /* 補助通知 */ }
  }

  function senderRole(sender) {
    if (sender.id !== W.runtime.id) return null;
    if (sender.url === W.runtime.getURL("popup.html")) return { popup: true };
    if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0) return null;
    const site = D.siteFor(sender.url);
    if (!site) return null;
    if (sender.tab.url && D.siteFor(sender.tab.url) !== site) return null;
    return { site, sender };
  }

  function targetFrom(site, supplied) {
    if (!D.record(supplied) || !D.validKey(site, supplied.key) || typeof supplied.id !== "string") return null;
    const { id, key, creator, handle, evidence, folded, articleExpected, ownerConflict } = supplied;
    if (site === "youtube" && key !== "video:" + id) return null;
    if (site === "x" && (!/^\d{2,20}$/.test(id) || (handle && !D.validKey("x", handle)) ||
        (key !== "status:" + id && key !== handle))) return null;
    if (site === "note" && (!/^n[0-9a-f]{12}$/.test(id) || key !== creator)) return null;
    const validEvidence = (item) => D.record(item) && typeof item.text === "string" &&
      item.text.length <= D.LIMIT.text && Array.isArray(item.links) && item.links.length <= D.LIMIT.links;
    if (evidence && !validEvidence(evidence)) return null;
    if (ownerConflict !== undefined && !bool(ownerConflict)) return null;
    const validXFlag = (flag) => flag === undefined || (site === "x" && bool(flag));
    if (!validXFlag(folded) || !validXFlag(articleExpected)) return null;
    const visibleReplies = supplied.visibleReplies ?? [];
    if (!Array.isArray(visibleReplies) || visibleReplies.length > 12 || (visibleReplies.length && site !== "x") ||
        !visibleReplies.every((reply) => D.record(reply) && typeof reply.id === "string" &&
          /^\d{2,20}$/.test(reply.id) && reply.id !== id && validEvidence(reply.evidence) &&
          validXFlag(reply.folded) && validXFlag(reply.articleExpected))) return null;
    const aliases = Array.isArray(supplied.aliases) ? supplied.aliases.slice(0, 16).filter((value) => D.validKey(site, value)) : [];
    return { id, key, creator, handle, evidence, aliases, folded, articleExpected, ownerConflict, visibleReplies };
  }

  function pruneProofs(now, limit = PROOF_LIMIT) {
    for (const [key, record] of proofs) if (record.expires <= now) proofs.delete(key);
    while (proofs.size > limit) proofs.delete(proofs.keys().next().value);
  }

  function validStoredProof(key, proof, now) {
    if (typeof key !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key) ||
        !D.record(proof) || !integer(proof.tab) || typeof proof.document !== "string" || !proof.document ||
        typeof proof.url !== "string" || typeof proof.id !== "string" ||
        !integer(proof.settingsRev) || !integer(proof.expires) || proof.expires <= now ||
        (proof.used !== undefined && !bool(proof.used)) ||
        (proof.channelName !== undefined && typeof proof.channelName !== "string") ||
        !Array.isArray(proof.aliases)) return false;
    const site = D.siteFor(proof.url);
    if (!site || !D.validKey(site, proof.key) || !D.validKey(site, proof.creatorKey) ||
        !proof.aliases.every(alias => D.validKey(site, alias))) return false;
    if (site === "youtube") return proof.key === "video:" + proof.id;
    if (site === "note") return /^n[0-9a-f]{12}$/.test(proof.id);
    return /^\d{2,20}$/.test(proof.id);
  }

  function initProofs() {
    if (!proofsReady) {
      proofsReady = Promise.resolve().then(() => W.storage.session.get(PROOFS)).then((stored) => {
        const now = Date.now();
        const rows = stored[PROOFS];
        const saved = new Map();
        if (Array.isArray(rows)) {
          for (const row of rows.slice(-PROOF_LIMIT)) {
            if (Array.isArray(row) && row.length === 2 && validStoredProof(row[0], row[1], now)) {
              saved.set(row[0], row[1]);
            }
          }
        }
        // 読み込み不能だった間に発行・消費したメモリ上の状態を優先する。
        for (const [key, proof] of proofs) {
          saved.delete(key);
          saved.set(key, proof);
        }
        proofs.clear();
        for (const [key, proof] of saved) proofs.set(key, proof);
        pruneProofs(now);
        proofsLoaded = true;
      }).catch(() => {
        // 読み込み失敗時はメモリだけで継続し、次の呼び出しで再度読む。
        proofsReady = undefined;
      });
    }
    return proofsReady;
  }

  function saveProofs() {
    // 読めなかったスナップショットを不完全な Map で上書きしない。
    if (!proofsLoaded) return Promise.resolve();
    const snapshot = [...proofs];
    proofWrites = proofWrites.then(() => W.storage.session.set({ [PROOFS]: snapshot }))
      .catch(() => { log("PROOF_SAVE_FAILED"); });
    return proofWrites;
  }

  async function verifyTarget(message, role) {
    const target = targetFrom(role.site, message.payload);
    if (!target || !role.sender) problem("INVALID");
    const state = await restore();
    const { settingsRev, settings } = state.local;
    if (!D.enabled(settings, role.site) || settingsRev !== message.payload.settingsRev) problem("STALE");
    const checker = await getVerification();
    const hasHandleEntries = role.site === "youtube" && [state.local.white, state.local.black, state.session.once]
      .some((bucket) => Object.keys(bucket.youtube).some((key) => key.startsWith("/@")));
    const result = await checker.verify(role.site, target, settings, role.sender, hasHandleEntries);
    if (committed?.local.settingsRev !== settingsRev) problem("STALE");
    if (result.status === "positive" && result.creatorKey && !role.sender.documentId)
      return { ...result, decisionUnavailable: true };
    if (result.status === "positive" && result.creatorKey && decisionReasons.has(result.reason)) {
      await initProofs();
      if (committed?.local.settingsRev !== settingsRev) problem("STALE");
      const proof = crypto.randomUUID();
      const time = Date.now();
      const proofExpiresAt = time + PROOF_TTL;
      pruneProofs(time, PROOF_LIMIT - 1);
      proofs.set(proof, { tab: role.sender.tab.id, document: role.sender.documentId,
        url: role.sender.url,
        key: target.key, id: target.id, creatorKey: result.creatorKey, aliases: result.aliases || [],
        channelName: result.channelName, settingsRev, expires: proofExpiresAt });
      await saveProofs();
      if (committed?.local.settingsRev !== settingsRev) problem("STALE");
      return { ...result, proof, proofExpiresAt };
    }
    return result;
  }

  function lookupProof(payload) {
    if (typeof payload.proof !== "string") return { verified: null, reason: null };
    const verified = proofs.get(payload.proof);
    if (!verified || verified.expires <= Date.now()) return { verified: null, reason: "proof_unavailable" };
    return { verified: verified.used ? null : verified, reason: null };
  }

  async function verifiedDecision(payload, sender) {
    await initProofs();
    const result = lookupProof(payload);
    const verified = result.verified;
    if (!verified) return result;
    const matches = verified.key === payload.key && verified.id === payload.id &&
      verified.creatorKey === payload.creatorKey && verified.settingsRev === payload.settingsRev &&
      verified.tab === sender?.tab?.id && verified.document === sender?.documentId &&
      verified.url === sender?.url;
    return matches ? result : { verified: null, reason: null };
  }

  function parseHttpUrl(value) {
    if (typeof value !== "string") return null;
    try {
      const u = new URL(value);
      return u.protocol === "https:" || u.protocol === "http:" ? u : null;
    } catch {
      return null;
    }
  }

  function xActionUrl(site, payload, sender) {
    const tabUrl = sender.tab?.url;
    const tabMatchesSite = typeof tabUrl === "string" && D.siteFor(tabUrl) === site;
    const fallback = tabMatchesSite ? tabUrl : sender.url;

    const raw = payload.url;
    if (typeof raw !== "string" || raw.length > D.LIMIT.url) return fallback;

    const u = parseHttpUrl(raw);
    if (!u || u.href !== raw || u.username || u.password || D.siteFor(u.href) !== site) {
      return fallback;
    }

    const senderOrigin = parseHttpUrl(sender.url)?.origin;
    return senderOrigin && u.origin === senderOrigin ? u.href : fallback;
  }

  const X_FOLLOWING_BATCH_LIMIT = D.LIMIT.followingBatchLimit;
  const X_FOLLOWING_WHITE_LIMIT = 10000;

  function sessionProbeError(error) {
    const text = String(error?.message || "");
    return /receiving end does not exist|no tab with id|moved into back\/forward cache/i.test(text)
      ? "stale" : "busy";
  }

  async function probeListSession(sender, message) {
    const opt = sender.documentId ? { documentId: sender.documentId } : { frameId: 0 };
    try {
      const ack = await withTimeout(W.tabs.sendMessage(sender.tab.id, message, opt), 1500);
      if (ack?.valid === false) return "stale";
      if (ack?.valid !== true) return "busy";
      return ack.hidden === true ? "hidden" : "live";
    } catch (error) {
      return sessionProbeError(error);
    }
  }

  async function verifyLiveXFollowingTab(sender, { owner, url, sessionId }) {
    if (typeof W.tabs?.get !== "function" || typeof W.tabs?.sendMessage !== "function") return "stale";
    let tab;
    try {
      tab = await W.tabs.get(sender.tab.id);
    } catch {
      return "stale";
    }
    if (!tab?.url || tab.url !== url || D.parseXFollowingUrl(tab.url) !== owner ||
        (tab.pendingUrl && tab.pendingUrl !== url)) {
      return "stale";
    }
    return probeListSession(sender, { type: "verifyXFollowingSession", owner, url, sessionId });
  }

  async function requireLiveXFollowingTab(sender, info) {
    const status = await verifyLiveXFollowingTab(sender, info);
    if (status === "hidden" || status === "busy") problem("RETRY_LATER");
    if (status !== "live") problem("STALE");
  }

  // 一覧ページ上の個別フォロー関係は認証付きページ文脈（top-frame / sessionId / /following URL）から
  // CS が抽出した候補を信頼し、BG では送信元・セッション検証と既存ブラックリスト保護・上限のみを強制する。
  async function addXFollowingWhitelistBatch(state, site, payload, sender) {
    if (site !== "x" || !sender?.tab || sender.frameId !== 0) problem("FORBIDDEN");
    if (!D.record(payload)) problem("INVALID");
    const { owner, url, keys, sessionId } = payload;
    if (typeof owner !== "string" || owner.length > 15 ||
        D.listKey("x", owner) !== owner || !D.validKey("x", owner) ||
        typeof url !== "string" || url.length > D.LIMIT.url ||
        typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId) ||
        !Array.isArray(keys) || keys.length < 1 || keys.length > X_FOLLOWING_BATCH_LIMIT) {
      problem("INVALID");
    }

    const parsedUrl = parseHttpUrl(url);
    const senderOrigin = (typeof sender.origin === "string" && sender.origin !== "null")
      ? sender.origin : parseHttpUrl(sender.url)?.origin;
    const tabUrl = sender.tab.url;
    const tabOrigin = typeof tabUrl === "string" ? parseHttpUrl(tabUrl)?.origin : undefined;
    if (!parsedUrl || parsedUrl.href !== url || parsedUrl.username || parsedUrl.password ||
        !senderOrigin || parsedUrl.origin !== senderOrigin ||
        (tabUrl !== undefined && tabOrigin !== senderOrigin) ||
        D.parseXFollowingUrl(parsedUrl.href) !== owner) {
      problem("INVALID");
    }

    for (const key of keys) {
      if (typeof key !== "string" || key.length > 15 ||
          D.listKey("x", key) !== key || !D.validKey("x", key)) {
        problem("INVALID");
      }
    }

    const { local } = state;
    if (!D.xWhitelistFollowingEnabled(local.settings)) {
      return {
        ...snapshot(state, "x"), disabled: true,
        addedKeys: [], alreadyWhiteKeys: [], protectedBlackKeys: [], limitSkippedKeys: []
      };
    }

    await requireLiveXFollowingTab(sender, { owner, url, sessionId });

    const uniqueKeys = [...new Set(keys)];
    const addedKeys = [];
    const alreadyWhiteKeys = [];
    const protectedBlackKeys = [];
    const limitSkippedKeys = [];
    let whiteCount = Object.keys(local.white.x).length;

    for (const key of uniqueKeys) {
      if (has(local.white.x, key)) {
        alreadyWhiteKeys.push(key);
      } else if (has(local.black.x, key)) {
        protectedBlackKeys.push(key);
      } else if (whiteCount + addedKeys.length >= X_FOLLOWING_WHITE_LIMIT) {
        limitSkippedKeys.push(key);
      } else {
        addedKeys.push(key);
      }
    }

    if (!addedKeys.length) {
      return {
        ...snapshot(state, "x"), disabled: false,
        addedKeys, alreadyWhiteKeys, protectedBlackKeys, limitSkippedKeys
      };
    }

    const next = { ...local, rev: local.rev + 1, white: clone(local.white) };
    const ts = Date.now();
    for (const key of addedKeys) next.white.x[key] = ts;
    const saved = await commit(state, next, "x", null);
    try { await notify("x", saved.local.rev, false); } catch {}
    return {
      ...snapshot(saved, "x"), disabled: false,
      addedKeys, alreadyWhiteKeys, protectedBlackKeys, limitSkippedKeys
    };
  }

  const YOUTUBE_SUBSCRIBED_TIMEOUT = 20000;
  const YOUTUBE_SUBSCRIBED_MAX_ACTIVE = 2;
  const YOUTUBE_CHANNEL_CACHE_LIMIT = 1000;
  const YOUTUBE_CHANNEL_CACHE_TTL = 3600000;
  const YOUTUBE_LEGACY_DELETE_MAX_AGE = 300000;
  const YOUTUBE_WHITE_LIMIT = 10000;
  const youtubeChannelCache = new Map();
  const youtubeChannelInflight = new Map();
  let youtubeBatchActive = 0;
  let youtubeCacheGen = 0;

  function clearYoutubeChannelCache() {
    youtubeCacheGen++;
    youtubeChannelCache.clear();
    youtubeChannelInflight.clear();
  }

  function fetchYoutubeChannelDetails(key, acquirer) {
    let inflight = youtubeChannelInflight.get(key);
    if (!inflight) {
      inflight = Promise.resolve().then(() => acquirer.channelDetails(key))
        .finally(() => {
          if (youtubeChannelInflight.get(key) === inflight) youtubeChannelInflight.delete(key);
        });
      youtubeChannelInflight.set(key, inflight);
    }
    return inflight;
  }

  function cacheYoutubeDetails(entry, startedGen = youtubeCacheGen) {
    if (startedGen !== youtubeCacheGen) return;
    const now = Date.now();
    for (const [k, v] of youtubeChannelCache) {
      if (now - v.at >= YOUTUBE_CHANNEL_CACHE_TTL) youtubeChannelCache.delete(k);
    }
    for (const key of entry.keys) {
      youtubeChannelCache.delete(key);
      youtubeChannelCache.set(key, entry);
    }
    while (youtubeChannelCache.size > YOUTUBE_CHANNEL_CACHE_LIMIT) {
      youtubeChannelCache.delete(youtubeChannelCache.keys().next().value);
    }
  }

  function isResolvedYoutubeEntry(entry) {
    return Boolean(entry && typeof entry.channelKey === "string" &&
      Array.isArray(entry.keys) && entry.keys.length > 0);
  }

  function validateYoutubeSubscribedRequest(payload, role) {
    const sender = role?.sender;
    if (role?.site !== "youtube" || !sender?.tab || sender.frameId !== 0) problem("FORBIDDEN");
    if (!D.record(payload) || typeof payload.url !== "string" ||
        !D.parseYoutubeChannelFeedUrl(payload.url) ||
        typeof payload.sessionId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(payload.sessionId) ||
        !Array.isArray(payload.items) ||
        payload.items.length < 1 || payload.items.length > D.LIMIT.youtubeChannelBatchLimit) {
      problem("INVALID");
    }
    const senderOrigin = (typeof sender.origin === "string" && sender.origin !== "null")
      ? sender.origin : parseHttpUrl(sender.url)?.origin;
    const tabUrl = sender.tab.url;
    const tabOrigin = typeof tabUrl === "string" ? parseHttpUrl(tabUrl)?.origin : undefined;
    if (senderOrigin !== "https://www.youtube.com" ||
        (tabUrl !== undefined && tabOrigin !== "https://www.youtube.com")) {
      problem("INVALID");
    }
    for (const item of payload.items) {
      if (!D.record(item) || !Array.isArray(item.keys) ||
          item.keys.length < 1 || item.keys.length > 2 ||
          item.keys.some(k => typeof k !== "string" || !D.creatorKeys("youtube", [k]).length)) {
        problem("INVALID");
      }
      const normalized = D.creatorKeys("youtube", item.keys);
      if (normalized.length !== item.keys.length ||
          normalized.some((k, idx) => k !== item.keys[idx])) {
        problem("INVALID");
      }
    }
  }

  async function verifyLiveYoutubeChannelsTab(sender, payload) {
    if (typeof W.tabs?.get !== "function" || typeof W.tabs?.sendMessage !== "function") return "stale";
    let tab;
    try {
      tab = await W.tabs.get(sender.tab.id);
    } catch {
      return "stale";
    }
    if (!tab?.url || !D.parseYoutubeChannelFeedUrl(tab.url)) return "stale";
    return probeListSession(sender, {
      type: "verifyYoutubeChannelsSession", sessionId: payload.sessionId, url: payload.url
    });
  }

  async function requireLiveYoutubeChannelsTab(sender, payload) {
    const status = await verifyLiveYoutubeChannelsTab(sender, payload);
    if (status === "hidden" || status === "busy") problem("RETRY_LATER");
    if (status !== "live") problem("STALE");
  }

  async function resolveYoutubeChannelKey(key, acquirer, deadline) {
    const startedGen = youtubeCacheGen;
    const cached = youtubeChannelCache.get(key);
    if (cached && Date.now() - cached.at < YOUTUBE_CHANNEL_CACHE_TTL) {
      return cached;
    }
    if ((circuits.youtube_html || 0) > Date.now()) return { circuitOpen: true };
    const remaining = deadline - Date.now();
    if (remaining <= 200) return { expired: true };
    try {
      const details = await deadlineStep(remaining)(fetchYoutubeChannelDetails(key, acquirer));
      if (!details) {
        if ((circuits.youtube_html || 0) > Date.now()) return { circuitOpen: true };
        return null;
      }
      if (details.error === "circuit_open" || (circuits.youtube_html || 0) > Date.now()) {
        return { circuitOpen: true };
      }
      if (details.error) {
        return { failed: true, expired: Date.now() >= deadline };
      }
      const keys = D.creatorKeys("youtube", Array.isArray(details.keys) ? details.keys : []);
      const channelKey = D.blacklistKey("youtube", keys);
      if (!channelKey || !keys.includes(key)) return null;
      const entry = {
        channelKey,
        keys,
        name: D.channelName(details.name),
        at: Date.now()
      };
      cacheYoutubeDetails(entry, startedGen);
      return entry;
    } catch {
      if ((circuits.youtube_html || 0) > Date.now()) return { circuitOpen: true };
      return { failed: true, expired: Date.now() >= deadline };
    }
  }

  async function prepareYoutubeSubscribedBatch(payload, role) {
    validateYoutubeSubscribedRequest(payload, role);
    const pre = await restore();
    if (!D.youtubeWhitelistChannelsEnabled(pre.local.settings)) {
      return { earlyDisabled: true, resolved: [], unresolvedKeys: [], retryableKeys: [] };
    }
    if (!(await hostAccess())) problem("HOST_PERMISSIONS_MISSING");
    await requireLiveYoutubeChannelsTab(role.sender, payload);
    await initCircuits();
    if ((circuits.youtube_html || 0) > Date.now()) {
      const keys = payload.items.map(i => i.keys[0]);
      return {
        circuitOpen: true,
        retryAt: circuits.youtube_html,
        resolved: [],
        unresolvedKeys: keys,
        retryableKeys: keys
      };
    }
    if (youtubeBatchActive >= YOUTUBE_SUBSCRIBED_MAX_ACTIVE) problem("RETRY_LATER");
    youtubeBatchActive++;
    try {
      const acquirer = await getAcquisition();
      const deadline = Date.now() + YOUTUBE_SUBSCRIBED_TIMEOUT;
      const resolved = [];
      const unresolvedKeys = [];
      const retryableKeys = [];
      let expired = false;

      const settled = await Promise.allSettled(payload.items.map(async (item) => {
        const idKey = item.keys.find(k => k.startsWith("/channel/"));
        const handleKey = item.keys.find(k => k.startsWith("/@"));
        const primaryKey = idKey || handleKey;
        const primary = await resolveYoutubeChannelKey(primaryKey, acquirer, deadline);
        if (!isResolvedYoutubeEntry(primary)) {
          return {
            ok: false, key: primaryKey,
            expired: Boolean(primary?.expired),
            transient: Boolean(primary?.failed || primary?.expired || primary?.circuitOpen)
          };
        }
        let spellings = primary.keys;
        let resolvedAt = primary.at;
        if (idKey && handleKey && !primary.keys.includes(handleKey)) {
          const secondary = await resolveYoutubeChannelKey(handleKey, acquirer, deadline);
          if (!isResolvedYoutubeEntry(secondary) || secondary.channelKey !== primary.channelKey) {
            return {
              ok: false, key: primaryKey,
              expired: Boolean(secondary?.expired),
              transient: Boolean(secondary?.failed || secondary?.expired || secondary?.circuitOpen)
            };
          }
          spellings = [...new Set([...primary.keys, ...secondary.keys])];
          resolvedAt = Math.min(primary.at, secondary.at);
        }
        return {
          ok: true,
          entry: {
            channelKey: primary.channelKey,
            spellings,
            resolvedAt,
            name: primary.name || D.channelName(item.name)
          }
        };
      }));

      settled.forEach((result, idx) => {
        if (result.status === "fulfilled" && result.value.ok) {
          resolved.push(result.value.entry);
          return;
        }
        if (result.status === "fulfilled") {
          unresolvedKeys.push(result.value.key);
          if (result.value.expired) expired = true;
          if (result.value.transient) retryableKeys.push(result.value.key);
          return;
        }
        const key = payload.items[idx].keys[0];
        unresolvedKeys.push(key);
        retryableKeys.push(key);
      });

      return {
        resolved,
        unresolvedKeys,
        retryableKeys,
        expired,
        circuitOpen: (circuits.youtube_html || 0) > Date.now(),
        retryAt: circuits.youtube_html || 0
      };
    } finally {
      youtubeBatchActive--;
    }
  }

  async function commitYoutubeSubscribedBatch(state, site, payload, sender, resolvedInfo) {
    validateYoutubeSubscribedRequest(payload, { site, sender });
    const { local } = state;
    if (!D.youtubeWhitelistChannelsEnabled(local.settings)) {
      return {
        ...snapshot(state, "youtube"), disabled: true,
        addedKeys: [], normalizedKeys: [], alreadyWhiteKeys: [],
        protectedBlackKeys: [], limitSkippedKeys: [], unresolvedKeys: [], retryableKeys: []
      };
    }
    if (resolvedInfo?.earlyDisabled) {
      const keys = payload.items.map(i => i.keys[0]);
      return {
        ...snapshot(state, "youtube"), disabled: false,
        addedKeys: [], normalizedKeys: [], alreadyWhiteKeys: [],
        protectedBlackKeys: [], limitSkippedKeys: [],
        unresolvedKeys: keys, retryableKeys: keys
      };
    }

    const added = [];
    const normalized = [];
    const alreadyWhiteKeys = [];
    const protectedBlackKeys = [];
    const limitSkippedKeys = [];
    const extraUnresolvedKeys = [];
    const hasBlackHandle = Object.keys(local.black.youtube).some(k => k.startsWith("/@"));
    const seenCanonical = new Set();
    const deletedLegacy = new Set();
    const whiteCount = Object.keys(local.white.youtube).length;
    let pendingNet = 0;

    for (const item of resolvedInfo?.resolved || []) {
      const { channelKey, spellings, name } = item || {};
      if (typeof channelKey !== "string" || !Array.isArray(spellings) || !spellings.length) continue;
      if (seenCanonical.has(channelKey)) continue;
      seenCanonical.add(channelKey);
      if (spellings.some(k => has(local.black.youtube, k))) {
        protectedBlackKeys.push(channelKey);
        continue;
      }
      const hasCanonical = has(local.white.youtube, channelKey);
      if (hasBlackHandle && !spellings.some(k => k.startsWith("/@")) && !hasCanonical) {
        extraUnresolvedKeys.push(channelKey);
        continue;
      }
      const legacyWhite = spellings.filter(k => k !== channelKey && has(local.white.youtube, k));
      if (hasCanonical && !legacyWhite.length) {
        alreadyWhiteKeys.push(channelKey);
      } else if (legacyWhite.length) {
        const fresh = Number.isFinite(item.resolvedAt) &&
          Date.now() - item.resolvedAt < YOUTUBE_LEGACY_DELETE_MAX_AGE;
        const toDelete = fresh ? legacyWhite.filter(k => !deletedLegacy.has(k)) : [];
        if (hasCanonical && !toDelete.length) {
          alreadyWhiteKeys.push(channelKey);
          continue;
        }
        const netDelta = (hasCanonical ? 0 : 1) - toDelete.length;
        if (netDelta > 0 && whiteCount + pendingNet + netDelta > YOUTUBE_WHITE_LIMIT) {
          limitSkippedKeys.push(channelKey);
          continue;
        }
        for (const k of toDelete) deletedLegacy.add(k);
        pendingNet += netDelta;
        normalized.push({ channelKey, legacyWhite: toDelete, name });
      } else if (whiteCount + pendingNet >= YOUTUBE_WHITE_LIMIT) {
        limitSkippedKeys.push(channelKey);
      } else {
        pendingNet++;
        added.push({ channelKey, name });
      }
    }

    const baseExtra = {
      disabled: false,
      addedKeys: added.map(item => item.channelKey),
      normalizedKeys: normalized.map(item => item.channelKey),
      alreadyWhiteKeys,
      protectedBlackKeys,
      limitSkippedKeys,
      unresolvedKeys: [...new Set([...(resolvedInfo?.unresolvedKeys || []), ...extraUnresolvedKeys])],
      policyHeldKeys: extraUnresolvedKeys,
      retryableKeys: resolvedInfo?.retryableKeys || [],
      circuitOpen: Boolean(resolvedInfo?.circuitOpen),
      circuitRetryAt: resolvedInfo?.retryAt || 0
    };

    if (!added.length && !normalized.length) {
      return { ...snapshot(state, "youtube"), ...baseExtra };
    }

    const next = {
      ...local,
      rev: local.rev + 1,
      white: clone(local.white),
      youtubeNames: clone(local.youtubeNames)
    };
    const ts = Date.now();
    for (const { channelKey, name } of added) {
      next.white.youtube[channelKey] = ts;
      if (name) next.youtubeNames[channelKey] = name;
    }
    for (const { channelKey, legacyWhite, name } of normalized) {
      for (const legacy of legacyWhite) delete next.white.youtube[legacy];
      next.white.youtube[channelKey] ??= ts;
      if (name && !next.youtubeNames[channelKey]) next.youtubeNames[channelKey] = name;
    }
    await requireLiveYoutubeChannelsTab(sender, payload);
    const saved = await commit(state, next, "youtube", null);
    try { await notify("youtube", saved.local.rev, false); } catch {}
    return { ...snapshot(saved, "youtube"), ...baseExtra };
  }

  async function decide(state, site, payload, sender, channelInfo) {
    const { key: targetKey, choice, settingsRev, auto, proof, creatorKey } = payload;
    const key = choice === "black" ? creatorKey : targetKey;
    const observedCreator = D.blacklistKey(site, [targetKey]);
    if (!D.validKey(site, targetKey) || !D.validKey(site, key) || (choice === "black" &&
        (!D.blacklistKey(site, [key]) || (observedCreator && key !== observedCreator))) || !BUCKETS.includes(choice) || !bool(auto) ||
        !integer(settingsRev) || (auto && choice !== "black")) problem("INVALID");
    const { local } = state;
    if (!sender?.documentId || settingsRev !== local.settingsRev || !D.enabled(local.settings, site)) problem("STALE");
    const { verified, reason } = await verifiedDecision(payload, sender);
    if (!verified) problem("STALE", undefined, { staleReason: reason });
    if (current(state, site, key, [targetKey, creatorKey, ...verified.aliases]) ||
        (auto && !local.settings[D.PLATFORMS[site].auto])) problem("STALE");
    if (site === "x" && choice !== "black") {
      await settleConflictingXClick((ticket) => ticket.handle === key);
    }
    // 書き込みが失敗しても、この background では使用済みの印が残る。
    // 判断の commit が成功した後は、再起動で未使用の旧版が復元されても
    // 判断がリストに残っている限り current() が二重適用を拒否する。
    proofs.set(proof, { ...verified, used: true });
    await saveProofs();
    const next = { ...local, rev: local.rev + 1, white: clone(local.white), black: clone(local.black) };
    const timestamp = Date.now();
    for (const bucket of ["white", "black"]) {
      if (choice === bucket) next[bucket][site][key] = timestamp;
      else delete next[bucket][site][key];
    }
    const needsSession = choice === "once" || has(state.session.once[site], key);
    const session = needsSession ? clone(state.session) : state.session;
    if (choice === "once") session.once[site][key] = timestamp;
    else if (needsSession) delete session.once[site][key];
    if (site === "youtube") {
      const name = D.channelName(verified?.channelName) || D.channelName(payload.channelName) ||
        D.channelName(channelInfo?.name);
      if (name && choice === "once") session.youtubeNames[key] = name;
      if (name && choice !== "once") next.youtubeNames = { ...next.youtubeNames, [key]: name };
    }

    const wasBlack = site === "x" && choice === "black" && has(state.local.black.x, key);
    const saved = await commit(state, next, site, key, session);
    await notify(site, saved.local.rev, needsSession);
    if (site === "x" && choice === "black" && !wasBlack && Number.isInteger(sender.tab?.id) &&
        xActionEnabled(saved.local.settings)) {
      const target = {
        tabId: sender.tab.id, documentId: sender.documentId,
        url: xActionUrl(site, payload, sender), id: payload.id
      };
      const allowed = !auto || await allowAutoXAction();
      void sendXBlacklistAction(saved.local, key, target, auto, allowed).catch(() => {});
    }
    return snapshot(saved, site);
  }

  async function removeDecision(state, payload) {
    const { site, key, bucket, ts } = payload;
    if (!D.validKey(site, key) || !BUCKETS.includes(bucket) || !integer(ts)) problem("INVALID");
    const { local, session } = state;
    const source = bucket === "once" ? session.once : local[bucket];
    if (!has(source[site], key) || source[site][key] !== ts) problem("STALE");
    if (site === "x" && bucket === "black") {
      await settleConflictingXClick((ticket) => ticket.handle === key);
    }
    const next = { ...local, rev: local.rev + 1 };
    let nextSession = session;
    if (bucket === "once") {
      nextSession = clone(session);
      delete nextSession.once[site][key];
    } else {
      next[bucket] = clone(source);
      delete next[bucket][site][key];
    }
    const saved = await commit(state, next, site, key, nextSession);
    await notify(site, next.rev, bucket === "once");
    return snapshot(saved, null);
  }

  async function saveList(state, { site, input, key, bucket }, channelInfo, xView = null) {
    if (!["white", "black"].includes(bucket)) problem("INVALID");
    if (site === "youtube" && channelInfo?.error) problem(channelInfo.error);
    const videoId = site === "youtube" && input !== undefined && !D.listKey(site, input)
      ? D.youtubeVideoId(input) : null;
    const keys = site === "youtube" && Array.isArray(channelInfo?.keys)
      ? D.creatorKeys(site, channelInfo.keys) : [];
    let original;
    if (videoId) {
      original = D.blacklistKey("youtube", keys);
      if (!original) problem("VIDEO_CHANNEL_UNRESOLVED");
    } else {
      original = input === undefined ? key : D.listKey(site, input);
    }
    if (!D.canMoveListKey(site, original, bucket)) problem("INVALID");
    const confirmed = site === "youtube" && keys.includes(original) ? keys : [];
    const target = D.blacklistKey("youtube", confirmed) || original;
    const { local, session } = state;
    const spellings = [...new Set([target, original, ...confirmed])];
    const previous = current(state, site, target, spellings);
    const listResult = previous === bucket ? "ALREADY" : previous ? "MOVED" : "ADDED";
    const name = site === "youtube"
      ? spellings.map((value) => local.youtubeNames[value] || session.youtubeNames[value]).find(Boolean) ||
        (confirmed.length ? D.channelName(channelInfo.name) : "")
      : "";
    const result = {
      moved: listResult === "MOVED",
      listResult,
      label: name || (site === "x" ? "@" + target :
        site === "youtube" && target.startsWith("/@") ? target.slice(1) : target),
      bucket,
      partial: Boolean(site === "youtube" && channelInfo?.handleUnverified && [
        bucket === "white" ? local.black.youtube : local.white.youtube,
        session.once.youtube
      ].some((table) => Object.keys(table).some((entry) => entry.startsWith("/@"))))
    };
    const alreadyCanonical = listResult === "ALREADY" &&
      has(local[bucket][site], target) &&
      (!name || local.youtubeNames[target] === name) &&
      spellings.every((value) =>
        !has(session.once[site], value) &&
        ["white", "black"].every((other) =>
          (other === bucket && value === target) || !has(local[other][site], value)));
    if (alreadyCanonical) return { ...snapshot(state, null), ...result };
    if (site === "x" && bucket === "white") {
      await settleConflictingXClick((ticket) => ticket.handle === target);
    }
    const next = { ...local, rev: local.rev + 1, white: clone(local.white), black: clone(local.black) };
    const nextSession = spellings.some((value) => has(session.once[site], value)) ? clone(session) : session;
    for (const value of spellings) {
      delete next.white[site][value];
      delete next.black[site][value];
      if (nextSession !== session) delete nextSession.once[site][value];
    }
    next[bucket][site][target] = Date.now();
    if (name) next.youtubeNames = { ...next.youtubeNames, [target]: name };
    const saved = await commit(state, next, site, spellings.length === 1 ? target : null, nextSession);
    await notify(site, next.rev, nextSession !== session);
    if (site === "x" && bucket === "black" && listResult !== "ALREADY") {
      await sendXBlacklistAction(next, target, xView);
    }
    return { ...snapshot(saved, null), ...result };
  }

  async function clearList(state, { bucket, site }) {
    if (!BUCKETS.includes(bucket) || !SITES.includes(site)) problem("INVALID");
    if (site === "x" && bucket === "black") {
      await settleConflictingXClick(() => true);
    }
    const next = { ...state.local, rev: state.local.rev + 1 };
    const session = bucket === "once" ? { ...state.session, once: { ...state.session.once, [site]: {} } } : state.session;
    if (bucket !== "once") next[bucket] = { ...next[bucket], [site]: {} };
    const saved = await commit(state, next, site, null, session);
    await notify(site, next.rev, bucket === "once");
    return snapshot(saved, null);
  }

  async function importData(state, data) {
    if (!D.record(data) || data.version !== 1 || !D.record(data.settings) ||
        has(data.settings, "youtubeApiKey") || !validateTables(data.white) || !validateTables(data.black)) problem("INVALID");
    const patch = sanitizePatch(data.settings);
    const { local, session } = state;
    const noteKeys = [...Object.keys(data.white.note), ...Object.keys(data.black.note)];
    if (noteKeys.some(key => !D.listKey("note", key) && !has(local.white.note, key) && !has(local.black.note, key)))
      problem("INVALID_NOTE_KEYS");
    if ((has(data.white.x, "i") || has(data.black.x, "i")) && !has(local.white.x, "i") && !has(local.black.x, "i"))
      problem("INVALID_X_KEYS");
    const settings = { ...local.settings, ...patch };
    for (const field of D.RULE_FIELDS) {
      if (patch[field]) settings[field] = [...new Set([...local.settings[field], ...patch[field]])];
    }
    const next = { ...local, rev: local.rev + 1, settingsRev: local.settingsRev + 1,
      settingsCommitRev: local.rev + 1,
      settings, white: clone(local.white), black: clone(local.black),
      youtubeNames: { ...local.youtubeNames, ...youtubeNames(data.youtubeNames, data.white, data.black) } };
    const nextSession = clone(session);
    for (const site of SITES) {
      Object.assign(next.white[site], data.white[site]);
      Object.assign(next.black[site], data.black[site]);
      for (const key of Object.keys(data.white[site]).concat(Object.keys(data.black[site]))) {
        if (has(next.white[site], key)) delete next.black[site][key];
        delete nextSession.once[site][key];
      }
    }
    await settleConflictingXClick((ticket) =>
      settingsConflictWithTicket(settings, ticket) || next.black.x[ticket.handle] !== ticket.timestamp);
    const saved = await commit(state, next, null, null, nextSession);
    await setSettingsFailure(false);
    await notify(null, next.rev, true);
    return snapshot(saved, null);
  }

  async function dispatch(message, role, channelInfo) {
    if (!REQUESTS.has(message.type) ||
        !D.record(message.payload)) problem("INVALID");
    if (["applyDecision", "diagnostic", "addXFollowingWhitelistBatch", "addYoutubeSubscribedWhitelistBatch", "requestXFinalClick"].includes(message.type) ? !role.site :
        message.type !== "flushStorage" && !role.popup) problem("FORBIDDEN");
    if (role.popup) await checkHostPermissions();
    if (message.type === "checkHostPermissions") {
      return { hostPermissionsMissing };
    }
    const state = await restore();
    switch (message.type) {
      case "flushStorage":
        if (role.popup) {
          await Promise.all([initDiagnostics(), initCircuits(), initSettingsFailure()]);
          if (failedSettingsRevision !== null && failedSettingsRevision < state.local.settingsCommitRev) await setSettingsFailure(false);
        }
        return snapshot(state, role.site);
      case "editRule":
      case "patchSettings": {
        const old = state.local;
        let patch;
        if (message.type === "editRule") {
          const { field, value, remove } = message.payload;
          if (!D.RULE_FIELDS.includes(field) || !bool(remove)) problem("INVALID");
          const rule = D.cleanRule(field, value);
          if (rule === null) problem("INVALID_RULE");
          const entries = new Set(old.settings[field]);
          if (remove) entries.delete(rule);
          else entries.add(rule);
          patch = { [field]: [...entries] };
        } else patch = sanitizePatch(message.payload);
        const nextSettings = { ...old.settings, ...patch };
        await settleConflictingXClick((ticket) => settingsConflictWithTicket(nextSettings, ticket));
        const operationalOnly = Object.keys(patch).every((key) => OPERATIONAL.has(key));
        const next = {
          ...old, rev: old.rev + 1,
          settingsRev: operationalOnly ? old.settingsRev : old.settingsRev + 1,
          settingsCommitRev: old.rev + 1,
          settings: nextSettings
        };
        const saved = await commit(state, next);
        await setSettingsFailure(false);
        await notify(null, next.rev);
        return snapshot(saved, null);
      }
      case "applyDecision":
        return decide(state, role.site, message.payload, role.sender, channelInfo);
      case "addXFollowingWhitelistBatch":
        return addXFollowingWhitelistBatch(state, role.site, message.payload, role.sender);
      case "addYoutubeSubscribedWhitelistBatch":
        return commitYoutubeSubscribedBatch(state, role.site, message.payload, role.sender, channelInfo);
      case "requestXFinalClick":
        return requestXFinalClick(state, role.sender, message.payload);
      case "removeDecision":
        return removeDecision(state, message.payload);
      case "saveList": {
        const { site, bucket, tabId } = message.payload;
        const view = role.popup && site === "x" && bucket === "black" &&
          xActionEnabled(state.local.settings) ? await activeXActionView(tabId) : null;
        return saveList(state, message.payload, channelInfo, view);
      }
      case "clearList":
        return clearList(state, message.payload);
      case "exportData": {
        const { settings, white, black, youtubeNames } = snapshot(state, null);
        return { version: 1, settings, white, black, youtubeNames };
      }
      case "importData":
        return importData(state, message.payload);
      case "clearCache":
        clearYoutubeChannelCache();
        if (verification) await verification.clear(); else await cache.clear();
        const cleared = { ...state.local, rev: state.local.rev + 1, settingsRev: state.local.settingsRev + 1 };
        const clearedState = await commit(state, cleared);
        await notify(null, cleared.rev);
        return snapshot(clearedState, null);
      case "diagnostic": {
        const { stats } = message.payload;
        if (stats !== null && (!D.record(stats) || !bool(stats.anchor) ||
            !["found", "processed", "textual", "extracted"].every((key) => integer(stats[key]) && stats[key] <= 100000))) problem("INVALID");
        await initDiagnostics();
        const code = stats && globalThis.LFilterDiagnostics.domIssue(stats);
        if (code) diagnostics.set(role.sender.tab.id, { site: role.site, code });
        else diagnostics.delete(role.sender.tab.id);
        await publishDiagnostics();
        return null;
      }
      case "reset": {
        const { local } = state;
        clearYoutubeChannelCache();
        const settings = { ...local.settings, enabled: true, enableYoutube: true, enableX: true,
          enableNote: true, customDomains: [], customExcludedLinks: [], customKeywords: [] };
        await settleConflictingXClick((ticket) => settingsConflictWithTicket(settings, ticket));
        if (verification) await verification.clear(); else await cache.clear();
        const next = { ...local, settings, rev: local.rev + 1, settingsRev: local.settingsRev + 1,
          settingsCommitRev: local.rev + 1 };
        const saved = await commit(state, next);
        await setSettingsFailure(false);
        await notify(null, next.rev);
        return snapshot(saved, null);
      }
    }
  }

  let queue = Promise.resolve();
  function enqueue(operation) {
    const job = queue.then(operation);
    queue = job.catch(() => {});
    return job;
  }

  const CONTEXT_VIDEO_TIMEOUT = 15000;
  const CONTEXT_NOTIFY_ID = "lfilter-context-result";
  const YOUTUBE_ACCESS_ORIGINS = ["https://www.youtube.com/*"];
  const TRANSIENT_VIDEO_REASONS = new Set([
    "queue_full", "circuit_open", "timeout", "network", "http_error", "youtube_channel_html_unverified"
  ]);

  async function hostAccess() {
    if (typeof W.permissions?.contains !== "function") return true;
    try { return await W.permissions.contains({ origins: YOUTUBE_ACCESS_ORIGINS }); } catch { return false; }
  }

  function withTimeout(promise, ms) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      })
    ]).finally(() => clearTimeout(timer));
  }

  // youtube()・channelDetails() は signal を受け取らないため、タイムアウト時は待機のみを打ち切る。
  function deadlineStep(ms) {
    const end = Date.now() + ms;
    return (promise) => {
      const left = end - Date.now();
      return left > 0 ? withTimeout(promise, left) : Promise.reject(new Error("timeout"));
    };
  }

  async function prepareYouTubeVideoChannel(videoId) {
    if (!(await hostAccess())) return { error: "HOST_PERMISSIONS_MISSING" };
    const state = await restore();
    const step = deadlineStep(CONTEXT_VIDEO_TIMEOUT);
    try {
      const acquirer = await getAcquisition();
      const rows = await step(acquirer.youtube([videoId], { ...state.local.settings, checkComments: false }));
      const row = Array.isArray(rows) ? rows.find((item) => item?.ids?.video === videoId) : null;
      if (!row) return { error: "VIDEO_CHANNEL_UNRESOLVED" };
      let keys = D.creatorKeys("youtube", Array.isArray(row.ids?.channelKeys) ? row.ids.channelKeys : []);
      let name = D.channelName(row.ids?.displayName);
      const channelKey = D.blacklistKey("youtube", keys);
      if (channelKey) {
        const hasHandles = [state.local.white, state.local.black, state.session.once]
          .some((table) => Object.keys(table.youtube).some((entry) => entry.startsWith("/@")));
        if (hasHandles && !keys.some((entry) => entry.startsWith("/@"))) {
          try {
            const details = await step(acquirer.channelDetails(channelKey));
            const extra = D.creatorKeys("youtube", Array.isArray(details?.keys) ? details.keys : []);
            if (extra.includes(channelKey)) {
              keys = [...new Set([...keys, ...extra])];
              name ||= D.channelName(details.name);
            }
          } catch {}
        }
        return { keys, name, handleUnverified: !keys.some((entry) => entry.startsWith("/@")) };
      }
      const handle = keys.find((value) => value.startsWith("/@"));
      if (!handle) {
        return {
          error: TRANSIENT_VIDEO_REASONS.has(row.reason) ? "RETRY_LATER" : "VIDEO_CHANNEL_UNRESOLVED"
        };
      }
      const details = await step(acquirer.channelDetails(handle));
      if (details?.error) {
        return {
          error: TRANSIENT_VIDEO_REASONS.has(details.error) ? "RETRY_LATER" : "VIDEO_CHANNEL_UNRESOLVED"
        };
      }
      const resolved = D.creatorKeys("youtube", Array.isArray(details?.keys) ? details.keys : []);
      if (!resolved.includes(handle) || !D.blacklistKey("youtube", resolved)) {
        return { error: "VIDEO_CHANNEL_UNRESOLVED" };
      }
      return { keys: resolved, name: D.channelName(details.name) || name };
    } catch (error) {
      return {
        error: TRANSIENT_VIDEO_REASONS.has(error?.message) ? "RETRY_LATER" : "VIDEO_CHANNEL_UNRESOLVED"
      };
    }
  }

  async function prepareChannel(message, role) {
    const payload = message.payload;
    if (message.type === "addYoutubeSubscribedWhitelistBatch") {
      return prepareYoutubeSubscribedBatch(payload, role);
    }
    if (!D.record(payload)) return null;
    let key;
    if (message.type === "saveList" && role.popup && payload.site === "youtube" &&
        ["white", "black"].includes(payload.bucket)) {
      key = payload.input === undefined ? payload.key : D.listKey("youtube", payload.input);
      if (!key && payload.input !== undefined) {
        const videoId = D.youtubeVideoId(payload.input);
        if (videoId) return prepareYouTubeVideoChannel(videoId);
      }
    } else if (message.type === "applyDecision" && role.site === "youtube" && payload.auto === false &&
        BUCKETS.includes(payload.choice) && D.validKey("youtube", payload.key) && !D.channelName(payload.channelName)) {
      const { verified } = await verifiedDecision(payload, role.sender);
      if (verified && !verified.channelName) key = verified.creatorKey;
    }
    if (!D.creatorKeys("youtube", [key]).length) return null;
    const state = await restore();
    const existing = state.local.youtubeNames[key] || state.session.youtubeNames[key];
    if (existing && !key.startsWith("/@")) return { name: existing, keys: [key] };
    return deadlineStep(CONTEXT_VIDEO_TIMEOUT)((await getAcquisition()).channelDetails(key))
      .then((details) => (details?.error ? null : details))
      .catch((error) => {
        if (error?.message === "timeout") return null;
        throw error;
      });
  }

  W.runtime.onMessage.addListener((message, sender, respond) => {
    if (!D.record(message) || !REQUESTS.has(message.type)) return false;
    const role = senderRole(sender);
    if (!role) { respond({ ok: false, code: "FORBIDDEN" }); return false; }
    if (message.type === "verifyTarget") {
      void queue.then(() => verifyTarget(message, role)).then(
        (data) => respond({ ok: true, data }),
        (error) => respond({ ok: false, code: error?.code || "FAILED", diagnosticCode: error?.diagnosticCode })
      );
      return true;
    }
    const onError = async (error) => {
      const code = error?.code || "FAILED";
      if (!["STALE", "INVALID", "INVALID_RULE", "FORBIDDEN", "VIDEO_CHANNEL_UNRESOLVED", "RETRY_LATER", "HOST_PERMISSIONS_MISSING"].includes(code)) log(code);
      if (role.popup && ["patchSettings", "editRule", "importData", "reset"].includes(message.type) &&
          ["SAVE_FAILED", "RECOVERY_REQUIRED", "NOT_READY"].includes(code)) {
        await setSettingsFailure(true);
      }
      if (code === "STALE" && error?.staleReason === "proof_unavailable") {
        respond({ ok: false, code, staleReason: "proof_unavailable" });
      } else {
        respond({ ok: false, code, diagnosticCode: error?.diagnosticCode });
      }
    };
    void prepareChannel(message, role).then((channelInfo) => enqueue(async () => {
      try { respond({ ok: true, data: await dispatch(message, role, channelInfo) }); }
      catch (error) { await onError(error); }
    }), (error) => enqueue(() => onError(error)));
    return true;
  });
  W.alarms.onAlarm.addListener(({ name }) => {
    if (name === "lfilter-circuit") void initCircuits().then(() => { scheduleCircuitAlert(); notifyBadgeStatus(); });
  });
  W.tabs.onRemoved.addListener((id) => { void dropDiagnostics(id); });
  W.tabs.onUpdated?.addListener((id, change) => {
    if (change.status === "loading") void dropDiagnostics(id);
  });
  function ownExtensionGET(details) {
    if (details.method !== "GET") return false;
    const source = details.initiator || details.originUrl || details.documentUrl;
    if (!source || source === "null") return false;
    try {
      const u = new URL(source);
      return u.protocol === extensionBase.protocol && u.host === extensionBase.host &&
        !u.username && !u.password;
    } catch { return false; }
  }

  function observedSlot(details) {
    if (!ownExtensionGET(details)) return null;
    const slot = pendingRedirects.get(details.url);
    if (!slot?.matches(details.requestId)) return null;
    slot.verifyIp(details.requestId, details.ip);
    return slot;
  }

  W.webRequest.onBeforeRequest?.addListener((details) => {
    if (ownExtensionGET(details)) pendingRedirects.get(details.url)?.start(details.requestId);
  }, redirectFilter);

  W.webRequest.onHeadersReceived.addListener((details) => {
    const slot = observedSlot(details);
    if (!slot || slot.isTainted() || !redirectStatuses.has(details.statusCode)) return;
    const headers = details.responseHeaders || [];
    const locations = headers.filter((header) => header.name.toLowerCase() === "location");
    if (locations.length !== 1 || typeof locations[0].value !== "string" || !locations[0].value.trim()) return;
    slot.accept(details.requestId, {
      status: details.statusCode,
      location: locations[0].value.trim(),
      retryAfter: headers.find((header) => header.name.toLowerCase() === "retry-after")?.value ?? null
    });
  }, redirectFilter, ["responseHeaders"]);

  W.webRequest.onResponseStarted?.addListener(observedSlot, redirectFilter);
  W.webRequest.onBeforeRedirect?.addListener((details) => {
    const slot = observedSlot(details);
    if (slot) slot.finish(!slot.isTainted());
  }, redirectFilter);
  W.webRequest.onCompleted?.addListener((details) => {
    const slot = observedSlot(details);
    if (slot) slot.finish(!slot.isTainted());
  }, redirectFilter);
  W.webRequest.onErrorOccurred?.addListener((details) => {
    observedSlot(details)?.finish(false);
  }, redirectFilter);

  W.permissions?.onAdded?.addListener(() => {
    void checkHostPermissions();
    void hostAccess().then(async (allowed) => {
      if (!allowed) return;
      try {
        const tabs = await W.tabs.query({});
        await Promise.allSettled(tabs.filter((tab) => Number.isInteger(tab.id)).map((tab) =>
          W.tabs.sendMessage(tab.id, { type: "hostPermissionsGranted" }, { frameId: 0 })));
      } catch {}
    });
  });
  W.permissions?.onRemoved?.addListener(() => { void checkHostPermissions(); });
  void checkHostPermissions();

  async function showContextListResult(tab, code, label, options) {
    const text = D.contextListText(code, label, options);
    if (!text) return;
    const pageUrl = typeof options?.pageUrl === "string" && options.pageUrl ? options.pageUrl : null;
    const message = {
      type: "contextListResult",
      code,
      label,
      ...(options?.bucket ? { bucket: options.bucket } : {}),
      ...(options?.partial ? { partial: true } : {}),
      ...(pageUrl ? { pageUrl } : {})
    };
    if (Number.isInteger(tab?.id) && tab.id >= 0) {
      let deliverToTab = true;
      if (pageUrl && typeof W.tabs?.get === "function") {
        try {
          const current = await W.tabs.get(tab.id);
          if (!current || (typeof current.url === "string" && current.url !== pageUrl) ||
              (typeof current.pendingUrl === "string" && current.pendingUrl && current.pendingUrl !== pageUrl)) {
            deliverToTab = false;
          }
        } catch {
          deliverToTab = false;
        }
      }
      if (deliverToTab) {
        try {
          const reply = await W.tabs.sendMessage(tab.id, message, { frameId: 0 });
          if (reply?.shown === true) return;
        } catch {
          // 未注入のタブ、閉じたタブなどは OS 通知へ回す。
        }
      }
    }
    try {
      if (typeof W.notifications?.create !== "function") {
        log("CONTEXT_NOTIFICATION_UNAVAILABLE");
        return;
      }
      await W.notifications.create(CONTEXT_NOTIFY_ID, {
        type: "basic",
        iconUrl: W.runtime.getURL("icon-32.png"),
        title: "LFilter",
        message: text
      });
    } catch {
      log("CONTEXT_NOTIFICATION_FAILED");
    }
  }

  W.runtime.onInstalled.addListener(() => {
    void (async () => {
      await W.contextMenus.removeAll?.();
      const targetUrlPatterns = [
        "*://*.youtube.com/*", "*://youtu.be/*",
        "*://*.x.com/*", "*://*.twitter.com/*", "*://note.com/*"
      ];
      for (const [bucket, title] of [["black", "LFilter で非表示にする"], ["white", "LFilter で常に許可する"]]) {
        const options = { id: `lf-${bucket}`, title, contexts: ["link"], targetUrlPatterns };
        W.contextMenus.create(options, () => {
          if (W.runtime.lastError) log("CONTEXT_MENU_CREATE_FAILED");
        });
      }
    })().catch(() => log("CONTEXT_MENU_INSTALL_FAILED"));
  });

  W.contextMenus.onClicked.addListener((info, tab) => {
    if (!["lf-black", "lf-white"].includes(info.menuItemId)) return;
    void (async () => {
      const pageUrl = typeof info.pageUrl === "string" && info.pageUrl
        ? info.pageUrl
        : (typeof tab?.url === "string" && tab.url ? tab.url : null);
      const notifyOpt = pageUrl ? { pageUrl } : undefined;
      const input = info.linkUrl;
      const videoId = D.youtubeVideoId(input);
      const site = videoId ? "youtube" : D.siteFor(input);
      if (!site || (!videoId && !D.listKey(site, input))) {
        log("CONTEXT_INVALID");
        await showContextListResult(tab, "INVALID", undefined, notifyOpt);
        return;
      }
      const payload = { site, input, bucket: info.menuItemId.slice(3) };
      let result;
      try {
        const channelInfo = await prepareChannel({ type: "saveList", payload }, { popup: true });
        const view = site === "x" ? { tabId: tab?.id, url: tab?.url } : null;
        result = await enqueue(async () => saveList(await restore(), payload, channelInfo, view));
      } catch (error) {
        const code = ["INVALID", "VIDEO_CHANNEL_UNRESOLVED", "RETRY_LATER", "HOST_PERMISSIONS_MISSING"]
          .includes(error?.code) ? error.code : "SAVE_FAILED";
        log(code === "INVALID" ? "CONTEXT_INVALID" : code === "SAVE_FAILED" ? "CONTEXT_SAVE_FAILED" : code);
        await showContextListResult(tab, code, undefined, notifyOpt);
        return;
      }
      await showContextListResult(tab, result.listResult, result.label, {
        bucket: result.bucket,
        partial: result.partial,
        ...notifyOpt
      });
    })().catch(() => log("CONTEXT_ACTION_FAILED"));
  });

  void initCircuits();
  void initDiagnostics();
  void initSettingsFailure().then(updateBadge);
})();
