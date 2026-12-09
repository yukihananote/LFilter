"use strict";

(() => {
  const site = "https://www.youtube.com";
  const D = globalThis.LFilterDetector;

  function objectAfter(text, marker) {
    const match = marker.exec(text);
    if (!match) return null;
    const start = text.indexOf("{", match.index + match[0].length);
    if (start < 0 || start - match.index > 100) return null;
    let depth = 0, string = false, slash = false;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (string) {
        if (slash) slash = false;
        else if (char === "\\") slash = true;
        else if (char === '"') string = false;
      } else if (char === '"') string = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
    return null;
  }

  function* objects(value) {
    const stack = [value];
    while (stack.length) {
      const item = stack.pop();
      if (!item || typeof item !== "object") continue;
      yield item;
      for (const child of Object.values(item)) if (child && typeof child === "object") stack.push(child);
    }
  }

  function material(data) {
    const descriptions = new Set();
    const hrefs = new Set();
    let verified = false;
    let incomplete = false;

    for (const value of objects(data)) {
      for (const about of [value.aboutChannelViewModel, value.channelAboutFullMetadataRenderer]) {
        if (!about || typeof about !== "object") continue;
        verified = true;
        for (const text of [about.description, about.description?.simpleText, about.description?.content]) {
          if (typeof text === "string" && text.length) descriptions.add(text);
        }
        for (const group of [about.links, about.primaryLinks]) {
          for (const entry of objects(group)) {
            const value = entry.urlEndpoint?.url;
            if (typeof value !== "string" || !value.length) continue;
            try {
              const url = new URL(value, site);
              if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
              if (!D.linkEvidence(url.href)) incomplete = true;
              else hrefs.add(url.href);
            } catch { incomplete = true; }
          }
        }
      }
    }

    if (!verified) return null;
    const result = [];
    for (const text of descriptions) {
      for (const item of D.unlinkedWindows(text)) result.push(item);
    }
    for (const href of hrefs) result.push(D.linkEvidence(href));
    if (incomplete) result.push(null);
    return result;
  }

  async function read(response) {
    if (!response.ok || !response.body) {
      void response.body?.cancel?.().catch(() => {});
      return null;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "", size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return text + decoder.decode();
        size += value.byteLength;
        if (size > 4 * 1024 * 1024) return null;
        text += decoder.decode(value, { stream: true });
      }
    } finally { await reader.cancel().catch(() => {}); }
  }

  // 送信間隔と取得の直列化は、このタブ内でのみ制御する。
  const FETCH_SPACING = 850;
  const clock = () => typeof performance !== "undefined" ? performance.now() : Date.now();
  let fetchTail = Promise.resolve();
  let lastFetchStart = -Infinity;

  function unavailableResult(response) {
    if (response.status !== 429 && response.status !== 503) return null;

    const now = Date.now();
    const value = response.headers.get("retry-after")?.trim() || "";
    let delay = 180000;
    if (/^[0-9]+$/.test(value)) {
      delay = Number(value) * 1000;
    } else if (/\b[0-9]{2}:[0-9]{2}:[0-9]{2}\b/.test(value)) {
      const date = Date.parse(value);
      if (Number.isFinite(date)) delay = Math.max(0, date - now);
    }

    void response.body?.cancel?.().catch(() => {});
    return { unavailable: true, retryAt: now + Math.min(3600000, delay) };
  }

  function fetchAbout(input, options) {
    const task = fetchTail.then(async () => {
      // タイマーが早く戻った場合も、実 fetch の開始間隔を守る。
      for (;;) {
        const delay = lastFetchStart + FETCH_SPACING - clock();
        if (delay <= 0 || typeof setTimeout !== "function") break;
        await new Promise((resolve) => setTimeout(resolve, Math.ceil(delay)));
      }

      const signal = AbortSignal.timeout(8000);
      lastFetchStart = clock();
      const response = await fetch(input, { ...options, signal });
      const unavailable = unavailableResult(response);
      if (unavailable) return { unavailable };

      // ヘッダー到着時ではなく、本文処理が終わってから次のジョブへ進む。
      return { text: await read(response) };
    });
    fetchTail = task.then(() => {}, () => {});
    return task;
  }

  function browseRequest(html, data, key) {
    const isChannel = key.startsWith("/channel/");
    const channelId = isChannel ? key.slice(9) : null;
    const ownerPath = (raw) => {
      try {
        const pathname = new URL(raw, site).pathname;
        return pathname.endsWith("/about") ? decodeURIComponent(pathname.slice(0, -6)).toLowerCase() : null;
      } catch { return null; }
    };
    let normKey = null;
    try { normKey = decodeURIComponent(key).toLowerCase(); } catch {}
    let exact = null;
    let endpoint = null;

    for (const item of objects(data)) {
      const candidate = item.browseEndpoint;
      const id = candidate?.browseId;
      const owner = ownerPath(item.commandMetadata?.webCommandMetadata?.url || "");
      if (owner === null || typeof id !== "string" || !/^UC[A-Za-z0-9_-]{22}$/.test(id) ||
          typeof candidate.params !== "string" || !candidate.params ||
          candidate.params.length > 1000 || (isChannel && id !== channelId)) continue;
      if (isChannel) {
        endpoint = candidate;
        break;
      }
      if (normKey !== null && owner === normKey) {
        if (exact && exact.browseId !== id) return null;
        exact ??= candidate;
        continue;
      }
      if (endpoint && endpoint.browseId !== id) endpoint = false;
      else if (endpoint !== false) endpoint ??= candidate;
    }
    endpoint = exact || endpoint || null;
    if (!endpoint) return null;

    const config = objectAfter(html, /"INNERTUBE_CONTEXT"\s*:/);
    const client = config?.client;
    const webKey = /"INNERTUBE_API_KEY"\s*:\s*"([A-Za-z0-9_-]{1,200})"/.exec(html)?.[1];
    if (!client || typeof client.clientName !== "string" ||
        typeof client.clientVersion !== "string" || !webKey) return null;

    const url = new URL("/youtubei/v1/browse", site);
    url.searchParams.set("key", webKey);
    return {
      url,
      jsonBody: {
        browseId: endpoint.browseId,
        params: endpoint.params,
        context: { client: { clientName: client.clientName, clientVersion: client.clientVersion } }
      }
    };
  }

  async function retrieve(keys) {
    const key = Array.isArray(keys) && D.creatorKeys("youtube", keys)[0];
    if (!key) return null;

    const opts = {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error"
    };

    try {
      const page = await fetchAbout(`${site}${key}/about`, opts);
      if (page.unavailable) return page.unavailable;

      const html = page.text;
      if (!html) return null;
      const data = objectAfter(html, /(?:\bytInitialData|window\["ytInitialData"\])\s*=/);
      const available = material(data);
      if (available !== null) return available;

      const fallback = browseRequest(html, data, key);
      if (!fallback) return null;
      const browse = await fetchAbout(fallback.url, {
        ...opts,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fallback.jsonBody)
      });
      if (browse.unavailable) return browse.unavailable;
      return browse.text ? material(JSON.parse(browse.text)) : null;
    } catch {
      return null;
    }
  }

  const CHANNEL = /^\/channel\/UC[A-Za-z0-9_-]{22}$/;
  const MAX_RETRY = 3600000;
  const STRUCTURE_RETRY = 60000;

  function resultUnavailable(retryAt, delay = STRUCTURE_RETRY) {
    const now = Date.now();
    return {
      status: "unverified",
      retryAt: Math.min(now + MAX_RETRY, Math.max(
        now + delay, Number.isFinite(retryAt) ? retryAt : 0
      ))
    };
  }

  function checkedMaterial(data, key) {
    const expected = key.slice("/channel/".length);
    const populated = value => typeof value === "string" && value.trim().length > 0;
    const labelText = value => {
      const text = typeof value === "string" ? value : (typeof value?.content === "string" ? value.content : value?.simpleText);
      return typeof text === "string" && text.trim().length > 0;
    };
    let recognized = false, incomplete = false;

    for (const value of objects(data)) {
      for (const [modern, about] of [
        [true, value.aboutChannelViewModel],
        [false, value.channelAboutFullMetadataRenderer]
      ]) {
        if (about == null) continue;
        if (typeof about !== "object" || Array.isArray(about)) {
          incomplete = true;
          continue;
        }

        if (Object.hasOwn(about, "channelId") && about.channelId !== expected) {
          return { status: "conflict" };
        }

        let canonicalId = null;
        if (Object.hasOwn(about, "canonicalChannelUrl")) {
          try {
            if (!populated(about.canonicalChannelUrl)) throw new Error();
            const url = new URL(about.canonicalChannelUrl, site);
            if (!/^https?:$/.test(url.protocol) || url.username || url.password ||
                !["www.youtube.com", "youtube.com"].includes(url.hostname)) throw new Error();
            canonicalId = /^\/channel\/(UC[A-Za-z0-9_-]{22})\/?$/.exec(url.pathname)?.[1] ?? null;
            if (canonicalId && canonicalId !== expected) return { status: "conflict" };
          } catch {
            incomplete = true;
          }
        }

        let hasList = false;
        for (const field of ["links", "primaryLinks"]) {
          if (!Object.hasOwn(about, field)) continue;
          hasList = true;
          if (!Array.isArray(about[field])) {
            incomplete = true;
            continue;
          }

          for (const row of about[field]) {
            const endpoints = [...objects(row)].filter(entry => Object.hasOwn(entry, "urlEndpoint"));
            if (!endpoints.length) incomplete = true;
            for (const entry of endpoints) {
              try {
                const href = entry.urlEndpoint?.url;
                if (!populated(href)) throw new Error();
                const url = new URL(href, site);
                if (!/^https?:$/.test(url.protocol) || url.username || url.password ||
                    !D.linkEvidence(url.href)) throw new Error();
              } catch {
                incomplete = true;
              }
            }
          }
        }

        // 実測済みの現行形式：リンクがないと、配列とリンク見出しが共に省略される。
        const omittedEmpty = modern && !hasList &&
          !Object.hasOwn(about, "customLinksLabel") &&
          about.channelId === expected &&
          (canonicalId === expected ||
            [about.descriptionLabel, about.additionalInfoLabel, about.joinedDateText]
              .filter(labelText).length >= 2);

        recognized ||= hasList || omittedEmpty;
      }
    }

    if (incomplete || !recognized) return { status: "incomplete" };
    const evidence = material(data);
    return Array.isArray(evidence) && evidence.every(item => D.validEvidence(item))
      ? { status: "ok", evidence }
      : { status: "incomplete" };
  }

  async function retrieveResult(keys, { transport, signal } = {}) {
    const key = Array.isArray(keys) && D.creatorKeys("youtube", keys).find(k => CHANNEL.test(k));
    if (!key || typeof transport !== "function") return resultUnavailable();

    try {
      if (signal?.aborted) return resultUnavailable(0, 5000);
      const page = await transport({ url: new URL(`${key}/about`, site), signal });
      if (page?.status !== "ok") return resultUnavailable(page?.retryAt, 5000);
      if (signal?.aborted) return resultUnavailable(0, 5000);
      if (typeof page.text !== "string" || !page.text) return resultUnavailable();

      const data = objectAfter(page.text, /(?:\bytInitialData|window\["ytInitialData"\])\s*=/);
      const initial = checkedMaterial(data, key);
      if (initial.status === "ok") return initial;
      if (initial.status === "conflict") return resultUnavailable();

      const fallback = browseRequest(page.text, data, key);
      if (!fallback) return resultUnavailable();
      if (signal?.aborted) return resultUnavailable(0, 5000);

      const browse = await transport({ ...fallback, signal });
      if (browse?.status !== "ok") return resultUnavailable(browse?.retryAt, 5000);
      if (signal?.aborted) return resultUnavailable(0, 5000);
      const result = checkedMaterial(browse.json, key);
      return result.status === "ok" ? result : resultUnavailable();
    } catch { return resultUnavailable(0, 5000); }
  }

  globalThis.LFilterYouTubeAbout = { retrieve, retrieveResult };
})();
