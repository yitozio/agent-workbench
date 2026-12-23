"use strict";

// Top-bar Outlook split button: the body syncs, ▾ (or a right click) opens this menu.
function outlookBusy() {
  return outlookStarting || (!outlookPollFailed && ["queued", "running"].includes(latestOutlookJob?.status));
}

function outlookConnected() {
  return state?.configured && state.logs.some(row => ["login", "pull", "push"].includes(row.action));
}

function outlookMenuItems() {
  const off = !outlookConnected() || outlookBusy();
  const minutes = autoPullMinutes();
  return [
    {label: pullNote || "还没有拉取过", disabled: true},
    "-",
    {label: "同步（先拉取再推送）", disabled: off, run: () => outlookAction("sync")},
    {label: "仅拉取", disabled: off, run: () => outlookAction("pull")},
    {label: "仅推送…", disabled: off, run: () => outlookAction("push")},
    {label: "打开 Outlook 面板…", run: () => state && openSync()},
    "-",
    ...autoPullOptions.map(([value, label]) => ({
      label: (value === minutes ? "✓ " : "　") + (value ? "自动拉取：" : "") + label,
      checked: value === minutes,
      run: () => setAutoPullMinutes(value),
    })),
  ];
}

function openOutlookMenu(anchor) {
  if (!state) return;
  const box = anchor.getBoundingClientRect();
  showContextMenu({preventDefault() {}, clientX: box.left, clientY: box.bottom + 4}, outlookMenuItems());
  const menu = document.querySelector(".context-menu");
  $("outlook-menu").setAttribute("aria-expanded", "true");
  menu.addEventListener("keydown", key => {
    if (key.key === "Escape") $("outlook-menu").focus();
    const items = [...menu.querySelectorAll("button:not([disabled])")];
    const step = {ArrowDown: 1, ArrowUp: -1}[key.key];
    if (!step || !items.length) return;
    key.preventDefault();
    items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
  });
  new MutationObserver((_, watcher) => {
    if (menu.isConnected) return;
    $("outlook-menu").setAttribute("aria-expanded", "false");
    watcher.disconnect();
  }).observe(document.body, {childList: true});
}

function bindOutlookMenu() {
  let wasOpen = false;
  // The global pointerdown handler closes the menu first, so remember whether it was open.
  $("outlook-menu").addEventListener("pointerdown", () => {
    wasOpen = Boolean(document.querySelector(".context-menu"));
  }, true);
  $("outlook-menu").addEventListener("click", event => {
    if (wasOpen && event.detail) return;
    openOutlookMenu($("outlook-split"));
  });
  $("outlook-split").addEventListener("contextmenu", event => {
    event.preventDefault();
    openOutlookMenu($("outlook-split"));
  });
  $("open-sync").addEventListener("click", () => {
    if (!state) return;
    if (outlookConnected()) outlookAction("sync");
    else openSync();
  });
}
