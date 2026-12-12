"use strict";

(function (root) {
  const LIMIT = Object.freeze({
    url: 4096, keyword: 128, text: 16000, links: 128, decode: 3,
    near: 250, noteNear: 150, scanDelay: 180, routePoll: 600,
    researchConcurrencyMin: 1, researchConcurrencyMax: 20,
    followingBatchLimit: 100, youtubeChannelBatchLimit: 5
  });
  const PLATFORMS = Object.freeze({
    youtube: Object.freeze({ name: "YouTube", enabled: "enableYoutube", auto: "autoYoutube" }),
    x: Object.freeze({ name: "X", enabled: "enableX", auto: "autoX" }),
    note: Object.freeze({ name: "note", enabled: "enableNote", auto: "autoNote" })
  });
  const RULE_FIELDS = Object.freeze(["customDomains", "customExcludedLinks", "customKeywords"]);
  const DEFAULTS = Object.freeze({
    enabled: true, enableYoutube: true, enableX: true, enableNote: true,
    autoYoutube: false, autoX: false, autoNote: false, debugMode: false,
    xBlacklistAction: "hide", xWhitelistFollowing: false, youtubeWhitelistChannels: false,
    youtubeApiKey: "", checkComments: false, researchConcurrency: 8,
    customDomains: Object.freeze([]), customExcludedLinks: Object.freeze([]),
    customKeywords: Object.freeze([])
  });
  const LINE_FAMILY = ["line.me", "lin.ee", "line.naver.jp"];
  const DIRECT_PROVIDERS = [
    "lstep.app", "linestep.net",
    "s.lmes.jp", "step.lme.jp", "autosns.app", "autosns.jp", "utage-system.com"
  ];
  const OFFICIAL = ["store.line.me", "help.line.me", "developers.line.biz", "news.line.me"];
  const LINE_SHOP_PATH = /^\/(?:(?:S\/(?:sticker|emoji|theme)|R\/shop)(?:\/|$)|R\/nv\/(?:stickerShop|commerce)\/?$)/;
  const DANGEROUS = new Set(["__proto__", "prototype", "constructor"]);
  const SHORT_HOSTS = new Set(["t.co", "bit.ly", "tinyurl.com"]);
  const LINK_LABELS = /^(?:line|url|link|website|profile|instagram|twitter|x)$/i;
  const LINK_DECORATION = String.raw`(?:[▶▷►→⇒↓※★☆◆◇■□●○・•\p{Extended_Pictographic}\uFE0E\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3)`;
  const LEADING_DECORATION = new RegExp("^(?:[(\\[{]|" + LINK_DECORATION + ")+", "u");
  const INNER_DECORATION = new RegExp(LINK_DECORATION, "u");
  const LINK_LABEL = new RegExp(String.raw`^([\p{L}\p{M}\p{N}_-]+)(?::|${LINK_DECORATION})*(?=https?://)`, "iu");
  const YOUTUBE_CHANNEL_TAB = /\/(?:featured|videos|shorts|streams|playlists|about|community|posts|search)\/?$/;
  const NOTE_CREATOR = /^[a-z0-9_]{3,16}$/;
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const nfk = (value) => value.normalize("NFKC");
  const fold = (value) => nfk(value).toLowerCase();
  const keywordText = (value) => fold(value).replace(/[\t \u3000]+/g, "");
  const hostIs = (host, suffix) => host === suffix || host.endsWith("." + suffix);
  const record = (value) => value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const validResearchConcurrency = (value) => Number.isInteger(value) &&
    value >= LIMIT.researchConcurrencyMin && value <= LIMIT.researchConcurrencyMax;
  const validXBlacklistAction = (value) =>
    value === "hide" || value === "mute" || value === "block";

  function decodeOnce(s) {
    try { return decodeURIComponent(s); } catch {
      // 不正なバイトは残し、独立して妥当な UTF-8 シーケンスだけ戻す。
      return s.replace(/%[fF][0-4](?:%[89aAbB][0-9a-fA-F]){3}|%[eE][0-9a-fA-F](?:%[89aAbB][0-9a-fA-F]){2}|%[cCdD][0-9a-fA-F]%[89aAbB][0-9a-fA-F]|%[0-7][0-9a-fA-F]/g,
        (part) => {
          try { return decodeURIComponent(part); } catch { return part; }
        });
    }
  }

  function decode(value, max = LIMIT.decode) {
    let current = nfk(value);
    for (let i = 0; i < Math.min(max, LIMIT.decode); i++) {
      const next = nfk(decodeOnce(current));
      if (next === current) break;
      current = next;
    }
    return current;
  }

  function hostValid(host) {
    const labels = host.split(".");
    return host.length <= 253 && labels.length >= 2 &&
      /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(labels.at(-1)) &&
      labels.every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s));
  }

  function readURL(input, budget = LIMIT.decode) {
    if (typeof input !== "string" || input.length > LIMIT.url) return null;
    let value = nfk(input.trim());
    for (;;) {
      if (!value || value.length > LIMIT.url || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return null;
      let source = null;
      let bare = false;
      if (/^https?:\/\//i.test(value)) source = value;
      else if (value.startsWith("//")) source = "https:" + value;
      else if (/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+\.?(?::\d+)?(?:[/?#]|$)/u.test(value)) {
        source = "https://" + value;
        bare = true;
      }
      if (source) {
        // 空 userinfo や、スキームの直後に余分なスラッシュがある表記も拒否。
        const authority = /^https?:\/\/([^/?#]+)/i.exec(source)?.[1];
        if (!authority || authority.includes("@")) return null;
        try {
          const url = new URL(source);
          const host = url.hostname.toLowerCase().replace(/\.$/, "");
          return hostValid(host) ? { url, host, bare, budget, raw: value } : null;
        } catch { return null; }
      }
      if (budget <= 0) return null;
      const next = nfk(decodeOnce(value));
      if (next === value) return null;
      value = next;
      budget--;
    }
  }

  function pathOf(entry) {
    return decode(entry.url.pathname, entry.budget);
  }

  function redirectParam(entry) {
    const h = entry.host;
    const p = entry.url.pathname;
    if (entry.bare || entry.url.port) return null;
    if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(h) && p === "/redirect") return ["q"];
    if (["google.com", "www.google.com"].includes(h) && p === "/url") return ["url", "q"];
    if (["facebook.com", "www.facebook.com", "l.facebook.com", "lm.facebook.com"].includes(h) && p === "/l.php") return ["u"];
    return null;
  }

  function chainFor(value) {
    // トップレベルは実リンクのみ。設定入力やリダイレクト引数の解析とは分ける。
    if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return [];
    let entry = readURL(value);
    const chain = [];
    for (let i = 0; entry && i < 4; i++) {
      chain.push({
        host: entry.host, port: entry.url.port, pathname: entry.url.pathname,
        path: pathOf(entry), url: entry.url.href
      });
      const params = redirectParam(entry);
      if (!params) break;
      // URLSearchParams による暗黙のデコードを避け、同じ予算を引き継ぐ。
      const pairs = entry.url.search.slice(1).split("&").map((part) => {
        const index = part.indexOf("=");
        return index < 0 ? ["", ""] : [part.slice(0, index), part.slice(index + 1)];
      });
      let next = null;
      for (const name of params) {
        const matches = pairs.filter(([key]) => key === name);
        if (matches.length !== 1) continue;
        const target = readURL(matches[0][1], entry.budget);
        if (target && !target.bare && /^https?:\/\//i.test(target.raw)) {
          next = target;
          break;
        }
      }
      entry = next;
    }
    return chain;
  }

  function canonicalRule(input) {
    const entry = readURL(input);
    if (!entry || entry.url.port || entry.url.search || entry.url.hash ||
        /[?#]/.test(entry.raw)) return null;
    const { host, url } = entry;
    if (url.pathname === "/") return { value: host, host, path: null };
    return { value: `https://${host}${url.pathname}`, host, path: pathOf(entry) };
  }

  function cleanRule(field, input) {
    if (!RULE_FIELDS.includes(field) || typeof input !== "string") return null;
    if (field !== "customKeywords") return canonicalRule(input)?.value ?? null;
    if (input.length > LIMIT.keyword || /[\r\n\u0000-\u001f\u007f]/.test(input)) return null;
    const value = fold(input.trim());
    return [...keywordText(value)].length >= 2 && value.length <= LIMIT.keyword ? value : null;
  }

  const pathKey = (p) => /[^/]\/$/u.test(p) ? p.slice(0, -1) : p;

  function compile(settings = DEFAULTS) {
    function urls(field) {
      const domains = new Set();
      const paths = new Map();
      for (const value of settings[field] || []) {
        const rule = canonicalRule(value);
        if (!rule) continue;
        if (rule.path === null) domains.add(rule.host);
        else {
          if (!paths.has(rule.host)) paths.set(rule.host, new Set());
          paths.get(rule.host).add(pathKey(rule.path));
        }
      }
      return { domains, paths };
    }
    return {
      positive: urls("customDomains"),
      excluded: urls("customExcludedLinks"),
      customWords: [...new Set((settings.customKeywords || [])
        .map((s) => cleanRule("customKeywords", s)).filter(Boolean).map(keywordText))]
    };
  }

  function matchesRule(entry, rules) {
    let h = entry.host;
    for (;;) {
      if (rules.domains.has(h)) return true;
      const dot = h.indexOf(".");
      if (dot < 0) break;
      h = h.slice(dot + 1);
    }
    // ホストは完全一致。パスは比較用の末尾スラッシュ正規化後に完全一致。
    // クエリとフラグメントは照合に使わない。
    return rules.paths.get(entry.host)?.has(pathKey(entry.path)) === true;
  }

  function fixedExclusion({ host, path }) {
    return OFFICIAL.some((h) => hostIs(host, h)) ||
      (host === "line.me" && LINE_SHOP_PATH.test(path));
  }

  function allowedLineURL({ host, port, pathname, path }) {
    if (port) return false;
    // デコードで追加された区切りを、元の URL のパス境界に昇格させない。
    const segments = path.split("/");
    if (segments.length !== pathname.split("/").length ||
        /[\s\\\p{Cc}\p{Cf}]/u.test(path) ||
        segments.some(segment => segment === "." || segment === "..")) return false;

    switch (host) {
      case "line.me":
        return /^\/(?:(?:R\/)?ti\/(?:p|g2|g)|R\/oaMessage)\/[^/]+\/?$/.test(path);
      case "openchat.line.me":
        return /^\/jp\/cover\/[^/]+\/?$/.test(path);
      case "liff.line.me":
        return /^\/[^/]+(?:\/[^/]+)*\/?$/.test(path);
      case "lin.ee":
        return /^\/[A-Za-z0-9_-]+\/?$/.test(path);
      default:
        return false;
    }
  }

  function hardExcludedChain(chain, rules) {
    return chain.some(entry => fixedExclusion(entry) || matchesRule(entry, rules.excluded));
  }

  // 既定の許可表外 LINE URL や解析不能な URL は、ここでは強制除外としない。
  function ruleExcluded(href, rules = compile()) {
    return hardExcludedChain(chainFor(href), rules);
  }

  function classifyChain(chain, rules) {
    if (hardExcludedChain(chain, rules)) {
      return "excluded";
    }
    if (chain.some(entry => matchesRule(entry, rules.positive))) return "custom_link";

    let direct = false;
    for (const entry of chain) {
      if (LINE_FAMILY.some(domain => hostIs(entry.host, domain))) {
        if (!allowedLineURL(entry)) return "excluded";
        direct = true;
      } else if (DIRECT_PROVIDERS.some(domain => hostIs(entry.host, domain))) {
        direct = true;
      }
    }
    return direct ? "direct" : null;
  }

  function mask(text, ranges, fill = " ") {
    let cursor = 0;
    const chunks = [];
    for (const [start, end] of ranges.slice().sort((a, b) => a[0] - b[0])) {
      if (end <= cursor) continue;
      if (start > cursor) chunks.push(text.slice(cursor, start));
      chunks.push(fill.repeat(end - Math.max(cursor, start)));
      cursor = end;
    }
    return chunks.join("") + text.slice(cursor);
  }

  // リンク境界ごとに正規化し、UTF-16 オフセットを変換する。
  // ここでは窓のサイズ上限を適用しない。
  function normalizeParts(text, links) {
    const parts = [];
    const normalizedLinks = [];
    let cursor = 0;
    let length = 0;
    for (const link of links) {
      if (!record(link) || !Number.isInteger(link.start) || !Number.isInteger(link.end) ||
          link.start < cursor || link.end <= link.start || link.end > text.length ||
          typeof link.href !== "string" || link.href.length > LIMIT.url) return null;
      const before = nfk(text.slice(cursor, link.start));
      const label = nfk(text.slice(link.start, link.end));
      parts.push(before, label);
      length += before.length;
      normalizedLinks.push({ start: length, end: length + label.length, href: link.href });
      length += label.length;
      cursor = link.end;
    }
    parts.push(nfk(text.slice(cursor)));
    return { text: parts.join(""), links: normalizedLinks };
  }

  function normalizeEvidence(evidence) {
    if (typeof evidence === "string") evidence = { text: evidence, links: [] };
    if (!record(evidence) || typeof evidence.text !== "string" || evidence.text.length > LIMIT.text ||
        !Array.isArray(evidence.links) || evidence.links.length > LIMIT.links) return null;
    const normalized = normalizeParts(evidence.text, evidence.links);
    return normalized && normalized.text.length <= LIMIT.text ? normalized : null;
  }

  function validEvidence(evidence) {
    return normalizeEvidence(evidence) !== null;
  }

  function unlinkedWindows(text) {
    if (typeof text !== "string") return [null];
    const normalized = nfk(text);
    const result = [];
    const step = LIMIT.text - 2 * LIMIT.near;
    for (let start = 0; ; start += step) {
      result.push({ text: normalized.slice(start, start + LIMIT.text), links: [] });
      if (start + LIMIT.text >= normalized.length) return result;
    }
  }

  function windows(text, links) {
    if (typeof text !== "string" || !Array.isArray(links)) return [null];
    const accepted = [];
    let incomplete = false;
    for (const link of links) {
      if (!record(link) || !Number.isInteger(link.start) || !Number.isInteger(link.end) ||
          link.start < (accepted.at(-1)?.end ?? 0) ||
          link.end <= link.start || link.end > text.length ||
          typeof link.href !== "string" || link.href.length > LIMIT.url) {
        incomplete = true;
        continue;
      }
      accepted.push(link);
    }

    const normalized = normalizeParts(text, accepted);
    const source = normalized.text;
    const spans = normalized.links;
    const result = incomplete ? [null] : [];
    const maxLabel = LIMIT.text - 2 * LIMIT.near;
    if (source.length <= LIMIT.text && spans.length <= LIMIT.links &&
        spans.every(({ start, end }) => end - start <= maxLabel)) {
      result.push(normalized);
      return result;
    }

    // 別のリンクの表示名は、当該リンクの近傍語に流用しない。
    // 特に、別窓の除外リンクの表示名を未リンク本文として復活させない。
    const context = mask(source, spans.map(({ start, end }) => [start, end]));
    // 窓で URL の途中を切り出す前に、近傍語用のマスクを適用する。
    const keywordContext = maskKeywordContext(source, spans);
    for (const { start, end, href } of spans) {
      const before = keywordContext.slice(Math.max(0, start - LIMIT.near), start);
      const after = keywordContext.slice(end, end + LIMIT.near);
      const label = end - start > maxLabel ? "\uFFFC" : source.slice(start, end);
      result.push({
        text: before + label + after,
        links: [{ start: before.length, end: before.length + label.length, href }]
      });
    }
    // 公開 API の証拠形式を維持する。リンクなしの構造化証拠は陽性にならない。
    result.push(...unlinkedWindows(context));
    return result;
  }

  function hasUncoveredURLs(text, covers, rules = compile()) {
    if (typeof text !== "string" || !Array.isArray(covers)) return true;

    // URL facet と media facet は重なり得るため、非重複リンクを前提とする
    // normalizeParts は使わない。各境界の正規化後オフセットを一度だけ求める。
    const boundaries = new Set([0, text.length]);
    for (const cover of covers) {
      if (!record(cover) || !Number.isSafeInteger(cover.start) ||
          !Number.isSafeInteger(cover.end) || cover.start < 0 ||
          cover.end <= cover.start || cover.end > text.length) return true;
      boundaries.add(cover.start);
      boundaries.add(cover.end);
    }

    const offsets = new Map();
    const parts = [];
    let previous = 0;
    let length = 0;
    for (const boundary of [...boundaries].sort((a, b) => a - b)) {
      const part = nfk(text.slice(previous, boundary));
      parts.push(part);
      length += part.length;
      offsets.set(boundary, length);
      previous = boundary;
    }
    const normalized = parts.join("");

    const endsByStart = new Map();
    for (const cover of covers) {
      const start = offsets.get(cover.start);
      const end = offsets.get(cover.end);
      if (!endsByStart.has(start)) endsByStart.set(start, new Set());
      endsByStart.get(start).add(end);
    }

    const urlChar = /^[A-Za-z0-9._~:\/?#\[\]@!$&'()*+,;=%-]/;
    for (const candidate of textCandidates(normalized)) {
      const chain = chainFor(candidate.href);
      if (!chain.length || classifyChain(chain, rules) === "excluded") continue;

      let covered = false;
      for (const end of endsByStart.get(candidate.start) ?? []) {
        const suffix = normalized.slice(end, candidate.end);
        const trailingPunct = /^[)\]}.,!?;:]+(?:[^\x21-\x7e]|$)/u.test(suffix);
        if (end >= candidate.end ||
            (end > candidate.start &&
             (!urlChar.test(suffix) || trailingPunct) &&
             chainFor(normalized.slice(candidate.start, end)).length > 0)) {
          covered = true;
          break;
        }
      }
      if (!covered) return true;
    }
    return false;
  }

  // 装飾が authority 内にあり、同じ authority に @ があるか。
  function ambiguousAuthority(text, start, decorationStart) {
    let end = start;
    let hasAt = false;
    while (end < text.length && !"/?#".includes(text[end])) {
      if (text[end] === "@") hasAt = true;
      end++;
    }
    return decorationStart < end && hasAt;
  }

  // 最初の装飾で区切った後の範囲に対して、通常抽出とマスクで共有する。
  function urlRightEdge(left, maskOnly) {
    const excess = Object.fromEntries([["(", ")"], ["[", "]"], ["{", "}"]]
      .map(([opening, closing]) => [closing, left.split(closing).length - left.split(opening).length]));
    let end = left.length;
    while (end > 0) {
      if (left.endsWith("…", end) || left.endsWith("...", end)) {
        return maskOnly ? end : 0;
      }
      const last = left[end - 1];
      if (/[.,;!?]/.test(last)) { end--; continue; }
      if (excess[last] > 0) { excess[last]--; end--; continue; }
      break;
    }
    return end;
  }

  function appendURLMaskRanges(token, offset, result, schemes, decorations) {
    schemes.lastIndex = 0;
    let scheme;
    while ((scheme = schemes.exec(token)) !== null) {
      const start = scheme.index;
      const authorityStart = schemes.lastIndex;
      decorations.lastIndex = authorityStart;
      const decoration = decorations.exec(token);
      if (decoration && ambiguousAuthority(token, authorityStart, decoration.index)) {
        result.push({ start: offset + start, end: offset + token.length });
        break;
      }

      const end = urlRightEdge(token.slice(start, decoration?.index ?? token.length), true);
      if (end > 0) result.push({ start: offset + start, end: offset + start + end });
      if (!decoration) break;

      // 右端トリムの結果ではなく、装飾の直後から次のスキームを探す。
      schemes.lastIndex = decoration.index + decoration[0].length;
    }
  }

  function textCandidates(text, { maskOnly = false } = {}) {
    const result = [];
    const schemes = maskOnly ? /https?:\/\//gi : null;
    const decorations = maskOnly ? new RegExp(INNER_DECORATION.source, "gu") : null;
    for (const match of text.matchAll(/[^\s<>"'`、。！？「」『』【】]+/gu)) {
      const original = match[0];
      if (maskOnly) {
        appendURLMaskRanges(original, match.index, result, schemes, decorations);
        continue;
      }
      // 「👉(」「(👉」を同じ前置トークンとして扱う。
      // 装飾だけを取った結果を、任意のスキームや裸ドメインへ昇格させない。
      let left = original.replace(/^[(\[{]+/, "");
      const withoutDecoration = left.replace(LEADING_DECORATION, "");
      // ラベルなしの区切りは、装飾の直後にある単独コロンだけを認める。
      // トークンの途中から URL やラベルを探し直さない。
      const withoutSeparator = withoutDecoration.startsWith(":")
        ? withoutDecoration.slice(1).replace(LEADING_DECORATION, "")
        : withoutDecoration;
      const prefix = LINK_LABEL.exec(withoutDecoration);
      if (/^https?:\/\//i.test(withoutSeparator)) left = withoutSeparator;
      else if (prefix) {
        const label = prefix[1];
        const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(label);
        if (japanese || LINK_LABELS.test(label)) left = withoutDecoration.slice(prefix[0].length);
      }

      const scheme = /^https?:\/\//i.exec(left);
      if (!scheme) continue;
      // 前置部分の長さを、右端を切る前に確定する。
      // 位置は元の正規化済みトークンに対する UTF-16 オフセット。
      const start = match.index + original.length - left.length;
      const rest = left.slice(scheme[0].length);
      const decoration = INNER_DECORATION.exec(rest);
      if (decoration) {
        // userinfo 付きの authority を短くして別のホストへ読み替えない。
        if (ambiguousAuthority(rest, 0, decoration.index)) continue;
        left = left.slice(0, scheme[0].length + decoration.index);
      }

      const end = urlRightEdge(left, false);
      const href = left.slice(0, end);
      if (!/^https?:\/\/[^/?#]+/i.test(href)) continue;
      result.push({ start, end: start + href.length, href });
    }
    return result;
  }

  function maskKeywordContext(text, links) {
    // 空白では keywordText() がマスクの両側を連結してしまう。
    // キーワードに登録できない区切りで、UTF-16 オフセットを維持する。
    const boundary = "\u0000";
    const linkMasked = mask(text, links.map(({ start, end }) => [start, end]), boundary);
    // トークン走査時だけ、マスク済み範囲を区切りの空白として扱う。
    const scanText = linkMasked.replace(/\u0000/g, " ");
    const ranges = textCandidates(scanText, { maskOnly: true })
      .map(({ start, end }) => [start, end]);
    return mask(linkMasked, ranges, boundary);
  }

  const unknown = () => ({ status: "unverified", reason: null });
  const positive = (reason) => ({ status: "positive", reason });

  // 取得元がリンク先として渡した値を、本文トークンとして再解析しない。
  function linkEvidence(href) {
    if (typeof href !== "string" || href.length > LIMIT.url || !/^https?:\/\//i.test(href)) return null;
    return { text: "\uFFFC", links: [{ start: 0, end: 1, href }] };
  }

  function evidenceCandidates(evidence, normalized) {
    return typeof evidence === "string" ? textCandidates(normalized.text) : normalized.links;
  }

  function detect(evidence, rules = compile(), site = "x", {
    ignoreShort = false, ignoredShortURLs, hardExcludedShortURLs
  } = {}) {
    const normalized = normalizeEvidence(evidence);
    if (!normalized) return unknown();
    const { text, links } = normalized;
    const usable = [];
    for (const candidate of evidenceCandidates(evidence, normalized)) {
      const chain = chainFor(candidate.href);
      if (!chain.length) continue;
      const reason = classifyChain(chain, rules);
      const last = chain.at(-1);
      if (reason === "excluded" ||
          (ignoreShort && SHORT_HOSTS.has(last.host)) ||
          hardExcludedShortURLs?.has(last.url) ||
          (ignoredShortURLs?.has(last.url) && reason !== "custom_link")) {
        continue;
      }
      usable.push({ ...candidate, reason });
    }

    for (const { reason } of usable) {
      if (reason) return positive(reason);
    }
    if (!usable.length || !rules.customWords.length) return unknown();

    const nearContext = maskKeywordContext(text, links);
    const width = site === "note" ? LIMIT.noteNear : LIMIT.near;
    for (const { start, end } of usable) {
      const before = keywordText(nearContext.slice(Math.max(0, start - width), start));
      const after = keywordText(nearContext.slice(end, end + width));
      if (rules.customWords.some((word) => before.includes(word) || after.includes(word))) {
        return positive("custom_keyword");
      }
    }
    return unknown();
  }

  function candidateURLs(evidence, rules = compile()) {
    const normalized = normalizeEvidence(evidence);
    if (!normalized) return [];
    const urls = new Set();
    for (const candidate of evidenceCandidates(evidence, normalized)) {
      const chain = chainFor(candidate.href);
      if (!chain.length || classifyChain(chain, rules) === "excluded") continue;
      urls.add(chain.at(-1).url);
    }
    return [...urls];
  }

  function siteFor(url) {
    try {
      const u = new URL(url);
      if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return null;
      if (hostIs(u.hostname, "youtube.com")) return "youtube";
      if (hostIs(u.hostname, "x.com") || hostIs(u.hostname, "twitter.com")) return "x";
      return u.hostname === "note.com" ? "note" : null;
    } catch { return null; }
  }

  function validKey(site, key) {
    if (typeof key !== "string" || key.length > 80 ||
        key.toLowerCase().split(":").some((part) => DANGEROUS.has(part))) return false;
    if (site === "youtube") return /^video:[A-Za-z0-9_-]{11}$|^\/channel\/UC[A-Za-z0-9_-]{22}$|^\/@[\p{L}\p{M}\p{N}_.-]{1,60}$/u.test(key) ||
      (/^name:[^\p{C}]+$/u.test(key) && key === fold(key));
    if (site === "x") return /^[a-z0-9_]{1,15}$/.test(key) || /^status:[0-9]{1,24}$/.test(key);
    if (site === "note") return /^[a-z0-9_]{1,64}$/.test(key);
    return false;
  }

  function enabled(settings, site) {
    return own(PLATFORMS, site) && settings.enabled && settings[PLATFORMS[site].enabled];
  }

  function youtubeVideoId(input) {
    if (typeof input !== "string" || !/^https?:\/\//i.test(input.trim())) return null;
    const entry = readURL(input);
    if (!entry || entry.url.port) return null;
    const { host, url } = entry;
    const idPattern = /^[A-Za-z0-9_-]{11}$/;
    if (host === "youtu.be") {
      return /^\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1] ?? null;
    }
    if (!hostIs(host, "youtube.com")) return null;
    if (url.pathname === "/watch" || url.pathname === "/watch/") {
      const ids = url.searchParams.getAll("v");
      return ids.length === 1 && idPattern.test(ids[0]) ? ids[0] : null;
    }
    return /^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1] ?? null;
  }

  function contextListText(code, label, options = {}) {
    const name = channelName(label);
    const subject = name ? `「${name}」` : "";
    const target = options?.bucket === "black" ? "「非表示」" :
      options?.bucket === "white" ? "「常に許可」" : "指定したリスト";
    const prep = options?.bucket === "black" || options?.bucket === "white" ? "へ" : "に";
    let text = null;
    switch (code) {
      case "ADDED":
        text = `${subject ? `${subject}を` : ""}${target}に追加しました。`;
        break;
      case "MOVED":
        text = `${subject ? `${subject}を` : ""}${target}${prep}移動しました。`;
        break;
      case "ALREADY":
        text = `${subject ? `${subject}は` : ""}${target}に登録済みです。`;
        break;
      case "INVALID":
        text = "このリンクはリスト登録の対象外です";
        break;
      case "VIDEO_CHANNEL_UNRESOLVED":
        text = "動画からチャンネルを特定できませんでした";
        break;
      case "HOST_PERMISSIONS_MISSING":
        text = "サイトへのアクセス許可がないため処理できません。ポップアップから許可を有効にしてください";
        break;
      case "RETRY_LATER":
        text = "通信または処理待ちが混み合っています。しばらくしてから再度お試しください";
        break;
      case "SAVE_FAILED":
        text = "リストの保存に失敗しました";
        break;
      default:
        return null;
    }
    if (options?.partial) {
      text += "（@ハンドルで登録済みの同一チャンネルがある場合は、ポップアップで整理してください）";
    }
    return text;
  }

  function listKey(site, input) {
    if (typeof input !== "string" || input.length > LIMIT.url) return null;
    let entry = input.trim();
    if (/^https?:\/\//i.test(entry)) {
      const parsed = readURL(entry);
      if (!parsed || siteFor(parsed.url.href) !== site) return null;
      entry = parsed.url.pathname.replace(/\/$/, "");
    }
    let key;
    if (site === "youtube") {
      key = entry.startsWith("@") ? "/" + entry : entry;
      if (/^\/(?:@[^/]+|channel\/[^/]+)\//.test(key)) key = key.replace(YOUTUBE_CHANNEL_TAB, "");
      if (key.startsWith("/@")) key = fold(decode(key));
      if (!key.startsWith("/@") && !key.startsWith("/channel/")) return null;
    } else if (site === "x") {
      key = /^\/?@?([a-z0-9_]{1,15})(?:\/status\/\d+)?$/i.exec(entry)?.[1]?.toLowerCase();
      if (key === "i") return null;
    } else if (site === "note") {
      key = /^\/?@?([a-z0-9_]{1,64})(?:\/n\/n[a-z0-9]+)?$/i.exec(entry)?.[1]?.toLowerCase();
      if (!NOTE_CREATOR.test(key || "")) return null;
    }
    return validKey(site, key) ? key : null;
  }

  function canMoveListKey(site, key, bucket) {
    if (!validKey(site, key) || !["white", "black"].includes(bucket) ||
        (site === "x" && key === "i") || (site === "note" && !listKey(site, key))) return false;
    // 手動登録と同様に YouTube のハンドルは候補にできる。
    // 確認済みの ID が取れた場合の正規化は background が担当する。
    return bucket === "white" || Boolean(listKey(site, key));
  }

  function creatorKeys(site, keys) {
    const unique = [...new Set(keys.filter((key) => validKey(site, key) && (
      site === "youtube" ? key.startsWith("/") : site === "x" ? !key.includes(":") && key !== "i" : true
    )))];
    if (site !== "youtube") return unique.length === 1 ? unique : [];
    const ids = unique.filter((key) => key.startsWith("/channel/"));
    const handles = unique.filter((key) => key.startsWith("/@"));
    return ids.length > 1 || handles.length > 1 ? [] : [...ids, ...handles];
  }

  function blacklistKey(site, keys) {
    const [key] = creatorKeys(site, keys);
    return site === "youtube" && !key?.startsWith("/channel/") ? null : key || null;
  }

  function channelName(value) {
    return typeof value === "string" ? value.slice(0, 500)
      .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069\s]+/gu, " ").trim().slice(0, 200) : "";
  }

  function xWhitelistFollowingEnabled(settings) {
    return Boolean(enabled(settings, "x") && settings?.xWhitelistFollowing === true);
  }

  function parseXPathHandle(input, pattern) {
    if (typeof input !== "string" || input.length > LIMIT.url) return null;
    const parsed = readURL(input);
    if (!parsed || siteFor(parsed.url.href) !== "x") return null;
    const raw = pattern.exec(parsed.url.pathname)?.[1];
    if (!raw) return null;
    const key = listKey("x", raw);
    return key && key === raw.toLowerCase() && validKey("x", key) ? key : null;
  }

  function parseXHandleUrl(input) {
    return parseXPathHandle(input, /^\/([A-Za-z0-9_]{1,15})\/?$/);
  }

  function parseXFollowingUrl(input) {
    return parseXPathHandle(input, /^\/([A-Za-z0-9_]{1,15})\/following\/?$/i);
  }

  function youtubeWhitelistChannelsEnabled(settings) {
    return Boolean(enabled(settings, "youtube") && settings?.youtubeWhitelistChannels === true);
  }

  function parseYoutubeChannelFeedUrl(input) {
    if (typeof input !== "string" || input.length > LIMIT.url) return false;
    const parsed = readURL(input);
    return Boolean(parsed && siteFor(parsed.url.href) === "youtube" &&
      parsed.url.origin === "https://www.youtube.com" &&
      parsed.url.pathname === "/feed/channels");
  }

  function parseYoutubeCreatorPath(input) {
    if (typeof input !== "string" || input.length > LIMIT.url) return null;
    const parsed = readURL(input);
    if (!parsed || siteFor(parsed.url.href) !== "youtube" ||
        parsed.url.origin !== "https://www.youtube.com") return null;
    const path = parsed.url.pathname.replace(/\/$/, "");
    if (!/^\/(?:channel\/UC[A-Za-z0-9_-]{22}|@[^/]+)$/u.test(path)) return null;
    const key = listKey("youtube", path);
    return key && creatorKeys("youtube", [key]).length === 1 ? key : null;
  }

  const api = Object.freeze({
    LIMIT, PLATFORMS, DEFAULTS, RULE_FIELDS, own, record, validResearchConcurrency, validXBlacklistAction, xWhitelistFollowingEnabled, parseXHandleUrl, parseXFollowingUrl, youtubeWhitelistChannelsEnabled, parseYoutubeChannelFeedUrl, parseYoutubeCreatorPath, decode, isShortHost: (host) => SHORT_HOSTS.has(host), canMoveListKey,
    cleanRule, compile, detect, candidateURLs, ruleExcluded, linkEvidence, validEvidence, windows, unlinkedWindows, hasUncoveredURLs, siteFor, validKey, enabled, listKey, creatorKeys, blacklistKey, channelName, youtubeVideoId, contextListText
  });
  if (typeof module === "object" && module && module.exports) module.exports = api;
  else root.LFilterDetector = api;
})(globalThis);
