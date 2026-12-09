"use strict";

(() => {
  const controls = new WeakMap();
  const bars = new WeakSet();
  const events = ["click", "auxclick", "dblclick", "pointerdown", "pointerup", "mousedown", "mouseup",
    "touchstart", "touchend", "contextmenu", "keydown", "keyup"];

  function intercept(event) {
    let insideBar = false;
    let activate;
    for (const node of event.composedPath()) {
      if (!activate) activate = controls.get(node);
      if (bars.has(node)) { insideBar = true; break; }
    }
    if (!insideBar) return;
    const keyboard = event.type === "keydown" || event.type === "keyup";
    const activationKey = event.key === "Enter" || event.key === " ";
    if (keyboard && (!activate || !activationKey)) return;

    event.stopImmediatePropagation();
    if (keyboard || ["click", "auxclick", "dblclick", "contextmenu"].includes(event.type)) event.preventDefault();
    if (event.isTrusted && activate &&
        (event.type === "click" || (event.type === "keydown" && !event.repeat))) activate();
  }

  for (const type of events) window.addEventListener(type, intercept, { capture: true, passive: false });
  globalThis.LFilterInteractions = {
    registerBar: (bar) => bars.add(bar),
    registerChoice: (choice, activate) => controls.set(choice, activate)
  };
})();
