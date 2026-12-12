"use strict";

(() => {
  const ANCHOR = "data-sn-x-feedback-anchor";
  const OPENING = "data-sn-x-feedback-opening";
  const MASK = "data-sn-x-feedback-mask";

  const MENU = '#layers [role="menu"],#layers [data-testid="Dropdown"],[role="menu"],[data-testid="Dropdown"]';
  const DIALOG = '#layers [role="dialog"],#layers [data-testid="confirmationSheetDialog"],[role="dialog"],[data-testid="confirmationSheetDialog"]';
  const SURFACE = `${MENU},${DIALOG},dialog[open],[aria-modal="true"]`;
  const CARET = 'button[data-testid="caret"],[role="button"][data-testid="caret"]';
  const CONFIRM = '[data-testid="confirmationSheetConfirm"]';
  const CANCEL = '[data-testid="confirmationSheetCancel"]';
  const REVERSE = /解除|\bun(?:mute|block)\b/iu;
  const ACTION_LABEL = {
    mute: [
      /^Mute @([a-z0-9_]{1,15})$/iu,
      /^@([a-z0-9_]{1,15})(?: ?さん)? ?をミュート(?:する)?$/iu,
      /^Mute$/iu,
      /^ミュート(?:する)?$/iu
    ],
    block: [
      /^Block @([a-z0-9_]{1,15})$/iu,
      /^@([a-z0-9_]{1,15})(?: ?さん)? ?をブロック(?:する)?$/iu,
      /^Block$/iu,
      /^ブロック(?:する)?$/iu
    ]
  };
  const REVERSE_LABEL = {
    mute: [
      /^Unmute @([a-z0-9_]{1,15})$/iu,
      /^@([a-z0-9_]{1,15})(?: ?さん)? ?の?ミュートを?解除(?:する)?$/iu,
      /^Unmute$/iu,
      /^ミュートを?解除(?:する)?$/iu
    ],
    block: [
      /^Unblock @([a-z0-9_]{1,15})$/iu,
      /^@([a-z0-9_]{1,15})(?: ?さん)? ?の?ブロックを?解除(?:する)?$/iu,
      /^Unblock$/iu,
      /^ブロックを?解除(?:する)?$/iu
    ]
  };

  function label(value) {
    return String(value ?? "").normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
  }

  function matchLabel(patterns, text) {
    for (const pattern of patterns) {
      const match = pattern.exec(text);
      if (match) return { matched: true, handle: match[1] ? match[1].toLowerCase() : null };
    }
    return null;
  }

  function parseActionLabel(text, action) {
    if (!text) return null;
    if (!REVERSE.test(text)) {
      const apply = matchLabel(ACTION_LABEL[action], text);
      if (apply) return { state: "apply", handle: apply.handle };
    }
    const reverse = matchLabel(REVERSE_LABEL[action], text);
    return reverse ? { state: "reverse", handle: reverse.handle } : null;
  }

  function onlyHandle(text, handle) {
    const normalized = label(text);
    if (REVERSE.test(normalized)) return false;
    const handles = new Set(
      [...normalized.matchAll(/(?:^|[^a-z0-9_@])@([a-z0-9_]+)/giu)]
        .map(match => match[1].toLowerCase())
    );
    return handles.size === 1 && handles.has(handle);
  }

  function create({
    document, view = null, style, KeyboardEvent, now = Date.now,
    timer = setTimeout, untimer = globalThis.clearTimeout,
    poll = 35, openTimeout = 800, confirmTimeout = 1000, lateTimeout = 1500,
    report = null
  }) {
    let active = null;
    let inputSeq = 0;
    let scrollSeq = 0;
    let stopped = false;
    const sweeps = new Set();
    const settleTimers = new Set();
    const seen = new Map();

    function visible(node) {
      if (!node?.isConnected || node.closest('[hidden],[aria-hidden="true"]')) return false;
      for (let p = node; p; p = p.parentElement) {
        const css = style(p);
        if (css.display === "none" || /^(hidden|collapse)$/.test(css.visibility)) return false;
      }
      return [...node.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
    }

    function enabled(node) {
      return !node.matches(":disabled") &&
        !node.closest('[disabled],[aria-disabled="true"],[inert]');
    }

    function clickable(node) {
      return typeof node.click === "function" && enabled(node) &&
        !node.closest("a[href]") && !node.querySelector("a[href]");
    }

    function editing() {
      const el = document.activeElement;
      return !!el && el !== document.body && Boolean(el.isContentEditable ||
        el.matches?.('input,textarea,select,[role="textbox"],[contenteditable=""],[contenteditable="true"]'));
    }

    function outermost(nodes) {
      return nodes.filter(node => !nodes.some(other => other !== node && other.contains(node)));
    }

    function surfaces() {
      return outermost([...document.querySelectorAll(SURFACE)].filter(visible));
    }

    function sole(node) {
      const all = surfaces();
      return all.length === 1 && all[0] === node;
    }

    function setOpening(job, phase) {
      job.opening = true;
      document.documentElement.setAttribute(OPENING, phase);
    }

    function stopOpening(job) {
      if (job.opening) document.documentElement.removeAttribute(OPENING);
      job.opening = false;
    }

    function mask(job, node) {
      job.masked.add(node);
      node.setAttribute(MASK, "1");
    }

    function release(job) {
      stopOpening(job);
      if (job.anchored) job.hide.removeAttribute(ANCHOR);
      job.anchored = false;
      job.released = true;
      for (const node of job.masked) node.removeAttribute(MASK);
      job.masked.clear();
    }

    function restore(job) {
      if (!job.clicked) return;
      const el = document.activeElement;
      const ours = !!el && el !== document.body &&
        (job.node.contains?.(el) || job.menu?.contains?.(el) || job.dialog?.contains?.(el));
      if (ours) {
        try {
          const before = job.focusBefore;
          if (before?.isConnected && before !== document.body && !job.node.contains?.(before) &&
              typeof before.focus === "function") {
            before.focus({ preventScroll: true });
          } else {
            el.blur?.();
          }
        } catch {}
      }
      if (!job.yielded && !job.userScrolled && !job.released && job.node.isConnected &&
          Number.isFinite(job.topBefore) && typeof job.node.getBoundingClientRect === "function" &&
          typeof view?.scrollBy === "function") {
        const delta = job.node.getBoundingClientRect().top - job.topBefore;
        if (Math.abs(delta) >= 1) view.scrollBy(0, delta);
      }
    }

    function settle(job) {
      if (stopped || !job.clicked || job.userScrolled || inputSeq !== job.clickInputSeq) return;
      const seq = inputSeq;
      const sseq = scrollSeq;
      let count = 0;
      let id;
      const tick = () => {
        settleTimers.delete(id);
        if (stopped || document.hidden || inputSeq !== seq || scrollSeq !== sseq ||
            (active && active !== job)) return;
        try { restore(job); } catch {}
        if (++count < 3) {
          id = timer(tick, poll * 2);
          settleTimers.add(id);
        }
      };
      id = timer(tick, poll * 2);
      settleTimers.add(id);
    }

    function live(job) {
      return !stopped && !job.cancelled && now() < job.expires && !document.hidden &&
        job.node.isConnected && job.hide.isConnected && job.hide.contains(job.node);
    }

    function trigger(job) {
      const found = [...job.node.querySelectorAll(CARET)].filter(node =>
        node.closest("article") === job.node &&
        !node.closest('[role="link"]:not(a)') && clickable(node) && visible(node));
      return found.length === 1 ? found[0] : null;
    }

    function inspectMenu(menu, job) {
      const handle = String(job.handle ?? "").toLowerCase();
      const rows = [...menu.querySelectorAll('[role="menuitem"]')].filter(row =>
        !row.parentElement?.closest('[role="menuitem"]') && visible(row)
      );
      const fields = rows.map(row => {
        const ariaRaw = row.getAttribute("aria-label");
        return {
          row,
          text: label(row.textContent),
          ariaRaw,
          aria: label(ariaRaw)
        };
      });

      const handles = new Set();
      for (const { text, aria } of fields) {
        for (const value of [text, aria]) {
          for (const match of value.matchAll(/(?:^|[^a-z0-9_@])@([a-z0-9_]+)/giu)) {
            handles.add(match[1].toLowerCase());
          }
        }
      }
      if (handles.size > 0 && (handles.size !== 1 || !handles.has(handle))) {
        return { state: "stop", reason: "menu-handle-conflict" };
      }
      const anchored = handles.size === 1 && handles.has(handle);

      const matches = [];
      for (const { row, text, ariaRaw, aria } of fields) {
        const t = parseActionLabel(text, job.action);
        const a = ariaRaw ? parseActionLabel(aria, job.action) : null;
        if (!t && !a) continue;
        if (!t || (ariaRaw && (!a || a.state !== t.state))) {
          return { state: "stop", reason: "row-label-conflict" };
        }
        if ([t, a].some(parsed => parsed?.handle && parsed.handle !== handle)) {
          return { state: "stop", reason: "row-handle-conflict" };
        }
        if (!t.handle && !a?.handle && !anchored) {
          return { state: "stop", reason: "row-handle-unverified" };
        }
        const testid = (row.getAttribute("data-testid") || "").toLowerCase();
        if (t.state === "reverse") {
          if (testid && testid !== (job.action === "mute" ? "unmute" : "unblock")) continue;
        } else if (job.action === "block" ? (testid && testid !== "block") :
            /^(?:unmute|block|unblock)$/.test(testid)) {
          continue;
        }
        matches.push({ row, state: t.state });
      }

      if (!matches.length) return { state: "stop", reason: "row-unmatched" };
      if (matches.length !== 1) return { state: "stop", reason: "row-ambiguous" };
      const matched = matches[0];
      if (matched.state === "reverse") return { state: "already" };
      return clickable(matched.row)
        ? { state: "ready", row: matched.row }
        : { state: "stop", reason: "row-not-clickable" };
    }

    function matchingDialog(dialog, job) {
      if (!onlyHandle(dialog.textContent, job.handle)) return null;
      const candidates = [...dialog.querySelectorAll(CONFIRM)].filter(visible);
      if (candidates.length !== 1) return null;
      const button = candidates[0];
      const aria = button.getAttribute("aria-label");
      const isBlock = value => /^(?:Block|ブロック(?:する)?)$/iu.test(label(value));
      return button.matches('button,[role="button"]') && clickable(button) &&
        isBlock(button.textContent) && (!aria || isBlock(aria)) ? button : null;
    }

    function pause(job) {
      return new Promise(resolve => {
        let id;
        const done = () => {
          if (job.wake !== done) return;
          job.wake = null;
          untimer?.(id);
          resolve();
        };
        job.wake = done;
        id = timer(done, poll);
      });
    }

    async function step(job, timeout, attempt) {
      let end = now() + timeout;
      let last = now();
      let wasPaused = false;
      while (live(job)) {
        const time = now();
        const paused = Boolean(job.paused?.());
        if (paused || wasPaused) end += Math.max(0, time - last);
        last = time;
        wasPaused = paused;

        if (!paused) {
          if (time >= end || !job.current()) return false;
          if (attempt(surfaces())) return true;
        }
        await pause(job);
      }
      return false;
    }

    function escapeMenu(menu) {
      menu.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape", code: "Escape", keyCode: 27, which: 27,
        bubbles: true, composed: true, cancelable: true
      }));
    }

    function cancelDialog(dialog, handle) {
      if (!sole(dialog) || !onlyHandle(dialog.textContent, handle)) return false;
      const buttons = [...dialog.querySelectorAll(CANCEL)].filter(visible);
      if (buttons.length === 1 && clickable(buttons[0]) &&
          /^(?:Cancel|キャンセル)$/iu.test(label(buttons[0].textContent))) {
        buttons[0].click();
        return true;
      }
      return false;
    }

    function closeOwned(job) {
      // マスク中・確認待ちの所有済み UI は yielded や非表示タブでも閉じる。確定クリック後は触らない。
      if (job.sent) return;
      if (job.dialog?.isConnected) cancelDialog(job.dialog, job.handle);
      else if (job.menu?.isConnected && sole(job.menu)) escapeMenu(job.menu);
    }

    function sweepLate(job) {
      if (stopped || lateTimeout <= 0) return;
      const startInputSeq = inputSeq;
      const blockDialogSweep = job.action === "block" && job.rowClicked;
      const until = now() + lateTimeout;
      const sweep = { id: 0, done: false, job, userOwned: false, escaped: false };
      const blockInterrupted = () => blockDialogSweep && (sweep.userOwned || inputSeq !== startInputSeq);
      const finish = () => {
        if (sweep.done) return;
        sweep.done = true;
        if (sweep.id) untimer?.(sweep.id);
        sweep.id = 0;
        sweeps.delete(sweep);
      };
      sweep.finish = finish;
      sweeps.add(sweep);

      const tick = () => {
        sweep.id = 0;
        try {
          if (stopped || now() >= until || blockInterrupted()) return finish();
          const userActed = sweep.userOwned;
          const open = surfaces();
          if (open.length === 1) {
            const s = open[0];
            if (blockDialogSweep && s.matches(DIALOG) && matchingDialog(s, job)) {
              if (blockInterrupted()) return finish();
              if (cancelDialog(s, job.handle)) return finish();
            } else if (!sweep.escaped && !userActed && !blockInterrupted() && s.matches(MENU) &&
                       job.button?.isConnected && job.button.getAttribute("aria-expanded") === "true") {
              escapeMenu(s);
              sweep.escaped = true;
              if (!blockDialogSweep) return finish();
            }
          }
          if (userActed || blockInterrupted()) return finish();
        } catch {
          return finish();
        }
        sweep.id = timer(tick, poll);
      };
      sweep.id = timer(tick, poll);
    }

    async function run(job) {
      let unmatchedReason = "";
      try {
        if (!live(job) || job.paused?.() || !job.current() || surfaces().length) {
          unmatchedReason = !live(job) ? "stale-before-start" :
            job.paused?.() ? "paused-before-start" :
            !job.current() ? "inactive-before-start" : "surface-open";
          return;
        }
        if (job.hide.getAttribute("data-sn-hidden") === "1") {
          job.hide.setAttribute(ANCHOR, "1");
          job.anchored = true;
        }
        const button = trigger(job);
        if (!button || button.getAttribute("aria-expanded") === "true" ||
            !live(job) || job.paused?.() || !job.current() || surfaces().length) {
          unmatchedReason = !button ? "no-trigger" :
            button.getAttribute("aria-expanded") === "true" ? "already-expanded" :
            !live(job) ? "stale-before-click" :
            job.paused?.() ? "paused-before-click" :
            !job.current() ? "inactive-before-click" : "surface-open";
          return;
        }

        job.focusBefore = document.activeElement ?? null;
        job.topBefore = typeof job.node.getBoundingClientRect === "function"
          ? job.node.getBoundingClientRect().top : NaN;
        job.button = button;
        job.clicked = true;
        job.clickInputSeq = inputSeq;
        setOpening(job, "menu");
        button.click();

        const opened = await step(job, openTimeout, open => {
          const menu = open.length === 1 ? open[0] : null;
          if (!menu?.matches(MENU) || trigger(job) !== button) return false;
          job.menu = menu;
          mask(job, menu);
          stopOpening(job);
          return true;
        });
        if (!opened) {
          if (!job.cancelled && !job.yielded) unmatchedReason = "menu-open-failed";
          return;
        }

        let selectReason = "row-unmatched";
        let readyMenuRow = null;
        const selected = await step(job, openTimeout, open => {
          if (open.length !== 1 || open[0] !== job.menu || trigger(job) !== button) {
            selectReason = "menu-changed";
            return false;
          }
          const inspected = inspectMenu(job.menu, job);
          if (inspected.state === "already") {
            job.already = true;
            return true;
          }
          if (inspected.state !== "ready") {
            selectReason = inspected.reason || "row-unmatched";
            return false;
          }
          const { row } = inspected;

          if (job.action === "mute") {
            if (typeof job.commitClick === "function") {
              readyMenuRow = row;
              return true;
            }
            job.sent = true;
          } else {
            job.rowClicked = true;
            setOpening(job, "confirm");
          }
          row.click();
          return true;
        });
        if (!selected || job.sent || job.already) {
          if (!selected && !job.cancelled && !job.yielded) unmatchedReason = selectReason;
          return;
        }
        if (readyMenuRow) {
          const committed = await job.commitClick(job, () => {
            const open = surfaces();
            if (!live(job) || job.paused?.() || !job.current() ||
                open.length !== 1 || open[0] !== job.menu || trigger(job) !== button) return false;
            const rechecked = inspectMenu(job.menu, job);
            if (rechecked.state !== "ready") return false;
            job.sent = true;
            rechecked.row.click();
            return true;
          });
          if (!committed && !job.cancelled && !job.yielded) unmatchedReason = "commit-aborted";
          return;
        }

        const openedDialog = await step(job, confirmTimeout, open => {
          const dialog = open.length === 1 ? open[0] : null;
          if (!dialog || dialog === job.menu || !dialog.matches(DIALOG)) return false;
          if (!onlyHandle(dialog.textContent, job.handle)) return false;
          job.dialog = dialog;
          mask(job, dialog);
          stopOpening(job);
          return true;
        });
        if (!openedDialog) {
          if (!job.cancelled && !job.yielded) unmatchedReason = "confirm-open-failed";
          return;
        }

        let readyConfirm = false;
        await step(job, confirmTimeout, open => {
          if (open.length !== 1 || open[0] !== job.dialog) return false;
          const confirm = matchingDialog(job.dialog, job);
          if (!confirm) return false;
          if (typeof job.commitClick === "function") {
            readyConfirm = true;
            return true;
          }
          job.sent = true;
          confirm.click();
          return true;
        });
        if (readyConfirm && !job.sent && !job.cancelled && !job.yielded) {
          const committed = await job.commitClick(job, () => {
            const open = surfaces();
            if (!live(job) || job.paused?.() || !job.current() ||
                open.length !== 1 || open[0] !== job.dialog) return false;
            const reconfirm = matchingDialog(job.dialog, job);
            if (!reconfirm) return false;
            job.sent = true;
            reconfirm.click();
            return true;
          });
          if (!committed && !job.cancelled && !job.yielded) unmatchedReason = "commit-aborted";
          return;
        }
        if (!job.sent && !job.cancelled && !job.yielded) unmatchedReason = "confirm-unmatched";
      } finally {
        try { closeOwned(job); }
        finally {
          try { restore(job); } catch {}
          try { settle(job); } catch {}
          try { release(job); }
          finally {
            if (!job.sent && !job.already) seen.delete(job.rev);
            if (!job.sent && job.clicked && !job.already) sweepLate(job);
            if (active === job) active = null;
            const reason = job.already ? "already" : job.sent ? "sent" :
              job.yielded ? "yielded" : job.cancelled ? "cancelled" : "unmatched";
            if (reason === "unmatched") {
              try { report?.(unmatchedReason || "unmatched"); } catch {}
            }
            try { job.onResult?.({ ok: job.sent || Boolean(job.already), reason }); } catch {}
          }
        }
      }
    }

    return {
      canStart() {
        return !stopped && !active && sweeps.size === 0 && !document.hidden && !editing() && surfaces().length === 0;
      },

      ownsFocus() {
        const job = active;
        const el = document.activeElement;
        if (!job || !job.clicked || job.sent || job.cancelled || !el || el === document.body) return false;
        return Boolean(job.menu?.contains?.(el) || job.dialog?.contains?.(el) ||
          (job.opening && el.closest?.(SURFACE)));
      },

      noteScroll() {
        scrollSeq++;
        if (active) active.userScrolled = true;
      },

      noteInput(target = null) {
        inputSeq++;
        for (const s of [...sweeps]) {
          try {
            if (target && (s.job.button === target || s.job.button?.contains?.(target))) {
              s.userOwned = true;
            }
          } catch {}
          if (s.userOwned || (s.job.action === "block" && s.job.rowClicked)) s.finish();
        }
      },

      submit(item) {
        const time = now();
        const expires = item.expires ?? time + 8000;
        for (const [rev, until] of seen) if (until <= time) seen.delete(rev);

        if (stopped || active || !Number.isSafeInteger(item.rev) || item.rev < 0 ||
            !Number.isSafeInteger(expires) || expires <= time ||
            seen.has(item.rev) || seen.size >= 256 ||
            !/^[a-z0-9_]{1,15}$/.test(item.handle) ||
            (item.action !== "mute" && item.action !== "block")) return false;

        for (const id of settleTimers) untimer?.(id);
        settleTimers.clear();
        seen.set(item.rev, expires);
        const job = active = {
          ...item, expires, opening: false, anchored: false, released: false,
          clicked: false, rowClicked: false, userScrolled: false,
          cancelled: false, yielded: false, sent: false, already: false,
          masked: new Set()
        };
        void run(job).catch(() => {});
        return true;
      },

      cancel(yielded = false) {
        const job = active;
        if (!job) return;
        job.cancelled = true;
        job.yielded ||= yielded;
        job.cancelWait?.();
        job.wake?.();
      },

      destroy() {
        stopped = true;
        for (const s of [...sweeps]) s.finish();
        for (const id of settleTimers) untimer?.(id);
        settleTimers.clear();
        const job = active;
        if (job) {
          job.cancelled = true;
          job.yielded = true;
          job.cancelWait?.();
          job.wake?.();
        }
      }
    };
  }

  globalThis.LFilterXFeedback = { create };
})();
