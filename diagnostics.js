"use strict";

((root) => {
  const operations = new Set(["flushStorage", "verifyTarget", "applyDecision"]);
  const codes = new Set(["UNREACHABLE", "NO_RESPONSE", "NOT_READY", "RECOVERY_REQUIRED", "SAVE_FAILED",
    "FORBIDDEN", "INVALID", "FAILED", "API_FAILED", "AUTO_DOCUMENT_UNAVAILABLE", "LOCAL_READ_FAILED", "SESSION_READ_FAILED",
    "LOCAL_STATE_INVALID", "SESSION_STATE_INVALID", "LOCAL_RECOVERY_WRITE_FAILED", "SESSION_RECOVERY_WRITE_FAILED",
    "LOCAL_WRITE_FAILED", "SESSION_WRITE_FAILED"]);
  const names = new Set(["Error", "TypeError", "AbortError", "TimeoutError", "InvalidStateError", "other"]);
  const kinds = new Set(["context_invalidated", "no_receiver", "channel_closed", "timeout", "other"]);
  const pages = { youtube: ["video", "shorts", "search", "list"], x: ["post", "list"], note: ["article", "list"] };
  const ids = { youtube: /^[A-Za-z0-9_-]{11}$/, x: /^\d{1,24}$/, note: /^n[0-9a-f]{12}$/ };
  const fields = ["time", "site", "page", "targetId", "operation", "code", "exception", "transport", "attempt"];

  function context(site, href, targetId) {
    const url = new URL(href);
    const path = url.pathname;
    let page = "list";
    let visibleId;
    if (site === "youtube") {
      const shorts = /^\/shorts\/([A-Za-z0-9_-]{11})\/?$/.exec(path);
      if (shorts) { page = "shorts"; visibleId = shorts[1]; }
      else if (path === "/watch") { page = "video"; visibleId = url.searchParams.get("v"); }
      else if (path === "/results") page = "search";
    } else if (site === "x") {
      visibleId = /^\/(?:[A-Za-z0-9_]+|i\/web)\/status\/(\d{1,24})(?:\/|$)/.exec(path)?.[1];
      if (visibleId) page = "post";
    } else if (site === "note") {
      visibleId = /^\/[^/]+\/n\/(n[0-9a-f]{12})\/?$/i.exec(path)?.[1]?.toLowerCase();
      if (visibleId) page = "article";
    }
    const id = targetId ?? visibleId;
    return { site, page, targetId: typeof id === "string" && ids[site].test(id) ? id : null };
  }

  function browserFailure(error) {
    const text = String(error?.message || error || "");
    const exception = names.has(error?.name) ? error.name : "other";
    let transport = "other";
    if (/extension context.*(?:invalidated|destroyed)/i.test(text)) transport = "context_invalidated";
    else if (/receiving end does not exist|could not establish connection/i.test(text)) transport = "no_receiver";
    else if (/(?:message (?:port|channel).*(?:closed|disconnected))|disconnected port/i.test(text)) transport = "channel_closed";
    else if (exception === "TimeoutError" || /timed out/i.test(text)) transport = "timeout";
    return { exception, transport };
  }

  function event(context, operation, code, error, attempt) {
    if (!operations.has(operation) || code === "STALE") return null;
    return { time: new Date().toISOString(), ...context, operation, code: codes.has(code) ? code : "FAILED",
      ...(error ? browserFailure(error) : { exception: null, transport: null }), attempt: attempt ?? null };
  }

  function valid(row, site) {
    return row && Object.keys(row).length === fields.length && fields.every((key) => Object.hasOwn(row, key)) &&
      row.site === site && pages[site]?.includes(row.page) &&
      (row.targetId === null || (typeof row.targetId === "string" && ids[site].test(row.targetId))) &&
      typeof row.time === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.time) &&
      operations.has(row.operation) && codes.has(row.code) &&
      (row.exception === null || names.has(row.exception)) && (row.transport === null || kinds.has(row.transport)) &&
      (row.attempt === null || (Number.isSafeInteger(row.attempt) && row.attempt > 0));
  }

  function domIssue({ found, processed, extracted, textual, anchor }) {
    if (found > 3 && processed === 0) return "keys";
    if (anchor && found === 0) return "selector";
    if (textual > 3 && extracted === 0) return "body";
    return null;
  }

  const api = { context, event, valid, domIssue, tracked: (operation) => operations.has(operation) };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.LFilterDiagnostics = api;
})(globalThis);
