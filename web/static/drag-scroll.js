"use strict";

function dragScrollSpeed(y, height, edge = 60) {
  if (y < 0 || y > height) return 0;
  const distance = Math.min(y, height - y);
  if (distance >= Math.min(edge, height / 2)) return 0;
  return (y < height / 2 ? -1 : 1) * Math.round(24 - 20 * distance / edge);
}

function startDragScroll(source, targetSelector) {
  const root = document.scrollingElement;
  let scroller = source.parentElement;
  while (scroller && scroller !== root) {
    if (scroller.scrollHeight > scroller.clientHeight &&
        /^(auto|scroll)$/.test(getComputedStyle(scroller).overflowY)) break;
    scroller = scroller.parentElement;
  }
  scroller ||= root;

  const listeners = new AbortController();
  const options = {capture: true, signal: listeners.signal};
  let frame = 0;
  let clientX, clientY, replay;

  function clearDropTargets() {
    document.querySelectorAll(targetSelector).forEach(target => target.classList.remove("drop-before", "drop-after"));
  }

  function speed() {
    if (clientX < 0 || clientX >= document.documentElement.clientWidth) return 0;
    if (scroller === root) return dragScrollSpeed(clientY, window.innerHeight);
    const rect = scroller.getBoundingClientRect();
    const top = Math.max(0, rect.top + scroller.clientTop);
    const bottom = Math.min(window.innerHeight, rect.top + scroller.clientTop + scroller.clientHeight);
    return dragScrollSpeed(clientY - top, bottom - top);
  }

  function schedule() {
    const step = speed();
    const position = scroller.scrollTop;
    if (!frame && (step < 0 && position > 0 ||
        step > 0 && position < scroller.scrollHeight - scroller.clientHeight)) {
      frame = requestAnimationFrame(scroll);
    }
  }

  function scroll() {
    frame = 0;
    const step = speed();
    if (!step || !source.isConnected) return;
    const before = scroller.scrollTop;
    scroller.scrollBy({top: step, behavior: "instant"});
    if (before === scroller.scrollTop) return;
    // Reuse the sortable's normal hit testing with the element now under the pointer.
    clearDropTargets();
    replay = new DragEvent("dragover", {
      bubbles: true, cancelable: true, clientX, clientY,
    });
    document.elementFromPoint(clientX, clientY)?.dispatchEvent(replay);
    schedule();
  }

  function pause() {
    cancelAnimationFrame(frame);
    frame = 0;
  }

  document.addEventListener("dragover", event => {
    if (event === replay) return;
    ({clientX, clientY} = event);
    if (speed()) schedule();
    else pause();
  }, options);
  document.addEventListener("dragleave", event => {
    if (event.relatedTarget || event.target !== document.documentElement &&
        event.target !== document.body && event.target !== document) return;
    pause();
    clearDropTargets();
  }, options);
  const stop = () => {
    pause();
    listeners.abort();
  };
  document.addEventListener("drop", stop, options);
  document.addEventListener("dragend", stop, options);
  source.addEventListener("dragend", stop, options);
}

if (typeof module !== "undefined" && module.exports) module.exports = {dragScrollSpeed};