"use strict";

(() => {
  const D = globalThis.LFilterDetector;
  const diagnostics = globalThis.LFilterDiagnostics;
  const interactions = globalThis.LFilterInteractions;
  const W = globalThis.browser || globalThis.chrome;
  const SITE = D.siteFor(location.href);
  if (!SITE || window !== window.top) return;
  const POLICY = D.PLATFORMS[SITE];
  const OWN = "data-sn-owned";
  const HIDDEN = "data-sn-hidden";
  const DEBUG = "data-sn-debug";
  const PROGRESS = "data-sn-progress";
  const NOTE_OUTLINE = "data-sn-note-outline";
  const YOUTUBE_CARD = "ytd-rich-item-renderer,ytd-video-renderer,ytd-compact-video-renderer,yt-lockup-view-model,ytd-reel-item-renderer,ytd-grid-video-renderer,ytm-shorts-lockup-view-model";
  const YOUTUBE_OWNER = "ytd-channel-name,#channel-name,.yt-lockup-metadata-view-model__metadata,.ytLockupMetadataViewModelMetadata";
  const YOUTUBE_AD = "ytd-ad-slot-renderer,ytd-promoted-video-renderer,[is-ad],ytd-promoted-sparkles-web-renderer";
  const YOUTUBE_FEEDBACK_NOTICE = "ytd-notification-multi-action-renderer,ytd-notification-action-renderer,yt-notification-action-renderer,ytd-feedback-renderer";
  const NOTE_EXCLUDED = "aside,nav,footer,header";
  const NOTE_CARD_BOUNDARY = "html,body,main,section,form," + NOTE_EXCLUDED + ",[data-name='body']";
  const DIAGNOSTIC_DELAY = 1500;
  const VERIFY_RETRY_DELAY = 5000;
  const REMOTE_CAPACITY_DELAY = 1000;
  const PROOF_REFRESH_MARGIN = 10000;
  const RESYNC_CODES = new Set(["STALE", "RECOVERY_REQUIRED", "NOT_READY", "UNREACHABLE", "NO_RESPONSE"]);
  const X_VISIBLE_REPLY_LIMIT = 12;
  const X_EXPAND = '[data-testid="tweet-text-show-more"]';
  const reasons = {
    direct: "指定リンク",
    custom_link: "追加ルールのリンク", custom_keyword: "追加ルールの近傍語",
    external_server: "リンク先のLINE誘導"
  };
  const UI = new Map();
  const pending = new Map();
  const pendingNodes = new WeakMap();
  const autoFailures = new Map();
  const pageListeners = new AbortController();
  const listenerOptions = { signal: pageListeners.signal };
  let remote = new WeakMap();
  let remoteActive = 0;
  let remoteTimer = 0;
  let remoteWake = Infinity;
  let diagnosticTimer = 0;
  let diagnosticCandidate = null;
  let diagnosticSent = null;
  let state = null;
  let ready = false;
  let route = routeKey();
  let generation = 0;
  let requestedRev = 0;
  let refreshTask = null;
  let refreshAgain = false;
  let refreshTimer = 0;
  let attempt = 0;
  let scanTimer = 0;
  let scanFrame = 0;
  let toast = null;
  let toastTimer = 0;
  let toastSeq = 0;
  let toastToken = 0;
  let contextInvalidated = false;
  let lastApiToast = 0;
  let youtubeNavigating = false;
  let youtubeNavigatingTimer = 0;
  const feedbackSpec = SITE === "youtube" ? globalThis.LFilterYouTubeFeedback : null;
  const feedbackHolds = new Map();
  const feedback = feedbackSpec?.create({
    document, style: getComputedStyle, cardSelector: YOUTUBE_CARD, cardVideo: youtubeCardVideo, KeyboardEvent,
    report: labels => { if (state?.settings?.debugMode) console.debug("[LFilter] feedback menu unmatched", labels); }
  });
  const xFeedback = SITE === "x" ? globalThis.LFilterXFeedback?.create({
    document, view: window, style: target => getComputedStyle(target), KeyboardEvent,
    report: reason => debugXActionSkip("feedback", reason)
  }) : null;
  if (SITE === "x" && !xFeedback) console.warn("[LFilter] LFilterXFeedback unavailable");
  const X_ACTION_QUEUE_LIMIT = 16;
  const X_ACTION_SEEN_LIMIT = 256;
  const X_ACTION_INPUT_GRACE = 450;
  const X_ACTION_SURFACE_RETRY = 120;
  const X_ACTION_RETRY_LIMIT = 2;
  const X_FALLBACK_BATCH_LIMIT = 64;
  const X_ACTION_FALLBACK_DEBOUNCE = 1000;
  const X_MANUAL_NOTICE_TTL = 60_000;
  const X_MANUAL_NOTICE_LIMIT = 12;
  const X_MANUAL_TOAST_MS = 4500;

  const pendingXActions = new Map();
  const seenXActions = new Map();
  const manualXRevs = new Map();
  const manualXNotices = new Map();
  const pendingFinalClicks = new Map();
  const executedFinalClicks = new Map();
  const xFallbackBatch = new Map();
  const xFallbackOverflow = { mute: 0, block: 0 };
  let activeXAction = null;
  let nextXClickNonce = 1;
  let xActionQuietUntil = 0;
  let xActionTimer = 0;
  let xFallbackTimer = 0;
  let manualXTimer = 0;
  let manualXToastToken = 0;
  let manualXEpoch = 0;
  let manualXUrl = location.href;
  let autoToastUntil = 0;
  let xActionPageAway = false;
  const xLabel = action => action === "block" ? "ブロック" : "ミュート";

  function debugXActionSkip(phase, reason) {
    if (state?.settings?.debugMode) {
      console.debug("[LFilter] X blacklist action skipped", phase, reason);
    }
  }

  function xActionSameView(job, { allowHidden = false } = {}) {
    return !contextInvalidated && (allowHidden || !document.hidden) &&
      generation === job.generation && location.href === job.url;
  }

  function xActionRecordMatches(job) {
    return !!state && D.enabled(state.settings, "x") &&
      state.settings.xBlacklistAction === job.action &&
      (!job.auto || state.settings[POLICY.auto] === true) &&
      D.own(state.black, job.handle) && state.black[job.handle] === job.timestamp;
  }

  function xActionStateMatches(job) {
    return ready && xActionSameView(job) &&
      state?.rev >= job.rev && state.rev >= requestedRev &&
      Date.now() < job.expires && xActionRecordMatches(job);
  }

  function xActionTargetMatches(job, target) {
    return target?.node.matches("article") && !target.node.parentElement?.closest("article") &&
      !target.quote && !target.ownerConflict && target.handle === job.handle &&
      target.key === job.handle && (job.id === null || target.id === job.id) &&
      listed(target.key, target.aliases) === "black";
  }

  function flushXFallbackBatch() {
    xFallbackTimer = 0;
    if (contextInvalidated || document.hidden ||
        (!xFallbackBatch.size && !xFallbackOverflow.mute && !xFallbackOverflow.block)) return;
    if (manualXTimer || manualXNotices.size) {
      flushManualXNotices();
      return;
    }
    const byAction = new Map();
    for (const [handle, action] of xFallbackBatch) {
      let list = byAction.get(action);
      if (!list) byAction.set(action, list = []);
      list.push(handle);
    }
    for (const action of ["mute", "block"]) {
      if (xFallbackOverflow[action] && !byAction.has(action)) byAction.set(action, []);
    }
    const parts = [];
    for (const [action, handles] of byAction) {
      const head = handles.slice(0, 3).map(h => `@${h}`).join("、");
      const extra = handles.length - 3 + xFallbackOverflow[action];
      if (!head) {
        parts.push(`${xFallbackOverflow[action]}件の自動${xLabel(action)}`);
      } else {
        const rest = extra > 0 ? ` ほか${extra}件` : "";
        parts.push(`${head}${rest} の自動${xLabel(action)}`);
      }
    }
    if (!showToast(`${parts.join("、")}を実行できませんでした（非表示リストへの登録は完了しています）。`, null, false)) {
      return;
    }
    xFallbackBatch.clear();
    xFallbackOverflow.mute = 0;
    xFallbackOverflow.block = 0;
    autoToastUntil = Date.now() + X_MANUAL_TOAST_MS;
  }

  function armXFallbackFlush() {
    if (!xFallbackTimer && !manualXTimer && !manualXNotices.size &&
        (xFallbackBatch.size || xFallbackOverflow.mute || xFallbackOverflow.block)) {
      xFallbackTimer = setTimeout(flushXFallbackBatch, X_ACTION_FALLBACK_DEBOUNCE);
    }
  }

  function manualXText(notice) {
    return `@${notice.handle} の${xLabel(notice.action)}を実行できませんでした（非表示リストへの登録は完了しています）。`;
  }

  function manualXCurrent(item) {
    return !contextInvalidated && !xActionPageAway &&
      item.manualEpoch === manualXEpoch && item.generation === generation &&
      item.url === location.href;
  }

  function clearManualXNotices() {
    manualXEpoch++;
    clearTimeout(manualXTimer);
    manualXTimer = 0;
    if (manualXToastToken && toastToken === manualXToastToken) {
      clearTimeout(toastTimer);
      toastTimer = 0;
      toastToken = 0;
      toast?.remove();
    }
    manualXToastToken = 0;
    autoToastUntil = 0;
    manualXNotices.clear();
  }

  function syncManualXUrl() {
    if (manualXUrl === location.href) return;
    manualXUrl = location.href;
    clearManualXNotices();
    if (!xActionPageAway && !document.hidden && route === routeKey()) {
      armXFallbackFlush();
    }
  }

  function pruneManualXNotices(now = Date.now()) {
    for (const [rev, notice] of manualXNotices) {
      if (notice.until <= now || !manualXCurrent(notice)) manualXNotices.delete(rev);
    }
  }

  function flushManualXNotices() {
    syncManualXUrl();
    pruneManualXNotices();
    if (contextInvalidated || document.hidden || xActionPageAway || manualXTimer) return;
    const next = manualXNotices.entries().next();
    if (next.done) {
      armXFallbackFlush();
      return;
    }
    const remainingAuto = autoToastUntil - Date.now();
    if (remainingAuto > 0) {
      manualXTimer = setTimeout(() => {
        manualXTimer = 0;
        flushManualXNotices();
      }, remainingAuto);
      return;
    }
    const [rev, notice] = next.value;
    if (!showToast(manualXText(notice), null, false)) return;
    manualXToastToken = toastToken;
    manualXNotices.delete(rev);
    manualXTimer = setTimeout(() => {
      manualXTimer = 0;
      manualXToastToken = 0;
      flushManualXNotices();
    }, X_MANUAL_TOAST_MS);
  }

  function reportManualXFallback(job, { urlMismatch = false } = {}) {
    syncManualXUrl();
    const record = manualXRevs.get(job.rev);
    if (!record || record.reported || contextInvalidated || xActionPageAway ||
        job.manualEpoch !== manualXEpoch || job.generation !== generation) return;

    record.reported = true;
    const notice = {
      rev: job.rev,
      handle: job.handle,
      action: job.action,
      url: urlMismatch ? location.href : job.url,
      generation,
      manualEpoch: manualXEpoch,
      until: 0
    };
    if (!manualXCurrent(notice)) return;
    const now = Date.now();
    pruneManualXNotices(now);
    if (manualXNotices.size >= X_MANUAL_NOTICE_LIMIT) {
      debugXActionSkip("fallback", "manual-notice-full");
      return;
    }

    const until = now + X_MANUAL_NOTICE_TTL;
    record.until = Math.max(record.until, until);
    notice.until = until;
    manualXNotices.set(job.rev, notice);
    if (!document.hidden) flushManualXNotices();
  }

  function notifyXActionFallback(job, options = undefined) {
    if (contextInvalidated) return;
    if (!job?.auto) return reportManualXFallback(job, options);
    const { handle, action } = job;
    if (xFallbackBatch.has(handle) || xFallbackBatch.size < X_FALLBACK_BATCH_LIMIT) {
      xFallbackBatch.set(handle, action);
    } else {
      xFallbackOverflow[action]++;
    }
    if (!document.hidden) armXFallbackFlush();
  }

  function evictXAction() {
    let victim = null;
    for (const job of pendingXActions.values()) {
      if (job.auto && (!victim || job.expires < victim.expires)) victim = job;
    }
    if (!victim) return false;
    pendingXActions.delete(victim.handle);
    notifyXActionFallback(victim);
    return true;
  }

  function reconcileXActions(now = Date.now()) {
    const synchronized = state && state.rev >= requestedRev;
    for (const [handle, job] of pendingXActions) {
      if (synchronized && state.rev >= job.rev && !xActionRecordMatches(job)) {
        pendingXActions.delete(handle);
      } else if (!xActionSameView(job, { allowHidden: job.auto }) || job.expires <= now) {
        pendingXActions.delete(handle);
        notifyXActionFallback(job);
      }
    }

    const job = activeXAction;
    if (job && synchronized && state.rev >= job.rev && !xActionRecordMatches(job)) {
      xFeedback.cancel();
    }
  }

  function receiveXAction(message) {
    const { rev, timestamp, handle, action, id, url, expires, auto = false } = message;
    const now = Date.now();
    const skipReason =
      !xFeedback ? "feedback-unavailable" :
      contextInvalidated ? "context-invalidated" :
      xActionPageAway ? "page-away" :
      null;
    if (skipReason !== null) {
      debugXActionSkip("receive", skipReason);
      return;
    }
    if (!Number.isSafeInteger(rev) || rev < 0 || !Number.isSafeInteger(timestamp) ||
        !Number.isSafeInteger(expires) || expires <= now ||
        typeof auto !== "boolean" || typeof handle !== "string" ||
        D.listKey("x", handle) !== handle ||
        (action !== "mute" && action !== "block") ||
        (id !== null && (typeof id !== "string" || !/^\d{1,24}$/.test(id))) ||
        typeof url !== "string") return;

    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { return; }
    if (!/^https?:$/.test(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password ||
        D.siteFor(parsedUrl.href) !== "x") return;

    checkRoute();
    syncManualXUrl();
    for (const [seenRev, until] of seenXActions) {
      if (until <= now) seenXActions.delete(seenRev);
    }
    const retainedManualRevs = new Set();
    for (const pendingJob of pendingXActions.values()) {
      if (!pendingJob.auto) retainedManualRevs.add(pendingJob.rev);
    }
    if (activeXAction && !activeXAction.auto) {
      retainedManualRevs.add(activeXAction.rev);
    }
    for (const [seenRev, record] of manualXRevs) {
      if (record.until <= now && !retainedManualRevs.has(seenRev) &&
          !manualXNotices.has(seenRev)) {
        manualXRevs.delete(seenRev);
      }
    }
    if (seenXActions.has(rev) || manualXRevs.has(rev) || pendingXActions.get(handle)?.rev >= rev ||
        (activeXAction?.handle === handle && activeXAction.rev >= rev)) return;

    const job = {
      rev, timestamp, handle, action, id, url, expires, auto, generation,
      manualEpoch: manualXEpoch
    };
    if (!auto) {
      if (manualXRevs.size >= X_ACTION_SEEN_LIMIT) {
        debugXActionSkip("receive", "manual-seen-full");
        return;
      }
      manualXRevs.set(rev, { until: expires, reported: false });
    }

    if (url !== location.href) {
      debugXActionSkip("receive", "url-mismatch");
      if (auto && seenXActions.size < X_ACTION_SEEN_LIMIT) seenXActions.set(rev, expires);
      notifyXActionFallback(job, { urlMismatch: true });
      return;
    }
    if (!auto && document.hidden) {
      debugXActionSkip("receive", "document-hidden");
      notifyXActionFallback(job);
      return;
    }

    requestedRev = Math.max(requestedRev, rev);
    reconcileXActions(now);

    const full = !pendingXActions.has(handle) && pendingXActions.size >= X_ACTION_QUEUE_LIMIT;
    if (seenXActions.size >= X_ACTION_SEEN_LIMIT || (full && !(auto && evictXAction()))) {
      notifyXActionFallback(job);
    } else {
      seenXActions.set(rev, expires);
      pendingXActions.delete(handle);
      pendingXActions.set(handle, job);
    }

    if (!ready || (state?.rev ?? -1) < requestedRev) refresh();
    else if (!document.hidden) schedule();
  }

  function cancelXAction() {
    clearManualXNotices();
    pendingXActions.clear();
    pendingFinalClicks.clear();
    clearTimeout(xActionTimer);
    xActionTimer = 0;
    clearTimeout(xFallbackTimer);
    xFallbackTimer = 0;
    xFallbackBatch.clear();
    xFallbackOverflow.mute = 0;
    xFallbackOverflow.block = 0;
    xActionQuietUntil = 0;
    xFeedback?.cancel(true);
  }

  function suspendXActions() {
    clearTimeout(xActionTimer);
    xActionTimer = 0;
    clearTimeout(xFallbackTimer);
    xFallbackTimer = 0;
    pendingFinalClicks.clear();
    for (const [handle, job] of pendingXActions) {
      if (!job.auto) {
        pendingXActions.delete(handle);
        notifyXActionFallback(job);
      }
    }
    if (activeXAction && !activeXAction.auto) activeXAction.hiddenDropped = true;
    xFeedback?.cancel(true);
  }

  function resumeXActions() {
    syncManualXUrl();
    reconcileXActions();
    flushManualXNotices();
    armXFallbackFlush();
    if (pendingXActions.size && !document.hidden) schedule();
  }

  function wakeXActions(delay) {
    clearTimeout(xActionTimer);
    xActionTimer = setTimeout(() => {
      xActionTimer = 0;
      reconcileXActions();
      if (pendingXActions.size && !document.hidden) schedule();
    }, Math.max(1, delay));
  }

  function noteXActionInput(event) {
    if (!event.isTrusted) return;
    xActionQuietUntil = Date.now() + X_ACTION_INPUT_GRACE;
    if (event.type === "wheel" || event.type === "touchstart") {
      xFeedback.noteScroll?.();
    } else {
      xFeedback.noteInput?.(event.target);
      xFeedback.cancel(true);
    }
    if (pendingXActions.size) wakeXActions(X_ACTION_INPUT_GRACE);
  }

  function runPendingXAction(targets) {
    const now = Date.now();
    reconcileXActions(now);
    if (activeXAction || !ready || !state || state.rev < requestedRev ||
        document.hidden || !pendingXActions.size) return;

    const firstExpiry = Math.min(...Array.from(pendingXActions.values(), job => job.expires));
    if (now < xActionQuietUntil) {
      wakeXActions(Math.min(xActionQuietUntil, firstExpiry) - now);
      return;
    }
    if (!xFeedback.canStart()) {
      wakeXActions(Math.min(X_ACTION_SURFACE_RETRY, firstExpiry - now));
      return;
    }

    const deferred = [];
    try {
      for (const [handle, job] of pendingXActions) {
        pendingXActions.delete(handle);
        if (!xActionStateMatches(job)) continue;

        const target = targets.find(candidate => xActionTargetMatches(job, candidate));
        if (!target) {
          if (job.auto) deferred.push(job);
          else notifyXActionFallback(job);
          continue;
        }
        const { node, hide, id } = target;
        activeXAction = job;
        const submitted = xFeedback.submit({
          ...job, node, hide, id,
          paused() {
            return !ready || (state?.rev ?? -1) < requestedRev;
          },
          current() {
            if (!xActionStateMatches(job) || !node.isConnected ||
                node.parentElement?.closest("article")) return false;
            const current = xTarget(node);
            return xActionTargetMatches(job, current) && current.id === id && current.hide === hide;
          },
          async commitClick(runJob, performSyncClick) {
            if (runJob.cancelled || runJob.yielded) return false;
            const started = Date.now();
            const waitMs = Math.min(3000, runJob.expires - started);
            if (waitMs <= 0) return false;
            const expires = started + waitMs;
            const monoNow = typeof globalThis.performance?.now === "function"
              ? () => globalThis.performance.now()
              : null;
            const localDeadline = monoNow ? monoNow() + waitMs : Infinity;
            const nonce = globalThis.crypto?.randomUUID?.() || "xclk-" + String(nextXClickNonce++).padStart(6, "0");
            let timer;
            let clicked = false;
            let finishCancel;
            const cancelled = new Promise((resolve) => { finishCancel = resolve; });
            const cancelWait = () => {
              pendingFinalClicks.delete(nonce);
              finishCancel({ ok: false, code: "CANCELLED" });
            };
            pendingFinalClicks.set(nonce, () => {
              pendingFinalClicks.delete(nonce);
              if (Date.now() >= expires || (monoNow && monoNow() >= localDeadline) ||
                  contextInvalidated || xActionPageAway || document.hidden ||
                  runJob.cancelled || runJob.yielded || !xActionStateMatches(runJob)) {
                return false;
              }
              clicked = Boolean(performSyncClick());
              return clicked;
            });
            runJob.cancelWait = cancelWait;
            try {
              const reply = await Promise.race([
                cancelled,
                ask("requestXFinalClick", {
                  rev: runJob.rev,
                  handle: runJob.handle,
                  action: runJob.action,
                  timestamp: runJob.timestamp,
                  expires,
                  auto: runJob.auto,
                  url: location.href,
                  nonce
                }),
                new Promise((resolve) => {
                  timer = setTimeout(() => resolve({ ok: false, code: "TIMEOUT" }), waitMs);
                })
              ]);
              if (reply?.ok && reply.data) accept(reply.data);
              return clicked || Boolean(reply?.ok && reply.data?.committed);
            } finally {
              if (runJob.cancelWait === cancelWait) delete runJob.cancelWait;
              clearTimeout(timer);
              pendingFinalClicks.delete(nonce);
            }
          },
          onResult({ ok, reason }) {
            if (activeXAction === job) activeXAction = null;
            if (!job.auto) {
              syncManualXUrl();
              if (!manualXCurrent(job)) {
                if (!document.hidden) schedule();
                return;
              }
              if (job.hiddenDropped || document.hidden) {
                if (!ok && (reason === "yielded" || reason === "unmatched") &&
                    xActionRecordMatches(job)) {
                  notifyXActionFallback(job);
                }
                if (!document.hidden) schedule();
                return;
              }
            }
            const view = xActionSameView(job, { allowHidden: job.auto });
            const hiddenYield = reason === "yielded" && document.hidden;
            const attempts = (job.attempts ?? 0) + (hiddenYield ? 0 : 1);
            if (!ok && reason === "yielded" && view && xActionRecordMatches(job) &&
                Date.now() < job.expires && (job.attempts ?? 0) < X_ACTION_RETRY_LIMIT &&
                !pendingXActions.has(job.handle)) {
              pendingXActions.set(job.handle, { ...job, attempts });
              wakeXActions(X_ACTION_INPUT_GRACE);
            } else if (!ok && (reason === "unmatched" || reason === "yielded") &&
                !contextInvalidated && xActionRecordMatches(job) &&
                !pendingXActions.has(job.handle)) {
              notifyXActionFallback(job);
            }
            if (!document.hidden) schedule();
          }
        });
        if (!submitted) {
          activeXAction = null;
          notifyXActionFallback(job);
          schedule();
        }
        return;
      }
    } finally {
      for (const job of deferred) {
        if (!pendingXActions.has(job.handle)) pendingXActions.set(job.handle, job);
      }
      if (deferred.length && !activeXAction) {
        const nextExpiry = Math.min(...deferred.map(job => job.expires));
        wakeXActions(nextExpiry - Date.now());
      }
    }
  }

  const X_FOLLOWING_IDLE_MS = 600;
  const X_FOLLOWING_MAX_WAIT_MS = 2000;
  const X_FOLLOWING_SEND_GAP_MS = 1000;
  const X_FOLLOWING_BATCH_SIZE = D.LIMIT.followingBatchLimit;
  const X_FOLLOWING_SESSION_LIMIT = 2000;
  const X_FOLLOWING_RETRY_LIMIT = 3;
  let followingSession = null;
  let nextFollowingSessionId = 1;

  function resetFollowingWhitelist() {
    if (!followingSession) return;
    clearTimeout(followingSession.timer);
    clearTimeout(followingSession.toastTimer);
    followingSession = null;
  }

  function ensureFollowingSession(owner) {
    if (followingSession && followingSession.generation === generation && followingSession.owner === owner) {
      return followingSession;
    }
    resetFollowingWhitelist();
    followingSession = {
      id: globalThis.crypto?.randomUUID?.() || "xf-" + String(nextFollowingSessionId++).padStart(6, "0"),
      generation,
      owner,
      handled: new Set(),
      pending: new Set(),
      inFlight: new Set(),
      timer: 0,
      toastTimer: 0,
      firstQueuedAt: 0,
      lastSentAt: 0,
      notBefore: 0,
      retryCount: 0,
      pendingToastCount: 0,
      warnedLimit: false,
      warnedSave: false
    };
    return followingSession;
  }

  function notHiddenInTree(node, { ignoreOwn = false, cache = null } = {}) {
    if (!node?.isConnected) return false;
    for (let p = node; p; p = p.parentElement) {
      if (p.hasAttribute?.("hidden") || p.getAttribute?.("aria-hidden") === "true") return false;
      if (ignoreOwn && p.hasAttribute?.(HIDDEN)) continue;
      let hiddenCss = cache?.get(p);
      if (hiddenCss === undefined) {
        const css = typeof getComputedStyle === "function" ? getComputedStyle(p) : null;
        hiddenCss = Boolean(css && (css.display === "none" || css.visibility === "hidden" ||
          css.visibility === "collapse" || css.contentVisibility === "hidden"));
        cache?.set(p, hiddenCss);
      }
      if (hiddenCss) return false;
    }
    return true;
  }

  function elementVisible(node, cache = null) {
    return notHiddenInTree(node, { cache }) &&
      [...node.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
  }

  function elementInViewport(node, hitTarget = null) {
    if (document.hidden || (document.visibilityState && document.visibilityState !== "visible")) return false;
    const rect = node.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    if (!(rect.width > 0 && rect.height > 0 &&
          rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw)) {
      return false;
    }
    if (hitTarget && typeof document.elementFromPoint === "function") {
      const hRect = hitTarget.getBoundingClientRect();
      if (hRect.width > 0 && hRect.height > 0) {
        const cx = Math.min(vw - 1, Math.max(0, (hRect.left + hRect.right) / 2));
        const cy = Math.min(vh - 1, Math.max(0, (hRect.top + hRect.bottom) / 2));
        const hit = document.elementFromPoint(cx, cy);
        if (hit && !node.contains(hit)) return false;
      }
    }
    return true;
  }

  function xOwnProfileHandle() {
    const handles = new Set();
    for (const link of document.querySelectorAll('a[data-testid="AppTabBar_Profile_Link"]')) {
      const raw = link.getAttribute("href");
      if (!raw) return null;
      let resolved;
      try { resolved = new URL(raw, location.href); } catch { return null; }
      if (resolved.origin !== location.origin) return null;
      const handle = D.parseXHandleUrl(resolved.href);
      if (!handle) return null;
      handles.add(handle);
    }
    return handles.size === 1 ? [...handles][0] : null;
  }

  function xFollowingContext({ allowHidden = false } = {}) {
    if (window.top !== window || SITE !== "x" || !ready || contextInvalidated ||
        (!allowHidden && document.hidden) ||
        !D.xWhitelistFollowingEnabled(state?.settings)) return null;
    const owner = D.parseXFollowingUrl(location.href);
    if (!owner || xOwnProfileHandle() !== owner) return null;
    const primaries = [...document.querySelectorAll('[data-testid="primaryColumn"]')]
      .filter(node => !node.closest('aside,[data-testid="sidebarColumn"]'));
    if (primaries.length !== 1) return null;
    const root = primaries[0];
    const selectedTabs = [...root.querySelectorAll('[role="tab"][aria-selected="true"]')];
    let tabMatched = false;
    for (const tab of selectedTabs) {
      const anchor = tab.matches("a[href]") ? tab : (tab.querySelector("a[href]") || tab.closest("a[href]"));
      const raw = anchor?.getAttribute("href");
      if (!raw) return null;
      let tabUrl;
      try { tabUrl = new URL(raw, location.href); } catch { return null; }
      if (tabUrl.origin !== location.origin || D.parseXFollowingUrl(tabUrl.href) !== owner) {
        return null;
      }
      tabMatched = true;
    }
    return tabMatched ? { owner, root } : null;
  }

  function xAnchorConfirmsHandle(anchor, handle) {
    const expected = "@" + handle;
    if (anchor.textContent.trim().toLowerCase() === expected) return true;
    return [...anchor.querySelectorAll("div,span")].some(el =>
      el.textContent.trim().toLowerCase() === expected);
  }

  function xFollowingCellHandle(cell, root) {
    if (!cell || cell.closest('[data-testid="primaryColumn"]') !== root ||
        cell.parentElement?.closest('[data-testid="UserCell"]') ||
        cell.closest('aside,[data-testid="sidebarColumn"],[data-testid="placementTracking"]') ||
        cell.querySelector('[data-testid="placementTracking"]') ||
        !elementVisible(cell) || !elementInViewport(cell)) {
      return null;
    }

    const buttons = [...cell.querySelectorAll('button,[role="button"]')]
      .filter(btn => btn.closest('[data-testid="UserCell"]') === cell && elementVisible(btn));
    const unfollows = buttons.filter(btn => /(?:^|-)unfollow$/i.test(btn.getAttribute("data-testid") || ""));
    const follows = buttons.filter(btn => /(?:^|-)follow$/i.test(btn.getAttribute("data-testid") || ""));
    if (unfollows.length !== 1 || follows.length > 0) return null;
    const unfollowBtn = unfollows[0];

    const headerHandles = new Set();
    const confirmedHandles = new Set();
    for (const anchor of cell.querySelectorAll("a[href]")) {
      if (anchor.closest('[data-testid="UserCell"]') !== cell ||
          anchor.closest('[data-testid="UserDescription"]') ||
          (unfollowBtn.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        continue;
      }
      const raw = anchor.getAttribute("href");
      if (!raw) continue;
      let resolved;
      try { resolved = new URL(raw, location.href); } catch { continue; }
      if (resolved.origin !== location.origin) continue;
      const handle = D.parseXHandleUrl(resolved.href);
      if (!handle) continue;
      if (anchor.textContent.trim()) headerHandles.add(handle);
      if (xAnchorConfirmsHandle(anchor, handle)) confirmedHandles.add(handle);
    }
    if (confirmedHandles.size !== 1) return null;
    const [handle] = confirmedHandles;
    return headerHandles.size === 1 && headerHandles.has(handle) ? handle : null;
  }

  function scheduleFollowingFlush(session, delayOverride = null) {
    if (contextInvalidated || document.hidden || !session.pending.size || session.inFlight.size) return;
    const now = Date.now();
    const waitMs = Math.max(
      delayOverride !== null ? Math.max(0, delayOverride) : Math.max(
        0,
        Math.min(
          X_FOLLOWING_IDLE_MS,
          (session.firstQueuedAt + X_FOLLOWING_MAX_WAIT_MS) - now
        ),
        (session.lastSentAt + X_FOLLOWING_SEND_GAP_MS) - now
      ),
      (session.notBefore || 0) - now
    );
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      session.timer = 0;
      if (followingSession === session) void flushFollowingWhitelist(session);
    }, waitMs);
  }

  async function flushFollowingWhitelist(session) {
    if (checkRoute() || followingSession !== session || contextInvalidated ||
        document.hidden || session.inFlight.size || !session.pending.size) return;
    const ctx = xFollowingContext();
    if (!ctx || ctx.owner !== session.owner) {
      resetFollowingWhitelist();
      return;
    }

    const batch = [];
    for (const key of session.pending) {
      batch.push(key);
      if (batch.length >= X_FOLLOWING_BATCH_SIZE) break;
    }
    for (const key of batch) {
      session.pending.delete(key);
      session.inFlight.add(key);
    }
    if (!session.pending.size) session.firstQueuedAt = 0;
    session.lastSentAt = Date.now();
    const sentGeneration = generation;

    let reply;
    try {
      reply = await ask("addXFollowingWhitelistBatch", {
        owner: ctx.owner, url: location.href, sessionId: session.id, keys: batch
      });
    } catch {
      reply = null;
    }

    if (contextInvalidated || followingSession !== session) return;
    if (generation !== sentGeneration) {
      resetFollowingWhitelist();
      return;
    }
    for (const key of batch) session.inFlight.delete(key);

    if (reply?.ok) {
      session.retryCount = 0;
      const data = reply.data;
      if (data) accept(data);
      if (data?.disabled) {
        resetFollowingWhitelist();
        return;
      }
      for (const list of [data?.addedKeys, data?.alreadyWhiteKeys, data?.protectedBlackKeys, data?.limitSkippedKeys]) {
        for (const key of list || []) session.handled.add(key);
      }
      const addedCount = data?.addedKeys?.length || 0;
      if (addedCount > 0) {
        session.pendingToastCount += addedCount;
        if (!session.toastTimer) {
          session.toastTimer = setTimeout(() => {
            session.toastTimer = 0;
            const total = session.pendingToastCount;
            session.pendingToastCount = 0;
            if (total > 0 && !contextInvalidated && !document.hidden) {
              showToast(`フォロー中の ${total} 件を「常に許可」に追加しました。`, null, false);
            }
          }, 800);
        }
      }
      if (data?.limitSkippedKeys?.length && !session.warnedLimit) {
        session.warnedLimit = true;
        showToast("「常に許可」の自動追加上限に達したため、一部を追加できませんでした。");
      }
      if (session.pending.size) scheduleFollowingFlush(session);
      return;
    }

    if (reply?.code === "RETRY_LATER") {
      for (const key of batch) {
        if (!session.handled.has(key)) session.pending.add(key);
      }
      if (!session.firstQueuedAt && session.pending.size) session.firstQueuedAt = Date.now();
      session.notBefore = Math.max(session.notBefore || 0, Date.now() + 5000);
      if (!document.hidden && session.pending.size) scheduleFollowingFlush(session);
      return;
    }
    if (["INVALID", "FORBIDDEN", "STALE"].includes(reply?.code)) {
      resetFollowingWhitelist();
      return;
    }
    for (const key of batch) {
      if (!session.handled.has(key)) session.pending.add(key);
    }
    if (!session.firstQueuedAt && session.pending.size) session.firstQueuedAt = Date.now();
    if (session.retryCount < X_FOLLOWING_RETRY_LIMIT) {
      session.retryCount++;
      const delay = 2000 * session.retryCount;
      session.notBefore = Math.max(session.notBefore || 0, Date.now() + delay);
      scheduleFollowingFlush(session, delay);
    } else {
      if (!session.warnedSave) {
        session.warnedSave = true;
        showToast("フォロー中アカウントの自動許可を保存できませんでした。");
      }
      session.retryCount = 0;
      session.notBefore = Math.max(session.notBefore || 0, Date.now() + 60000);
      if (session.pending.size) scheduleFollowingFlush(session);
    }
  }

  function scanFollowing() {
    if (SITE !== "x") return false;
    const routeOwner = D.parseXFollowingUrl(location.href);
    if (!routeOwner || !D.xWhitelistFollowingEnabled(state?.settings)) {
      resetFollowingWhitelist();
      return Boolean(routeOwner);
    }
    const ctx = xFollowingContext();
    if (!ctx) return true;

    const session = ensureFollowingSession(ctx.owner);
    let added = false;
    for (const cell of ctx.root.querySelectorAll('[data-testid="UserCell"]')) {
      const handle = xFollowingCellHandle(cell, ctx.root);
      if (!handle) continue;
      if (D.own(state.white, handle) || D.own(state.black, handle)) {
        session.handled.add(handle);
        continue;
      }
      if (session.handled.has(handle) || session.pending.has(handle) || session.inFlight.has(handle)) {
        continue;
      }
      if (session.handled.size + session.pending.size + session.inFlight.size >= X_FOLLOWING_SESSION_LIMIT) {
        if (!session.warnedLimit) {
          session.warnedLimit = true;
          showToast("このページでの自動追加上限に達しました。");
        }
        break;
      }
      if (!session.firstQueuedAt) session.firstQueuedAt = Date.now();
      session.pending.add(handle);
      added = true;
    }
    if (added && !session.inFlight.size) scheduleFollowingFlush(session);
    return true;
  }

  const YOUTUBE_CHANNEL_IDLE_MS = 250;
  const YOUTUBE_CHANNEL_MAX_WAIT_MS = 1000;
  const YOUTUBE_CHANNEL_SEND_GAP_MS = 850;
  const YOUTUBE_CHANNEL_BATCH_SIZE = D.LIMIT?.youtubeChannelBatchLimit ?? 5;
  const YOUTUBE_CHANNEL_SESSION_LIMIT = 2000;
  const YOUTUBE_CHANNEL_RETRY_LIMIT = 1;
  let youtubeChannelSession = null;
  let nextYoutubeChannelSessionId = 1;
  let youtubeHostGrantEpoch = 0;
  const YOUTUBE_POLICY_RECHECK_MS = 60 * 60 * 1000;

  function resetYoutubeChannelsWhitelist() {
    if (!youtubeChannelSession) return;
    clearTimeout(youtubeChannelSession.timer);
    clearTimeout(youtubeChannelSession.toastTimer);
    youtubeChannelSession = null;
  }

  const YT_CHANNELS_BROWSE =
    'ytd-browse[page-subtype="subscriptions-channels"],ytd-browse[page-subtype="channels"]';
  const YT_CHANNEL_ATTRS = new Set([
    "subscribed", "subscribe-button-invisible", "invisible",
    "aria-label", "aria-pressed", "role", "id"
  ]);
  const YT_SUBSCRIBE_UI =
    "ytd-subscribe-button-renderer,yt-subscribe-button-view-model";
  const YT_NOTIFICATION_UI =
    "#notification-preference-button," +
    "ytd-subscription-notification-toggle-button-renderer-next," +
    "ytd-subscription-notification-toggle-button-renderer," +
    "yt-subscription-notification-toggle-button-view-model";

  function youtubeBlackHandleStamp(black) {
    return JSON.stringify(Object.keys(black || {}).filter(k => k.startsWith("/@")).sort());
  }

  function ensureYoutubeChannelSession() {
    if (youtubeChannelSession && youtubeChannelSession.generation === generation) {
      return youtubeChannelSession;
    }
    resetYoutubeChannelsWhitelist();
    youtubeChannelSession = {
      id: globalThis.crypto?.randomUUID?.() || "yt-ch-" + String(nextYoutubeChannelSessionId++).padStart(4, "0"),
      generation,
      handled: new Set(),
      policyHeld: new Map(),
      pending: new Map(),
      inFlight: new Map(),
      timer: 0,
      toastTimer: 0,
      firstQueuedAt: 0,
      lastSentAt: 0,
      notBefore: 0,
      retryCount: 0,
      pendingAddedCount: 0,
      pendingNormalizedCount: 0,
      warnedLimit: false,
      warnedHost: false,
      waitingForHostPermission: false,
      warnedCircuit: false,
      warnedSave: false
    };
    return youtubeChannelSession;
  }

  function youtubeChannelsContext(cache = null, { allowHidden = false } = {}) {
    if (window.top !== window || SITE !== "youtube" || !ready || contextInvalidated ||
        (!allowHidden && document.hidden) || youtubeNavigating ||
        !D.youtubeWhitelistChannelsEnabled?.(state?.settings) ||
        !D.parseYoutubeChannelFeedUrl?.(location.href)) {
      return null;
    }
    const browses = [...document.querySelectorAll(YT_CHANNELS_BROWSE)]
      .filter(node => !node.hasAttribute("hidden") &&
        !node.closest('ytd-guide-renderer,ytd-mini-guide-renderer,tp-yt-paper-dialog,ytd-popup-container') &&
        notHiddenInTree(node, { cache }));
    return browses.length === 1 ? { root: browses[0] } : null;
  }

  function youtubeChannelNameEl(cell) {
    for (const sel of ["ytd-channel-name #text", "#channel-title yt-formatted-string", "#channel-title"]) {
      const node = [...cell.querySelectorAll(sel)]
        .find(n => n.closest("ytd-channel-renderer") === cell);
      if (node) return node;
    }
    return null;
  }

  function youtubeSubscribedButton(cell, cache = null) {
    const visibleButtons = [...cell.querySelectorAll('button,tp-yt-paper-button,[role="button"]')]
      .filter(btn => {
        const wrapper = btn.closest(YT_SUBSCRIBE_UI);
        return wrapper?.closest("ytd-channel-renderer") === cell &&
          btn.closest("ytd-channel-renderer") === cell &&
          elementVisible(btn, cache);
      });
    // role="button" ラッパーと内側の実ボタンを二重に数えない。
    const controls = visibleButtons.filter(btn =>
      !visibleButtons.some(other => other !== btn && btn.contains(other)));
    const primary = controls.filter(btn => !btn.closest(YT_NOTIFICATION_UI));
    const notify = controls.filter(btn => btn.closest(YT_NOTIFICATION_UI));

    const norm = v => String(v ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
    const rawChannelName = norm(youtubeChannelNameEl(cell)?.textContent);
    const stripName = s => (rawChannelName.length >= 2 && s ? norm(s.split(rawChannelName).join(" ")) : s);
    const aria = btn => stripName(norm(btn.getAttribute("aria-label")));
    const positive = s => Boolean(s) && (
      /^(?:登録済み|Subscribed)$/iu.test(s) ||
      /(?:チャンネル)?登録を?解除/u.test(s) ||
      /\bunsubscribe\b/iu.test(s)
    );
    const negative = s => Boolean(s) && (
      /^(?:チャンネル登録|Subscribe)$/iu.test(s) ||
      /(?:未登録|not subscribed)/iu.test(s) ||
      /^Subscribe to\b/iu.test(s) ||
      (!/解除|\bunsubscribe\b/iu.test(s) && /にチャンネル登録(?:する)?$/u.test(s))
    );
    const wrapperStates = (node) => {
      const states = [];
      for (let p = node.parentElement; p && p !== cell; p = p.parentElement) {
        if (p.matches?.(YT_SUBSCRIBE_UI) && p.hasAttribute("subscribed")) {
          states.push((p.getAttribute("subscribed") ?? "").trim().toLowerCase());
        }
      }
      return states;
    };

    if (primary.length === 1) {
      const [btn] = primary;
      const labels = [norm(btn.textContent), aria(btn)];
      const states = wrapperStates(btn);
      if (states.includes("false") || labels.some(negative)) return null;
      return labels.some(positive) || states.some(v => v === "" || v === "true") ? btn : null;
    }
    if (primary.length > 1 || notify.length !== 1) return null;

    // 実 YouTube の subscribe-button-invisible 時は #subscribe-button-shape が invisible になり、
    // #notification-preference-button 内の「登録済み」/「Subscribed」ピルが表示される。
    // 誤登録防止のため、ja/en 以外のラベルでは自動登録しない（安全側）。
    const [pill] = notify;
    const states = wrapperStates(pill);
    if (states.includes("false")) return null;
    const pillLabels = [norm(pill.textContent), aria(pill)];
    if (pillLabels.some(negative)) return null;
    const subscribedWrapper = pill.closest(YT_SUBSCRIBE_UI);
    const hiddenPrimary = [...(subscribedWrapper?.querySelectorAll('button,tp-yt-paper-button,[role="button"]') || [])]
      .filter(btn => !btn.closest(YT_NOTIFICATION_UI));
    const hiddenLabels = hiddenPrimary.flatMap(btn => [norm(btn.textContent), aria(btn)]);
    if (hiddenLabels.some(negative)) return null;
    const hasWrapperSub = states.some(v => v === "" || v === "true");
    if (!hasWrapperSub && !pillLabels.some(positive)) return null;
    return positive(pillLabels[0]) || hiddenLabels.some(positive) ? pill : null;
  }

  function youtubeCellHit(cell, node) {
    if (document.hidden || (document.visibilityState && document.visibilityState !== "visible")) return false;
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    if (vw <= 0 || vh <= 0) return false;
    const cRect = cell.getBoundingClientRect();
    const minL = cRect.width > 0 && cRect.height > 0 ? Math.max(0, cRect.left) : 0;
    const minT = cRect.width > 0 && cRect.height > 0 ? Math.max(0, cRect.top) : 0;
    const maxR = cRect.width > 0 && cRect.height > 0 ? Math.min(vw, cRect.right) : vw;
    const maxB = cRect.width > 0 && cRect.height > 0 ? Math.min(vh, cRect.bottom) : vh;
    return [...node.getClientRects()].some(r => {
      const l = Math.max(minL, r.left), t = Math.max(minT, r.top);
      const right = Math.min(maxR, r.right), bottom = Math.min(maxB, r.bottom);
      if (right <= l || bottom <= t) return false;
      if (typeof document.elementFromPoint !== "function") return true;
      const hit = document.elementFromPoint((l + right) / 2, (t + bottom) / 2);
      return !hit || cell.contains(hit);
    });
  }

  function youtubeChannelCellItem(cell, root, cache = null) {
    if (!cell) return null;
    if (cell.closest(YT_CHANNELS_BROWSE) !== root ||
        cell.parentElement?.closest("ytd-channel-renderer") ||
        cell.closest('ytd-guide-renderer,ytd-mini-guide-renderer,tp-yt-paper-dialog,ytd-popup-container,ytd-ad-slot-renderer,[is-ad]') ||
        cell.querySelector('ytd-ad-slot-renderer,[is-ad]') ||
        !notHiddenInTree(cell, { cache })) {
      return null;
    }
    const button = youtubeSubscribedButton(cell, cache);
    if (!button) return null;

    const anchors = [...cell.querySelectorAll(
      "a#main-link[href],a#channel-title[href],#channel-title a[href]," +
      "ytd-channel-name a[href],a#avatar-section[href],#avatar-section a[href]"
    )].filter(anchor => anchor.closest("ytd-channel-renderer") === cell &&
      !anchor.closest("#description") && notHiddenInTree(anchor, { cache }));
    const anchorRectNodes = anchors.filter(anchor =>
      [...anchor.getClientRects()].some(r => r.width > 0 && r.height > 0));
    const hitNodes = anchorRectNodes.length ? anchorRectNodes
      : [...cell.querySelectorAll("#channel-title,ytd-channel-name"), button]
          .filter(node => node && node.closest("ytd-channel-renderer") === cell && notHiddenInTree(node, { cache }));
    if (!hitNodes.some(node => youtubeCellHit(cell, node))) return null;

    const ids = new Set();
    const handles = new Set();
    for (const anchor of anchors) {
      const raw = anchor.getAttribute("href");
      if (!raw) continue;
      let resolved;
      try { resolved = new URL(raw, location.href); } catch { continue; }
      if (resolved.origin !== location.origin) continue;
      const key = D.parseYoutubeCreatorPath?.(resolved.href);
      if (!key) return null;
      if (key.startsWith("/channel/")) ids.add(key);
      else handles.add(key);
    }
    if (ids.size > 1 || handles.size > 1 || ids.size + handles.size === 0) return null;
    const keys = [...ids, ...handles];
    const nameEl = youtubeChannelNameEl(cell);
    const name = D.channelName(nameEl?.textContent || "");
    return { key: keys[0], keys, name };
  }

  function scheduleYoutubeChannelFlush(session, delayOverride = null) {
    if (contextInvalidated || !session.pending.size || session.inFlight.size) return;
    const now = Date.now();
    const waitMs = Math.max(
      delayOverride !== null ? Math.max(0, delayOverride) : Math.max(
        0,
        Math.min(
          YOUTUBE_CHANNEL_IDLE_MS,
          (session.firstQueuedAt + YOUTUBE_CHANNEL_MAX_WAIT_MS) - now
        ),
        (session.lastSentAt + YOUTUBE_CHANNEL_SEND_GAP_MS) - now
      ),
      (session.notBefore || 0) - now
    );
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      session.timer = 0;
      if (youtubeChannelSession === session) void flushYoutubeChannelWhitelist(session);
    }, waitMs);
  }

  async function flushYoutubeChannelWhitelist(session) {
    if (checkRoute() || youtubeChannelSession !== session || contextInvalidated ||
        document.hidden || session.inFlight.size || !session.pending.size) return;
    const ctx = youtubeChannelsContext();
    if (!ctx) {
      resetYoutubeChannelsWhitelist();
      return;
    }

    const batch = [];
    for (const item of session.pending.values()) {
      batch.push(item);
      if (batch.length >= YOUTUBE_CHANNEL_BATCH_SIZE) break;
    }
    for (const item of batch) {
      session.pending.delete(item.key);
      session.inFlight.set(item.key, item);
    }
    if (!session.pending.size) session.firstQueuedAt = 0;
    session.lastSentAt = Date.now();
    const sentGeneration = generation;
    const sentGrantEpoch = youtubeHostGrantEpoch;

    let reply;
    try {
      reply = await ask("addYoutubeSubscribedWhitelistBatch", {
        sessionId: session.id,
        url: location.href,
        items: batch.map(({ keys, name }) => ({ keys, name }))
      });
    } catch {
      reply = null;
    }

    if (contextInvalidated || youtubeChannelSession !== session) return;
    if (generation !== sentGeneration) {
      resetYoutubeChannelsWhitelist();
      return;
    }
    for (const item of batch) session.inFlight.delete(item.key);

    if (reply?.ok) {
      const data = reply.data;
      if (data?.disabled) {
        accept(data);
        resetYoutubeChannelsWhitelist();
        return;
      }
      const heldKeys = new Set(data?.policyHeldKeys || []);
      const heldAt = youtubeBlackHandleStamp(data?.black);
      const recheckAt = Date.now() + YOUTUBE_POLICY_RECHECK_MS;
      const retryableSet = new Set(data?.retryableKeys || []);
      let reQueued = false;
      for (const item of batch) {
        if (heldKeys.has(item.key)) {
          session.policyHeld.set(item.key, { stamp: heldAt, recheckAt });
          continue;
        }
        if (!retryableSet.has(item.key)) {
          session.handled.add(item.key);
        } else if (data?.circuitOpen || session.retryCount < YOUTUBE_CHANNEL_RETRY_LIMIT) {
          if (!session.handled.has(item.key)) {
            session.pending.set(item.key, item);
            if (!data?.circuitOpen) reQueued = true;
          }
        } else {
          session.handled.add(item.key);
        }
      }
      if (data) accept(data);
      if (heldKeys.size && heldAt !== youtubeBlackHandleStamp(state?.black)) schedule();
      if (!retryableSet.size) session.retryCount = 0;
      else if (reQueued) {
        session.retryCount++;
        if (!session.firstQueuedAt && session.pending.size) session.firstQueuedAt = Date.now();
      }
      const addedCount = data?.addedKeys?.length || 0;
      const normCount = data?.normalizedKeys?.length || 0;
      if (addedCount > 0 || normCount > 0) {
        session.pendingAddedCount += addedCount;
        session.pendingNormalizedCount += normCount;
        if (!session.toastTimer) {
          session.toastTimer = setTimeout(() => {
            session.toastTimer = 0;
            const addedTotal = session.pendingAddedCount;
            const normTotal = session.pendingNormalizedCount;
            session.pendingAddedCount = 0;
            session.pendingNormalizedCount = 0;
            if (!contextInvalidated && !document.hidden) {
              if (addedTotal > 0 && normTotal > 0) {
                showToast(`登録チャンネル ${addedTotal} 件を「常に許可」に追加、${normTotal} 件を ID に統合しました。`, null, false);
              } else if (addedTotal > 0) {
                showToast(`登録チャンネル ${addedTotal} 件を「常に許可」に追加しました。`, null, false);
              } else if (normTotal > 0) {
                showToast(`登録チャンネル ${normTotal} 件を ID に統合しました。`, null, false);
              }
            }
          }, 800);
        }
      }
      if (data?.limitSkippedKeys?.length && !session.warnedLimit) {
        session.warnedLimit = true;
        showToast("「常に許可」の自動追加上限に達したため、一部を追加できませんでした。");
      }
      if (data?.circuitOpen) {
        if (!session.warnedCircuit) {
          session.warnedCircuit = true;
          showToast("YouTube の読み込み制限中のため、登録チャンネルの自動追加を一時休止しています。");
        }
        const now = Date.now();
        const retryAt = data.circuitRetryAt > now
          ? Math.min(now + 300000, Math.max(now + 5000, data.circuitRetryAt))
          : now + 60000;
        session.notBefore = Math.max(session.notBefore || 0, retryAt);
        if (session.pending.size) scheduleYoutubeChannelFlush(session);
        return;
      }
      if (session.pending.size) {
        if (reQueued) {
          const delay = 2000 * session.retryCount;
          session.notBefore = Math.max(session.notBefore || 0, Date.now() + delay);
          scheduleYoutubeChannelFlush(session, delay);
        } else {
          scheduleYoutubeChannelFlush(session);
        }
      }
      return;
    }

    if (reply?.code === "HOST_PERMISSIONS_MISSING") {
      for (const item of batch) {
        if (!session.handled.has(item.key)) session.pending.set(item.key, item);
      }
      if (!session.firstQueuedAt && session.pending.size) session.firstQueuedAt = Date.now();
      if (youtubeHostGrantEpoch !== sentGrantEpoch) {
        if (!document.hidden && session.pending.size) scheduleYoutubeChannelFlush(session, 0);
        return;
      }
      if (!session.warnedHost) {
        session.warnedHost = true;
        showToast("YouTube へのアクセスが許可されていないため、チャンネル ID を確認できません。ポップアップから許可してください。");
      }
      session.waitingForHostPermission = true;
      session.notBefore = Math.max(session.notBefore || 0, Date.now() + 30000);
      if (session.pending.size) scheduleYoutubeChannelFlush(session);
      return;
    }
    if (reply?.code === "RETRY_LATER") {
      for (const item of batch) {
        if (!session.handled.has(item.key)) session.pending.set(item.key, item);
      }
      if (!session.firstQueuedAt && session.pending.size) session.firstQueuedAt = Date.now();
      session.notBefore = Math.max(session.notBefore || 0, Date.now() + 5000);
      if (session.pending.size) scheduleYoutubeChannelFlush(session);
      return;
    }
    if (["INVALID", "FORBIDDEN", "STALE"].includes(reply?.code)) {
      resetYoutubeChannelsWhitelist();
      return;
    }

    for (const item of batch) {
      if (!session.handled.has(item.key)) session.pending.set(item.key, item);
    }
    if (!session.firstQueuedAt && session.pending.size) session.firstQueuedAt = Date.now();
    if (session.retryCount < YOUTUBE_CHANNEL_RETRY_LIMIT) {
      session.retryCount++;
      const delay = 2000 * session.retryCount;
      session.notBefore = Math.max(session.notBefore || 0, Date.now() + delay);
      scheduleYoutubeChannelFlush(session, delay);
    } else {
      if (!session.warnedSave) {
        session.warnedSave = true;
        showToast("登録チャンネルの自動許可を保存できませんでした。");
      }
      session.retryCount = 0;
      session.notBefore = Math.max(session.notBefore || 0, Date.now() + 60000);
      if (session.pending.size) scheduleYoutubeChannelFlush(session);
    }
  }

  function scanYoutubeChannels(cache = null) {
    if (SITE !== "youtube") return false;
    const onPage = Boolean(D.parseYoutubeChannelFeedUrl?.(location.href));
    if (!onPage || !D.youtubeWhitelistChannelsEnabled?.(state?.settings)) {
      resetYoutubeChannelsWhitelist();
      return onPage;
    }
    const ctx = youtubeChannelsContext(cache);
    if (!ctx) return true;

    const session = ensureYoutubeChannelSession();
    const now = Date.now();
    const currentBlackHandleStamp = youtubeBlackHandleStamp(state?.black);
    let added = false;
    for (const cell of ctx.root.querySelectorAll("ytd-channel-renderer")) {
      const item = youtubeChannelCellItem(cell, ctx.root, cache);
      if (!item) continue;
      if (item.keys.some(k => D.own(state.black, k))) {
        session.policyHeld.delete(item.key);
        session.handled.add(item.key);
        continue;
      }
      const idKey = item.keys.find(k => k.startsWith("/channel/"));
      const hasLegacyHandle = item.keys.some(k => k !== idKey && D.own(state.white, k));
      if (idKey && D.own(state.white, idKey) && !hasLegacyHandle) {
        session.policyHeld.delete(item.key);
        session.handled.add(item.key);
        continue;
      }
      const held = session.policyHeld.get(item.key);
      if (held) {
        if (held.stamp === currentBlackHandleStamp && now < held.recheckAt &&
            !item.keys.some(k => k.startsWith("/@"))) {
          continue;
        }
        session.policyHeld.delete(item.key);
      }
      if (session.handled.has(item.key) || session.pending.has(item.key) || session.inFlight.has(item.key)) {
        continue;
      }
      if (session.handled.size + session.policyHeld.size + session.pending.size + session.inFlight.size >= YOUTUBE_CHANNEL_SESSION_LIMIT) {
        if (!session.warnedLimit) {
          session.warnedLimit = true;
          showToast("このページでの自動追加上限に達しました。");
        }
        break;
      }
      if (!session.firstQueuedAt) session.firstQueuedAt = Date.now();
      session.pending.set(item.key, item);
      added = true;
    }
    if (added && !session.inFlight.size) scheduleYoutubeChannelFlush(session);
    return true;
  }

  function el(tag, className, text) {
    const element = document.createElement(tag);
    element.setAttribute(OWN, "1");
    element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  const NON_TOAST_HOST = new Set(["VIDEO", "AUDIO", "IFRAME", "FRAME", "CANVAS", "IMG", "EMBED", "OBJECT"]);

  function toastHost() {
    const fullscreen = document.fullscreenElement;
    if (!fullscreen) return document.body;
    // replaced elements / iframe / 非 XHTML 要素の全画面ではトップ文書の子要素が描画されないため OS 通知へ回す。
    if (fullscreen.namespaceURI !== "http://www.w3.org/1999/xhtml" || NON_TOAST_HOST.has(fullscreen.tagName)) {
      return null;
    }
    return fullscreen;
  }

  function showToast(message, entry, warning = true) {
    if (warning) console.warn("[LFilter]", message, entry ? JSON.stringify(entry) : "");
    const host = toastHost();
    if (!host) return false;
    if (!toast?.isConnected) {
      toast = el("div", "sn-toast");
      toast.setAttribute("role", "status");
    }
    if (toast.parentElement !== host) host.append(toast);
    toast.textContent = message;
    clearTimeout(toastTimer);
    toastToken = ++toastSeq;
    toastTimer = setTimeout(() => {
      toastTimer = 0;
      toastToken = 0;
      toast?.remove();
    }, 4500);
    return true;
  }

  document.addEventListener("fullscreenchange", () => {
    const host = toastHost();
    if (!host) {
      toast?.remove();
      return;
    }
    if (toast?.isConnected && toast.parentElement !== host) host.append(toast);
    if (xFeedback) flushManualXNotices();
  }, listenerOptions);

  async function ask(type, payload = {}) {
    if (contextInvalidated) return { ok: false, code: "UNREACHABLE" };
    try {
      if (!W.runtime?.sendMessage) throw new Error("Extension context invalidated");
      const reply = await W.runtime.sendMessage({ type, payload });
      if (reply?.ok) return reply;
      const code = reply?.code || "NO_RESPONSE";
      return { ...reply, ok: false, code };
    } catch (error) {
      const text = String(error?.message || error || "");
      if (/extension context.*(?:invalidated|destroyed)/i.test(text) && !contextInvalidated) {
        contextInvalidated = true;
        ready = false;
        clearTimeout(refreshTimer);
        clearTimeout(remoteTimer);
        clearTimeout(diagnosticTimer);
        clearTimeout(scanTimer);
        cancelAnimationFrame(scanFrame);
        clearInterval(routeTimer);
        observer.disconnect();
        feedback?.destroy();
        xFeedback?.destroy?.();
        clearAll();
        pageListeners.abort();
        remote = new WeakMap();
        showToast("LFilterへの接続が切れました。このタブを再読み込みしてください。");
      }
      return { ok: false, code: "UNREACHABLE" };
    }
  }

  function accept(data) {
    if (!data || data.rev < (state?.rev ?? 0)) return;
    const prevYoutubeBlack = SITE === "youtube" ? youtubeBlackHandleStamp(state?.black) : "";
    if (!state || data.settingsRev !== state.settingsRev) {
      autoFailures.clear();
      remote = new WeakMap();
    }
    if (state?.rev !== data.rev) feedback?.cancel();
    state = data;
    if (xFeedback) reconcileXActions();
    if (followingSession && !D.xWhitelistFollowingEnabled(state.settings)) resetFollowingWhitelist();
    if (youtubeChannelSession && !D.youtubeWhitelistChannelsEnabled?.(state.settings)) resetYoutubeChannelsWhitelist();
    if (SITE === "youtube" && youtubeChannelSession?.policyHeld.size &&
        prevYoutubeBlack !== youtubeBlackHandleStamp(state.black)) {
      schedule();
    }
    if (!D.enabled(state.settings, SITE)) {
      clearAll();
      clearDiagnostic();
    }
  }

  function refresh() {
    if (contextInvalidated) return;
    if (refreshTask) { refreshAgain = true; return refreshTask; }
    clearTimeout(refreshTimer);
    refreshTask = (async () => {
      const reply = await ask("flushStorage", {}, { attempt: attempt + 1 });
      if (contextInvalidated) return;
      if (reply?.ok) {
        accept(reply.data);
        if (state.rev < requestedRev) {
          refreshAgain = true;
          return;
        }
        attempt = 0;
        ready = true;
        schedule();
      } else {
        ready = false;
        feedback?.cancel();
        const delays = [300, 600, 900];
        if (attempt === delays.length) showToast("保存状態を確認できません。判定を保留しています。", reply?.code);
        refreshTimer = setTimeout(refresh, delays[attempt++] ?? 10000);
      }
    })().finally(() => {
      refreshTask = null;
      if (refreshAgain) {
        refreshAgain = false;
        refresh();
      }
    });
    return refreshTask;
  }

  W.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id === W.runtime.id && !sender.tab &&
        message?.type === "verifyXFollowingSession") {
      const s = followingSession;
      respond?.({
        valid: Boolean(
          SITE === "x" && !xActionPageAway &&
          s && s.id === message.sessionId && s.generation === generation &&
          s.owner === message.owner && location.href === message.url &&
          xFollowingContext({ allowHidden: true })?.owner === message.owner
        ),
        hidden: Boolean(document.hidden)
      });
      return false;
    }
    if (sender.id === W.runtime.id && !sender.tab &&
        message?.type === "executeXFinalClick") {
      const fn = typeof message.nonce === "string" ? pendingFinalClicks.get(message.nonce) : null;
      if (fn) pendingFinalClicks.delete(message.nonce);
      const committed = Boolean(
        fn && Number.isSafeInteger(message.deadline) && Date.now() < message.deadline && fn()
      );
      if (committed) {
        const now = Date.now();
        for (const [key, exp] of executedFinalClicks) {
          if (exp <= now || executedFinalClicks.size >= 32) executedFinalClicks.delete(key);
        }
        executedFinalClicks.set(message.nonce, Math.max(message.deadline, now) + 60000);
      }
      respond?.({ committed });
      return false;
    }
    if (sender.id === W.runtime.id && !sender.tab &&
        message?.type === "revokeXFinalClick") {
      const nonce = typeof message.nonce === "string" ? message.nonce : "";
      if (nonce) pendingFinalClicks.delete(nonce);
      const exp = nonce ? executedFinalClicks.get(nonce) : 0;
      const executed = Boolean(nonce && executedFinalClicks.delete(nonce) && exp > Date.now());
      respond?.({ revoked: !executed, executed });
      return false;
    }
    if (sender.id === W.runtime.id && !sender.tab &&
        message?.type === "verifyYoutubeChannelsSession") {
      respond?.({
        valid: Boolean(
          youtubeChannelSession &&
          youtubeChannelSession.id === message.sessionId &&
          message.url === location.href &&
          youtubeChannelsContext(null, { allowHidden: true }) &&
          !contextInvalidated && !youtubeNavigating
        ),
        hidden: Boolean(document.hidden)
      });
      return false;
    }
    if (sender.id === W.runtime.id && !sender.tab &&
        message?.type === "hostPermissionsGranted") {
      if (SITE === "youtube") youtubeHostGrantEpoch++;
      if (SITE === "youtube" && youtubeChannelSession?.waitingForHostPermission) {
        youtubeChannelSession.waitingForHostPermission = false;
        youtubeChannelSession.notBefore = 0;
        if (!document.hidden && youtubeChannelSession.pending.size && !youtubeChannelSession.inFlight.size) {
          scheduleYoutubeChannelFlush(youtubeChannelSession, 0);
        }
      }
      return false;
    }
    if (sender.id === W.runtime.id && !sender.tab &&
        message?.type === "xBlacklistAction") {
      if (!xFeedback) debugXActionSkip("receive", "feedback-unavailable");
      else receiveXAction(message);
      return false;
    }
    if (sender.id === W.runtime.id && !sender.tab &&
        message?.type === "xBlacklistActionSkipped") {
      const reason =
        !xFeedback ? "feedback-unavailable" :
        contextInvalidated ? "context-invalidated" :
        message.url !== location.href ? "url-mismatch" :
        (typeof message.handle !== "string" || D.listKey("x", message.handle) !== message.handle) ? "invalid-handle" :
        (message.action !== "mute" && message.action !== "block") ? "invalid-action" :
        null;
      if (reason === null) notifyXActionFallback({ handle: message.handle, action: message.action, auto: true });
      else debugXActionSkip("fallback", reason);
      return false;
    }
    if (sender.id === W.runtime.id && !sender.tab) {
      let code;
      if (message?.type === "contextListResult") {
        code = message.code;
      } else if (message?.type === "contextListMoved") {
        code = "MOVED";
      } else if (message?.type === "contextListFailed") {
        code = ["INVALID", "VIDEO_CHANNEL_UNRESOLVED", "RETRY_LATER", "HOST_PERMISSIONS_MISSING"]
          .includes(message.code) ? message.code : "SAVE_FAILED";
      }
      const text = D.contextListText(code, message?.label, {
        bucket: message?.bucket,
        partial: message?.partial
      });
      if (text) {
        if (message.type === "contextListResult" &&
            typeof message.pageUrl === "string" && message.pageUrl !== location.href) {
          respond?.({ shown: false });
          return false;
        }
        const shown = document.visibilityState === "visible" && showToast(text, null, false);
        if (message.type === "contextListResult") respond?.({ shown });
        return false;
      }
    }
    if (sender.id !== W.runtime.id || sender.tab ||
        !["sessionUpdated", "stateUpdated"].includes(message?.type) ||
        (message.site !== null && message.site !== SITE) || !Number.isSafeInteger(message.rev)) return false;
    if (message.rev > (state?.rev ?? -1)) {
      requestedRev = Math.max(requestedRev, message.rev);
      feedback?.cancel();
      refresh();
    }
    return false;
  });

  function routeKey() {
    const u = new URL(location.href);
    if (SITE !== "youtube") return u.pathname;
    return u.pathname + (u.pathname === "/watch" ? "?v=" + (u.searchParams.get("v") || "") : u.search);
  }

  function checkRoute() {
    if (SITE === "x") syncManualXUrl();
    const next = routeKey();
    if (route === next) return false;
    route = next;
    generation++;
    autoFailures.clear();
    remote = new WeakMap();
    clearDiagnostic();
    clearAll();
    schedule();
    return true;
  }

  function schedule() {
    if (scanTimer || scanFrame || !ready || !state || !D.enabled(state.settings, SITE)) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      scanFrame = requestAnimationFrame(() => {
        scanFrame = 0;
        scan();
      });
    }, D.LIMIT.scanDelay);
  }

  function ownNode(node) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return !!element?.closest(`[${OWN}]`);
  }

  const observer = new MutationObserver((changes) => {
    if (checkRoute()) return;
    if (feedback) {
      if (feedbackHolds.size && changes.some(change => change.type === "childList" ||
          change.attributeName === "href" || change.attributeName === "video-id" ||
          change.attributeName === "data-video-id")) maintainFeedbackHolds();
      feedback.observe();
    }
    const onChannelsFeed = SITE === "youtube" && Boolean(D.parseYoutubeChannelFeedUrl?.(location.href));
    if (changes.some((change) => {
      if (ownNode(change.target)) return false;
      if (change.attributeName === "class" || change.attributeName === "style")
        return Boolean(change.target.closest("article"));
      if (SITE === "youtube" && YT_CHANNEL_ATTRS.has(change.attributeName))
        return onChannelsFeed && Boolean(change.target.closest?.(YT_CHANNELS_BROWSE));
      if (change.type !== "childList") return true;
      return [...change.addedNodes, ...change.removedNodes].some((node) => !ownNode(node));
    })) schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: [
      "href", "hidden", "aria-hidden", "aria-expanded", "open", "expanded",
      "is-active", "active", "video-id", "data-video-id", "lang",
      ...(SITE === "x" ? ["class", "style", "data-testid", "aria-selected"] : []),
      ...(SITE === "youtube" ? ["subscribed", "subscribe-button-invisible", "invisible",
        "aria-label", "aria-pressed", "page-subtype", "id", "role"] : [])
    ]
  });
  const routeTimer = setInterval(checkRoute, D.LIMIT.routePoll);
  addEventListener("popstate", checkRoute, listenerOptions);
  addEventListener("scroll", schedule, { ...listenerOptions, passive: true });
  if (SITE === "x" || SITE === "youtube") document.addEventListener("scroll", schedule, { ...listenerOptions, capture: true, passive: true });
  if (SITE === "note" || SITE === "x" || SITE === "youtube") addEventListener("resize", schedule, { ...listenerOptions, passive: true });
  if (SITE === "youtube") {
    addEventListener("yt-navigate-start", () => {
      youtubeNavigating = true;
      clearTimeout(youtubeNavigatingTimer);
      youtubeNavigatingTimer = setTimeout(() => {
        youtubeNavigatingTimer = 0;
        if (youtubeNavigating) {
          youtubeNavigating = false;
          checkRoute();
          schedule();
        }
      }, 10000);
      youtubeNavigatingTimer?.unref?.();
      resetYoutubeChannelsWhitelist();
      feedback?.cancel();
    }, listenerOptions);
    addEventListener("pagehide", () => {
      clearTimeout(youtubeNavigatingTimer);
      youtubeNavigatingTimer = 0;
      feedback?.cancel();
      resetYoutubeChannelsWhitelist();
    }, listenerOptions);
  }
  if (feedback) {
    for (const type of ["pointerdown", "keydown", "click", "contextmenu"]) {
      document.addEventListener(type, feedback.userInput, { ...listenerOptions, capture: true });
    }
  }
  if (xFeedback) {
    addEventListener("keydown", event => {
      if (!event.isTrusted || !xFeedback.ownsFocus?.()) return;
      const ctl = event.ctrlKey || event.metaKey || event.altKey || /^F\d{1,2}$/.test(event.key);
      if (!ctl) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      xActionQuietUntil = Date.now() + X_ACTION_INPUT_GRACE;
      xFeedback.noteInput?.(event.target);
      xFeedback.cancel(true);
      if (pendingXActions.size) wakeXActions(X_ACTION_INPUT_GRACE);
    }, { ...listenerOptions, capture: true });
    for (const type of ["pointerdown", "keydown", "click", "contextmenu", "wheel", "touchstart"]) {
      document.addEventListener(type, noteXActionInput, { ...listenerOptions, capture: true, passive: true });
    }
    addEventListener("hashchange", checkRoute, listenerOptions);
    window.navigation?.addEventListener?.("currententrychange", checkRoute, listenerOptions);
    addEventListener("pagehide", () => {
      xActionPageAway = true;
      cancelXAction();
      resetFollowingWhitelist();
    }, listenerOptions);
  }
  addEventListener("yt-navigate-finish", () => {
    clearTimeout(youtubeNavigatingTimer);
    youtubeNavigatingTimer = 0;
    youtubeNavigating = false;
    checkRoute();
    schedule();
  }, listenerOptions);
  addEventListener("pageshow", () => {
    clearTimeout(youtubeNavigatingTimer);
    youtubeNavigatingTimer = 0;
    youtubeNavigating = false;
    xActionPageAway = false;
    checkRoute();
    refresh();
    if (xFeedback && !document.hidden) resumeXActions();
  }, listenerOptions);
  addEventListener("focus", () => { checkRoute(); refresh(); }, listenerOptions);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      feedback?.cancel();
      suspendXActions();
      if (followingSession) {
        clearTimeout(followingSession.timer);
        followingSession.timer = 0;
      }
      if (youtubeChannelSession) {
        clearTimeout(youtubeChannelSession.timer);
        youtubeChannelSession.timer = 0;
      }
    } else {
      checkRoute();
      refresh();
      resumeXActions();
      if (followingSession?.pending.size && !followingSession.inFlight.size) {
        scheduleFollowingFlush(followingSession);
      }
      if (youtubeChannelSession?.pending.size && !youtubeChannelSession.inFlight.size) {
        scheduleYoutubeChannelFlush(youtubeChannelSession);
      }
    }
  }, listenerOptions);

  function readEvidence(root) {
    if (!root?.isConnected) return null;
    const xBoundary = SITE === "x" ? (root.closest("article") || root.closest("[role='link']:not(a)") || root) : null;
    const styles = new WeakMap();
    const hidden = (node) => {
      if (styles.has(node)) return styles.get(node);
      let result = node.hasAttribute(OWN) || (SITE === "x" && node.matches(X_EXPAND)) || node.matches(
        "script,style,noscript,template,svg,button,input,textarea,[hidden],[aria-hidden='true']"
      );
      if (!result) {
        const css = getComputedStyle(node);
        result = css.display === "none" || css.visibility === "hidden" ||
          css.visibility === "collapse" || css.contentVisibility === "hidden";
      }
      styles.set(node, result);
      return result;
    };
    for (let node = root; node; node = node.parentElement) {
      if (!node.hasAttribute(HIDDEN) && hidden(node)) return null;
      if (xBoundary?.contains(node) && clippedX(node, root)) return null;
      if (node.tagName === "DETAILS" && !node.open && root !== node &&
          !node.querySelector(":scope > summary")?.contains(root)) return null;
    }
    let text = "";
    const links = [];
    let cut = false, clipped = false;
    const append = (part) => {
      const room = D.LIMIT.text - text.length;
      if (part.length > room) {
        // 切断したURLや単語を別の短い候補として扱わない。
        text += part.slice(0, room).replace(/\S+$/u, (tail) => " ".repeat(tail.length));
        cut = true;
      } else text += part;
    };
    const isBlock = /^(P|DIV|LI|BLOCKQUOTE|SECTION|H[1-6]|TR|FIGCAPTION)$/;
    function visit(node, depth = 0, insideAnchor = false) {
      if (cut || clipped || depth > 80) return;
      if (node.nodeType === Node.TEXT_NODE) {
        append(node.data);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || hidden(node)) return;
      if (xBoundary && node !== root && clippedX(node)) {
        clipped = true;
        return;
      }
      if (node.tagName === "DETAILS" && !node.open) {
        const summary = node.querySelector(":scope > summary");
        if (summary) visit(summary, depth + 1, insideAnchor);
        return;
      }
      if (node.tagName === "BR") { append("\n"); return; }
      const block = isBlock.test(node.tagName);
      if (block && text && !text.endsWith("\n")) append("\n");
      const isAnchor = !insideAnchor && node.tagName === "A" && node.hasAttribute("href");
      const start = text.length;
      for (const child of node.childNodes) {
        visit(child, depth + 1, insideAnchor || isAnchor);
        if (cut) break;
      }
      if (isAnchor) {
        if (!cut && text.length === start) append(" ");
        if (text.length > start) {
          if (cut || links.length >= D.LIMIT.links) {
            // 未記録のアンカー文字列を裸URLとして判定しない。
            text = text.slice(0, start) + " ".repeat(text.length - start);
          } else {
            const href = node.href;
            links.push({
              start, end: text.length,
              href: /^https?:\/\//i.test(href) && href.length <= D.LIMIT.url ? href : ""
            });
            if (SITE === "x" && href.startsWith("https://t.co/") && text.length < D.LIMIT.text) {
              for (const attribute of ["title", "aria-label"]) {
                const annotation = node.getAttribute(attribute);
                if (annotation && annotation !== href) append(" " + annotation);
              }
            }
          }
        }
      }
      if (block && text && !text.endsWith("\n") && !cut) append("\n");
    }
    visit(root);
    return clipped ? null : { text, links };
  }

  function ytTarget() {
    const url = new URL(location.href);
    const shorts = /^\/shorts\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname);
    const id = shorts?.[1] || (url.pathname === "/watch" ? url.searchParams.get("v") : null);
    const key = "video:" + (id || "");
    if (!D.validKey(SITE, key)) return [];

    if (shorts) {
      const reel = document.querySelector("ytd-reel-video-renderer[is-active], ytd-reel-video-renderer[active]");
      if (!reel) return [];
      const declared = reel.getAttribute("video-id") || reel.getAttribute("data-video-id");
      if (declared && declared !== id) return [];
      const player = reel.querySelector("#movie_player, .html5-video-player") || reel.querySelector("video")?.parentElement;
      const panel = reel.querySelector(".ytShortsVideoDetailsDescription, #description yt-attributed-string, #description #description-inline-expander");
      // 概要欄との同一動画性を確認できない場合は、取得済みとして扱わない。
      const sameVideo = declared === id || activeVideoMatches(player, id);
      return player && sameVideo ? [{
        node: reel, hide: player, player, body: panel || null, key, id, identity: id, label: id,
        ...youtubeOwner(reel, "#channel-info, #channel-name, ytd-channel-name, ytd-reel-player-header-renderer")
      }] : [];
    }

    const flex = Array.from(document.querySelectorAll("ytd-watch-flexy[video-id]"))
      .find((node) => node.getAttribute("video-id") === id);
    if (!flex) return [];
    const player = flex.querySelector("#movie_player");
    if (!player) return [];
    const expander = flex.querySelector("#description-inline-expander");
    let body = null;
    if (expander) {
      const expanded = expander.hasAttribute("expanded") || expander.querySelector("[aria-expanded='true']");
      // 折りたたみ中の CSS で切られた全文は読まない。
      body = expanded ? (expander.querySelector("#expanded, #expanded-content") || expander) :
        expander.querySelector("#snippet-text");
    } else {
      body = flex.querySelector("ytd-video-secondary-info-renderer #description");
    }
    return [{ node: flex, hide: player, player, body, key, id, identity: id, label: id,
      ...youtubeOwner(flex.querySelector("#owner, ytd-video-owner-renderer"), "a") }];
  }

  function activeVideoMatches(player, id) {
    if (!player) return false;
    return player.closest("[video-id]")?.getAttribute("video-id") === id ||
      player.getAttribute("data-video-id") === id;
  }

  function xPermalink(anchor) {
    if (!anchor || D.siteFor(anchor.href) !== "x") return null;
    const path = new URL(anchor.href).pathname;
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,24})(?:\/|$)/.exec(path);
    if (match) {
      const handle = match[1].toLowerCase();
      return handle === "i" ? { id: match[2] } : { handle, id: match[2] };
    }
    const generic = /^\/i\/web\/status\/([0-9]{1,24})(?:\/|$)/.exec(path);
    return generic ? { id: generic[1] } : null;
  }

  function clippedX(node, body = node) {
    const css = getComputedStyle(node);
    if (css.display === "contents" || css.display === "inline") return false;
    const clips = /^(?:hidden|clip|auto|scroll)$/;
    const vertical = clips.test(css.overflowY) || Number(css.webkitLineClamp) > 0;
    const horizontal = clips.test(css.overflowX);
    if (!vertical && !horizontal) return false;
    if (node === body) return (vertical && node.scrollHeight - node.clientHeight > 1) ||
      (horizontal && node.scrollWidth - node.clientWidth > 1);
    const area = node.getBoundingClientRect(), text = body.getBoundingClientRect();
    const top = area.top + node.clientTop, left = area.left + node.clientLeft;
    return (vertical && (text.top < top - 1 || text.bottom > top + node.clientHeight + 1)) ||
      (horizontal && (text.left < left - 1 || text.right > left + node.clientWidth + 1));
  }

  function foldedX(scope, body, id) {
    if (!body) return false;
    if (clippedX(body)) return true;
    const article = body.closest("article");
    return [...scope.querySelectorAll(`${X_EXPAND}, a[href*="/status/"], button, [role="button"]`)].some(control =>
      (control.matches(X_EXPAND) || /^(?:さらに表示|show more)$/i.test(control.textContent.trim())) &&
      control.closest("article") === article && control.closest("[role='link']:not(a)") === body.closest("[role='link']:not(a)") &&
      (body.contains(control) || (body.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) &&
      (control.tagName !== "A" || xPermalink(control)?.id === id));
  }

  function xArticleLink(anchor) {
    return D.siteFor(anchor.href) === "x" && /^\/i\/article\/\d+\/?$/.test(new URL(anchor.href).pathname);
  }

  function xTarget(article, quote = false) {
    if (!quote && article.parentElement?.closest("article")) return null;
    const anchors = [...article.querySelectorAll("a[href]")].filter((a) =>
      a.closest("article") === article && !a.closest("[role='link']:not(a)"));
    const identified = anchors.filter((anchor) =>
      !anchor.closest("div[lang],.public-DraftEditor-content,[class~='whitespace-pre-wrap']"))
      .map((anchor) => [anchor, xPermalink(anchor)])
      .filter(([, value]) => value);
    const timed = identified.find(([anchor]) => anchor.querySelector("time"));
    const first = timed || identified.find(([anchor]) => /^\/(?:[^/]+|i\/web)\/status\/\d+\/?$/.test(new URL(anchor.href).pathname));
    if (!first) return null;
    const [mainLink, { handle, id }] = first;
    const named = handle && anchors.some((anchor) => {
      if (D.siteFor(anchor.href) !== "x") return false;
      return new URL(anchor.href).pathname.toLowerCase().replace(/\/$/, "") === "/" + handle &&
        anchor.textContent.trim().toLowerCase() === "@" + handle &&
        (anchor.compareDocumentPosition(mainLink) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    });
    const key = named && D.creatorKeys(SITE, [handle]).length ? handle : "status:" + id;
    if (!D.validKey(SITE, key)) return null;

    const candidate = (node) => node.closest("article") === article &&
      !node.closest("[role='link']:not(a)") &&
      (mainLink.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
      !identified.some(([other, ref]) => ref.id !== id &&
        (other.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    const body = [...article.querySelectorAll(".public-DraftEditor-content, div[lang]")].find(candidate) ||
      [...article.querySelectorAll("[class~='whitespace-pre-wrap']")].find(candidate) || null;
    const li = article.closest("li");
    return {
      node: article,
      hide: !quote && li && li.querySelectorAll("article").length === 1 ? li : article,
      body, key, id, identity: id, handle: key === handle ? handle : undefined, quote,
      ownerConflict: identified.some(([, ref]) => ref.id === id && ref.handle && handle && ref.handle !== handle),
      folded: foldedX(article, body, id),
      articleExpected: anchors.some(xArticleLink),
      label: key === handle ? "@" + handle : "投稿 " + id,
      aliases: ["status:" + id]
    };
  }

  function xTargets() {
    const targets = [];
    for (const article of document.querySelectorAll("article")) {
      const isQuote = Boolean(article.parentElement?.closest("article"));
      const main = xTarget(article, isQuote);
      if (main) targets.push(main);
      if (isQuote || !main) continue;
      for (const quote of article.querySelectorAll('[role="link"]:not(a)')) {
        if (quote.closest("article") !== article) continue;
        const embedded = quote.querySelectorAll("article");
        if (embedded.length > 1) continue;
        const scope = embedded[0] || quote;
        const body = scope.querySelector('.public-DraftEditor-content, div[lang], [class~="whitespace-pre-wrap"]');
        const links = [...scope.querySelectorAll('a[href*="/status/"]')].filter((anchor) => !body?.contains(anchor));
        const timed = links.filter((anchor) => anchor.querySelector("time"));
        const references = (timed.length ? timed : links).map(xPermalink).filter(Boolean);
        const reference = references[0];
        if (!reference || reference.id === main.id || references.some(({ id }) => id !== reference.id)) continue;
        const handles = [...new Set(references.map(({ handle }) => handle).filter(Boolean))];
        const creator = D.creatorKeys("x", handles)[0];
        targets.push({ node: quote, hide: quote, body, key: creator || "status:" + reference.id,
          label: creator ? "@" + creator : "投稿 " + reference.id,
          id: reference.id, identity: reference.id, handle: creator, quote: true,
          ownerConflict: handles.length > 1,
          folded: foldedX(scope, body, reference.id),
          articleExpected: [...scope.querySelectorAll("a[href]")].some(xArticleLink),
          aliases: ["status:" + reference.id] });
      }
    }
    const rootId = diagnostics.context("x", location.href).targetId;
    const root = targets.find((item) => !item.quote && item.id === rootId);
    if (root?.handle) {
      root.visibleReplies = targets.filter((item) => item !== root && !item.quote &&
        item.handle === root.handle && item.body).slice(0, X_VISIBLE_REPLY_LIMIT).flatMap((item) => {
        const evidence = readEvidence(item.body);
        return evidence ? [{ id: item.id, evidence, folded: item.folded, articleExpected: item.articleExpected }] : [];
      });
    }
    return targets;
  }

  function videoId(link) {
    try {
      const url = new URL(link.href);
      if (D.siteFor(url.href) !== "youtube") return null;
      const value = url.pathname === "/watch" ? url.searchParams.get("v") : /^\/shorts\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
      return /^[A-Za-z0-9_-]{11}$/.test(value || "") ? value : null;
    } catch { return null; }
  }

  function youtubeOwner(root, ownerSelector) {
    const owners = [...(root?.querySelectorAll("a[href]") || [])]
      .filter((link) => link.closest(ownerSelector))
      .map((link) => ({ key: D.listKey("youtube", link.href), name: D.channelName(link.textContent) }));
    const keys = owners.map(({ key }) => key).filter(key => D.creatorKeys("youtube", [key]).length);
    const aliases = D.creatorKeys("youtube", keys);
    const owner = owners.find(({ key, name }) => aliases.includes(key) && name &&
      (!name.startsWith("@") || D.listKey("youtube", name) !== key));
    return { aliases, channelName: owner?.name || "", ownerConflict: keys.length > 0 && !aliases.length };
  }

  function youtubeCardAllowed(card) {
    return card.isConnected && card.matches(YOUTUBE_CARD) && !card.parentElement?.closest(YOUTUBE_CARD) &&
      !card.closest(YOUTUBE_AD) && !card.querySelector(YOUTUBE_AD);
  }

  function youtubeCardNodes() {
    return [...document.querySelectorAll(YOUTUBE_CARD)].filter(youtubeCardAllowed);
  }

  function youtubeCardVideo(card) {
    const ids = new Set([...card.querySelectorAll("a[href]")].map(videoId).filter(Boolean));
    // 複数動画を含むラッパーは、ボタンとの対応を確定できない。
    return ids.size === 1 ? ids.values().next().value : null;
  }

  function youtubeLegacyName(card) {
    const names = new Set();
    for (const node of card.querySelectorAll("ytd-channel-name,#channel-name")) {
      const text = (node.querySelector("#text") || node).textContent;
      const name = D.channelName(text);
      if (name && !name.startsWith("@")) names.add("name:" + name.normalize("NFKC").toLowerCase());
    }
    // 新 DOM のメタデータでは、チャンネルの旧形式リンクに付いた名前だけを採用する。
    for (const link of card.querySelectorAll("a[href]")) {
      if (!link.closest(YOUTUBE_OWNER) || D.siteFor(link.href) !== "youtube") continue;
      if (!/^\/(?:c|user)\/[^/]+\/?$/u.test(new URL(link.href).pathname)) continue;
      const name = D.channelName(link.textContent);
      if (name && !name.startsWith("@")) names.add("name:" + name.normalize("NFKC").toLowerCase());
    }
    const key = names.size === 1 ? names.values().next().value : null;
    return feedbackSpec.channelKey(D, key) ? key : null;
  }

  function youtubeCardTarget(card) {
    const links = [...card.querySelectorAll("a[href]")];
    const id = links.map(videoId).find(Boolean);
    if (!id) return null;
    const owner = youtubeOwner(card, YOUTUBE_OWNER);
    const legacyName = !owner.ownerConflict && !owner.aliases.length ? youtubeLegacyName(card) : null;
    return { node: card, hide: card, card: true, key: "video:" + id, id, identity: id, ...owner, legacyName,
      label: links.find((link) => videoId(link) === id && link.textContent.trim())?.textContent.trim() || id };
  }

  function youtubeCards() {
    return youtubeCardNodes().map(youtubeCardTarget).filter(Boolean);
  }

  function noteLink(link) {
    try {
      const url = new URL(link.href);
      if (D.siteFor(url.href) !== "note") return null;
      const match = /^\/([a-z0-9_]{3,16})\/n\/(n[0-9a-f]{12})\/?$/i.exec(url.pathname);
      return match ? { creator: match[1].toLowerCase(), id: match[2].toLowerCase() } : null;
    } catch { return null; }
  }

  function noteCandidates() {
    const candidates = new Map();
    const identities = new WeakMap();
    for (const link of document.querySelectorAll('a[href*="/n/"]')) {
      if (link.closest(NOTE_EXCLUDED + ",[data-name='body']")) continue;
      const info = noteLink(link);
      candidates.set(link, { info, node: link, hide: link });
      if (!info) continue;
      const identity = info.creator + "/" + info.id;
      for (let ancestor = link.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (!identities.has(ancestor)) identities.set(ancestor, identity);
        else if (identities.get(ancestor) !== identity) identities.set(ancestor, null);
        if (ancestor.matches(NOTE_CARD_BOUNDARY)) break;
      }
    }

    const styles = new WeakMap();
    const styleOf = (element) => {
      if (!styles.has(element)) {
        const { display, position } = getComputedStyle(element);
        styles.set(element, { display, position });
      }
      return styles.get(element);
    };
    for (const [link, candidate] of candidates) {
      if (!candidate.info) continue;
      const { creator, id } = candidate.info;
      const identity = creator + "/" + id;
      const inner = link.closest("article,li,[data-name='note-card']") || link.parentElement;
      if (inner && !inner.matches(NOTE_CARD_BOUNDARY) && identities.get(inner) === identity) {
        candidate.node = inner;
        candidate.hide = inner;
      }

      // display: contents のラッパーはグリッド項目の枠を作らない。
      let slot = link;
      for (let ancestor = link.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const owned = identities.get(ancestor);
        if (owned === null) {
          const { display } = styleOf(ancestor);
          const listLayout = /^(?:inline-|(?:block|inline) )?(?:grid|flex|flow-root)$/.test(display) ||
            (display === "block" && !ancestor.matches(NOTE_CARD_BOUNDARY));
          if (slot !== link && listLayout) {
            candidate.hide = slot;
            if (!slot.contains(candidate.node)) candidate.node = slot;
          } else if (display === "contents" && !ancestor.matches(NOTE_CARD_BOUNDARY)) continue;
          break;
        }
        if (owned !== identity || ancestor.matches(NOTE_CARD_BOUNDARY)) break;
        const { display, position } = styleOf(ancestor);
        if (display !== "contents" && position !== "absolute" && position !== "fixed") slot = ancestor;
      }
    }
    return candidates;
  }

  function noteCards(candidates) {
    const cards = new Map();
    for (const { info, node, hide } of candidates.values()) {
      if (!info || !D.validKey("note", info.creator)) continue;
      if (!cards.has(hide)) cards.set(hide, { ...info, node, hide, identity: info.id,
        key: info.creator, label: info.creator });
    }
    return [...cards.values()];
  }

  function targets(note = null) {
    if (SITE === "youtube") return [...ytTarget(), ...youtubeCards()];
    if (SITE === "x") return xTargets();
    const match = /^\/([a-z0-9_]{3,16})\/n\/(n[0-9a-f]{12})\/?$/i.exec(location.pathname);
    const body = match && document.querySelector('main [data-name="body"], article [data-name="body"], [data-name="body"]');
    const key = match?.[1].toLowerCase();
    const cards = noteCards(note || noteCandidates());
    if (!D.validKey(SITE, key)) return cards;
    const id = match[2].toLowerCase();
    const detail = { node: body || document.querySelector("main") || document.body, hide: body,
      body, key, creator: key, id, identity: id, label: key };
    return [detail, ...cards.filter((card) => !body || (!body.contains(card.node) && !card.hide.contains(body)))];
  }

  function listed(key, aliases = []) {
    const keys = [key, ...aliases];
    if (keys.some((value) => D.own(state.white, value) || D.own(state.once, value))) return "allow";
    if (keys.some((value) => D.own(state.black, value))) return "black";
    return null;
  }

  function ownerSignature(target) {
    return JSON.stringify([target.key, target.id, target.identity, target.aliases, target.ownerConflict, target.legacyName]);
  }

  function decisionAliases(target, result) {
    const observed = SITE === "youtube" && result?.creatorKey ? [] : target.aliases || [];
    return [...observed, ...(result?.aliases || []), ...(result?.creatorKey ? [result.creatorKey] : [])];
  }

  function listAliases(target, result) {
    const aliases = decisionAliases(target, result);
    if (SITE !== "youtube" || !target.card) return aliases;
    if ([...aliases, ...(target.aliases || [])].some(key =>
      feedbackSpec.channelKey(D, key) && !key.startsWith("name:"))) {
      return aliases.filter(key => !key.startsWith("name:"));
    }
    return target.legacyName ? [...aliases, target.legacyName] : aliases;
  }

  function feedbackAllowed(target, aliases) {
    return ready && !contextInvalidated && !youtubeNavigating && !document.hidden &&
      state?.rev >= requestedRev && route === routeKey() && feedbackSpec.eligible(D, state, target, aliases);
  }

  function submitFeedback(target) {
    const { node, id } = target;
    const signature = ownerSignature(target);
    const started = generation;
    const url = location.href;
    const fresh = () => {
      if (started !== generation || url !== location.href || !youtubeCardAllowed(node)) return null;
      const current = youtubeCardTarget(node);
      if (!current || current.id !== id || ownerSignature(current) !== signature) return null;
      const entry = remote.get(node);
      const result = entry?.owner === signature ? entry.result : null;
      const aliases = listAliases(current, result);
      return feedbackAllowed(current, aliases) ? { current, aliases } : null;
    };
    feedback.submit({
      node, id, current: () => Boolean(fresh()),
      onCommit() {
        const { current, aliases } = fresh();
        feedbackHolds.set(node, {
          target: current, aliases, parent: node.parentElement,
          before: node.previousElementSibling, after: node.nextElementSibling
        });
      }
    });
  }

  function feedbackNotice(node) {
    return node.matches(YOUTUBE_FEEDBACK_NOTICE) || Boolean(node.querySelector(YOUTUBE_FEEDBACK_NOTICE));
  }

  function replacementForFeedback(hold) {
    const { parent, before, after } = hold;
    if (!parent?.isConnected || (before && before.parentElement !== parent) ||
        (after && after.parentElement !== parent)) return null;
    const candidate = before ? before.nextElementSibling : parent.firstElementChild;
    if (!candidate || candidate === after || candidate.nextElementSibling !== after ||
        !feedbackNotice(candidate) || candidate.closest(YOUTUBE_AD) || candidate.querySelector(YOUTUBE_AD) ||
        [...candidate.querySelectorAll("a[href]")].some(videoId)) return null;
    return candidate;
  }

  function maintainFeedbackHolds() {
    const held = new Set();
    if (!feedbackHolds.size) return held;
    for (const [node, hold] of [...feedbackHolds]) {
      const { target, aliases } = hold;
      const active = !contextInvalidated && route === routeKey() && feedbackSpec.eligible(D, state, target, aliases);
      const current = node.isConnected ? [...node.querySelectorAll("a[href]")].map(videoId).filter(Boolean) : [];
      // 同じ要素が別動画に再利用されたら、古い YouTube 応答の保護を持ち越さない。
      if (!active || current.some(id => id !== target.id) ||
          (node.isConnected && (node.closest(YOUTUBE_AD) || node.querySelector(YOUTUBE_AD)))) {
        feedbackHolds.delete(node);
        clearTarget(node);
        continue;
      }
      const display = node.isConnected ? node : replacementForFeedback(hold);
      if (!display) {
        feedbackHolds.delete(node);
        clearTarget(node);
        continue;
      }
      if (display !== node) {
        feedbackHolds.delete(node);
        clearTarget(node);
        feedbackHolds.set(display, {
          ...hold, parent: display.parentElement,
          before: display.previousElementSibling, after: display.nextElementSibling
        });
      }
      if (display === node && current.length && !feedbackNotice(display)) {
        // 通常のカードとして残った場合には、過去の別名ではなく毎回の照合で表示を決める。
        continue;
      }
      held.add(display);
      render({ ...target, node: display, hide: display }, state.settings.debugMode ? "debug" : "black");
    }
    return held;
  }

  function clearTarget(node) {
    feedback?.cancel(node);
    const previous = UI.get(node);
    if (!previous) return;
    for (const item of previous.items) item.remove();
    previous.hide.removeAttribute(HIDDEN);
    previous.hide.removeAttribute(DEBUG);
    previous.hide.removeAttribute(PROGRESS);
    if (SITE === "note") previous.hide.removeAttribute(NOTE_OUTLINE);
    UI.delete(node);
  }

  function clearAll() {
    feedback?.cancel();
    cancelXAction();
    resetFollowingWhitelist();
    resetYoutubeChannelsWhitelist();
    feedbackHolds.clear();
    for (const node of UI.keys()) clearTarget(node);
  }

  function setBarBusy(bar, busy) {
    if (busy) bar.setAttribute("aria-busy", "true");
    else bar.removeAttribute("aria-busy");
    for (const button of bar.querySelectorAll(".sn-choice")) button.disabled = busy;
  }

  function barFor(target, result, overlay = false) {
    const bar = el("div", "sn-bar" + (overlay ? " sn-player-bar" : ""));
    interactions.registerBar(bar);
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "LFilter の判断");
    const label = SITE === "x" && result.creatorKey ? "@" + result.creatorKey : target.label;
    const caption = el("span", "sn-caption", `${reasons[result.reason]}：${label}`);
    bar.append(caption);
    const scope = SITE === "youtube" ? "この動画" : SITE === "note" ? "この投稿者" :
      target.key.startsWith("status:") ? "この投稿" : "このアカウント";
    const creatorScope = SITE === "youtube" ? "このチャンネル" : "この投稿者";
    const choices = [
      ["black", "🚫 非表示", `${creatorScope}を非表示にする`],
      ["once", "🕒 今回だけ許可", `${scope}をブラウザ終了まで許可する`],
      ["white", "⚪ 常に許可", `${scope}を解除するまで許可する`]
    ];
    for (const [choice, text, label] of choices) {
      const button = el("button", "sn-choice", text);
      button.type = "button";
      button.setAttribute("aria-label", label);
      button.title = label;
      interactions.registerChoice(button, () => void decide(target, choice, false, result));
      bar.append(button);
    }
    if (pendingNodes.has(target.node)) setBarBusy(bar, true);
    return bar;
  }

  function putBar(target, bar, after = false) {
    let boundary = target.node;
    for (let parent = boundary.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (parent.matches('a,button,[role="link"],[role="button"],label,[onclick]')) boundary = parent;
    }
    boundary[after ? "after" : "before"](bar);
  }

  function render(target, mode, result) {
    const { node, hide, key, label, player } = target;
    const old = UI.get(node);
    const signature = JSON.stringify([mode, key, target.identity, label, result?.reason, result?.creatorKey]);
    const noteOutline = SITE === "note" && (mode === "progress" || mode === "debug");
    if (old?.signature === signature && old.hide === hide &&
        (!noteOutline || hide.getAttribute(NOTE_OUTLINE) === "1") &&
        (mode !== "black" || hide.getAttribute(HIDDEN) === "1") &&
        (mode !== "debug" || hide.getAttribute(DEBUG) === "black") &&
        old.items.every((item) => item.isConnected && (!player || mode !== "bar" || player.contains(item)))) {
      if (mode === "progress" && hide.getAttribute(PROGRESS) !== "1") {
        hide.setAttribute(PROGRESS, "1");
      }
      return;
    }
    clearTarget(node);
    if (hide) {
      // 同じ hide が別 node に残っていれば先に解除し、走査末尾の古い node 解除で新しい属性が消える競合を防ぐ。
      for (const [other, entry] of UI) {
        if (other !== node && entry.hide === hide) clearTarget(other);
      }
    }
    if (mode === "none") return;
    const items = [];
    if (mode === "progress") hide.setAttribute(PROGRESS, "1");
    if (mode === "debug") hide.setAttribute(DEBUG, "black");
    if (noteOutline) hide.setAttribute(NOTE_OUTLINE, "1");
    if (mode === "black") {
      hide.setAttribute(HIDDEN, "1");
      if (player) {
        for (const video of player.querySelectorAll("video")) video.pause();
        if (player.matches("video")) player.pause();
        const replacement = el("div", "sn-replacement", "非表示に設定されています");
        player.before(replacement);
        items.push(replacement);
      }
    }
    if (mode === "bar") {
      const unsafePlayer = player?.closest('a,button,[role="link"],[role="button"]');
      const overlay = !!player && !unsafePlayer;
      const top = barFor(target, result, overlay);
      if (overlay) player.append(top);
      else putBar(unsafePlayer ? { ...target, node: unsafePlayer } : target, top, target.quote);
      items.push(top);
      if (SITE === "x" && !target.quote) {
        const bottom = barFor(target, result);
        putBar(target, bottom, true);
        items.push(bottom);
      }
    }
    UI.set(node, { signature, items, hide, mode });
  }

  document.addEventListener("play", (event) => {
    const video = event.target;
    if (video instanceof HTMLVideoElement && video.closest(`[${HIDDEN}="1"]`)) video.pause();
  }, { ...listenerOptions, capture: true });

  async function decide(target, choice, auto, displayed) {
    if (pendingNodes.has(target.node)) return;
    const entry = remote.get(target.node);
    const verified = entry?.result;
    const creator = displayed.creatorKey;
    if (!creator || verified?.creatorKey !== creator || verified.status !== "positive" || verified.decisionUnavailable) return;
    const decisionKey = choice === "black" ? creator : target.key;
    const aliases = decisionAliases(target, verified);
    if (!ready || !state || !D.enabled(state.settings, SITE) || listed(target.key, aliases) ||
        pending.has(decisionKey) || !target.node.isConnected || routeKey() !== route) return;
    const current = targets().find(item => item.node === target.node);
    if (!current || current.ownerConflict ||
        entry.signature !== verificationSignature(current, readEvidence(current.body))) {
      remote.delete(target.node);
      clearTarget(target.node);
      schedule();
      return;
    }
    if (!usableProof(entry, Date.now())) {
      // 旧 proof が切れても、同じ対象に対する更新中の要求は破棄しない。
      clearTarget(target.node);
      schedule();
      return;
    }
    const started = generation;
    const version = state.settingsRev;
    const item = { auto };
    pending.set(decisionKey, item);
    pendingNodes.set(target.node, item);
    for (const bar of UI.get(target.node)?.items || []) setBarBusy(bar, true);
    const sentProof = verified.proof;
    const payload = { key: target.key, id: target.id, choice, settingsRev: version, auto,
      creatorKey: creator, proof: sentProof };
    if (SITE === "youtube") {
      const sameOwner = target.aliases?.some(key => verified.aliases?.includes(key));
      payload.channelName = verified.channelName || (sameOwner ? target.channelName : "");
    } else if (SITE === "x" && typeof location === "object" && typeof location?.href === "string") {
      payload.url = location.href;
    }
    let response;
    try {
      response = await ask("applyDecision", payload, { targetId: target.id });
    } finally {
      if (pending.get(decisionKey) === item) pending.delete(decisionKey);
      if (pendingNodes.get(target.node) === item) {
        pendingNodes.delete(target.node);
        if (UI.get(target.node)?.mode === "bar") {
          for (const bar of UI.get(target.node).items) setBarBusy(bar, false);
        }
      }
    }

    if (response?.ok) accept(response.data);
    else {
      const sameView = started === generation && state?.settingsRev === version &&
        routeKey() === route && target.node.isConnected;
      const latest = sameView ? remote.get(target.node) : null;
      const sameEntry = sameView && latest != null &&
        latest.result?.proof === sentProof &&
        (sentProof != null || latest.result === verified);

      if (response?.code === "STALE" && response.staleReason === "proof_unavailable") {
        if (sameEntry) {
          remote.delete(target.node);
          clearTarget(target.node);
        }
        if (sameView && !auto) {
          showToast("確認の有効期限が切れたため再確認します。もう一度選択してください", null, false);
        }
        // 走査だけを予約し、手動の選択内容は再送しない。
      } else {
        if (sameEntry) remote.delete(target.node);
        if (response?.code !== "STALE") {
          if (sameEntry && auto) autoFailures.set(decisionKey, version);
          if (sameView && (!auto || sameEntry)) showToast("判断を保存できませんでした。以前の設定を維持します。");
        }
        if (RESYNC_CODES.has(response?.code)) refresh();
      }
    }
    schedule();
  }

  function usableProof(entry, now) {
    const result = entry?.result;
    return result?.status === "positive" && Boolean(result.creatorKey && result.proof) &&
      !result.decisionUnavailable && Number.isFinite(result.proofExpiresAt) && result.proofExpiresAt > now;
  }

  function retryRemote(at) {
    if (!Number.isFinite(at) || at <= Date.now() || remoteWake <= at) return;
    clearTimeout(remoteTimer);
    remoteWake = at;
    remoteTimer = setTimeout(() => { remoteWake = Infinity; schedule(); }, Math.max(50, Math.min(300000, at - Date.now())));
  }

  function withinViewport(target) {
    const rect = target.node.getBoundingClientRect();
    return rect.bottom > -200 && rect.top < innerHeight + 200 && rect.width > 0;
  }

  function verificationSignature(target, evidence) {
    return JSON.stringify([ownerSignature(target), evidence, target.folded, target.articleExpected, target.visibleReplies]);
  }

  function requestVerification(target, evidence) {
    const { node, id, key, creator, handle } = target;
    if (!id) return null;
    const signature = verificationSignature(target, evidence);
    const previous = remote.get(node);
    const same = previous?.signature === signature;
    const now = Date.now();
    const keepBar = same && UI.get(node)?.mode === "bar" && usableProof(previous, now);
    if (same && (previous.pending || previous.until > now)) {
      if (previous.retry && !previous.pending) retryRemote(previous.until);
      return previous;
    }
    if (!withinViewport(target)) return keepBar ? previous : null;
    const concurrencyLimit = D.validResearchConcurrency(state?.settings?.researchConcurrency)
      ? state.settings.researchConcurrency
      : D.DEFAULTS.researchConcurrency;
    if (remoteActive >= concurrencyLimit) {
      retryRemote(now + REMOTE_CAPACITY_DELAY);
      return keepBar ? previous : null;
    }
    const entry = { owner: ownerSignature(target), signature, pending: true, until: 0,
      result: keepBar ? previous.result : undefined };
    const work = remote;
    remoteActive++;
    work.set(node, entry);
    void ask("verifyTarget", { id, key, creator, handle, evidence, aliases: target.aliases,
      folded: SITE === "x" ? target.folded || Boolean(target.body && !evidence) : undefined,
      articleExpected: target.articleExpected, ownerConflict: target.ownerConflict,
      visibleReplies: target.visibleReplies,
      settingsRev: state.settingsRev }, { targetId: id }).then((reply) => {
      if (remote !== work || work.get(node) !== entry) return;
      entry.result = reply?.ok ? reply.data : { status: "unverified" };
      if (entry.result.decisionUnavailable) {
        console.warn("[LFilter]", "AUTO_DOCUMENT_UNAVAILABLE", id);
      }
      if (entry.result.apiFailure) {
        console.warn("[LFilter]", "API_FAILED", id);
        if (Date.now() - lastApiToast >= 60000) {
          lastApiToast = Date.now();
          showToast("YouTube Data API で取得できない項目がありました。");
        }
      }
      entry.retry = entry.result.status === "unverified" ||
        (entry.result.status === "positive" && !entry.result.creatorKey);
      const now = Date.now();
      entry.until = entry.retry
        ? Math.max(entry.result.retryAt || 0, now + VERIFY_RETRY_DELAY)
        : Number.isFinite(entry.result.proofExpiresAt)
          ? Math.max(now + VERIFY_RETRY_DELAY, entry.result.proofExpiresAt - PROOF_REFRESH_MARGIN)
          : now + (entry.result.status === "positive" ? 30 : 1) * 86400000;
      if (entry.retry) retryRemote(entry.until);
    }).finally(() => {
      entry.pending = false;
      remoteActive--;
      schedule();
    });
    return entry;
  }

  function clearDiagnostic() {
    clearTimeout(diagnosticTimer);
    diagnosticCandidate = null;
    if (diagnosticSent) {
      diagnosticSent = null;
      void ask("diagnostic", { stats: null });
    }
  }

  function diagnosticsFor(list, note, cache = null) {
    let found, textual, anchor;
    let relevant = list;
    if (SITE === "x") {
      const nodes = [...document.querySelectorAll("article")];
      found = new Set([...nodes, ...list.map(({ node }) => node)]).size;
      textual = nodes.filter((node) => {
        const body = list.find((item) => item.node === node)?.body;
        return body || !node.querySelector('video,[data-testid="tweetPhoto"],[data-testid="card.wrapper"]');
      }).length;
      textual += list.filter(({ node, body }) => node.tagName !== "ARTICLE" && body).length;
      anchor = [...document.querySelectorAll('a[href*="/status/"]')].some(xPermalink);
    } else if (SITE === "youtube") {
      const players = [...document.querySelectorAll("ytd-watch-flexy[video-id],ytd-reel-video-renderer[is-active],ytd-reel-video-renderer[active]")]
        .filter((node) => notHiddenInTree(node, { ignoreOwn: true, cache }));
      const cards = youtubeCardNodes().filter((card) => notHiddenInTree(card, { ignoreOwn: true, cache }));
      const cardSet = new Set(cards);
      relevant = list.filter(item => !item.card || cardSet.has(item.node));
      found = new Set([...players, ...cards]).size;
      textual = players.length;
      anchor = [...document.querySelectorAll("#movie_player")].some((node) => notHiddenInTree(node, { ignoreOwn: true, cache })) ||
        [...document.querySelectorAll('a[href*="/watch?v="],a[href^="/shorts/"]')].some((a) => notHiddenInTree(a, { ignoreOwn: true, cache }) && videoId(a));
    } else {
      const detail = /^\/[^/]+\/n\/n[0-9a-f]{12}\/?$/i.test(location.pathname);
      if (detail) relevant = list.filter((item) => item.body);
      found = detail ? Number(Boolean(document.querySelector('[data-name="body"]'))) :
        new Set([...note.values()].map(({ hide }) => hide)).size;
      textual = detail ? found : 0;
      anchor = detail || [...note.values()].some(({ info }) => info);
    }
    const extracted = relevant.filter(({ body }) => body?.textContent.trim() || body?.querySelector("a[href]")).length;
    const stats = { found: Math.max(found, relevant.length), processed: relevant.length, textual, extracted, anchor };
    const code = diagnostics.domIssue(stats);
    if (code === diagnosticSent) { clearTimeout(diagnosticTimer); diagnosticCandidate = null; return; }
    if (diagnosticCandidate?.code === code && diagnosticCandidate.at <= Date.now() - DIAGNOSTIC_DELAY) {
      diagnosticSent = code;
      diagnosticCandidate = null;
      void ask("diagnostic", { stats }).then((reply) => {
        if (!reply?.ok && diagnosticSent === code) {
          diagnosticSent = null;
          diagnosticTimer = setTimeout(schedule, DIAGNOSTIC_DELAY);
        }
      });
    } else if (diagnosticCandidate?.code !== code) {
      clearTimeout(diagnosticTimer);
      diagnosticCandidate = { code, at: Date.now() };
      diagnosticTimer = setTimeout(schedule, DIAGNOSTIC_DELAY);
    }
  }

  function scan() {
    if (checkRoute() || !ready || !state || !D.enabled(state.settings, SITE)) return;
    const cssCache = new WeakMap();
    const onFollowing = scanFollowing();
    const onYoutubeChannels = scanYoutubeChannels(cssCache);
    const seen = feedback ? maintainFeedbackHolds() : new Set();
    const held = new Set(seen);
    const feedbackNodes = new Set();
    const note = SITE === "note" ? noteCandidates() : null;
    const visible = targets(note);
    if (onYoutubeChannels || (onFollowing && visible.length === 0)) clearDiagnostic();
    else diagnosticsFor(visible, note, cssCache);
    for (const target of visible) {
      const { node, key, body } = target;
      if (held.has(node)) continue;
      seen.add(node);
      if (target.ownerConflict) {
        render(target, "none");
        continue;
      }
      if (!target.hide) {
        clearTarget(node);
        if (!listed(key)) requestVerification(target, null);
        continue;
      }
      const entry = remote.get(node);
      const previous = entry?.owner === ownerSignature(target) ? entry.result : null;
      const aliases = listAliases(target, previous);
      const verdict = listed(key, aliases);
      if (verdict === "allow") {
        feedbackHolds.delete(node);
        render(target, "none");
        continue;
      }
      if (verdict === "black") {
        render(target, state.settings.debugMode ? "debug" : "black");
        if (feedback && feedbackAllowed(target, aliases)) {
          feedbackNodes.add(node);
          submitFeedback(target);
        } else feedbackHolds.delete(node);
        continue;
      }
      feedbackHolds.delete(node);

      // 非表示だった対象の解除後は、可視状態になってから本文を読む。
      if (target.hide.hasAttribute(HIDDEN)) clearTarget(node);
      const evidence = readEvidence(body);
      const fetchState = requestVerification(target, evidence);
      const result = fetchState?.result;
      const creatorKey = result?.creatorKey;
      if (!usableProof(fetchState, Date.now())) {
        const checking = fetchState?.pending || (result?.status === "positive" && !creatorKey);
        render(target, checking ? "progress" : "none");
        continue;
      }
      const auto = state.settings[POLICY.auto] && autoFailures.get(creatorKey) !== state.settingsRev;
      if (auto) {
        render(target, "none");
        if (!fetchState.pending && !pending.has(creatorKey)) void decide(target, "black", true, result);
      } else {
        render(target, "bar", result);
        // 更新中・混雑中・画面外でも、旧 proof を使えるのはサーバ側の期限まで。
        retryRemote(result.proofExpiresAt);
        if (!fetchState.pending && withinViewport(target)) retryRemote(fetchState.until);
      }
    }
    feedback?.retain(feedbackNodes);
    for (const node of UI.keys()) if (!seen.has(node)) clearTarget(node);
    if (xFeedback) runPendingXAction(visible);
  }

  refresh();
})();
