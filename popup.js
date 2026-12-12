"use strict";

(() => {
  const D = globalThis.LFilterDetector;
  const W = globalThis.browser || globalThis.chrome;
  const status = document.querySelector("#sn-popup-status");
  const diagnostic = document.querySelector("#sn-diagnostic");
  const hostPermissionsBanner = document.querySelector("#sn-host-permissions");
  const hostPermissionsButton = document.querySelector("#sn-request-host-permissions");
  const hostPermissionsResult = document.querySelector("#sn-host-permissions-result");
  const switches = [...document.querySelectorAll("[data-setting]")];
  const ruleForms = [...document.querySelectorAll("[data-rule]")];
  const listTabs = [...document.querySelectorAll("[data-list-site]")];
  const lists = document.querySelector("#sn-saved-lists");
  const addForm = document.querySelector("#sn-add-list");
  const apiForm = document.querySelector("#sn-api-form");
  const apiKey = document.querySelector("#sn-api-key");
  const comments = document.querySelector('[data-setting="checkComments"]');
  const researchFields = document.querySelector("#sn-research-fields");
  const researchInput = document.querySelector("#sn-research-concurrency");
  const xBlacklistSelect = document.querySelector("#sn-x-blacklist-action");
  const xWhitelistFollowing = document.querySelector('[data-setting="xWhitelistFollowing"]');
  const youtubeWhitelistChannels = document.querySelector('[data-setting="youtubeWhitelistChannels"]');
  let pendingXBlacklistAction = null;
  const listTitles = {
    black: "非表示",
    white: "常に許可",
    once: "今回だけ許可"
  };
  let state = null;
  let listSite = "x";
  let listSelectionSeq = 0;
  let detectedListSite;
  let detectedTabId = null;
  let listSiteChosenManually = false;
  let circuitRefreshTimer = 0;
  let saving = false;
  let editingResearchConcurrency = false;
  let requestingHostPermissions = false;
  let retry;
  let retries = 0;

  function say(text, bad = false) {
    status.textContent = text;
    status.classList.toggle("sn-error", bad);
  }

  async function ask(type, payload = {}) {
    try { return await W.runtime.sendMessage({ type, payload }); }
    catch { return { ok: false, code: "UNREACHABLE" }; }
  }

  function drawLists() {
    const fragment = document.createDocumentFragment();
    const site = listSite;
    const platform = D.PLATFORMS[site].name;
    for (const [bucket, title] of Object.entries(listTitles)) {
      const section = document.createElement("section");
      const heading = document.createElement("h2");
      heading.textContent = title;
      section.append(heading);
      const ul = document.createElement("ul");
      const names = site === "youtube" ? (bucket === "once" ? state.onceYoutubeNames : state.youtubeNames) : null;
      for (const [key, ts] of Object.entries(state[bucket][site])) {
        const li = document.createElement("li");
        const label = document.createElement("span");
        const name = names?.[key];
        const identifier = site === "x" && !key.startsWith("status:") ? "@" + key : key;
        label.textContent = name ? `${name}（${identifier}）` : identifier;
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "解除";
        button.disabled = saving;
        button.setAttribute("aria-label", `${platform}の${label.textContent}の「${title}」を解除`);
        button.addEventListener("click", () => change("removeDecision", { site, key, bucket, ts }));
        li.append(label, button);
        const destination = bucket === "black" ? "white" : "black";
        if (bucket !== "once" && D.canMoveListKey(site, key, destination)) {
          const move = document.createElement("button");
          move.type = "button";
          move.disabled = saving;
          move.textContent = `${listTitles[destination]}へ移動`;
          move.addEventListener("click", async () => {
            if (site === "x" && destination === "black") await detectedListSitePromise;
            const tabOpt = site === "x" && destination === "black" && Number.isInteger(detectedTabId)
              ? { tabId: detectedTabId } : {};
            void change("saveList", { site, key, bucket: destination, ...tabOpt });
          });
          li.append(move);
        }
        ul.append(li);
      }
      if (ul.childElementCount) {
        const clear = document.createElement("button");
        clear.type = "button";
        clear.disabled = saving;
        clear.textContent = "すべて解除";
        clear.setAttribute("aria-label", `${platform}の「${title}」をすべて解除`);
        clear.addEventListener("click", () => {
          if (confirm(`${platform}の「${title}」をすべて解除しますか？`)) void change("clearList", { bucket, site });
        });
        section.append(ul, clear);
      }
      else {
        const empty = document.createElement("p");
        empty.textContent = "登録なし";
        section.append(empty);
      }
      fragment.append(section);
    }
    lists.replaceChildren(fragment);
  }

  function paint(redrawLists = true) {
    document.querySelector("#sn-basic-fields").disabled = saving || !state;
    document.querySelector("#sn-rule-fields").disabled = saving || !state;
    researchFields.disabled = saving || !state;
    for (const fieldset of [addForm.querySelector("fieldset"), apiForm.querySelector("fieldset"), document.querySelector("#sn-data-fields")]) {
      fieldset.disabled = saving || !state;
    }
    if (!state) return;
    xBlacklistSelect.value = pendingXBlacklistAction ??
      state.settings.xBlacklistAction ?? D.DEFAULTS.xBlacklistAction;
    if (!editingResearchConcurrency) {
      researchInput.value = String(state.settings.researchConcurrency ?? D.DEFAULTS.researchConcurrency);
    }
    for (const input of switches) input.checked = state.settings[input.dataset.setting];
    if (xWhitelistFollowing) {
      xWhitelistFollowing.disabled = !D.enabled(state.settings, "x");
    }
    if (youtubeWhitelistChannels) {
      youtubeWhitelistChannels.disabled = !D.enabled(state.settings, "youtube");
    }
    apiKey.placeholder = state.hasApiKey ? "API キー設定済み" : "未設定";
    comments.disabled = !state.hasApiKey;
    const messages = [];
    if (state.settingsFailure) messages.push("前回の設定変更を保存できませんでした。");
    const active = (state.badgeStatus?.activeCircuits ?? [])
      .filter(({ until }) => Number.isFinite(until) && until > Date.now());
    if (active.some(({ route }) => route === "youtube_html")) {
      messages.push("YouTube のページ取得を一時停止しています。");
    }
    if (active.some(({ route }) => route !== "youtube_html")) {
      messages.push("一部の外部取得を一時停止しています。");
    }
    for (const [site, message] of [
      ["youtube", "YouTube の動画情報を読み取れないタブがあります。"],
      ["x", "X の投稿情報を読み取れないタブがあります。"],
      ["note", "note の記事・投稿者情報を読み取れません。"]
    ]) {
      if (state.diagnostics?.some((item) => item.site === site)) messages.push(message);
    }
    diagnostic.hidden = messages.length === 0;
    diagnostic.textContent = messages.join(" ");
    clearTimeout(circuitRefreshTimer);
    circuitRefreshTimer = 0;
    if (active.length) {
      const earliest = Math.min(...active.map(({ until }) => until));
      circuitRefreshTimer = setTimeout(() => paint(false),
        Math.min(2147483647, Math.max(50, earliest - Date.now() + 20)));
      circuitRefreshTimer?.unref?.();
    }
    hostPermissionsBanner.hidden = state.hostPermissionsMissing !== true;
    hostPermissionsButton.disabled = requestingHostPermissions || typeof W.permissions?.request !== "function";
    for (const form of ruleForms) {
      const { rule: field } = form.dataset;
      const entries = document.createDocumentFragment();
      for (const value of state.settings[field]) {
        const row = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = value;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "削除";
        remove.setAttribute("aria-label", value + " を削除");
        remove.addEventListener("click", () => void change("editRule", { field, value, remove: true }));
        row.append(label, remove);
        entries.append(row);
      }
      form.querySelector("ul").replaceChildren(entries);
    }
    if (redrawLists) drawLists();
    else for (const button of lists.querySelectorAll("button")) button.disabled = saving;
  }

  function accept(data) {
    if (!state || data.rev >= state.rev) state = data;
  }

  async function refresh(announce = false) {
    clearTimeout(retry);
    const reply = await ask("flushStorage");
    if (reply?.ok) {
      const initial = !state;
      retries = 0;
      accept(reply.data);
      paint();
      if (!saving && (initial || announce)) say("保存済み");
    } else {
      if (!saving) say("保存状態を読み込めません。再試行しています。", true);
      retry = setTimeout(() => refresh(true), [300, 600, 900][retries++] ?? 10000);
    }
  }

  async function change(type, payload) {
    if (saving || !state) return false;
    saving = true;
    paint(false);
    say("保存中…");
    const reply = await ask(type, payload);
    saving = false;
    if (reply?.ok) {
      accept(reply.data);
      paint();
      if (type === "reset") {
        say("「有効」と判定条件を初期化し、検出結果の一時データを消去しました。");
      } else if (type === "clearCache") {
        say("検出結果の一時データを消去しました。");
      } else if (type === "importData") {
        say("バックアップを読み込んで統合しました。");
      } else if (type === "saveList" && reply.data.listResult) {
        say(D.contextListText(reply.data.listResult, reply.data.label, {
          bucket: reply.data.bucket, partial: reply.data.partial
        }) ?? "保存済み");
      } else if (reply.data.moved) {
        say(`「${listTitles[payload.bucket]}」へ移動しました。`);
      } else {
        say("保存済み");
      }
      return true;
    } else {
      paint();
      if (reply?.code === "STALE") {
        say("別の画面で変更されました。現在の状態を読み直します。", true);
        await refresh();
      } else if (reply?.code === "INVALID_NOTE_KEYS") {
        say("バックアップの note リストに、note の ID の形式（3〜16文字）に合わない項目があります。", true);
      } else if (reply?.code === "INVALID_X_KEYS") {
        say("バックアップの X リストに、投稿者を指定できない項目「i」があります。", true);
      } else if (reply?.code === "HOST_PERMISSIONS_MISSING") {
        say("サイトへのアクセスが許可されていないため、動画からチャンネルを特定できません。「サイトへのアクセスを許可」から許可してください。", true);
        void refresh();
      } else if (["VIDEO_CHANNEL_UNRESOLVED", "RETRY_LATER"].includes(reply?.code)) {
        say(D.contextListText(reply.code) + "。", true);
      } else {
        say("変更を保存できませんでした。", true);
        if (["NOT_READY", "RECOVERY_REQUIRED", "UNREACHABLE"].includes(reply?.code)) {
          retry = setTimeout(() => refresh(), 1000);
        }
      }
    }
    return false;
  }

  addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(addForm);
    const site = data.get("site");
    const input = data.get("target");
    const isVideoURL = site === "youtube" && Boolean(D.youtubeVideoId(input));
    if (!D.listKey(site, input) && !isVideoURL) return say("選んだサイトで使える ID・ユーザー名・URL のいずれかを入力してください。", true);
    const bucket = data.get("bucket");
    if (site === "x" && bucket === "black") await detectedListSitePromise;
    const tabOpt = site === "x" && bucket === "black" && Number.isInteger(detectedTabId)
      ? { tabId: detectedTabId } : {};
    if (await change("saveList", { site, input, bucket, ...tabOpt })) addForm.elements.target.value = "";
  });

  apiForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = apiKey.value.trim();
    if (!value && state?.hasApiKey && !confirm("保存済みの API キーを消去しますか？")) return;
    if (await change("patchSettings", { youtubeApiKey: value })) apiKey.value = "";
  });

  document.querySelector("#sn-clear-cache").addEventListener("click", () => void change("clearCache", {}));
  document.querySelector("#sn-reset").addEventListener("click", () => {
    if (confirm([
      "「有効」と判定条件を初期化しますか？",
      "",
      "オンに戻す：",
      "・「LFilter を有効にする」と各サイトの「有効」",
      "",
      "消去する：",
      "・判定条件に追加した「検出するリンク」「検出から除外するリンク」「URL の近くにあるキーワード」",
      "・検出結果の一時データ",
      "",
      "保持する：",
      "・リスト（「非表示」「今回だけ許可」「常に許可」）",
      "・各サイトの「自動非表示」",
      "・X の非表示リスト登録時の動作",
      "・X のフォロー中一覧からの自動許可",
      "・YouTube の登録チャンネル一覧からの自動許可",
      "・「デバッグ表示」",
      "・YouTube API（「API キー」「投稿者本人のコメントも検査」）",
      "・調査設定（「同時に調査する数」）"
    ].join("\n"))) void change("reset", {});
  });
  document.querySelector("#sn-import").addEventListener("change", async (event) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) return say("4 MB 以下のバックアップ（JSON ファイル）を選んでください。", true);
    try { await change("importData", JSON.parse(await file.text())); }
    catch { say("バックアップを読み込めませんでした。JSON ファイルを確認してください。", true); }
  });
  document.querySelector("#sn-export").addEventListener("click", async () => {
    const reply = await ask("exportData");
    if (!reply?.ok) return say("バックアップを保存できませんでした。", true);
    const url = URL.createObjectURL(new Blob([JSON.stringify(reply.data, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "lfilter-settings.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  function restoreResearchConcurrency() {
    editingResearchConcurrency = false;
    researchInput.value = String(state?.settings.researchConcurrency ?? D.DEFAULTS.researchConcurrency);
  }

  function validEditedConcurrency() {
    const value = researchInput.valueAsNumber;
    return researchInput.validity.valid && D.validResearchConcurrency(value) ? value : null;
  }

  researchInput.addEventListener("input", () => {
    editingResearchConcurrency = true;
  });

  researchInput.addEventListener("change", () => {
    const value = validEditedConcurrency();
    const previous = state?.settings.researchConcurrency ?? D.DEFAULTS.researchConcurrency;
    restoreResearchConcurrency();
    if (!state || saving) return;
    if (value === null) {
      say("「同時に調査する数」には 1〜20 の整数を入力してください。保存済みの値に戻しました。", true);
      return;
    }
    if (value !== previous) void change("patchSettings", { researchConcurrency: value });
  });

  researchInput.addEventListener("blur", () => {
    if (editingResearchConcurrency) restoreResearchConcurrency();
  });

  researchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      researchInput.blur();
    }
  });

  window.addEventListener("pagehide", () => {
    if (!editingResearchConcurrency || !state || saving) return;
    const value = validEditedConcurrency();
    const previous = state.settings.researchConcurrency ?? D.DEFAULTS.researchConcurrency;
    if (value !== null && value !== previous) void ask("patchSettings", { researchConcurrency: value });
  });

  xBlacklistSelect.addEventListener("change", async () => {
    const value = xBlacklistSelect.value;
    const saved = () => state?.settings?.xBlacklistAction ?? D.DEFAULTS.xBlacklistAction;
    if (!state || saving || !D.validXBlacklistAction(value) || value === saved()) {
      xBlacklistSelect.value = saved();
      return;
    }
    pendingXBlacklistAction = value;
    try {
      await change("patchSettings", { xBlacklistAction: value });
    } finally {
      pendingXBlacklistAction = null;
      xBlacklistSelect.value = saved();
    }
  });

  for (const input of switches) {
    input.addEventListener("change", () => {
      const key = input.dataset.setting;
      const checked = input.checked;
      if (state) input.checked = state.settings[key];
      void change("patchSettings", { [key]: checked });
    });
  }

  for (const form of ruleForms) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const field = form.dataset.rule;
      const input = form.elements.rule;
      const value = D.cleanRule(field, input.value.trim());
      if (value === null) {
        say(field === "customKeywords"
          ? "キーワードを追加できません。2文字以上で、入力した内容と長さを確認してください。"
          : "リンクを追加できません。URL またはドメイン名の形式と長さを確認してください。", true);
        input.focus();
        return;
      }
      if (await change("editRule", { field, value, remove: false })) {
        input.value = "";
        input.focus();
      }
    });
  }

  function selectListSite(site) {
    listSite = site;
    for (const tab of listTabs) {
      tab.setAttribute("aria-pressed", String(tab.dataset.listSite === site));
    }
    if (state) drawLists();
  }

  async function activeTabListSite() {
    if (typeof W.tabs?.query !== "function") return null;
    try {
      const [tab] = await W.tabs.query({ active: true, currentWindow: true });
      detectedTabId = Number.isInteger(tab?.id) ? tab.id : null;
      const url = tab?.url;
      if (typeof url !== "string" || url === "") return null;
      const site = D.siteFor(url);
      return site === "x" || site === "youtube" || site === "note" ? site : null;
    } catch {
      return null;
    }
  }

  const detectedListSitePromise = activeTabListSite().then((site) => (detectedListSite = site));

  const tabs = [...document.querySelectorAll("[data-panel]")];
  for (const button of tabs) {
    button.addEventListener("click", async () => {
      const seq = ++listSelectionSeq;
      const openingLists = button.dataset.panel === "lists" &&
        button.getAttribute("aria-pressed") !== "true";
      const auto = openingLists && !listSiteChosenManually;
      if (auto && detectedListSite !== undefined) selectListSite(detectedListSite ?? "x");
      for (const item of tabs) {
        item.setAttribute("aria-pressed", String(item === button));
        document.getElementById(item.getAttribute("aria-controls")).hidden = item !== button;
      }
      if (!auto || detectedListSite !== undefined) return;
      const site = await detectedListSitePromise;
      if (seq === listSelectionSeq && !listSiteChosenManually) selectListSite(site ?? "x");
    });
  }

  for (const button of listTabs) {
    button.addEventListener("click", () => {
      ++listSelectionSeq;
      listSiteChosenManually = true;
      selectListSite(button.dataset.listSite);
    });
  }

  W.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === W.runtime.id && !sender.tab && (message?.type === "diagnosticsUpdated" ||
        (["sessionUpdated", "stateUpdated"].includes(message?.type) &&
          Number.isSafeInteger(message.rev) && message.rev > (state?.rev ?? -1)))) void refresh();
    return false;
  });

  hostPermissionsButton.addEventListener("click", async () => {
    if (requestingHostPermissions || typeof W.permissions?.request !== "function") return;
    requestingHostPermissions = true;
    hostPermissionsButton.disabled = true;
    hostPermissionsResult.textContent = "";
    try {
      // ユーザージェスチャー内で開始。他の非同期処理を先に待たない。
      const granted = await W.permissions.request({ origins: ["http://*/*", "https://*/*"] });
      const reply = await ask("checkHostPermissions");
      if (reply?.ok && reply.data?.hostPermissionsMissing === false) {
        await refresh(true);
        return;
      }
      hostPermissionsResult.textContent = granted
        ? "サイトへのアクセス許可を確認できませんでした。ブラウザの拡張機能設定を確認してください。"
        : "サイトへのアクセスは許可されませんでした。";
    } catch {
      hostPermissionsResult.textContent =
        "サイトへのアクセス許可を求めることができませんでした。ブラウザの拡張機能設定を確認してください。";
    } finally {
      requestingHostPermissions = false;
      hostPermissionsButton.disabled = typeof W.permissions?.request !== "function";
    }
  });

  window.addEventListener("pagehide", () => clearTimeout(circuitRefreshTimer));
  refresh();
})();
