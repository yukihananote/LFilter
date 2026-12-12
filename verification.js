"use strict";

(() => {
  const D = globalThis.LFilterDetector;
  const RULE_ENGINE_VERSION = 21;
  const QR_DECODER_VERSION = 2;
  const DAY = 86400000;
  const RETRY = 5000;
  const CHANNEL_IDENTITY_NEGATIVE_TTL = 30000;
  const YOUTUBE_EXTERNAL_BUDGET = 10000;
  const HOUR = 3600000;
  const PROFILE_STRUCTURE_RETRY = 60000;
  const X_HANDLE_PROFILE_TTL = 5 * 60000;
  const YOUTUBE_CHANNEL_KEY = /^\/channel\/UC[A-Za-z0-9_-]{22}$/;
  const LOCAL_REASONS = new Set(["direct", "custom_link", "custom_keyword"]);
  const unknown = () => ({ status: "unverified", reason: null });
  const uncertain = (retryAt = 0, delay = RETRY) => ({
    ...unknown(),
    retryAt: Math.max(Date.now() + delay, Number.isFinite(retryAt) ? retryAt : 0)
  });

  function create({ acquisition, cache, external }) {
    const attempts = new Map();
    const settingsKeys = new WeakMap();
    let batch;
    let generation = 0;

    async function digest(value) {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
    }

    function cacheKeys(settings) {
      let keys = settingsKeys.get(settings);
      if (!keys) {
        const rules = digest(D.RULE_FIELDS.map(field => settings[field] ?? D.DEFAULTS[field]));
        const youtube = rules.then(key => digest([key, settings.youtubeApiKey || "", Boolean(settings.checkComments)]));
        keys = { rules, youtube };
        settingsKeys.set(settings, keys);
      }
      return keys;
    }

    function youtube(id, settings) {
      if (!batch || batch.settings !== settings) {
        const current = { settings, generation, rows: [] };
        batch = current;
        setTimeout(() => void runBatch(current), 100);
      }
      const current = batch;
      return new Promise((resolve, reject) => {
        current.rows.push({ id, resolve, reject });
        if (current.rows.length >= 50) void runBatch(current);
      });
    }

    async function runBatch(current) {
      if (!current.rows.length) return;
      if (batch === current) batch = null;
      const rows = current.rows.splice(0);
      try {
        const prior = Object.fromEntries(rows.map(({ id }) => [id, attempts.get(id) || 0]));
        const results = await acquisition.youtube(rows.map(({ id }) => id), current.settings, { attempts: prior });
        for (const [i, row] of rows.entries()) {
          const result = results[i];
          if (current.generation === generation && result?.attempt) {
            if (attempts.size >= 5000) attempts.delete(attempts.keys().next().value);
            attempts.set(row.id, result.attempt);
          } else if (current.generation === generation && result?.status === "ok") attempts.delete(row.id);
          row.resolve({ ...result, acquiredAt: Date.now() });
        }
      } catch (error) { for (const row of rows) row.reject(error); }
    }

    function materials(result) {
      const texts = (result?.texts || []).flatMap((text) => {
        if (typeof text !== "string" || text.length <= D.LIMIT.text) return [text];
        const segments = [];
        const step = D.LIMIT.text - D.LIMIT.url - 2 * D.LIMIT.near;
        for (let offset = 0; offset < text.length; offset += step) {
          let part = text.slice(offset, offset + D.LIMIT.text);
          if (offset && !/\s/.test(text[offset - 1])) part = part.replace(/^\S+/, "");
          if (offset + D.LIMIT.text < text.length && !/\s/.test(text[offset + D.LIMIT.text])) part = part.replace(/\S+$/, "");
          if (part) segments.push(part);
        }
        return segments;
      });
      return [...(result?.evidence || []), ...texts, ...(result?.links || []).map(D.linkEvidence)];
    }

    async function checkMaterials(input, rules, site) {
      const usable = input.filter(D.validEvidence);
      const malformed = usable.length !== input.length;
      const candidates = [...new Set(usable.flatMap((item) => D.candidateURLs(item, rules)))];
      const expanded = await Promise.all(candidates.filter((url) => D.isShortHost(new URL(url).hostname)).map(async (url) => {
        let current = url;
        const seen = new Set();
        while (D.isShortHost(new URL(current).hostname) && !seen.has(current) && seen.size < 5) {
          seen.add(current);
          const next = await cache.resolve("short", current, () => acquisition.shorten(current),
            (value) => value?.status === "ok" ? DAY : Math.max(RETRY, (value?.retryAt || 0) - Date.now()));
          if (!D.linkEvidence(next?.url)) return { source: url, incomplete: true, retryAt: next?.retryAt };
          if (D.ruleExcluded(next.url, rules)) return { source: url, hardExcluded: true };
          try { current = new URL(next.url).href; }
          catch { return { source: url, incomplete: true, retryAt: next?.retryAt }; }
        }
        return { source: url, resolved: current, incomplete: D.isShortHost(new URL(current).hostname) };
      }));
      const safeExpansions = expanded.filter(({ resolved, incomplete, hardExcluded }) =>
        !hardExcluded && !incomplete && resolved &&
        D.candidateURLs(D.linkEvidence(resolved), rules).length > 0);
      const allowedShorts = new Set(safeExpansions.map(({ source }) => source));
      const hardExcludedShortURLs = new Set(expanded
        .filter(({ hardExcluded }) => hardExcluded)
        .map(({ source }) => source));
      const ignoredShortURLs = new Set(expanded
        .map(({ source }) => source)
        .filter(source => !allowedShorts.has(source) && !hardExcludedShortURLs.has(source)));
      const resolvedURLs = safeExpansions.map(({ resolved }) => resolved);
      let positive;
      for (const item of [...usable, ...resolvedURLs.map(D.linkEvidence)]) {
        const result = D.detect(item, rules, site, { ignoredShortURLs, hardExcludedShortURLs });
        if (result.status === "positive" && LOCAL_REASONS.has(result.reason)) {
          positive = result;
          break;
        }
      }
      const externalURLs = [...new Set([...candidates, ...resolvedURLs])]
        .filter((url) => !ignoredShortURLs.has(url) &&
          !hardExcludedShortURLs.has(url) &&
          globalThis.LFilterExternal.eligible(url) &&
          D.candidateURLs(D.linkEvidence(url), rules).length > 0);
      return { positive, externalURLs,
        malformed, incomplete: malformed || expanded.some(({ incomplete }) => incomplete),
        retryAt: expanded.reduce((latest, item) => Math.max(latest, item.retryAt || 0), 0) };
    }

    async function externalResult(urls, rules, revision, scope, budget) {
      if (budget !== null && budget <= 0 && urls.length) return { ...unknown(), retryAt: Date.now() + HOUR };
      const jobs = urls.slice(0, 3).map((url) => Promise.resolve().then(() =>
        cache.resolve("external_post", [RULE_ENGINE_VERSION, QR_DECODER_VERSION, revision, scope, url],
          () => cache.resolve("external", [RULE_ENGINE_VERSION, QR_DECODER_VERSION, revision, url], () => external.verify(url, rules),
            (value) => value?.ttl || (value?.status === "unverified" && value.retryAt
              ? Math.max(RETRY, value.retryAt - Date.now()) : 0)),
          (value) => value?.status === "unverified" && value.ttl ? 30 * DAY : 0)
      ).catch(() => unknown()));
      const firstPositive = new Promise((resolve) => {
        for (const job of jobs) {
          void job.then((value) => {
            if (value?.status === "positive") resolve([value]);
          });
        }
      });
      const pending = Promise.race([Promise.all(jobs), firstPositive]);
      let timer;
      let results;
      try {
        results = budget ? await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(resolve, budget); })]) : await pending;
      } finally { clearTimeout(timer); }
      if (!results) return { ...unknown(), retryAt: Date.now() + HOUR };
      if (results.some((x) => x?.status === "positive")) return { status: "positive", reason: "external_server" };
      if (results.some((x) => x?.status !== "negative")) {
        if (results.some((x) => x?.status !== "negative" && !x?.ttl)) {
          const at = results.reduce((latest, x) => Math.max(latest, x?.retryAt || 0), 0);
          return { ...unknown(), retryAt: Math.max(Date.now() + RETRY, at) };
        }
        return { status: "suppressed", reason: null };
      }
      return { status: "negative", reason: null };
    }

    async function channelAliases(observed, verified, started, needHandle) {
      const fromPage = D.creatorKeys("youtube", observed);
      const fromVideo = D.creatorKeys("youtube", verified);
      const id = D.blacklistKey("youtube", fromVideo);
      if (!id || !D.creatorKeys("youtube", [...fromVideo, ...fromPage]).length) return { keys: [] };
      let keys = fromVideo;
      let retryAt;
      const cacheKey = [RULE_ENGINE_VERSION, id];
      if (keys.length === 2) {
        if (generation === started) await cache.put("channel_identity", cacheKey, keys, 30 * DAY);
      } else {
        const pageHasHandle = fromPage.some(key => key.startsWith("/@"));
        const cached = await cache.resolve("channel_identity", cacheKey, async () => {
          if (!needHandle && !pageHasHandle) return null;
          const details = await acquisition.channelDetails?.(id);
          const resolved = details?.keys?.includes(id) ? D.creatorKeys("youtube", details.keys) : [];
          return resolved.length === 2 ? resolved : [id];
        }, values => values?.length === 2 ? 30 * DAY : values?.length === 1 ? CHANNEL_IDENTITY_NEGATIVE_TTL : 0,
        { withExpiry: true });
        if (cached?.value?.length === 2) keys = cached.value;
        else if (cached?.value?.length === 1 && pageHasHandle) retryAt = cached.until;
      }
      return fromPage.every(key => keys.includes(key)) ? { keys } : { keys: [], retryAt };
    }

    function profileRetry(_site, retryAt, delay = RETRY) {
      const failure = uncertain(retryAt, delay);
      failure.retryAt = Math.min(failure.retryAt, Date.now() + HOUR);
      return failure;
    }

    function hasPartialProfileEvidence(profile) {
      return profile?.status === "unverified" &&
        Array.isArray(profile.evidence) && profile.evidence.length > 0;
    }

    async function loadProfile(site, key, load, ttl = HOUR, started = generation) {
      if (generation !== started) return profileRetry(site);
      const normalize = (value) => {
        if (value?.status === "ok") return value;
        const retry = profileRetry(site, value?.retryAt);
        return hasPartialProfileEvidence(value)
          ? { ...retry, evidence: value.evidence }
          : retry;
      };
      const result = await cache.resolve(
        "profile", [RULE_ENGINE_VERSION, site, key],
        async () => {
          if (generation !== started) return profileRetry(site);
          try {
            return normalize(await load());
          } catch {
            return profileRetry(site);
          }
        },
        value => generation !== started ? 0 : value?.status === "ok"
          ? ttl
          : Math.max(RETRY, (value?.retryAt || 0) - Date.now())
      );
      if (generation !== started) return profileRetry(site);
      return normalize(result);
    }

    async function profileFor(site, target, remote, observedCreator, rules, started) {
      if (generation !== started) return uncertain();
      const missing = () => uncertain(0, PROFILE_STRUCTURE_RETRY);

      if (site === "youtube") {
        const ids = [...new Set((remote?.keys || []).filter(k => YOUTUBE_CHANNEL_KEY.test(k)))];
        const observed = (target.aliases || []).filter(k => YOUTUBE_CHANNEL_KEY.test(k));
        if (ids.length !== 1 || observed.some(k => k !== ids[0]) ||
            typeof acquisition.youtubeAbout !== "function") return missing();
        return loadProfile(site, ids[0], () => acquisition.youtubeAbout(ids[0]), HOUR, started);
      }

      if (site === "note") {
        const fetchedKey = D.blacklistKey("note", [target.creator]);
        if (!fetchedKey || fetchedKey !== observedCreator ||
            typeof acquisition.noteProfile !== "function") return missing();
        return loadProfile(site, fetchedKey, () => acquisition.noteProfile(target.creator), HOUR, started);
      }

      const owner = remote?.xOwner;
      const ownerKey = D.blacklistKey("x", [owner?.handle]);
      if (!owner?.handle || !ownerKey || (observedCreator && ownerKey !== observedCreator) ||
          typeof acquisition.xProfileMaterial !== "function") return missing();

      const inline = acquisition.xProfileMaterial(owner.inline, owner, rules);
      if (inline.status === "ok") return inline;
      if (inline.reason === "structure") return missing();
      if (typeof acquisition.xProfile !== "function") return missing();

      // ハンドルも入れる。改名前のキャッシュや in-flight を改名後の照会に返さない。
      const key = owner.id ? ["id", owner.id, owner.handle] : ["handle", owner.handle];
      const fetched = await loadProfile(
        site, key, () => acquisition.xProfile(owner),
        owner.id ? HOUR : X_HANDLE_PROFILE_TTL, started
      );
      if (fetched.status !== "ok") return fetched;

      // 構造検証済みの素材でも、所有者照合・ルール依存の検査は毎回行う。
      const inspected = acquisition.xProfileMaterial(
        fetched.profile, owner, rules, { normalized: true }
      );
      return inspected.status === "ok" ? inspected : missing();
    }

    async function verify(site, target, settings, _sender, needHandle = false) {
      const started = generation;
      if (target.ownerConflict) return uncertain();
      const rules = D.compile(settings);
      const visible = await checkMaterials(target.evidence ? [target.evidence] : [], rules, site);
      const observedCreator = site === "youtube" ? null : D.blacklistKey(site, [target.key]);
      if (visible.positive && observedCreator) {
        return { ...visible.positive, creatorKey: observedCreator };
      }
      const id = site === "note" ? [target.creator, target.id] : target.id;
      const localReplies = target.visibleReplies || [];
      const foldedLength = target.folded ? (target.evidence?.text.trim().length ?? 0) : null;
      const articleExpected = Boolean(target.articleExpected);
      const replyDigest = localReplies.length ? await digest(localReplies) : null;
      const keys = cacheKeys(settings);
      const rulesKey = await keys.rules;
      const acquisitionKey = site === "youtube" ? await keys.youtube : rulesKey;
      const requestedAt = Date.now();
      const remote = await cache.resolve(site, [RULE_ENGINE_VERSION, acquisitionKey, id, target.handle || null,
        replyDigest, foldedLength, articleExpected], async () => {
        if (generation !== started) return uncertain();
        let response;
        if (site === "youtube") response = await youtube(target.id, settings);
        else if (site === "x") response = await acquisition.x(target.id, target.handle, localReplies, foldedLength, articleExpected, rules);
        else response = await acquisition.note(target.creator, target.id);
        const inspected = await checkMaterials(materials(response), rules, site);
        const keys = D.creatorKeys(site, site === "youtube" ? response?.ids?.channelKeys || [] : [response?.ids?.handle]);
        const name = D.channelName(response?.ids?.displayName);
        const result = inspected.positive || (response?.status === "ok" && !inspected.incomplete
          ? { status: "negative", reason: null } : unknown());
        const floor = result.status === "unverified" && inspected.malformed ? Date.now() + 60000 : 0;
        return { ...result, keys, name, externalURLs: inspected.externalURLs, ownerConflict: response?.ownerConflict,
          attempt: response?.attempt,
          retryAt: Math.max(inspected.retryAt, response?.retryAt || 0, floor),
          acquiredAt: response?.acquiredAt ?? null,
          xOwner: site === "x" ? response?.xOwner : undefined,
          apiFailure: response?.apiFailure };
      }, (value) => {
        if (generation !== started) return 0;
        const resolved = observedCreator || D.blacklistKey(site, value?.keys || []);
        if (value?.status === "positive" && resolved) return 30 * DAY;
        if (value?.status === "negative" && resolved) return site === "x" ? HOUR : DAY;
        return Math.max(RETRY, (value?.retryAt || 0) - Date.now());
      });
      if (generation !== started) return uncertain();
      if (remote?.ownerConflict) return uncertain(remote.retryAt);
      const remoteCreator = D.blacklistKey(site, remote?.keys || []);
      if (observedCreator && remoteCreator && remoteCreator !== observedCreator) {
        return uncertain(remote?.retryAt, PROFILE_STRUCTURE_RETRY);
      }
      const channelIdentity = site === "youtube"
        ? await channelAliases(target.aliases || [], remote?.keys || [], started, needHandle) : null;
      const creators = channelIdentity?.keys ??
        (observedCreator ? [observedCreator] : D.creatorKeys(site, remote?.keys || []));
      const identityRetryAt = channelIdentity?.retryAt;
      const legacy = typeof remote?.name === "string" ? "name:" + remote.name.normalize("NFKC").trim().toLowerCase() : "";
      const aliases = creators.length ? creators : D.validKey("youtube", legacy) ? [legacy] : [];
      const creatorKey = D.blacklistKey(site, creators);
      const freshAcquisition = remote?.acquiredAt >= requestedAt;
      const identity = { creatorKey, aliases, ...(site === "youtube" ? { channelName: D.channelName(remote?.name),
        apiFailure: freshAcquisition && remote.apiFailure } : {}),
        ...(Number.isFinite(identityRetryAt) ? { retryAt: identityRetryAt } : {}) };
      if (generation !== started) return { ...identity, ...uncertain(identity.retryAt) };
      if (visible.positive) return { ...visible.positive, ...identity };
      if (remote?.status === "positive") return { status: remote.status, reason: remote.reason, retryAt: remote.retryAt, ...identity };

      const tried = new Set();
      let remaining = site === "youtube" ? YOUTUBE_EXTERNAL_BUDGET : null;

      async function runExternal(urls, scope) {
        const selected = [...new Set(urls)].filter(url => !tried.has(url)).slice(0, 3);
        if (!selected.length) return { status: "negative", reason: null };

        if (remaining !== null && remaining <= 0) {
          return uncertain(Date.now() + HOUR);
        }

        for (const url of selected) tried.add(url);
        const before = Date.now();
        try {
          return await externalResult(selected, rules, rulesKey, scope, remaining);
        } finally {
          if (remaining !== null) {
            remaining = Math.max(0, remaining - Math.max(0, Date.now() - before));
          }
        }
      }

      const stale = () => ({ ...identity, ...uncertain(identity.retryAt) });

      const bodyOutside = await runExternal(
        [...visible.externalURLs, ...(remote?.externalURLs || [])],
        [site, id]
      );
      if (generation !== started) return stale();
      if (bodyOutside.status === "positive") return { ...bodyOutside, ...identity };

      const profile = await profileFor(site, target, remote, observedCreator, rules, started);
      if (generation !== started) return stale();

      const inspected = (profile.status === "ok" || hasPartialProfileEvidence(profile))
        ? await checkMaterials(materials(profile), rules, site)
        : null;
      if (generation !== started) return stale();
      if (inspected?.positive) return { ...inspected.positive, ...identity };

      const profileOutside = await runExternal(
        inspected?.externalURLs || [], ["profile", site, creatorKey || id]
      );
      if (generation !== started) return stale();
      if (profileOutside.status === "positive") return { ...profileOutside, ...identity };

      if (remote?.status !== "negative" || visible.incomplete ||
          profile.status !== "ok" || inspected?.incomplete ||
          bodyOutside.status === "unverified" || profileOutside.status === "unverified") {
        return {
          ...identity,
          ...uncertain(Math.max(
            remote?.retryAt || 0, visible.retryAt, identity.retryAt || 0,
            profile.retryAt || 0, inspected?.retryAt || 0,
            bodyOutside.retryAt || 0, profileOutside.retryAt || 0
          ), inspected?.malformed ? PROFILE_STRUCTURE_RETRY : RETRY)
        };
      }
      return {
        status: bodyOutside.status === "suppressed" || profileOutside.status === "suppressed"
          ? "suppressed" : "negative",
        reason: null,
        ...identity
      };
    }

    async function clear() {
      generation++;
      attempts.clear();
      return cache.clear();
    }

    return { verify, clear };
  }

  globalThis.LFilterVerification = { create };
})();
