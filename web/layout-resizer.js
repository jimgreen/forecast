/* 可拖拽侧边栏分隔轨（对齐 SCADA layout-resizer.js） */
(() => {
  "use strict";
  const STORAGE_KEY = "forecast-layout-sidebar-width-v1";
  const HIDDEN_KEY = "forecast-layout-sidebar-hidden-v1";

  function initResizer() {
    const shell = document.getElementById("workbenchShell");
    const handle = document.getElementById("sidebarResizer");
    if (!shell || !handle) return;

    const minW = 160;
    const maxW = 360;
    let lastW = 226;
    let hidden = false;

    const clamp = (v) => Math.max(minW, Math.min(maxW, v));
    const applyWidth = (w) => {
      const clamped = clamp(w);
      shell.style.setProperty("--workbench-sidebar-width", `${clamped}px`);
      lastW = clamped;
      try { localStorage.setItem(STORAGE_KEY, String(Math.round(clamped))); } catch (_) {}
    };
    const applyHidden = (next) => {
      hidden = Boolean(next);
      shell.classList.toggle("layout-first-hidden", hidden);
      handle.setAttribute("aria-expanded", String(!hidden));
      handle.textContent = hidden ? "›" : "‹";
      try { localStorage.setItem(HIDDEN_KEY, hidden ? "1" : "0"); } catch (_) {}
    };

    try {
      const savedW = Number.parseFloat(localStorage.getItem(STORAGE_KEY));
      if (Number.isFinite(savedW)) applyWidth(savedW);
      if (localStorage.getItem(HIDDEN_KEY) === "1") applyHidden(true);
      else applyHidden(false);
    } catch (_) {
      applyHidden(false);
    }

    let startX = null;
    let startW = lastW;
    let moved = false;

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const sidebar = shell.firstElementChild;
      startX = e.clientX;
      startW = sidebar ? sidebar.getBoundingClientRect().width : lastW;
      moved = false;
      handle.classList.add("is-dragging");
      document.body.classList.add("layout-resizing");
      handle.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });

    handle.addEventListener("pointermove", (e) => {
      if (startX === null) return;
      const delta = e.clientX - startX;
      if (Math.abs(delta) > 3) moved = true;
      const raw = startW + delta;
      if (hidden) {
        if (delta > 12) {
          applyHidden(false);
          applyWidth(Math.max(lastW, minW));
        }
        return;
      }
      if (raw <= 40) {
        applyHidden(true);
        return;
      }
      applyWidth(raw);
    });

    const endDrag = () => {
      if (startX === null) return;
      startX = null;
      handle.classList.remove("is-dragging");
      document.body.classList.remove("layout-resizing");
      if (!moved) {
        applyHidden(!hidden);
        if (!hidden) applyWidth(lastW);
      }
    };

    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
    handle.addEventListener("dblclick", () => {
      applyHidden(false);
      applyWidth(226);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initResizer);
  } else {
    initResizer();
  }
})();
