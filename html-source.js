"use strict";

(() => {
  const attr = (node, name) => node.attrs?.find((item) => item.name === name)?.value;
  const contentTagsIgnored = new Set(["script", "style", "template", "noscript"]);
  const layoutTags = new Set(["nav", "aside", "footer"]);
  const tagsIgnored = new Set([...contentTagsIgnored, ...layoutTags]);
  const blocks = new Set(["p", "li", "div", "blockquote", "section", "h1", "h2", "h3", "h4", "br"]);

  function* nodes(root) {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      yield node;
      for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
  }

  function absolute(value, base) {
    try {
      const url = new URL(value, base);
      return /^(https?:)$/.test(url.protocol) && !url.username && !url.password ? url.href : "";
    } catch { return ""; }
  }

  function* visibleWalk(root, ignoredTags, { allowRootTag = false, checkHidden = true } = {}) {
    const stack = [{ node: root, leave: false }];
    while (stack.length) {
      const item = stack.pop();
      const { node, leave } = item;
      if (leave) {
        yield item;
        continue;
      }

      const exemptTag = allowRootTag && node === root && layoutTags.has(node.tagName);
      if (!exemptTag && ignoredTags.has(node.tagName)) continue;
      if (checkHidden) {
        const hidden = attr(node, "hidden");
        if (attr(node, "inert") !== undefined ||
            (hidden !== undefined && hidden.toLowerCase() !== "until-found")) continue;
      }

      yield item;
      stack.push({ node, leave: true });
      for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) {
        stack.push({ node: node.childNodes[i], leave: false });
      }
    }
  }

  function* visibleNodes(root, ignoredTags, options) {
    for (const { node, leave } of visibleWalk(root, ignoredTags, options)) {
      if (!leave) yield node;
    }
  }

  function evidence(root, base, options) {
    const D = globalThis.LFilterDetector;
    const parts = [];
    const links = [];
    const open = new Map();
    let length = 0;
    let last = "";

    const append = (value) => {
      if (!value.length) return;
      parts.push(value);
      length += value.length;
      last = value.at(-1);
    };

    // 取得側が本文のバイト数を制限する。ここでは検出窓の上限で走査を打ち切らない。
    for (const { node, leave } of visibleWalk(root, tagsIgnored, options)) {
      if (!leave) {
        if (node.nodeName === "#text") {
          append(node.value);
          continue;
        }
        if (node.tagName === "a" || node.tagName === "area") {
          const value = attr(node, "href");
          const href = value ? absolute(value, base) : "";
          if (href) open.set(node, { start: length, href });
        }
        continue;
      }

      const link = open.get(node);
      if (link) {
        open.delete(node);
        if (link.start === length) append("\uFFFC");
        links.push({ ...link, end: length });
      }
      if (blocks.has(node.tagName) && length && last !== "\n") append("\n");
    }

    links.sort((a, b) => a.start - b.start || a.end - b.end);
    return D.windows(parts.join(""), links);
  }

  function parseNote(html, url, kind) {
    const D = globalThis.LFilterDetector;
    const tree = globalThis.LFilterVendor.parse(html);
    if (kind === "article") {
      const expected = new URL(url);
      for (const node of nodes(tree)) {
        if (node.tagName !== "link" || attr(node, "rel")?.toLowerCase() !== "canonical") continue;
        const href = attr(node, "href");
        const canonical = href && absolute(href, url);
        const actual = canonical ? new URL(canonical) : null;
        if (actual?.origin !== expected.origin ||
            actual.pathname.toLowerCase().replace(/\/$/, "") !== expected.pathname) {
          throw new Error("note_owner_conflict");
        }
      }
      for (const node of visibleNodes(tree, contentTagsIgnored)) {
        if (attr(node, "data-name") === "body") {
          return evidence(node, url, { allowRootTag: true });
        }
      }
      return null;
    }

    const result = [];
    let description = "";
    let profileFound = false;
    for (const node of visibleNodes(tree, contentTagsIgnored)) {
      const name = attr(node, "data-name");
      if (name === "profile" || name === "profile-description" || name === "creator-profile") {
        profileFound = true;
        for (const item of evidence(node, url, { allowRootTag: true })) {
          result.push(item);
        }
      }
    }
    // メタ説明の探索範囲は従来どおり。プロフィール要素がなくても利用する。
    for (const node of visibleNodes(tree, tagsIgnored)) {
      if (node.tagName === "meta" &&
          (attr(node, "name") === "description" || attr(node, "property") === "og:description")) {
        description ||= attr(node, "content") || "";
      }
    }

    // JSON-LD は表示ノードではなくメタデータなので、可視走査とは別に読む。
    // template/noscript 内のデータは採用しない。
    const sameAs = new Set();
    const ignoredMetadata = new Set(["template", "noscript"]);
    let sameAsIncomplete = false;
    for (const node of visibleNodes(tree, ignoredMetadata)) {
      if (node.tagName !== "script" || attr(node, "type") !== "application/ld+json") continue;
      try {
        const data = JSON.parse((node.childNodes || []).map((child) => child.value || "").join(""));
        const people = Array.isArray(data) ? data :
          Array.isArray(data?.["@graph"]) ? data["@graph"] : [data];
        for (const entry of people) {
          const item = entry?.["@type"] === "ProfilePage" ? entry.mainEntity : entry;
          if (item?.["@type"] !== "Person") continue;
          if (typeof item.description === "string") description = item.description;
          for (const value of Array.isArray(item.sameAs) ? item.sameAs : [item.sameAs]) {
            if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) continue;
            const href = absolute(value);
            if (!href || sameAs.has(href)) continue;
            if (href.length > D.LIMIT.url || sameAs.size >= D.LIMIT.links) {
              sameAsIncomplete = true;
              continue;
            }
            sameAs.add(href);
          }
        }
      } catch { /* malformed structured data */ }
    }

    if (description) {
      for (const item of D.unlinkedWindows(description)) result.push(item);
    }
    for (const href of sameAs) result.push(D.linkEvidence(href));
    // 説明文は VIA に使えるが、プロフィールのリンク欄を確認した証拠ではない。
    if (sameAsIncomplete || (!profileFound && sameAs.size === 0)) result.push(null);
    return result;
  }

  globalThis.LFilterHTML = { parseNote, evidence, nodes, visibleNodes, attr, absolute };
})();
