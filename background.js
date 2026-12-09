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
    "saveList", "clearList", "exportData", "importData", "clearCache", "reset", "verifyTarget", "diagnostic", "editRule", "checkHostPermissions"]);
  const OPERATIONAL = new Set(["researchConcurrency"]);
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

  function publishDiagnostics() {
    const saved = Object.fromEntries(diagnostics);
    diagnosticWrites = diagnosticWrites.then(() => W.storage.session.set({ [DOM_DIAGNOSTICS]: saved }))
      .catch(() => log("DIAGNOSTIC_SAVE_FAILED"));
    void W.runtime.sendMessage({ type: "diagnosticsUpdated" }).catch(() => {});
    return Promise.all([diagnosticWrites, updateBadge()]);
  }

  async function dropDiagnostics(id) {
    await initDiagnostics();
    if (diagnostics.delete(id)) await publishDiagnostics();
  }

  function scheduleCircuitAlert() {
    const now = Date.now();
    const active = Object.values(circuits).filter((time) => time > now);
    if (active.length) void W.alarms.create("lfilter-circuit", { when: Math.min(...active) });
    else void W.alarms.clear("lfilter-circuit");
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

  async function badge(text) {
    try { await W.action?.setBadgeText?.({ text }); } catch { /* 補助通知 */ }
  }

  async function updateBadge() {
    const kind = settingsFailure ? "error" : Object.values(circuits).some((time) => time > Date.now()) ? "circuit" :
      diagnostics.size ? "dom" : null;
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
    const saved = await commit(state, next, site, key, session);
    await notify(site, next.rev, needsSession);
    return snapshot(saved, site);
  }

  async function removeDecision(state, payload) {
    const { site, key, bucket, ts } = payload;
    if (!D.validKey(site, key) || !BUCKETS.includes(bucket) || !integer(ts)) problem("INVALID");
    const { local, session } = state;
    const source = bucket === "once" ? session.once : local[bucket];
    if (!has(source[site], key) || source[site][key] !== ts) problem("STALE");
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

  async function saveList(state, { site, input, key, bucket }, channelInfo) {
    const original = input === undefined ? key : D.listKey(site, input);
    if (!D.canMoveListKey(site, original, bucket)) problem("INVALID");
    const confirmed = site === "youtube" && channelInfo?.keys?.includes(original)
      ? D.creatorKeys(site, channelInfo.keys) : [];
    const target = D.blacklistKey("youtube", confirmed) || original;
    const { local, session } = state;
    const spellings = [...new Set([target, original, ...confirmed])];
    const previous = current(state, site, target, spellings);
    const next = { ...local, rev: local.rev + 1, white: clone(local.white), black: clone(local.black) };
    const nextSession = spellings.some((value) => has(session.once[site], value)) ? clone(session) : session;
    for (const value of spellings) {
      delete next.white[site][value];
      delete next.black[site][value];
      if (nextSession !== session) delete nextSession.once[site][value];
    }
    next[bucket][site][target] = Date.now();
    if (site === "youtube") {
      const name = spellings.map((value) => local.youtubeNames[value] || session.youtubeNames[value]).find(Boolean) ||
        (confirmed.length ? D.channelName(channelInfo.name) : "");
      if (name) next.youtubeNames = { ...next.youtubeNames, [target]: name };
    }
    const saved = await commit(state, next, site, spellings.length === 1 ? target : null, nextSession);
    await notify(site, next.rev, nextSession !== session);
    return { ...snapshot(saved, null), moved: Boolean(previous && previous !== bucket) };
  }

  async function clearList(state, { bucket, site }) {
    if (!BUCKETS.includes(bucket) || !SITES.includes(site)) problem("INVALID");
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
    const saved = await commit(state, next, null, null, nextSession);
    await setSettingsFailure(false);
    await notify(null, next.rev, true);
    return snapshot(saved, null);
  }

  async function dispatch(message, role, channelInfo) {
    if (!REQUESTS.has(message.type) ||
        !D.record(message.payload)) problem("INVALID");
    if (["applyDecision", "diagnostic"].includes(message.type) ? !role.site :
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
        const operationalOnly = Object.keys(patch).every((key) => OPERATIONAL.has(key));
        const next = {
          ...old, rev: old.rev + 1,
          settingsRev: operationalOnly ? old.settingsRev : old.settingsRev + 1,
          settingsCommitRev: old.rev + 1,
          settings: { ...old.settings, ...patch }
        };
        const saved = await commit(state, next);
        await setSettingsFailure(false);
        await notify(null, next.rev);
        return snapshot(saved, null);
      }
      case "applyDecision":
        return decide(state, role.site, message.payload, role.sender, channelInfo);
      case "removeDecision":
        return removeDecision(state, message.payload);
      case "saveList":
        return saveList(state, message.payload, channelInfo);
      case "clearList":
        return clearList(state, message.payload);
      case "exportData": {
        const { settings, white, black, youtubeNames } = snapshot(state, null);
        return { version: 1, settings, white, black, youtubeNames };
      }
      case "importData":
        return importData(state, message.payload);
      case "clearCache":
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
        const settings = { ...local.settings, enabled: true, enableYoutube: true, enableX: true,
          enableNote: true, customDomains: [], customExcludedLinks: [], customKeywords: [] };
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

  async function prepareChannel(message, role) {
    const payload = message.payload;
    if (!D.record(payload)) return null;
    let key;
    if (message.type === "saveList" && role.popup && payload.site === "youtube" &&
        ["white", "black"].includes(payload.bucket)) {
      key = payload.input === undefined ? payload.key : D.listKey("youtube", payload.input);
    } else if (message.type === "applyDecision" && role.site === "youtube" && payload.auto === false &&
        BUCKETS.includes(payload.choice) && D.validKey("youtube", payload.key) && !D.channelName(payload.channelName)) {
      const { verified } = await verifiedDecision(payload, role.sender);
      if (verified && !verified.channelName) key = verified.creatorKey;
    }
    if (!D.creatorKeys("youtube", [key]).length) return null;
    const state = await restore();
    const existing = state.local.youtubeNames[key] || state.session.youtubeNames[key];
    if (existing && !key.startsWith("/@")) return { name: existing, keys: [key] };
    return (await getAcquisition()).channelDetails(key);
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
      if (!["STALE", "INVALID", "INVALID_RULE", "FORBIDDEN"].includes(code)) log(code);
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
  W.alarms.onAlarm.addListener(({ name }) => { if (name === "lfilter-circuit") void initCircuits().then(scheduleCircuitAlert); });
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

  W.permissions?.onAdded?.addListener(() => { void checkHostPermissions(); });
  W.permissions?.onRemoved?.addListener(() => { void checkHostPermissions(); });
  void checkHostPermissions();

  W.runtime.onInstalled.addListener(() => {
    for (const [bucket, title] of [["black", "LFilter で非表示にする"], ["white", "LFilter で常に許可する"]]) {
      W.contextMenus.create({ id: `lf-${bucket}`, title, contexts: ["link"],
        targetUrlPatterns: ["*://*.youtube.com/*", "*://*.x.com/*", "*://*.twitter.com/*", "*://note.com/*"] },
        () => { void W.runtime.lastError; });
    }
  });
  W.contextMenus.onClicked.addListener((info, tab) => {
    if (!["lf-black", "lf-white"].includes(info.menuItemId)) return;
    const sendToTab = async (message) => {
      if (!Number.isInteger(tab?.id)) return;
      try { await W.tabs.sendMessage(tab.id, message, { frameId: 0 }); }
      catch { /* 対象外のページには content script がいない。 */ }
    };
    const fail = (code) => {
      log("CONTEXT_SAVE_FAILED");
      return sendToTab({ type: "contextListFailed", code: code === "INVALID" ? "INVALID" : "SAVE_FAILED" });
    };
    const input = info.linkUrl;
    const site = D.siteFor(input);
    if (!site || !D.listKey(site, input)) {
      void fail("INVALID");
      return;
    }
    const payload = { site, input, bucket: info.menuItemId.slice(3) };
    void prepareChannel({ type: "saveList", payload }, { popup: true }).then((channelInfo) =>
      enqueue(async () => saveList(await restore(), payload, channelInfo))).then((result) => {
      if (result.moved) return sendToTab({ type: "contextListMoved" });
    }, (error) => fail(error?.code));
  });

  void initCircuits();
  void initDiagnostics();
  void initSettingsFailure().then(updateBadge);
})();
