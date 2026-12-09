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
  let contextInvalidated = false;
  let lastApiToast = 0;
  let youtubeNavigating = false;
  const feedbackSpec = SITE === "youtube" ? globalThis.LFilterYouTubeFeedback : null;
  const feedbackHolds = new Map();
  const feedback = feedbackSpec?.create({
    document, style: getComputedStyle, cardSelector: YOUTUBE_CARD, cardVideo: youtubeCardVideo, KeyboardEvent
  });

  function el(tag, className, text) {
    const element = document.createElement(tag);
    element.setAttribute(OWN, "1");
    element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  function showToast(message, entry, warning = true) {
    if (warning) console.warn("[LFilter]", message, entry ? JSON.stringify(entry) : "");
    if (!document.body) return;
    if (!toast?.isConnected) {
      toast = el("div", "sn-toast");
      toast.setAttribute("role", "status");
      document.body.append(toast);
    }
    toast.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast?.remove(), 4500);
  }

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
    if (!state || data.settingsRev !== state.settingsRev) {
      autoFailures.clear();
      remote = new WeakMap();
    }
    if (state?.rev !== data.rev) feedback?.cancel();
    state = data;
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
    if (sender.id === W.runtime.id && !sender.tab) {
      if (message?.type === "contextListMoved") {
        showToast("指定したリストに移動しました。", null, false);
        return false;
      }
      if (message?.type === "contextListFailed") {
        showToast(message.code === "INVALID" ? "このリンクはリスト登録の対象外です" :
          "リストの保存に失敗しました", null, false);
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
    if (changes.some((change) => {
      if (ownNode(change.target)) return false;
      if (change.attributeName === "class" || change.attributeName === "style")
        return Boolean(change.target.closest("article"));
      if (change.type !== "childList") return true;
      return [...change.addedNodes, ...change.removedNodes].some((node) => !ownNode(node));
    })) schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: [
      "href", "hidden", "aria-hidden", "aria-expanded", "open", "expanded",
      "is-active", "active", "video-id", "data-video-id", "lang",
      ...(SITE === "x" ? ["class", "style"] : [])
    ]
  });
  const routeTimer = setInterval(checkRoute, D.LIMIT.routePoll);
  addEventListener("popstate", checkRoute, listenerOptions);
  addEventListener("scroll", schedule, { ...listenerOptions, passive: true });
  if (SITE === "note" || SITE === "x") addEventListener("resize", schedule, { ...listenerOptions, passive: true });
  if (feedback) {
    for (const type of ["pointerdown", "keydown", "click", "contextmenu"]) {
      document.addEventListener(type, feedback.userInput, { ...listenerOptions, capture: true });
    }
    addEventListener("yt-navigate-start", () => {
      youtubeNavigating = true;
      feedback.cancel();
    }, listenerOptions);
    addEventListener("pagehide", () => feedback.cancel(), listenerOptions);
  }
  addEventListener("yt-navigate-finish", () => {
    youtubeNavigating = false;
    checkRoute();
    schedule();
  }, listenerOptions);
  addEventListener("pageshow", () => { youtubeNavigating = false; checkRoute(); refresh(); }, listenerOptions);
  addEventListener("focus", () => { checkRoute(); refresh(); }, listenerOptions);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) feedback?.cancel();
    else { checkRoute(); refresh(); }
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

  function diagnosticsFor(list, note) {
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
      const players = document.querySelectorAll("ytd-watch-flexy[video-id],ytd-reel-video-renderer[is-active],ytd-reel-video-renderer[active]");
      const cards = youtubeCardNodes();
      found = new Set([...players, ...cards]).size;
      textual = players.length;
      anchor = Boolean(document.querySelector("#movie_player")) ||
        [...document.querySelectorAll('a[href*="/watch?v="],a[href^="/shorts/"]')].some(videoId);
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
    const seen = feedback ? maintainFeedbackHolds() : new Set();
    const held = new Set(seen);
    const feedbackNodes = new Set();
    const note = SITE === "note" ? noteCandidates() : null;
    const visible = targets(note);
    diagnosticsFor(visible, note);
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
  }

  refresh();
})();
