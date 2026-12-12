"use strict";

(() => {
  const excludedDomains = ["youtube.com", "youtu.be", "x.com", "twitter.com", "note.com", "line.me", "lin.ee",
    "line.naver.jp", "t.co", "bit.ly", "tinyurl.com", "lit.link", "linktr.ee", "potofu.me", "peraichi.com",
    "google.com", "facebook.com", "instagram.com", "amazon.com", "amazon.co.jp", "wikipedia.org"];
  const oneDay = 86400000;
  const tenMinutes = 600000;
  const ignoredHTML = new Set(["script", "style", "template", "noscript"]);
  const htmlLimit = 51200;
  const hosts = (host, domains) => domains.some((part) => host === part || host.endsWith("." + part));

  function eligible(value) {
    const allowed = globalThis.LFilterAcquisition.helpers.destination(value);
    if (!allowed) return false;
    const host = new URL(allowed).hostname;
    return !hosts(host, excludedDomains);
  }

  function ruleAllowed(value, rules) {
    const allowed = globalThis.LFilterAcquisition.helpers.destination(value);
    if (!allowed) return false;
    const detector = globalThis.LFilterDetector;
    return detector.candidateURLs(detector.linkEvidence(allowed), rules).length > 0;
  }

  function lineMatch(value, rules) {
    const allowed = globalThis.LFilterAcquisition.helpers.destination(value);
    if (!allowed) return false;
    const detector = globalThis.LFilterDetector;
    const result = detector.detect(detector.linkEvidence(allowed), rules);
    return result.reason === "direct" || result.reason === "custom_link";
  }

  function geometry(bytes) {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length >= 24 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a && data.getUint32(12) === 0x49484452) {
      return [data.getUint32(16), data.getUint32(20), "image/png"];
    }
    if (bytes.length >= 30 && data.getUint32(0) === 0x52494646 && data.getUint32(8) === 0x57454250) {
      const chunk = data.getUint32(12);
      if (chunk === 0x56503858 && !(bytes[20] & 2)) {
        const size = (offset) => 1 + bytes[offset] + 256 * bytes[offset + 1] + 65536 * bytes[offset + 2];
        return [size(24), size(27), "image/webp"];
      }
      if (chunk === 0x5650384c && bytes[20] === 0x2f) {
        const size = data.getUint32(21, true);
        return [1 + (size & 0x3fff), 1 + ((size >>> 14) & 0x3fff), "image/webp"];
      }
      if (chunk === 0x56503820 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return [data.getUint16(26, true) & 0x3fff, data.getUint16(28, true) & 0x3fff, "image/webp"];
      }
    }
    if (bytes.length < 4 || data.getUint16(0) !== 0xffd8) return null;
    for (let i = 2; i + 9 < bytes.length;) {
      if (bytes[i++] !== 0xff) break;
      while (bytes[i] === 0xff) i++;
      const marker = bytes[i++];
      if (marker === 0xda || marker === 0xd9 || i + 2 > bytes.length) break;
      const segment = data.getUint16(i);
      if (segment < 2 || i + segment > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return segment >= 7 ? [data.getUint16(i + 5), data.getUint16(i + 3), "image/jpeg"] : null;
      }
      i += segment;
    }
    return null;
  }

  const budgets = new WeakMap();

  const budgetExpired = (signal, deadline, now = Date.now) =>
    Boolean(signal?.aborted) || (Number.isFinite(deadline) && now() >= deadline);

  function checkBudget(signal, deadline, now = Date.now) {
    if (budgetExpired(signal, deadline, now)) throw new Error("timeout");
  }

  async function bitmapForQR(bytes, mime, signal, deadline, now = Date.now) {
    checkBudget(signal, deadline, now);
    let settled = false;
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new Error("timeout"));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    const pending = createImageBitmap(new Blob([bytes], { type: mime })).then((bitmap) => {
      if (settled || budgetExpired(signal, deadline, now)) {
        bitmap.close();
        throw new Error("timeout");
      }
      return bitmap;
    });
    try {
      const bitmap = await Promise.race([aborted, pending]);
      settled = true;
      return bitmap;
    } finally {
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void pending.catch(() => {});
    }
  }

  async function readQR(bytes, mime, signal) {
    const budget = signal ? budgets.get(signal) : null;
    const deadline = budget?.deadline ?? Infinity;
    const clock = budget?.now ?? Date.now;
    checkBudget(signal, deadline, clock);
    const size = geometry(bytes);
    if (!size || size[2] !== mime || !size[0] || !size[1] || size[0] * size[1] > 4000000) return null;
    const bitmap = await bitmapForQR(bytes, mime, signal, deadline, clock);
    let imageData;
    try {
      checkBudget(signal, deadline, clock);
      if (bitmap.width * bitmap.height > 4000000) return null;
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      imageData = context.getImageData(0, 0, bitmap.width, bitmap.height);
    } finally {
      bitmap.close();
    }
    checkBudget(signal, deadline, clock);
    return globalThis.LFilterVendor.decodeQR(imageData, signal, deadline, clock);
  }

  function create({
    transport,
    now = Date.now,
    budgetNow = now === Date.now && typeof globalThis.performance?.now === "function"
      ? () => globalThis.performance.now()
      : now,
    researchConcurrency = 8
  } = {}) {
    const validConcurrency = value => Number.isInteger(value) && value >= 1 && value <= 20;
    if (!validConcurrency(researchConcurrency)) throw new RangeError("researchConcurrency");
    const queue = [];
    let running = 0;
    let workers = researchConcurrency;
    let lastStart = -Infinity;
    let timer;

    function pump() {
      clearTimeout(timer);
      timer = 0;
      if (running >= workers || !queue.length) return;
      const delay = lastStart + 500 - budgetNow();
      if (delay > 0) { timer = setTimeout(pump, Math.min(500, delay)); return; }
      const { job, resolve, reject } = queue.shift();
      lastStart = budgetNow();
      running++;
      Promise.resolve().then(job).then(resolve, reject).finally(() => { running--; pump(); });
      pump();
    }

    function setResearchConcurrency(value) {
      if (!validConcurrency(value)) throw new RangeError("researchConcurrency");
      workers = value;
      pump();
    }

    const TRANSIENT = {
      network: 60000,
      timeout: 5 * 60000,
      observation_busy: 5000,
      observation_unavailable: 60000
    };

    function verify(value, rules) {
      if (!transport) return Promise.resolve({ status: "unverified", ttl: tenMinutes });
      if (!eligible(value)) return Promise.resolve({ status: "unverified" });
      if (queue.length >= 64) return Promise.resolve({ status: "unverified", retryAt: now() + 30000 });
      return new Promise((resolve, reject) => {
        queue.push({ job: () => inspect(value, rules), resolve, reject });
        pump();
      });
    }

    async function inspect(value, rules) {
      const budget = 8000;
      const deadline = budgetNow() + budget;
      const signal = AbortSignal.timeout(budget);
      budgets.set(signal, { deadline, now: budgetNow });
      try {
        const result = await runInspect(value, rules, signal, deadline);
        if ((result?.status === "positive" || result?.status === "negative") &&
            budgetExpired(signal, deadline, budgetNow)) {
          return { status: "unverified", retryAt: now() + TRANSIENT.timeout };
        }
        return result;
      } finally {
        budgets.delete(signal);
      }
    }

    async function runInspect(value, rules, signal, deadline) {
      const positive = { status: "positive", reason: "external_server", ttl: 30 * oneDay };
      const negative = { status: "negative", ttl: oneDay };
      const unavailable = { status: "unverified", ttl: tenMinutes };
      const helpers = globalThis.LFilterAcquisition.helpers;
      try {
        let url = value;
        let response;
        for (let hop = 0; hop <= 5; hop++) {
          checkBudget(signal, deadline, budgetNow);
          if (!eligible(url) || !ruleAllowed(url, rules)) return unavailable;
          response = await transport(url, { signal, type: "html", limit: htmlLimit });
          checkBudget(signal, deadline, budgetNow);
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          if (!response.location) return unavailable;
          const destination = helpers.destination(response.location, url);
          if (!destination || hop === 5 || !ruleAllowed(destination, rules)) return unavailable;
          if (lineMatch(destination, rules)) return positive;
          // 転送 URL 自体が陽性でないだけでは、転送先本文の陰性は確定しない。
          // 次のループでクロール対象外と判定した場合は未検証のまま返す。
          url = destination;
        }
        if ([404, 410].includes(response.status)) return negative;
        if (response.status === 429 || response.status >= 500) {
          const hinted = response.status === 429 || response.status === 503
            ? helpers.retryAfter(response.retryAfter, now()) : 0;
          return {
            status: "unverified",
            retryAt: Math.min(now() + 60 * 60000, Math.max(now() + 60000, hinted || 0))
          };
        }
        if (response.status !== 200 || response.mime !== "text/html" ||
            typeof response.text !== "string" || response.text.length > htmlLimit) return unavailable;
        const currentPage = new URL(url);
        currentPage.hash = "";
        const htmlTargets = (helpers.htmlRedirects?.(response.text, url, htmlLimit) || [])
          .filter((target) => {
            if (!target) return false;
            try {
              const page = new URL(target, url);
              page.hash = "";
              return page.href !== currentPage.href;
            } catch {
              // 自己参照と確認できない抽出値で、確定陰性にはしない。
              return true;
            }
          });
        if (htmlTargets.some((target) => lineMatch(target, rules))) return positive;
        const tree = globalThis.LFilterVendor.parse(response.text);
        const html = globalThis.LFilterHTML;
        const HTML_NS = "http://www.w3.org/1999/xhtml";
        let baseUrl = url;
        let baseUnusable = false;
        for (const node of html.visibleNodes(tree, ignoredHTML, { checkHidden: false })) {
          if (node.tagName !== "base" || (node.namespaceURI && node.namespaceURI !== HTML_NS)) continue;
          const href = node.attrs?.find((a) => a.name === "href");
          if (!href) continue;
          try {
            const u = new URL(href.value, url);
            if (u.protocol !== "data:" && u.protocol !== "javascript:") {
              baseUrl = u.href;
              baseUnusable = !/^https?:$/.test(u.protocol) || Boolean(u.username || u.password);
            }
          } catch { /* 最初の href が不正なら取得 URL を使う。後続の base は見ない。 */ }
          break;
        }
        const images = new Set();
        // 静的転送先は追跡しない。陽性根拠がなければ未検証として返す。
        let incomplete = htmlTargets.length > 0 || baseUnusable;
        for (const node of html.visibleNodes(tree, ignoredHTML)) {
          for (const a of node.attrs || []) {
            const hyperlink = a.name === "href" && (node.tagName === "a" || node.tagName === "area");
            const dataLink = a.name === "data-url" || a.name === "data-href";
            if (!hyperlink && !dataLink) continue;
            if (lineMatch(html.absolute(a.value, baseUrl), rules) ||
                (dataLink && baseUrl !== url && lineMatch(html.absolute(a.value, url), rules))) {
              return positive;
            }
          }
          if (node.tagName !== "img") continue;
          const src = html.attr(node, "src");
          if (src && /qr|line|ライン/i.test([src, html.attr(node, "alt"), html.attr(node, "title")].join(" "))) {
            const candidate = html.absolute(src, baseUrl);
            if (!candidate) incomplete = true;
            else if (images.has(candidate)) continue;
            else if (images.size === 3) incomplete = true;
            else images.add(candidate);
          }
        }
        let transientAt = 0;
        for (const image of images) {
          try {
            let imageUrl = image;
            let res;
            for (let hop = 0; hop < 4 && eligible(imageUrl) && ruleAllowed(imageUrl, rules); hop++) {
              res = await transport(imageUrl, { signal, type: "image", limit: 1024 * 1024 });
              if (![301, 302, 303, 307, 308].includes(res.status) || !res.location) break;
              imageUrl = helpers.destination(res.location, imageUrl);
            }
            if (res?.status === 429 || res?.status >= 500) {
              const hinted = res.status === 429 || res.status === 503
                ? helpers.retryAfter(res.retryAfter, now()) : 0;
              transientAt = Math.max(transientAt,
                Math.min(now() + 60 * 60000, Math.max(now() + 60000, hinted || 0)));
              incomplete = true;
              continue;
            }
            if (res?.status !== 200 || !res.bytes || res.bytes.length > 1024 * 1024) { incomplete = true; continue; }
            const decoded = await readQR(res.bytes, res.mime, signal);
            if (!decoded) { incomplete = true; continue; }
            if (decoded.texts.some((text) => lineMatch(text, rules))) return positive;
            if (decoded.incomplete) incomplete = true;
          } catch (error) {
            if (error?.message === "timeout" || error?.name === "TimeoutError" ||
                error?.name === "AbortError" || signal.aborted) {
              transientAt = Math.max(transientAt, now() + TRANSIENT.timeout);
              incomplete = true;
              break;
            }
            const transient = TRANSIENT[error?.message];
            if (transient) transientAt = Math.max(transientAt, now() + transient);
            incomplete = true;
          }
        }
        if (!incomplete) return negative;
        return transientAt ? { status: "unverified", retryAt: transientAt } : unavailable;
      } catch (error) {
        if (error?.message === "timeout" || error?.name === "TimeoutError" ||
            error?.name === "AbortError" || budgetExpired(signal, deadline, budgetNow)) {
          return { status: "unverified", retryAt: now() + TRANSIENT.timeout };
        }
        const transient = TRANSIENT[error?.message];
        return transient ? { status: "unverified", retryAt: now() + transient } : unavailable;
      }
    }

    return { verify, setResearchConcurrency };
  }

  globalThis.LFilterExternal = { create, eligible };
})();
