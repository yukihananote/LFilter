"use strict";

// 保存時だけ Chromium の JSONWriter 基準の見積もり（過大側）のバイト予算で LRU を切り詰め、書き込み失敗後は予算を縮小する。
// 形式不正の保存データは空で復旧し、clear() や put() を古い非同期結果で上書きしない。
(() => {
  const STORAGE_KEY = "lfilter_verification_cache";
  const LIMIT = 5000;
  const EXTERNAL_LIMIT = 500;
  const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
  const MIN_RETRY_BYTES = 1024;
  const SAVE_RETRIES = [5000, 15000, 30000];
  const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  function utf8Bytes(text) {
    if (encoder) return encoder.encode(text).length;
    let bytes = 0;
    for (const character of text) {
      const codePoint = character.codePointAt(0);
      bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    }
    return bytes;
  }

  function entryBytes(entry) {
    let extra = 0;
    const json = JSON.stringify(entry, (_key, value) => {
      // Chromium は int32 外の整数を double として書き出し ".0" を付ける（過大見積もり側に倒す）。
      if (typeof value === "number" && Number.isInteger(value) && (value | 0) !== value) extra += 2;
      return value;
    });
    for (let i = 0; i < json.length; i++) {
      const code = json.charCodeAt(i);
      if (code === 0x3c) extra += 5;
      else if (code === 0x2028 || code === 0x2029) extra += 3;
    }
    return utf8Bytes(json) + extra;
  }

  const EMPTY_SNAPSHOT_BYTES = utf8Bytes(STORAGE_KEY) + utf8Bytes("[]");

  function create(storage, { now = Date.now, onError = () => {}, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < EMPTY_SNAPSHOT_BYTES) {
      throw new RangeError("maxBytes must be an integer large enough to store an empty cache");
    }

    const entries = new Map();
    const inFlight = new Map();
    const versions = new Map();
    const retryFloor = Math.min(MIN_RETRY_BYTES, maxBytes);
    let saveBudget = maxBytes;
    let initialized;
    let generation = 0;
    let revision = 0;
    let persisted = 0;
    let writing = Promise.resolve();
    let timer;
    let firstDirty = null;
    let saveFailures = 0;
    let latest;

    function evict(key) {
      entries.delete(key);
      if (!inFlight.has(key)) versions.delete(key);
    }

    function prune() {
      const time = now();
      for (const [key, entry] of entries) if (entry.until <= time) evict(key);
      let external = [...entries.values()].filter((entry) => entry.kind === "external").length;
      for (const [key, entry] of entries) {
        if (external <= EXTERNAL_LIMIT) break;
        if (entry.kind === "external") { evict(key); external--; }
      }
      while (entries.size > LIMIT) evict(entries.keys().next().value);
    }

    function init() {
      if (initialized) return initialized;
      const started = generation;
      const pending = Promise.resolve().then(() => storage.get(STORAGE_KEY)).then((stored) => {
        if (generation !== started) return;
        const data = stored[STORAGE_KEY];
        if (data === undefined) return;
        if (!Array.isArray(data)) {
          markDirty();
          try {
            onError(Object.assign(new Error("Invalid verification cache"), { code: "CACHE_INVALID" }));
          } catch {}
          return;
        }
        for (const entry of data.slice(-LIMIT)) {
          if (!entry || typeof entry.key !== "string" || typeof entry.kind !== "string" ||
              !Number.isFinite(entry.until) || entry.until <= now() || !entry.value) continue;
          entries.delete(entry.key);
          entries.set(entry.key, entry);
          latest = entry.key;
        }
        prune();
      }).catch((error) => {
        if (initialized === pending) initialized = undefined;
        throw error;
      });
      initialized = pending;
      return pending;
    }

    function scheduleSave(delay) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void flush().catch(onError);
      }, delay);
    }

    function markDirty() {
      revision++;
      firstDirty ??= now();
      if (saveFailures && timer !== undefined) return;
      if (saveFailures >= SAVE_RETRIES.length) saveFailures = 0;
      scheduleSave(Math.max(0, Math.min(5000, firstDirty + 15000 - now())));
    }

    function makeSnapshot() {
      const ordered = [...entries.values()];
      const snapshot = [];
      let bytes = EMPTY_SNAPSHOT_BYTES;
      for (let i = ordered.length - 1; i >= 0; i--) {
        const entry = ordered[i];
        const size = entryBytes(entry);
        if (EMPTY_SNAPSHOT_BYTES + size > saveBudget) continue;
        const nextBytes = bytes + size + (snapshot.length ? 1 : 0);
        if (nextBytes > saveBudget) break;
        snapshot.push(entry);
        bytes = nextBytes;
      }
      return snapshot.reverse();
    }

    function flush() {
      const operation = writing.then(async () => {
        clearTimeout(timer);
        timer = undefined;
        if (persisted === revision) return;
        prune();
        const snapshotRevision = revision;
        firstDirty = null;
        try {
          const snapshot = makeSnapshot();
          await storage.set({ [STORAGE_KEY]: snapshot });
          persisted = snapshotRevision;
          saveFailures = 0;
          saveBudget = maxBytes;
        } catch (error) {
          // エラー文字列依存を避け、I/O 失敗全般で段階縮小して再試行する。
          saveBudget = Math.max(retryFloor, Math.floor(saveBudget / 2));
          const delay = SAVE_RETRIES[saveFailures++];
          if (delay !== undefined) scheduleSave(delay);
          throw error;
        }
      });
      writing = operation.catch(() => {});
      return operation;
    }

    async function clear() {
      generation++;
      initialized = Promise.resolve();
      inFlight.clear();
      entries.clear();
      versions.clear();
      latest = undefined;
      markDirty();
      await flush();
    }

    async function resolve(kind, id, load, retention, { withExpiry = false } = {}) {
      const started = generation;
      await init();
      if (generation !== started) return null;
      const key = JSON.stringify([kind, id]);
      const cached = entries.get(key);
      if (cached?.until > now()) {
        if (key !== latest) touch(key, cached);
        return withExpiry ? { value: cached.value, until: cached.until } : cached.value;
      }
      const unwrap = (entry) => withExpiry || entry === null ? entry : entry.value;
      const existing = inFlight.get(key);
      if (existing) return unwrap(await existing);
      const startedVersion = versions.get(key) || 0;
      const pending = Promise.resolve().then(load).then((value) => {
        if (generation !== started) return null;
        if ((versions.get(key) || 0) !== startedVersion) {
          const current = entries.get(key);
          if (current?.until > now()) return { value: current.value, until: current.until };
        }
        const ttl = retention(value);
        const until = ttl > 0 ? now() + ttl : null;
        if (until !== null) {
          touch(key, { key, kind, until, value });
          if (entries.size > LIMIT || kind === "external") prune();
        }
        return { value, until };
      }).finally(() => {
        if (inFlight.get(key) !== pending) return;
        inFlight.delete(key);
        if (!entries.has(key)) versions.delete(key);
      });
      inFlight.set(key, pending);
      return unwrap(await pending);
    }

    function touch(key, entry) {
      entries.delete(key);
      entries.set(key, entry);
      latest = key;
      markDirty();
    }

    async function put(kind, id, value, ttl) {
      const started = generation;
      await init();
      if (generation !== started) return;
      const key = JSON.stringify([kind, id]);
      versions.set(key, (versions.get(key) || 0) + 1);
      touch(key, { key, kind, until: now() + ttl, value });
      prune();
    }

    return { init, clear, flush, resolve, put };
  }

  const api = { create, LIMIT, EXTERNAL_LIMIT };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.LFilterCache = api;
})();
