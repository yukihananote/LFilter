"use strict";

(() => {
  function normalizeLabel(text) {
    return String(text).normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
  }
  const labelSet = list => new Set(list.map(normalizeLabel));

  const PRIMARY_LABELS = labelSet([
    "チャンネルをおすすめに表示しない",
    "このチャンネルをおすすめに表示しない",
    "このチャンネルをおすすめしない"
  ]);
  // 同じ操作の表記揺れ。複数行に現れた場合は、表記で優劣をつけず見送る。
  const FALLBACK_LABELS = labelSet(["興味なし", "興味がない", "興味ない", "関心がない", "関心なし"]);
  const ANCHOR = "data-sn-yt-feedback-anchor";
  const POPUP_MASK = "data-sn-yt-feedback-popup";
  const OPENING = "data-sn-yt-feedback-opening";
  const BACKDROP = "tp-yt-iron-overlay-backdrop,iron-overlay-backdrop";
  const ACTION = 'button,[role="button"]';
  const MENU_HOST = [
    "ytd-menu-renderer", "yt-lockup-metadata-view-model",
    "ytm-menu", "ytm-menu-renderer", "ytm-shorts-lockup-view-model"
  ].join(",");
  const MENU_SLOT = [
    ".yt-lockup-metadata-view-model__menu-button", ".ytLockupMetadataViewModelMenuButton",
    ".ytm-shorts-lockup-view-model__menu-button", ".shortsLockupViewModelHostMenuButton",
    ".shortsLockupViewModelMenuButton"
  ].join(",");
  const NON_MENU_ZONE = [
    "ytd-thumbnail", "yt-thumbnail-view-model", "ytm-thumbnail",
    "ytd-thumbnail-overlay-toggle-button-renderer", "yt-thumbnail-overlay-toggle-button-view-model",
    "#overlays", "#thumbnail", ".yt-lockup-view-model-wiz__content-image",
    ".yt-lockup-view-model__content-image", ".ytLockupViewModelContentImage"
  ].join(",");
  const POPUP = [
    "tp-yt-iron-dropdown", "yt-contextual-sheet-layout", "yt-contextual-sheet-view-model",
    "ytd-menu-popup-renderer", 'ytd-popup-container [role="menu"]'
  ].join(",");
  const OTHER_POPUP = 'dialog[open],tp-yt-paper-dialog,yt-dialog-view-model,ytd-popup-container [role="listbox"]';
  const ROW = 'ytd-menu-service-item-renderer,yt-list-item-view-model,ytm-menu-service-item-renderer,[role="menuitem"]';
  const ACTION_ROW = 'ytd-menu-service-item-renderer,ytm-menu-service-item-renderer,[role="menuitem"]';
  const ITEM_CONTROL = [
    'button,[role="button"],[role="menuitem"],tp-yt-paper-item,a[href]',
    ".yt-list-item-view-model__button-or-link,.ytListItemViewModelButtonOrLink"
  ].join(",");
  const LEGACY_TRIGGER = "yt-icon-button#button,#button-shape,yt-button-shape#button-shape";
  const LEGACY_EXCLUDED = "#top-level-buttons-computed,#flexible-item-buttons,#top-level-buttons";
  const OPEN_LABEL = /^(?:操作メニュー|その他(?:の操作|のオプション)?|アクション メニュー|Action menu|More actions|More options)$/iu;

  function channelKey(D, key) {
    return typeof key === "string" && /^(?:\/channel\/|\/@|name:).+$/u.test(key) &&
      D.validKey("youtube", key);
  }

  function eligible(D, state, target, aliases) {
    if (!state || !D.enabled(state.settings, "youtube") || !target.card ||
        target.player || target.ownerConflict) return false;
    const keys = [target.key, ...aliases];
    return !keys.some(key => D.own(state.white, key) || D.own(state.once, key)) &&
      aliases.some(key => channelKey(D, key) && D.own(state.black, key));
  }

  function menuButton(card, cardSelector, cardVideo, id) {
    const candidates = [...card.querySelectorAll(ACTION)].filter(button => {
      if (button.disabled || button.getAttribute("aria-disabled") === "true" ||
          button.closest(NON_MENU_ZONE)) return false;

      const owner = button.closest(cardSelector);
      if (!owner || !card.contains(owner) || (owner !== card && cardVideo(owner) !== id)) return false;

      const host = button.closest(MENU_HOST);
      const label = (button.getAttribute("aria-label") || button.getAttribute("title") || "").trim();
      if (host?.matches("ytd-menu-renderer") && owner.contains(host)) {
        const excluded = button.closest(LEGACY_EXCLUDED);
        if (excluded && host.contains(excluded)) return false;

        // 内側の button にも #button があるため、ラッパー探索は親から始める。
        const wrapper = button.parentElement?.closest(LEGACY_TRIGGER);
        const direct = button.parentElement === host && button.id === "button";
        if (wrapper?.parentElement !== host && !direct) return false;
        return !label || OPEN_LABEL.test(label);
      }

      const slot = button.closest(MENU_SLOT);
      if (slot && owner.contains(slot)) return true;
      return Boolean(host && owner.contains(host) && OPEN_LABEL.test(label));
    });
    return candidates.length === 1 ? candidates[0] : null;
  }

  function create({ document, style, cardSelector, cardVideo, KeyboardEvent,
    now = Date.now, timer = setTimeout, untimer = clearTimeout, poll = 40,
    openTimeout = 1000, closeTimeout = 360, userDelay = 550, report = null }) {
    const queue = new Map();
    const attempted = new WeakMap();
    // 本番では標準ポーリング約2回分。短い openTimeout でも猶予を確保する。
    const fallbackGrace = Math.min(80, openTimeout * 2 / 3);
    let wake = null;
    let active = null;
    let userUntil = 0;
    let stopped = false;

    function visible(node) {
      if (!node?.isConnected || node.closest('[hidden],[aria-hidden="true"]')) return false;
      for (let parent = node; parent; parent = parent.parentElement) {
        const css = style(parent);
        if (css.display === "none" || css.visibility === "hidden" || css.visibility === "collapse") return false;
        // メニューのマスクは clip-path で描画だけを抑える。サイト側の opacity は開閉判定に使う。
        if (css.opacity === "0" && !parent.hasAttribute(ANCHOR)) return false;
      }
      return [...node.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
    }

    function outermost(nodes) {
      return nodes.filter(node => !nodes.some(other => node !== other && other.contains(node)));
    }

    function menus() {
      return outermost([...document.querySelectorAll(POPUP)].filter(visible));
    }

    function otherOpen() {
      return [...document.querySelectorAll(OTHER_POPUP)].some(visible);
    }

    function arm(delay = 0) {
      if (stopped || wake !== null || active || !queue.size || document.hidden) return;
      wake = timer(() => {
        wake = null;
        pump();
      }, delay);
    }

    function unstash(job) {
      job.node.removeAttribute(ANCHOR);
    }

    function unmask(job) {
      job.popup?.removeAttribute(POPUP_MASK);
    }

    function clearOpening(job) {
      if (!job.opening) return;
      job.opening = false;
      document.documentElement.removeAttribute(OPENING);
    }

    function menuRefs(button) {
      return [button.getAttribute("aria-controls"), button.getAttribute("aria-owns")]
        .filter(Boolean).join(" ").split(/\s+/u).filter(Boolean);
    }

    function related(refs, popup) {
      return refs.some(id => {
        const element = document.getElementById(id);
        return element && (popup.contains(element) || element.contains(popup));
      });
    }

    function soleOwned(job) {
      if (job.yielded || !job.popup) return false;
      const open = menus();
      return open.length === 1 && open[0] === job.popup && !otherOpen();
    }

    function closeOwned(job, target = job.popup) {
      if (!soleOwned(job)) return;
      target.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape", code: "Escape", keyCode: 27, which: 27,
        bubbles: true, composed: true, cancelable: true
      }));
    }

    function clickOwnedBackdrop(job) {
      if (!soleOwned(job)) return;
      const visibleBackdrops = [...document.querySelectorAll(BACKDROP)].filter(visible);
      if (visibleBackdrops.length !== 1 || job.backdropsBefore.has(visibleBackdrops[0])) return;
      visibleBackdrops[0].click();
    }

    async function waitForClose(job, stopOnCancel = false) {
      const deadline = now() + closeTimeout;
      while (now() < deadline && soleOwned(job) && !(stopOnCancel && job.cancelled)) {
        await pause(job);
      }
    }

    function cancel(node) {
      if (node) queue.delete(node);
      else queue.clear();
      if (!queue.size && wake !== null) {
        untimer(wake);
        wake = null;
      }
      const job = active;
      if (!job || (node && job.node !== node)) return;
      job.cancelled = true;
      unstash(job);
      job.signal?.();
    }

    function userInput(event) {
      if (!event.isTrusted) return;
      userUntil = now() + userDelay;
      if (active && !active.yielded) {
        const job = active;
        job.cancelled = true;
        // 手動入力に制御を渡す前の同期処理だけを許可し、以後は同じ DOM でも触らない。
        try { closeOwned(job); }
        finally {
          job.yielded = true;
          clearOpening(job);
          unstash(job);
          unmask(job);
          job.signal?.();
        }
      }
      arm(userDelay);
    }

    function pause(job, delay = poll) {
      return new Promise(resolve => {
        let id;
        const done = () => {
          if (job.signal !== done) return;
          job.signal = null;
          untimer(id);
          resolve();
        };
        job.signal = done;
        id = timer(done, delay);
      });
    }

    function observe() {
      active?.signal?.();
      arm();
    }

    function live(job) {
      return !stopped && !job.cancelled && !document.hidden && job.node.isConnected &&
        cardVideo(job.node) === job.id && job.current();
    }

    function claim(job, synchronous) {
      if (!job.clicked || job.yielded) return false;
      const open = menus();
      if (open.length !== 1 || otherOpen()) return false;
      const popup = open[0];
      const refs = menuRefs(job.button);
      const expandedNow = job.button.getAttribute("aria-expanded");
      const linked = related(refs, popup);
      const expanded = job.expandedBefore !== "true" && expandedNow === "true";
      // clicked はメニューが 0 件であることを確認した直後にだけ立てる。
      // IDREF がない場合、共有ポータルでは aria-expanded が欠落または
      // false のままでも開く。単一メニュー・事前の空状態・手動入力なしが前提。
      const unchangedCollapsed = expandedNow === job.expandedBefore &&
        (expandedNow === null || expandedNow === "false");
      const sharedPortalAsync = !job.hadMenuRefs && !refs.length &&
        unchangedCollapsed && Boolean(popup.closest("ytd-popup-container"));
      if (!synchronous && !linked && !expanded && !sharedPortalAsync) return false;
      job.popup = popup;
      popup.setAttribute(POPUP_MASK, "1");
      clearOpening(job);
      return true;
    }

    function labelOf(node) {
      return normalizeLabel(node.textContent);
    }

    function disabled(node) {
      return node.disabled || node.matches(":disabled") ||
        Boolean(node.closest('[disabled],[aria-disabled="true"],[inert]'));
    }

    function itemFor(rows, labels) {
      // 無効行も含めて重複を判定する。見た目が同じ複数行から推測で選ばない。
      const matches = rows.filter(row => labels.has(labelOf(row)));
      if (matches.length !== 1) return null;
      const row = matches[0];
      if (disabled(row)) return null;

      const declared = [...row.querySelectorAll(ITEM_CONTROL)];
      const controls = outermost(declared.filter(visible));
      if (controls.length > 1) return null;
      // 子コントロールが非表示または未描画なら、外側の行で代用しない。
      // 旧サービス項目と明示的な menuitem だけが行自体を操作対象にできる。
      const action = controls[0] ||
        (declared.length === 0 && row.matches(ACTION_ROW) ? row : null);
      if (!action || labelOf(action) !== labelOf(row) || disabled(action)) return null;
      if (action.closest("a[href]") || action.querySelector("a[href]")) return null;
      return action;
    }

    async function cleanup(job) {
      if (!soleOwned(job)) return;
      if (job.committed && !job.cancelled) await waitForClose(job, true);
      if (!soleOwned(job)) return;
      closeOwned(job);
      await waitForClose(job);

      if (!soleOwned(job)) return;
      // ポップアップ発のイベントで閉じなかった場合だけ、document を直接の対象にする。
      closeOwned(job, document);
      await waitForClose(job);

      if (!soleOwned(job)) return;
      clickOwnedBackdrop(job);
      await waitForClose(job);

      // 開状態の明示がないトリガーは、再クリックで開き直す恐れがあるため使わない。
      if (soleOwned(job) && !job.committed && !job.cancelled &&
          job.button.isConnected && cardVideo(job.node) === job.id &&
          job.button === menuButton(job.node, cardSelector, cardVideo, job.id) &&
          job.button.getAttribute("aria-expanded") === "true" &&
          (job.expandedBefore === "false" || related(menuRefs(job.button), job.popup))) {
        job.button.click();
        await waitForClose(job);
      }
      // サイトが閉鎖操作をすべて無視したら finally でマスクを外し、手動操作に戻す。
      // メニューが残っている間は pump が次のジョブを開始しない。
    }

    async function selectItem(job, deadline) {
      let pendingFallback = null;
      let fallbackAt = deadline;
      let seen = [];
      while (live(job) && soleOwned(job)) {
        const rows = outermost([...job.popup.querySelectorAll(ROW)].filter(visible));
        seen = rows.map(labelOf);
        const primary = itemFor(rows, PRIMARY_LABELS);
        const fallback = primary ? null : itemFor(rows, FALLBACK_LABELS);
        const checkedAt = now();

        if (fallback !== pendingFallback) {
          pendingFallback = fallback;
          fallbackAt = fallback ? Math.min(deadline, checkedAt + fallbackGrace) : deadline;
        }

        // 第1候補は即決。第2候補は猶予後または期限到達時に、
        // 同じ走査で第1候補がまだ選べないことを確認してから押す。
        const action = primary || (fallback && checkedAt >= fallbackAt ? fallback : null);
        if (action && live(job) && action.isConnected) {
          job.onCommit();
          job.committed = true;
          action.click();
          return;
        }
        if (checkedAt >= deadline) break;
        await pause(job, Math.max(0, Math.min(poll, deadline - checkedAt, fallbackAt - checkedAt)));
      }
      if (!job.committed && !job.cancelled && !job.yielded) {
        try { report?.(seen); } catch {}
      }
    }

    async function run(job) {
      try {
        if (!live(job)) return;
        job.button = menuButton(job.node, cardSelector, cardVideo, job.id);
        if (!job.button) return;
        // 元の data-sn-hidden は維持し、ポップアップのアンカーにだけボックスを作る。
        if (job.node.getAttribute("data-sn-hidden") === "1") job.node.setAttribute(ANCHOR, "1");
        if (!visible(job.button) || !live(job) || menus().length || otherOpen()) return;
        job.expandedBefore = job.button.getAttribute("aria-expanded");
        if (job.expandedBefore === "true") return;

        let ids = attempted.get(job.node);
        if (!ids) attempted.set(job.node, ids = new Set());
        job.hadMenuRefs = menuRefs(job.button).length > 0;
        job.backdropsBefore = new Set([...document.querySelectorAll(BACKDROP)].filter(visible));
        const deadline = now() + openTimeout;
        job.opening = true;
        document.documentElement.setAttribute(OPENING, "1");
        ids.add(job.id);
        job.clicked = true;
        job.button.click();
        claim(job, true);
        while (!job.popup && !job.yielded && now() < deadline) {
          // 設定変更などでキャンセル済みでも、所有できた遅延メニューは項目を押さずに閉じる。
          if (claim(job, false)) break;
          await pause(job);
        }
        if (!job.popup || !live(job)) return;

        await selectItem(job, deadline);
      } finally {
        try { await cleanup(job); }
        finally {
          clearOpening(job);
          unstash(job);
          unmask(job);
        }
      }
    }

    function pump() {
      if (stopped || active || document.hidden || !queue.size) return;
      if (userUntil > now()) { arm(userUntil - now()); return; }
      if (menus().length || otherOpen()) { arm(250); return; }
      for (const [node, job] of queue) {
        queue.delete(node);
        if (attempted.get(node)?.has(job.id) || !live(job)) continue;
        active = job;
        void run(job).catch(() => {
          // DOM が処理途中で壊れても拡張の走査と次のジョブを止めない。
        }).finally(() => {
          if (active === job) active = null;
          arm();
        });
        return;
      }
    }

    return {
      submit(item) {
        if (stopped || (active?.node === item.node && active.id === item.id) ||
            attempted.get(item.node)?.has(item.id)) return;
        queue.set(item.node, { ...item, cancelled: false, yielded: false });
        arm();
      },
      retain(nodes) {
        for (const node of queue.keys()) if (!nodes.has(node)) queue.delete(node);
        if (active && !active.committed && !nodes.has(active.node)) cancel(active.node);
      },
      cancel,
      observe,
      userInput,
      destroy() { stopped = true; cancel(); }
    };
  }

  globalThis.LFilterYouTubeFeedback = { channelKey, eligible, create };
})();
