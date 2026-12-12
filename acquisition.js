/* extension/acquisition.js — Chrome: importScripts / Firefox: background.scripts
 * status "ok" は取得成功であり、検出陰性ではない。部分取得でも texts / links を渡す。
 * texts の各要素を独立に LFilterDetector へ渡す。設定・結果・再試行回数の永続化は呼び元。
 * note の parser はネットワークへ接続せず、本文と対応するリンク範囲を返す。
 * youtube(ids, settings, {attempts}) の attempts は動画 ID → 直前の連続失敗回数。
 * onCircuit({route, retryAt}) は絶対時刻を通知。解除時は 0。永続化・アラームは呼び元。
 */
(() => {
  "use strict";
  const ORIGIN = Object.freeze({
    watch: "https://www.youtube.com", google: "https://www.googleapis.com",
    fx: "https://api.fxtwitter.com", vx: "https://api.vxtwitter.com",
    fixup: "https://fixupx.com", note: "https://note.com"
  });
  const SHORT = new Set(["t.co", "bit.ly", "tinyurl.com"]);
  const LIMIT = Object.freeze({
    timeout: 8000, html: 4 * 1024 * 1024, json: 2 * 1024 * 1024, short: 65536,
    ytBatch: 50, ytComments: 10, fxPages: 3, fxErrors: 3,
    ytSpacing: 850, noteSpacing: 400, fxSpacing: 350, shortSpacing: 500,
    htmlCircuit: 180000, apiCircuit: 600000, fxCircuit: 60000,
    shortRetry: 5000, shortMissingRetry: 300000, fxCoverageRetry: 1800000,
    fxMissingRetry: 3600000, noteRetry: 300000, maxRetryAfter: 3600000,
    ytRetry: Object.freeze([30000, 120000, 3600000])
  });
  const VIDEO = /^[A-Za-z0-9_-]{11}$/;
  const CHANNEL = /^UC[A-Za-z0-9_-]{22}$/;
  const SNOW = /^[0-9]{2,20}$/;
  const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
  // note ID の形式。[Source](https://www.help-note.com/hc/ja/articles/36064685635609-note-ID%E3%81%A8%E3%81%AF)
  const CREATOR = /^[a-z0-9_]{3,16}$/;
  const ARTICLE = /^n[0-9a-f]{12}$/;
  const BAD_ID = new Set(["__proto__", "prototype", "constructor"]);
  const REDIRECT = new Set([301, 302, 303, 307, 308]);
  const BREAKERS = ["youtube_html", "youtube_api", "x"];
  const list = v => Array.isArray(v) ? v : [];
  const str = v => typeof v === "string" ? v : "";
  const is = (re, v) => typeof v === "string" && re.exec(v)?.[0] === v;
  const out = (status, reason, ids = {}, texts = [], extra = {}) =>
    ({status, reason, texts, ids, ...extra});
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  function failure(reason, http = 0, retryAt = 0) {
    return Object.assign(new Error(reason), {http, retryAt});
  }
  function urlOf(v, base) {
    if (typeof v !== "string" || !v || v.length > 8192 ||
        /[\u0000-\u0020\u007f\\]/.test(v)) return null;
    try {
      const u = new URL(v, base);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password && !u.port
        ? u : null;
    } catch { return null; }
  }
  function destination(v, base) {
    const u = urlOf(v, base);
    // 返すのは解析用の文字列のみ。名前解決や接続の許可には使わない。
    if (!u || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i.test(u.hostname) ||
        /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|corp|home|example|test|invalid|onion|alt)$/i.test(u.hostname) ||
        /(?:^|\.)home\.arpa$/i.test(u.hostname) ||
        /(?:^|\.)example\.(?:com|net|org)$/i.test(u.hostname)) return null;
    return u.href;
  }
  function shortInput(value) {
    const u = urlOf(value);
    if (!u || !SHORT.has(u.hostname) || !is(/^\/[A-Za-z0-9_-]{1,128}\/?$/, u.pathname)) return null;
    return new URL(`https://${u.hostname}${u.pathname}`);
  }
  function retryAfter(value, time) {
    if (!value) return 0;
    const end = /^\d+$/.test(value) ? time + Number(value) * 1000 : Date.parse(value);
    return end > time ? Math.min(end, time + LIMIT.maxRetryAfter) : 0;
  }
  function jsonObjectAt(s, start) {
    if (s[start] !== "{") return null;
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; }
      }
    }
    return null;
  }
  function playerResponse(html, id) {
    if (typeof html !== "string" || html.length > LIMIT.html || !is(VIDEO, id)) return null;
    const re = /(?:^|[^\w$.])(?:ytInitialPlayerResponse|window\s*\[\s*["']ytInitialPlayerResponse["']\s*\]|window\.ytInitialPlayerResponse)\s*=\s*(?=\{)/g;
    for (let n = 0, m; n < 8 && (m = re.exec(html)); n++) {
      const p = jsonObjectAt(html, re.lastIndex);
      if (p?.videoDetails?.videoId === id) return p;
    }
    return null;
  }
  function youtubeHtml(html, id) {
    const p = playerResponse(html, id);
    if (!p) return null;
    const d = p.videoDetails, m = p.microformat?.playerMicroformatRenderer;
    const channel = is(CHANNEL, d.channelId) ? d.channelId :
      is(CHANNEL, m?.externalChannelId) ? m.externalChannelId : "";
    const owner = urlOf(str(m?.ownerProfileUrl), ORIGIN.watch);
    let ownerPath = owner?.pathname || "";
    try { ownerPath = decodeURIComponent(ownerPath); } catch {}
    const handle = owner && owner.hostname === "www.youtube.com" &&
      is(/^\/@[\p{L}\p{M}\p{N}_.-]{1,60}$/u, ownerPath.normalize("NFKC"))
      ? ownerPath.normalize("NFKC").toLowerCase() : "";
    const values = [d.shortDescription, p.attributedDescriptionBodyText?.content,
      d.attributedDescriptionBodyText?.content, m?.attributedDescriptionBodyText?.content,
      m?.description?.simpleText];
    const texts = [...new Set(values.filter(v => typeof v === "string"))];
    return texts.length || channel || handle ? {texts, channel, handle, name: str(d.author)} : null;
  }
  function metaRefreshTarget(input) {
    let position = 0;
    const isSpace = (char) => /[ \t\n\f\r]/.test(char);
    const skipSpace = () => {
      while (isSpace(input.charAt(position))) position++;
    };

    skipSpace();
    const delay = /(?:[0-9]+(?:\.[0-9.]*)?|\.[0-9.]*)/y;
    delay.lastIndex = position;
    // null は無効な宣言、空文字列は有効な再読み込み指定。
    if (!delay.exec(input)) return null;
    position = delay.lastIndex;

    const separator = input.charAt(position);
    if (separator && separator !== ";" && separator !== "," && !isSpace(separator)) return null;
    skipSpace();
    const delimiter = input.charAt(position);
    if (delimiter === ";" || delimiter === ",") position++;
    skipSpace();

    const urlPrefix = /url[ \t\n\f\r]*=/iy;
    urlPrefix.lastIndex = position;
    if (urlPrefix.exec(input)) {
      position = urlPrefix.lastIndex;
      skipSpace();
    }

    const quote = input.charAt(position);
    if (quote !== "'" && quote !== '"') return input.slice(position).trim();
    const start = position + 1;
    const close = input.indexOf(quote, start);
    return input.slice(start, close === -1 ? input.length : close).trim();
  }

  function htmlRedirects(html, base, cap = LIMIT.short) {
    const vendor = globalThis.LFilterVendor;
    const H = globalThis.LFilterHTML;
    if (typeof html !== "string" || html.length > cap ||
        typeof vendor?.parse !== "function" || typeof H?.visibleNodes !== "function") return [];

    const urls = new Set();
    const add = (value) => {
      const url = destination(value.trim(), base);
      if (url) urls.add(url);
    };

    const ignored = new Set(["style", "template", "noscript"]);
    const whitespace = /(?:\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/)+/y;
    const directive = /(['"])use (?:strict|asm)\1\s*;/y;
    const statement = /(?:window\s*\.\s*)?location\s*\.\s*(?:(?:replace|assign)\s*\(\s*(["'])([^"'\\\r\n\u2028\u2029]+)\1\s*\)|href\s*=\s*(["'])([^"'\\\r\n\u2028\u2029]+)\3)\s*(?:;|(?=$))/y;

    let refreshSet = false;
    for (const node of H.visibleNodes(vendor.parse(html), ignored, { checkHidden: false })) {
      if (!refreshSet && node.tagName === "meta" &&
          H.attr(node, "http-equiv")?.trim().toLowerCase() === "refresh") {
        const target = metaRefreshTarget(H.attr(node, "content") ?? "");
        if (target === "") {
          refreshSet = true;
        } else if (target !== null) {
          let parsed;
          try { parsed = new URL(target, base); } catch { /* invalid URL */ }
          if (parsed && parsed.protocol !== "javascript:") {
            // LFilter が候補から除外する宛先でも、文書の refresh は設定済み。
            refreshSet = true;
            add(target);
          }
        }
      }

      if (node.tagName !== "script" || H.attr(node, "src") !== undefined ||
          H.attr(node, "nomodule") !== undefined) continue;
      const kind = (H.attr(node, "type") || "").trim().toLowerCase();
      if (kind && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(kind)) continue;

      const script = (node.childNodes || []).filter((child) => child.nodeName === "#text")
        .map((child) => child.value).join("");
      const pending = [];
      let offset = 0;
      let valid = true;
      while (offset < script.length) {
        whitespace.lastIndex = offset;
        if (whitespace.exec(script)) offset = whitespace.lastIndex;
        if (offset === script.length) break;

        directive.lastIndex = offset;
        if (!pending.length && directive.exec(script)) {
          offset = directive.lastIndex;
          continue;
        }

        statement.lastIndex = offset;
        const match = statement.exec(script);
        if (!match) { valid = false; break; }
        pending.push(match[2] ?? match[4]);
        offset = statement.lastIndex;
      }
      if (valid) for (const value of pending) add(value);
    }
    return [...urls];
  }

  function htmlTarget(html, base) {
    const urls = htmlRedirects(html, base);
    return urls.length === 1 ? urls[0] : null;
  }
  function queue(workers, spacing, max, now) {
    let running = 0, timer = null;
    const pending = [];
    function pump() {
      if (timer !== null || running >= workers || !pending.length) return;
      const item = pending.shift();
      item.cleanup?.();
      running++;
      if (spacing) timer = setTimeout(() => { timer = null; pump(); }, spacing);
      Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => { running--; pump(); });
      if (!spacing) pump();
    }
    const enqueue = (task, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(failure("timeout"));
      if (running + pending.length >= max)
        return reject(failure("queue_full", 0, now() + LIMIT.shortRetry));
      const item = {task, resolve, reject, cleanup: null};
      if (signal) {
        const onAbort = () => {
          const i = pending.indexOf(item);
          if (i !== -1) {
            pending.splice(i, 1);
            reject(failure("timeout"));
          }
        };
        item.cleanup = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
      }
      pending.push(item);
      pump();
    });
    enqueue.setWorkers = value => {
      workers = value;
      pump();
    };
    return enqueue;
  }
  async function readText(response, cap, signal) {
    if (Number(response.headers.get("content-length")) > cap) throw failure("byte_limit");
    if (!response.body?.getReader) throw failure("stream_unavailable");
    const reader = response.body.getReader(), decoder = new TextDecoder();
    const parts = [];
    let size = 0, done = false;
    try {
      for (;;) {
        const part = await reader.read();
        if (signal.aborted) throw failure("timeout");
        if (part.done) { done = true; break; }
        if ((size += part.value.byteLength) > cap) throw failure("byte_limit");
        parts.push(decoder.decode(part.value, {stream: true}));
      }
      parts.push(decoder.decode());
      return parts.join("");
    } finally {
      if (!done) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const normalizeHandle = value => {
    const h = str(value).replace(/^@/, "").toLowerCase();
    return is(HANDLE, h) && !BAD_ID.has(h) ? h : "";
  };
  const fxPost = p => p?.type === "status" && p.provider === "twitter" && is(SNOW, p.id);
  const xPostURL = (value, id, handle) => {
    const url = urlOf(value);
    return url?.protocol === "https:" && /^(?:www\.)?(?:x|twitter)\.com$/.test(url.hostname) &&
      url.pathname.replace(/\/$/, "").toLowerCase() === `/${handle}/status/${id}`;
  };
  const continuesAfter = (text, excerptLength) => typeof text === "string" &&
    text.trim().length > (excerptLength ?? 0) && !/(?:…|\.{3})\s*$/u.test(text);

  function fixupStatusPath(id) {
    // FixupX の埋め込み JSON は投稿 ID を Snowcode で受け取る。
    // [Source](https://github.com/FxEmbed/FxEmbed/blob/main/src/helpers/snowcode.ts)
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789{}[]":,.-_';
    const payload = JSON.stringify({ i: id, t: true }).slice(1, -1);
    return "/api/v1/statuses/" + Array.from(payload, char => String(alphabet.indexOf(char)).padStart(2, "0")).join("");
  }
  function fxRange(href, start, end) {
    const url = urlOf(href);
    return url && url.href.length <= globalThis.LFilterDetector.LIMIT.url &&
      Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start >= 0 && end > start ? {href: url.href, start, end} : null;
  }

  const xUserId = value =>
    typeof value === "string" && /^[0-9]{1,20}$/.test(value) ? value : null;

  function normalizeXProfile(user) {
    const D = globalThis.LFilterDetector;
    const id = xUserId(user?.id);
    const handle = normalizeHandle(user?.screen_name);
    const raw = user?.raw_description;
    const website = user?.website;

    if (!id || !handle || typeof user.description !== "string" ||
        typeof raw?.text !== "string" || !Array.isArray(raw.facets) ||
        !Object.hasOwn(user, "website")) return null;

    function hrefOf(value) {
      if (typeof value !== "string" || !value) return null;
      const u = urlOf(value);
      return u && /^https?:$/.test(u.protocol) && !u.username && !u.password &&
        D.linkEvidence(u.href) ? u.href : null;
    }

    const links = new Set();
    if (website !== null) {
      if (typeof website?.display_url !== "string") return null;
      const href = hrefOf(website.url);
      if (!href) return null;
      links.add(href);
    }

    const ranges = [];
    for (const facet of raw.facets) {
      if (typeof facet?.type !== "string") return null;
      if (facet.type !== "url") continue;
      if (!Array.isArray(facet.indices) || facet.indices.length !== 2) return null;
      const [start, end] = facet.indices;
      const href = hrefOf(facet.replacement) || hrefOf(facet.original);
      if (!href || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end <= start || end > raw.text.length) return null;
      const range = fxRange(href, start, end);
      if (!range) return null;
      ranges.push(range);
    }

    ranges.sort((a, b) => a.start - b.start || a.end - b.end);
    const covered = [];
    for (const range of ranges) {
      const last = covered.at(-1);
      if (last && range.start < last.end) {
        if (range.start !== last.start || range.end !== last.end ||
            range.href !== last.href) return null;
        continue;
      }
      covered.push(range);
      links.add(range.href);
    }

    return { id, handle, text: raw.text, ranges: covered, links: [...links] };
  }

  function sameXProfileOwner(profile, owner) {
    return Boolean(profile && owner && profile.handle === owner.handle &&
      (!owner.id || profile.id === owner.id));
  }

  function xProfileMaterial(input, owner, rules, { normalized = false } = {}) {
    const D = globalThis.LFilterDetector;
    const profile = normalized ? input : normalizeXProfile(input);
    if (!sameXProfileOwner(profile, owner)) {
      return { status: "unverified", reason: "owner" };
    }
    if (D.hasUncoveredURLs(profile.text, profile.ranges, rules)) {
      return { status: "unverified", reason: "structure" };
    }
    return {
      status: "ok",
      evidence: [...D.windows(profile.text, profile.ranges)],
      links: profile.links
    };
  }

  function fxMaterial(p, rules) {
    const D = globalThis.LFilterDetector;
    const raw = p.raw_text?.text;
    const texts = p.raw_text == null ? [p.text] : [];
    const evidence = [];
    const links = [p.card?.url];
    const appendPlain = (text) => {
      if (typeof text === "string" && text.length) {
        for (const item of D.unlinkedWindows(text)) evidence.push(item);
      }
    };
    const appendWindows = (text, ranges) => {
      for (const item of D.windows(text, ranges)) evidence.push(item);
    };

    if (p.raw_text != null && p.text !== raw) appendPlain(p.text);
    appendPlain(p.card?.title);
    appendPlain(p.card?.description);

    const facets = [];
    const mediaCovers = [];
    let rawOK = p.raw_text == null || typeof raw === "string";
    for (const f of list(p.raw_text?.facets)) {
      if (f?.type !== "url" && f?.type !== "media") continue;
      const start = f.indices?.[0];
      const end = f.indices?.[1];

      if (f.type === "media") {
        if (typeof raw === "string" &&
            Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
            start >= 0 && end > start && end <= raw.length) {
          mediaCovers.push({ start, end });
        }
        continue;
      }

      const href = urlOf(f.replacement)?.href || f.original;
      const range = fxRange(href, start, end);
      if (range && range.end <= str(raw).length) facets.push(range);
      else rawOK = false;
      links.push(href);
    }
    facets.sort((a, b) => a.start - b.start || a.end - b.end);
    const covered = [];
    for (const facet of facets) {
      const last = covered.at(-1);
      if (last && facet.start < last.end) {
        if (facet.start !== last.start || facet.end !== last.end || facet.href !== last.href) rawOK = false;
      } else {
        covered.push(facet);
      }
    }
    if (typeof raw === "string") {
      if (D.hasUncoveredURLs(raw, [...covered, ...mediaCovers], rules)) rawOK = false;
      appendWindows(raw, covered);
    }

    const blocks = p.article?.content?.blocks;
    let articleOK = p.article == null || (Array.isArray(blocks) && blocks.length > 0 &&
      blocks.every((block) => typeof block?.text === "string") &&
      blocks.some((block) => Boolean(block.text.trim())));
    if (p.article != null) {
      const entities = new Map(list(p.article?.content?.entityMap)
        .filter((entry) => typeof entry?.key === "string")
        .map((entry) => [entry.key, entry.value]));
      const ranges = [];
      const parts = [];
      let offset = 0;
      for (const block of list(blocks)) {
        const text = str(block?.text);
        const astral = text.search(/[\u{10000}-\u{10ffff}]/u);
        parts.push(text);
        for (const r of list(block?.entityRanges)) {
          if (!Number.isSafeInteger(r?.key) || r.key < 0) continue;
          const entity = entities.get(String(r.key));
          if (!entity) articleOK = false;
          if (entity?.type === "MARKDOWN") appendPlain(entity.data?.markdown);
          if (entity?.type !== "LINK") continue;
          const href = entity.data?.url;
          links.push(href);
          const end = r.offset + r.length;
          if (!Number.isSafeInteger(r.offset) || !Number.isSafeInteger(r.length) ||
              r.offset < 0 || end > text.length || (astral !== -1 && end > astral)) {
            articleOK = false;
            continue;
          }
          const range = fxRange(href, offset + r.offset, offset + end);
          if (range) ranges.push(range);
          else articleOK = false;
        }
        offset += text.length + 1;
      }
      appendPlain(p.article.title);
      appendPlain(p.article.preview_text);
      ranges.sort((a, b) => a.start - b.start || a.end - b.end);
      appendWindows(parts.join("\n"), ranges);
    }
    return {
      texts: [...new Set(texts.filter((value) => typeof value === "string"))],
      links: [...new Set(links.map((value) => urlOf(value)?.href).filter(Boolean))],
      evidence,
      articleOK,
      rawOK
    };
  }
  function create({fetch: fetcher = globalThis.fetch?.bind(globalThis), now = Date.now,
    onCircuit, parseNote, circuits, observeRedirect, researchConcurrency = 8} = {}) {
    const validConcurrency = value => Number.isInteger(value) && value >= 1 && value <= 20;
    if (!validConcurrency(researchConcurrency)) throw new RangeError("researchConcurrency");
    const until = new Map();
    const max = now() + LIMIT.maxRetryAfter;
    for (const key of BREAKERS)
      if (Number.isFinite(circuits?.[key]) && circuits[key] > now()) until.set(key, Math.min(circuits[key], max));
    const notify = (route, retryAt) => {
      try { Promise.resolve(onCircuit?.({route, retryAt})).catch(() => {}); } catch {}
    };
    function circuit(route) {
      const time = until.get(route) ?? 0;
      if (time && time <= now()) { until.delete(route); notify(route, 0); return 0; }
      return time;
    }
    function open(route, ms, retryAt = 0) {
      const end = Math.max(circuit(route), now() + ms, retryAt);
      until.set(route, end); notify(route, end); return end;
    }
    const watchQ = queue(researchConcurrency, LIMIT.ytSpacing, 100, now);
    const videoQ = queue(researchConcurrency, 0, 30, now);
    const commentQ = queue(researchConcurrency, 0, 100, now);
    const noteQ = queue(researchConcurrency, LIMIT.noteSpacing, 30, now);
    const fxQ = queue(researchConcurrency, LIMIT.fxSpacing, 32, now);
    const shortQ = queue(researchConcurrency, LIMIT.shortSpacing, 64, now);
    const researchQueues = [watchQ, videoQ, commentQ, noteQ, fxQ, shortQ];
    function setResearchConcurrency(value) {
      if (!validConcurrency(value)) throw new RangeError("researchConcurrency");
      for (const q of researchQueues) q.setWorkers(value);
    }
    const redirectLocks = new Map();
    const EXTERNAL_IMAGE_LIMIT = 1024 * 1024;
    const EXTERNAL_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

    function serializeRedirect(url, run) {
      const previous = redirectLocks.get(url) ?? Promise.resolve();
      const task = previous.catch(() => {}).then(run);
      redirectLocks.set(url, task);
      return task.finally(() => { if (redirectLocks.get(url) === task) redirectLocks.delete(url); });
    }

    async function readBytes(response, limit, signal) {
      if (!response.body?.getReader) throw failure("stream_unavailable");
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      let done = false;
      try {
        for (;;) {
          if (signal.aborted) throw failure("timeout");
          const part = await reader.read();
          if (signal.aborted) throw failure("timeout");
          if (part.done) {
            done = true;
            break;
          }
          if (part.value.byteLength > limit - size) throw failure("byte_limit");
          if (part.value.byteLength) chunks.push(part.value);
          size += part.value.byteLength;
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      } finally {
        if (!done) void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }

    function startObservation(href) {
      if (typeof observeRedirect !== "function") return null;
      const observation = observeRedirect(href);
      if (!observation) throw failure("observation_busy");
      return observation;
    }

    function rejectTainted(observation, hop) {
      if (hop?.tainted || observation?.isTainted?.()) throw failure("blocked");
    }

    async function confirmObservation(observation, signal) {
      rejectTainted(observation);
      if (typeof observation?.waitForTerminal === "function") {
        const completed = await observation.waitForTerminal();
        rejectTainted(observation);
        if (!completed) throw failure("observation_unavailable");
      }
      if (signal?.aborted) throw failure("timeout");
    }

    // 固定ホストの権限のみ。[Source](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)
    async function request(kind, u, { jsonBody, signal } = {}) {
      const manual = kind === "short";
      const about = kind === "youtube_about";
      const post = jsonBody !== undefined;
      const origin = about ? ORIGIN.watch : ORIGIN[kind];
      if (!u || (manual ? shortInput(u.href)?.href !== u.href : u.origin !== origin))
        throw failure("blocked");
      if ((post && (!about || u.pathname !== "/youtubei/v1/browse")) ||
          (about && (u.username || u.password || u.hash ||
            (!post && !/^\/channel\/UC[A-Za-z0-9_-]{22}\/about$/.test(u.pathname)))))
        throw failure("blocked");
      if (signal?.aborted) throw failure("timeout");
      const json = post || ["google", "fx", "vx", "fixup"].includes(kind);
      const run = () => {
        const observation = manual ? startObservation(u.href) : null;
        const controller = new AbortController();
        let timer, response;
        let abort;
        const deadline = new Promise((_, reject) => {
          abort = () => { reject(failure("timeout")); controller.abort(); };
          timer = setTimeout(abort, LIMIT.timeout);
        });
        signal?.addEventListener("abort", abort, { once: true });
        const work = async () => {
          if (signal?.aborted) throw failure("timeout");
          try {
            response = await fetcher(u.href, {method: post ? "POST" : "GET",
              ...(post ? {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(jsonBody)
              } : {}),
              credentials: "omit", referrer: "",
              referrerPolicy: "no-referrer", redirect: manual ? "manual" : "error",
              cache: "no-store", signal: controller.signal});
          } catch { throw failure(controller.signal.aborted ? "timeout" : "network"); }
          if (controller.signal.aborted) throw failure("timeout");
          // Location を公開しない応答は追従しない。[Source](https://developer.mozilla.org/en-US/docs/Web/API/Response/type)
          if (response.type === "opaqueredirect") {
            if (!observation) throw failure("location_unavailable");
            const hasHop = typeof observation.readHop === "function";
            const hop = hasHop ? await observation.readHop() : await observation.read?.();
            if (controller.signal.aborted) throw failure("timeout");
            rejectTainted(observation, hasHop ? hop : null);
            if (hop === null || hop === undefined) throw failure("observation_unavailable");
            const status = hasHop ? hop.status : 302;
            const location = hasHop ? hop.location : hop;
            if (!REDIRECT.has(status) || !location) throw failure("location_unavailable");
            return { http: status, location };
          }
          if (response.redirected || (response.url && response.url !== u.href) || !response.status)
            throw failure("unexpected_response");
          const http = response.status;
          const at = retryAfter(response.headers.get("retry-after"), now());
          if (manual) {
            await confirmObservation(observation, controller.signal);
            if (REDIRECT.has(http)) return {http, location: response.headers.get("location")};
          }
          if (!response.ok && kind !== "google") throw failure("http_error", http, at);
          const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
          if (json ? !/^application\/(?:json|[a-z0-9.+-]+\+json)$/.test(type) : type !== "text/html")
            throw failure(response.ok ? "content_type" : "http_error", http, at);
          try {
            const text = await readText(response, json ? LIMIT.json : manual ? LIMIT.short : LIMIT.html,
              controller.signal);
            return {http, at, data: json ? JSON.parse(text) : text};
          } catch (e) {
            throw failure(e instanceof SyntaxError ? "invalid_json" : e.message, http, at);
          }
        };
        return Promise.race([work(), deadline]).finally(() => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          observation?.close();
          if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
        });
      };
      return manual ? serializeRedirect(u.href, run) : run();
    }
    // API キーの付加はこの関数のみ。Google の固定 HTTPS パスから自動転送しない。
    // [Source](https://developers.google.com/youtube/data/getting-started)
    async function google(method, params, key) {
      const route = "youtube_api";
      if (circuit(route)) throw failure("circuit_open", 0, circuit(route));
      const u = new URL(`/youtube/v3/${method}`, ORIGIN.google);
      u.search = new URLSearchParams({...params, key}).toString();
      try {
        const r = await request("google", u);
        const reasons = list(r.data?.error?.errors).map(e => e?.reason);
        // [Source](https://developers.google.com/youtube/data/reference/rest/v3/errors)
        if (method === "commentThreads" && ((r.http === 403 && reasons.includes("commentsDisabled")) ||
            (r.http === 404 && reasons.includes("commentThreadNotFound"))))
          return {items: [], disabled: true};
        if (method === "commentThreads" && r.http === 404 && reasons.includes("videoNotFound"))
          throw failure("comments_video_not_found", 404, Math.max(r.at || 0, now() + LIMIT.ytRetry.at(-1)));
        if (r.http >= 300 || r.data?.error) throw failure("api_error", r.data?.error?.code || r.http, r.at);
        if (!Array.isArray(r.data?.items)) throw failure("api_shape");
        return r.data;
      } catch (e) {
        if ([400, 403, 429].includes(e.http)) e.retryAt = open(route, LIMIT.apiCircuit, e.retryAt);
        throw e;
      }
    }
    async function youtubeAbout(channelKey) {
      const bounded = (at = 0, delay = LIMIT.shortRetry) => {
        const t = now();
        return {
          status: "unverified",
          retryAt: Math.min(t + LIMIT.maxRetryAfter,
            Math.max(t + delay, Number.isFinite(at) ? at : 0))
        };
      };
      const about = globalThis.LFilterYouTubeAbout;
      if (!/^\/channel\/UC[A-Za-z0-9_-]{22}$/.test(channelKey) ||
          typeof about?.retrieveResult !== "function") return bounded(0, 60000);

      const route = "youtube_html";
      const controller = new AbortController();
      let timer;
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(bounded());
        }, LIMIT.timeout);
      });

      const transport = async ({ url, jsonBody, signal }) => {
        const beforeQueue = circuit(route);
        if (beforeQueue) return bounded(beforeQueue);

        try {
          return await watchQ(async () => {
            if (signal?.aborted) return bounded();
            const beforeSend = circuit(route);
            if (beforeSend) return bounded(beforeSend);
            try {
              const { data } = await request("youtube_about", url, { jsonBody, signal });
              return jsonBody === undefined
                ? { status: "ok", text: data }
                : { status: "ok", json: data };
            } catch (e) {
              const at = e.http === 429 || e.http === 503
                ? openCircuit(route, e.retryAt)
                : e.retryAt;
              return bounded(at);
            }
          }, signal);
        } catch (e) {
          return bounded(e.retryAt);
        }
      };

      try {
        return await Promise.race([
          about.retrieveResult([channelKey], { transport, signal: controller.signal }),
          deadline
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    async function watch(id) {
      const route = "youtube_html";
      if (circuit(route)) throw failure("circuit_open", 0, circuit(route));
      try {
        const {data} = await request("watch", new URL(`/watch?v=${id}`, ORIGIN.watch));
        const meta = youtubeHtml(data, id);
        if (!meta) throw failure("youtube_html_unverified");
        return meta;
      } catch (e) {
        if ([429, 503].includes(e.http)) e.retryAt = open(route, LIMIT.htmlCircuit, e.retryAt);
        throw e;
      }
    }

    async function channelDetails(key) {
      const D = globalThis.LFilterDetector;
      if (!D?.creatorKeys("youtube", [key]).length) return null;
      if (circuit("youtube_html")) return { error: "circuit_open", retryAt: circuit("youtube_html") };
      try {
        const {data} = await watchQ(() => {
          const end = circuit("youtube_html");
          if (end) throw failure("circuit_open", 0, end);
          return request("watch", new URL(key, ORIGIN.watch));
        });
        const marker = /"channelMetadataRenderer"\s*:\s*(?=\{)/g;
        let sawCreatorKeys = false;
        for (let index = 0, match; index < 8 && (match = marker.exec(data)); index++) {
          const meta = jsonObjectAt(data, marker.lastIndex);
          if (!meta) continue;
          const keys = [meta?.channelUrl, meta?.vanityChannelUrl, ...list(meta?.ownerUrls)]
            .map((value) => D.listKey("youtube", value));
          if (is(CHANNEL, meta?.externalId)) keys.push(`/channel/${meta.externalId}`);
          const creatorKeys = D.creatorKeys("youtube", keys);
          if (!creatorKeys.length) continue;
          sawCreatorKeys = true;
          const name = D.channelName(meta?.title);
          if (creatorKeys.includes(key)) return { name, keys: creatorKeys };
        }
        return sawCreatorKeys ? null : { error: "youtube_channel_html_unverified" };
      } catch (error) {
        if (error?.message === "circuit_open") return { error: "circuit_open", retryAt: error.retryAt };
        if ([429, 503].includes(error.http)) {
          const retryAt = open("youtube_html", LIMIT.htmlCircuit, error.retryAt);
          return { error: "circuit_open", retryAt };
        }
        if (error?.http === 404 || error?.http === 410) return null;
        return { error: error?.message || "network" };
      }
    }

    function youtubeFailure(error, prior) {
      const deferred = ["queue_full", "circuit_open"].includes(error.message);
      const count = Math.min(3, (Number.isInteger(prior) && prior > 0 ? prior : 0) + (deferred ? 0 : 1));
      return {
        reason: count === 3 && !deferred ? "fail_fallback" : error.message,
        attempt: count,
        retryAt: Math.max(error.retryAt || 0, now() + (deferred ? LIMIT.shortRetry : LIMIT.ytRetry[count - 1]))
      };
    }
    async function youtube(ids, settings = {}, {attempts = {}} = {}) {
      const input = list(ids), unique = [...new Set(input.filter(v => is(VIDEO, v)))], results = new Map();
      const key = str(settings?.youtubeApiKey).trim();
      const useKey = is(/^[A-Za-z0-9_-]{1,256}$/, key);
      for (let start = 0; start < unique.length; start += LIMIT.ytBatch) {
        const batch = unique.slice(start, start + LIMIT.ytBatch), byId = new Map();
        let apiError;
        if (useKey) try {
          // [Source](https://developers.google.com/youtube/data/reference/rest/v3/videos/list)
          const r = await videoQ(() => google("videos", {id: batch.join(","), part: "snippet",
            fields: "items(id,snippet(description,channelId,channelTitle))"}, key));
          for (const item of r.items) if (batch.includes(item?.id) &&
              typeof item.snippet?.description === "string") byId.set(item.id, item.snippet);
        } catch (e) { apiError = e; }
        await Promise.all(batch.map(async id => {
          const a = byId.get(id);
          const prior = Object.hasOwn(attempts ?? {}, id) ? attempts[id] : 0;
          let meta, source = a ? "youtube_api" : "youtube_html";
          try {
            meta = a ? {texts: [a.description], channel: is(CHANNEL, a.channelId) ? a.channelId : "",
              handle: "", name: str(a.channelTitle)} : await watchQ(() => watch(id));
          } catch (e) {
            const {reason, attempt, retryAt} = youtubeFailure(e, prior);
            results.set(id, out("unverified", reason, {video: id}, [], {
              attempt, apiFailure: Boolean(apiError && apiError.message !== "circuit_open"),
              retryAt: Math.max(retryAt, apiError?.retryAt || 0)
            }));
            return;
          }
          const texts = [...meta.texts], info = {video: id,
            channelKeys: [meta.channel && `/channel/${meta.channel}`, meta.handle].filter(Boolean),
            displayName: meta.name};
          const bodyStatus = texts.length ? "ok" : "unverified";
          const bodyReason = texts.length ? source : "youtube_description_unverified";
          const apiFailure = Boolean(apiError && apiError.message !== "circuit_open");
          if (settings?.checkComments && useKey) try {
            if (!meta.channel) throw failure("comments_prerequisite_unverified");
            // 対象は取得順のトップレベル先頭10件。返信は取得しない。
            // [Source](https://developers.google.com/youtube/data/reference/rest/v3/commentThreads/list)
            const r = await commentQ(() => google("commentThreads", {part: "snippet", videoId: id,
              textFormat: "plainText", maxResults: String(LIMIT.ytComments), order: "relevance",
              fields: "items(snippet(topLevelComment(snippet(authorChannelId,textOriginal,textDisplay))) )"
                .replace(/ /g, "")}, key));
            let incomplete = false, matched = 0;
            for (const item of r.items.slice(0, LIMIT.ytComments)) {
              const c = item?.snippet?.topLevelComment?.snippet;
              if (!is(CHANNEL, c?.authorChannelId?.value)) { incomplete = true; continue; }
              if (c.authorChannelId.value !== meta.channel) continue;
              const text = c.textOriginal ?? c.textDisplay;
              if (typeof text !== "string") incomplete = true;
              else { texts.push(text); matched++; }
            }
            if (incomplete) throw failure("comments_shape");
            results.set(id, out(bodyStatus, bodyReason, info, texts,
              {comments: r.disabled ? "disabled" : r.items.length ? "inspected" : "empty", matched, apiFailure}));
            return;
          } catch (e) {
            const {reason, attempt, retryAt} = youtubeFailure(e, prior);
            results.set(id, out("unverified", reason, info, texts,
              {source, comments: "unverified", attempt, retryAt, apiFailure: apiFailure || Boolean(meta.channel &&
                !["queue_full", "circuit_open"].includes(e.message))}));
            return;
          }
          results.set(id, out(bodyStatus, bodyReason, info, texts, {apiFailure}));
        }));
      }
      return input.map(id => results.get(id) ?? out("unverified", "invalid_video_id"));
    }

    let fxErrors = 0;
    const fxAttempts = new Map();
    const fx = (path, cursor) => fxQ(async () => {
      const end = circuit("x");
      if (end) throw failure("circuit_open", 0, end);
      const u = new URL(path, ORIGIN.fx);
      if (cursor) u.searchParams.set("cursor", cursor);
      try {
        const r = await request("fx", u);
        if (r.data?.code !== 200)
          throw failure("fx_response", Number.isInteger(r.data?.code) ? r.data.code : 0, r.at);
        fxErrors = 0;
        return r.data;
      } catch (e) {
        if (e.http === 401 || e.http === 403 || e.http === 404 || e.http === 410) {
          e.retryAt = Math.max(e.retryAt || 0, now() + LIMIT.fxMissingRetry);
        } else if (e.http === 429 || (++fxErrors >= LIMIT.fxErrors)) {
          fxErrors = 0; e.retryAt = open("x", LIMIT.fxCircuit, e.retryAt);
        } else e.retryAt ||= now() + LIMIT.shortRetry;
        throw e;
      }
    });
    async function xFromFx(id, hint, visibleReplies, foldedLength, articleExpected, rules) {
      const ids = {post: id}, texts = [], links = [], replyIds = [], evidence = [];
      const locallyVisible = new Map(visibleReplies.map((reply) => [reply.id, reply]));
      let articleOK = true, replyMaterialOK = true;
      let hasReplies = false;
      let xOwner = null;
      const add = (p, excerptLength = null, expectsArticle = false) => {
        const m = fxMaterial(p, rules);
        texts.push(...m.texts); links.push(...m.links); evidence.push(...m.evidence);
        articleOK &&= m.articleOK && (!expectsArticle || p.article != null);
        if (!m.rawOK || (p.is_note_tweet === true && !str(p.raw_text?.text).trim())) return false;
        if (excerptLength === null && p.truncated !== true)
          return typeof p.text === "string" || typeof p.raw_text?.text === "string";
        return [p.raw_text?.text, p.text].some(text => continuesAfter(text, excerptLength));
      };
      const finish = (status, reason, extra) => out(status, reason, ids, [...new Set(texts)],
        {links: [...new Set(links)], replies: replyIds, evidence, article: articleOK ? "observed" : "unverified",
          articleExpected, hasReplies, xOwner,
          ...(status === "unverified" ? {retryAt: now() + LIMIT.fxMissingRetry} : {}), ...extra});
      try {
        // [Source](https://docs.fxembed.com/api/twitter/operations/2statusid/)
        const p = (await fx(`/2/status/${id}`)).status;
        if (!fxPost(p) || p.id !== id)
          return finish("unverified", "fx_post_unverified");
        if (p.author?.protected === true) return finish("unverified", "fx_post_protected");
        const actual = normalizeHandle(p.author?.screen_name);
        if (hint && actual && hint !== actual)
          return finish("unverified", "fx_author_mismatch", { ownerConflict: true });
        if (actual) {
          const author = p.author;
          ids.handle = actual;
          xOwner = {
            handle: actual,
            id: xUserId(author.id),
            inline: {
              id: author.id,
              screen_name: author.screen_name,
              description: author.description,
              raw_description: author.raw_description,
              website: author.website
            }
          };
        }
        articleExpected ||= p.article != null;
        hasReplies = Number.isInteger(p.replies) && p.replies > 0;
        const postOK = add(p, foldedLength, articleExpected);
        if (p.replies === 0) fxAttempts.delete(id);
        if (p.replies === 0) return finish(postOK && articleOK && actual ? "ok" : "unverified",
          postOK && articleOK && actual ? "fx_status" : "fx_post_or_article_unverified");
        if (!is(SNOW, p.author?.id)) return finish("unverified", "fx_reply_author_unverified");
        const own = new Map(), linked = new Set([id]), seen = new Set();
        let cursor, publicRepliesSeen = false;
        const absorb = () => {
          let changed;
          do {
            changed = false;
            for (const [rid, r] of own) if (linked.has(r.replying_to.status)) {
              own.delete(rid); linked.add(rid); replyIds.push(rid);
              const local = locallyVisible.get(rid);
              if (local) evidence.push(local.evidence);
              replyMaterialOK = add(r, local?.folded ? local.evidence.text.trim().length : null,
                local?.articleExpected) && replyMaterialOK;
              changed = true;
            }
          } while (changed);
        };
        for (let page = 0; page < LIMIT.fxPages; page++) {
          // [Source](https://docs.fxembed.com/api/twitter/operations/2conversationid/)
          const c = await fx(`/2/conversation/${id}`, cursor);
          if (!fxPost(c.status) || c.status.id !== id || c.status.author?.id !== p.author.id)
            return finish("unverified", "fx_conversation_unverified");
          add(c.status);
          for (const group of [list(c.thread), list(c.replies)]) for (const r of group) {
            if (!fxPost(r) || r.id === id || r.author?.protected === true || !is(SNOW, r.replying_to?.status)) continue;
            if (r.replying_to.status === id) publicRepliesSeen = true;
            if (!linked.has(r.id) && r.author?.id === p.author.id) own.set(r.id, r);
          }
          absorb();
          if (!Array.isArray(c.replies)) return finish("unverified", "fx_replies_missing");
          const next = c.cursor?.bottom;
          if (next == null || next === "") break;
          if (typeof next !== "string" || next.length > 2048 || seen.has(next))
            return finish("unverified", "fx_cursor_unverified");
          seen.add(next); cursor = next;
        }
        // 公開 API の可視範囲から、本人返信を全件取得したとは断定しない。
        if (hasReplies && !publicRepliesSeen) return finish("unverified", "fx_replies_missing");
        const coverageOnly = articleOK && replyMaterialOK && postOK;
        fxAttempts.delete(id);
        return finish("unverified", coverageOnly ? "fx_reply_coverage_unverified" : "fx_content_unverified",
          coverageOnly ? {retryAt: now() + LIMIT.fxCoverageRetry} : {});
      } catch (e) {
        let retryAt = e.retryAt || now() + LIMIT.shortRetry;
        if (!["queue_full", "circuit_open"].includes(e.message) && (!e.http || e.http >= 500)) {
          const count = Math.min((fxAttempts.get(id) || 0) + 1, 7);
          fxAttempts.delete(id);
          if (fxAttempts.size >= 5000) fxAttempts.delete(fxAttempts.keys().next().value);
          fxAttempts.set(id, count);
          retryAt = Math.max(retryAt, now() + LIMIT.shortRetry * 2 ** (count - 1));
        }
        return finish("unverified", e.message, {retryAt});
      }
    }

    const fallbackUntil = new Map();
    async function xFallback(provider, path) {
      return fxQ(async () => {
        const retryAt = fallbackUntil.get(provider) || 0;
        if (retryAt > now()) throw failure("circuit_open", 0, retryAt);
        try { return (await request(provider, new URL(path, ORIGIN[provider]))).data; }
        catch (e) {
          if (e.http === 429) {
            e.retryAt = Math.max(e.retryAt || 0, now() + LIMIT.fxCircuit);
            fallbackUntil.set(provider, e.retryAt);
          }
          throw e;
        }
      });
    }

    async function xProfile(owner) {
      const unavailable = (at = 0, delay = LIMIT.fxMissingRetry) => ({
        status: "unverified",
        retryAt: Math.max(now() + delay, Number.isFinite(at) ? at : 0)
      });
      const handle = normalizeHandle(owner?.handle);
      if (!handle || handle !== owner.handle || (owner.id != null && !xUserId(owner.id)))
        return unavailable();

      const lookup = owner.id ? `id:${owner.id}` : handle;
      try {
        const { user } = await fx(`/2/profile/${encodeURIComponent(lookup)}`);
        const profile = user?.protected === true ? null : normalizeXProfile(user);
        return sameXProfileOwner(profile, owner)
          ? { status: "ok", profile }
          : unavailable();
      } catch (e) {
        return unavailable(e.retryAt, LIMIT.shortRetry);
      }
    }

    async function x(id, handle, visibleReplies = [], foldedLength = null, articleExpected = false, rules) {
      const hint = normalizeHandle(handle);
      if (!is(SNOW, id) || (handle && !hint)) return out("unverified", "invalid_x_id");
      const primary = await xFromFx(id, hint, visibleReplies, foldedLength, articleExpected, rules);
      if (primary.ownerConflict) return primary;
      if (primary.status === "ok" || ["fx_post_protected", "fx_reply_coverage_unverified"].includes(primary.reason)) return primary;
      const ids = { ...primary.ids };
      const texts = [...primary.texts], links = [...primary.links], evidence = [...primary.evidence];
      let xOwner = primary.xOwner ?? null;
      const acceptOwner = actual => {
        const expected = ids.handle || hint;
        if (expected && actual !== expected) return false;
        ids.handle = actual;
        xOwner ??= { handle: actual, id: null, inline: null };
        return true;
      };
      const result = (status, reason) => ({ ...primary, status, reason, ids,
        xOwner, texts: [...new Set(texts)], links: [...new Set(links)], evidence });
      const conflict = () => ({
        ...result("unverified", "x_owner_conflict"), ownerConflict: true,
        retryAt: Math.max(primary.retryAt || 0, now() + LIMIT.fxMissingRetry)
      });
      let fallbackRetry = 0;
      try {
        const p = await xFallback("vx", `/i/status/${id}`);
        const actual = normalizeHandle(p?.user_screen_name);
        if (p?.tweetID === id && actual && xPostURL(p.tweetURL, id, actual) && p.protected !== true) {
          if (!acceptOwner(actual)) return conflict();
          if (typeof p.text === "string") texts.push(p.text);
          articleExpected ||= p.article != null;
          if (p.article && typeof p.article.preview_text === "string") {
            for (const item of globalThis.LFilterDetector.unlinkedWindows(p.article.preview_text)) {
              evidence.push(item);
            }
          }
          const complete = foldedLength === null ? typeof p.text === "string" && !/(?:…|\.{3})\s*$/u.test(p.text) :
            continuesAfter(p.text, foldedLength);
          // VxTwitter は article を必ず返す。省略された場合は記事の有無が未確認。
          if (complete && !articleExpected && !primary.articleExpected && p.article === null &&
              !primary.hasReplies && !visibleReplies.length && p.replies === 0)
            return { ...result("ok", "vx_status"), retryAt: 0 };
        }
      } catch (e) { fallbackRetry = e.retryAt || 0; }

      try {
        const p = await xFallback("fixup", fixupStatusPath(id));
        const actual = normalizeHandle(p?.account?.username);
        if (p?.id === id && actual && xPostURL(p.url, id, actual) &&
            p.account?.locked !== true && ["public", "unlisted"].includes(p.visibility)) {
          if (!acceptOwner(actual)) return conflict();
          if (typeof p.content === "string" && p.content.length) {
            const HTML = globalThis.LFilterHTML;
            const root = globalThis.LFilterVendor.parse(p.content);
            for (const item of HTML.evidence(root, ORIGIN.fixup)) evidence.push(item);
          }
        }
      } catch (e) { fallbackRetry = Math.max(fallbackRetry, e.retryAt || 0); }
      const unresolved = result("unverified", primary.reason);
      unresolved.retryAt = Math.max(unresolved.retryAt || 0, fallbackRetry);
      return unresolved;
    }
    async function note(creator, articleId, parser = parseNote) {
      if (!is(CREATOR, creator) || BAD_ID.has(creator) || !is(ARTICLE, articleId))
        return out("unverified", "invalid_note_id");
      const ids = {creator, article: articleId};
      if (typeof parser !== "function") return out("unverified", "note_parser_required", ids);
      try {
        return await noteQ(async () => {
          const u = new URL(`/${creator}/n/${articleId}`, ORIGIN.note);
          let evidence = [], retryAt = 0, complete = false;
          try {
            const { data } = await request("note", u);
            const parsed = await parser(data, u.href, "article");
            if (!Array.isArray(parsed) || !parsed.length) throw failure("note_parse_unverified");
            evidence = parsed.filter((item) => globalThis.LFilterDetector.validEvidence(item));
            complete = evidence.length === parsed.length;
          } catch (error) {
            retryAt = error.retryAt || 0;
            if (error.message === "note_owner_conflict")
              return out("unverified", "note_owner_conflict", ids, [],
                {ownerConflict: true, retryAt: Math.max(retryAt, now() + LIMIT.noteRetry)});
          }
          return complete
            ? out("ok", "note", ids, [], {evidence, missing: []})
            : out("unverified", "note_partial", ids, [], {
                evidence, missing: ["article"], retryAt: Math.max(retryAt, now() + LIMIT.noteRetry)
              });
        });
      } catch (e) {
        return out("unverified", e.message, ids, [], {retryAt: e.retryAt || now() + LIMIT.noteRetry});
      }
    }
    async function noteProfile(creator, parser = parseNote) {
      const unavailable = (at = 0) => ({
        status: "unverified", retryAt: Math.max(now() + LIMIT.noteRetry, at || 0)
      });
      if (!is(CREATOR, creator) || BAD_ID.has(creator) || typeof parser !== "function")
        return unavailable();

      try {
        return await noteQ(async () => {
          const u = new URL(`/${creator}`, ORIGIN.note);
          const {data} = await request("note", u);
          const parsed = await parser(data, u.href, "profile");
          if (!Array.isArray(parsed)) return unavailable();
          const validEvidence = (item) => globalThis.LFilterDetector.validEvidence(item);
          const evidence = parsed.filter(validEvidence);
          return parsed.every(validEvidence)
            ? { status: "ok", evidence }
            : { ...unavailable(), evidence };
        });
      } catch (e) {
        if (e.message === "queue_full" || e.message === "timeout" || e.message === "network") {
          return { status: "unverified", retryAt: Math.max(now() + LIMIT.shortRetry, e.retryAt || 0) };
        }
        return unavailable(e.retryAt);
      }
    }
    async function shorten(value) {
      const u = shortInput(value);
      if (!u) return out("unverified", "short_host_or_path_blocked");
      try {
        const r = await shortQ(() => request("short", u));
        const target = REDIRECT.has(r.http)
          ? destination(r.location?.trim(), u.href) : htmlTarget(r.data, u.href);
        return target && target !== u.href ? out("ok", "short_resolved", {}, [], {url: target}) :
          out("unverified", "short_target_unavailable", {}, [], {retryAt: now() + LIMIT.shortMissingRetry});
      } catch (e) {
        return out("unverified", e.message, {}, [],
          {retryAt: e.retryAt || now() + (/^(?:network|timeout|queue_full)$/.test(e.message)
            ? LIMIT.shortRetry : LIMIT.shortMissingRetry)});
      }
    }
    async function external(input, { signal, type, limit } = {}) {
      const image = type === "image";
      if ((!image && type !== "html") || !Number.isSafeInteger(limit) || limit <= 0)
        throw failure("blocked");

      let url;
      try { url = new URL(input); } catch { throw failure("blocked"); }
      url.hash = "";
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
          !destination(url.href)) throw failure("blocked");
      if (signal?.aborted) throw failure("timeout");

      const cap = Math.min(limit, image ? EXTERNAL_IMAGE_LIMIT : LIMIT.html);
      return serializeRedirect(url.href, () => {
        if (signal?.aborted) throw failure("timeout");
        const controller = new AbortController();
        let response, observation, timer, abort;
        const deadline = new Promise((_, reject) => {
          abort = () => {
            reject(failure("timeout"));
            controller.abort();
          };
          timer = setTimeout(abort, LIMIT.timeout);
        });
        signal?.addEventListener("abort", abort, { once: true });

        const work = async () => {
          observation = startObservation(url.href);
          if (controller.signal.aborted) throw failure("timeout");

          try {
            response = await fetcher(url.href, {
              method: "GET", credentials: "omit",
              referrer: "", referrerPolicy: "no-referrer",
              redirect: "manual", cache: "no-store", signal: controller.signal
            });
          } catch {
            throw failure(controller.signal.aborted ? "timeout" : "network");
          }

          if (controller.signal.aborted) throw failure("timeout");
          if (response.redirected || (response.url && response.url !== url.href))
            throw failure("unexpected_response");

          if (response.type === "opaqueredirect") {
            if (!observation) throw failure("location_unavailable");
            const hop = await observation.readHop();
            if (controller.signal.aborted) throw failure("timeout");
            rejectTainted(observation, hop);
            if (hop === null) throw failure("observation_unavailable");
            if (!REDIRECT.has(hop?.status) || !hop.location)
              throw failure("location_unavailable");
            return { status: hop.status, location: hop.location, retryAfter: hop.retryAfter ?? null, mime: "" };
          }

          const status = response.status;
          if (!status) throw failure("unexpected_response");
          const contentType = response.headers.get("content-type") || "";
          const mime = contentType.split(";", 1)[0].trim().toLowerCase();
          const retryHeader = response.headers.get("retry-after");
          const result = { status, mime, retryAfter: retryHeader, location: null };

          if (REDIRECT.has(status)) {
            await confirmObservation(observation, controller.signal);
            const location = response.headers.get("location");
            if (!location?.trim()) throw failure("location_unavailable");
            return { ...result, location: location.trim() };
          }

          if (!response.ok) {
            await confirmObservation(observation, controller.signal);
            return result;
          }
          if (status === 206 || response.headers.has("content-range"))
            throw failure("partial_response");

          if (image ? !EXTERNAL_IMAGE_MIMES.has(mime) : mime !== "text/html")
            throw failure("content_type");

          const body = image
            ? { bytes: await readBytes(response, cap, controller.signal) }
            : { text: await readText(response, cap, controller.signal) };
          await confirmObservation(observation, controller.signal);
          return { ...result, ...body };
        };

        return Promise.race([work(), deadline]).finally(() => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          observation?.close();
          if (response?.body && !response.body.locked)
            void response.body.cancel().catch(() => {});
        });
      });
    }

    function openCircuit(route, retryAt) {
      if (route !== "youtube_html") return 0;
      const capped = Number.isFinite(retryAt) ? Math.min(retryAt, now() + LIMIT.maxRetryAfter) : 0;
      return open(route, LIMIT.htmlCircuit, capped);
    }
    return Object.freeze({youtube, youtubeAbout, channelDetails, channelTitle: async (key) => (await channelDetails(key))?.name || "", x, xProfile, xProfileMaterial, note, noteProfile, shorten,
      external, setResearchConcurrency,
      openCircuit,
      circuitState: () => Object.fromEntries(BREAKERS.map(route => [route, circuit(route)]))});
  }

  globalThis.LFilterAcquisition = Object.freeze({create, helpers: Object.freeze({
    jsonObjectAt, playerResponse, youtubeHtml, fxMaterial, htmlRedirects, htmlTarget, shortInput, destination, retryAfter
  })});
})();
