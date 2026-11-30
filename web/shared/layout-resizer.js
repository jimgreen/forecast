/* 可拖拽侧边栏分隔轨（遵循最新 web-ui-design sidebar-interactions.md 规范）
 * - 严格夹紧 168px–360px
 * - 向左拖至 <108px 自动吸附折叠为 56px 紧凑图标轨，向右拖出自动恢复展开
 * - 拖拽期间禁用宽度 transition 保证跟手零延迟
 * - 双击复位默认 226px，结束时触发 window resize 通知右侧 SVG/Canvas 重绘
 */
(() => {
  "use strict";
  const STORAGE_KEY = "forecast-layout-sidebar-width-v1";
  const DEFAULT_W = 226;

  function initResizer() {
    const shell = document.getElementById("workbenchShell");
    const handle = document.getElementById("sidebarResizer");
    if (!shell || !handle) return;

    const minW = 168;
    const maxW = 360;
    let lastW = DEFAULT_W;

    const clamp = (v) => Math.max(minW, Math.min(maxW, Math.round(v)));
    const notifyResize = () => {
      try { window.dispatchEvent(new Event("resize")); } catch (_) {}
    };
    const applyWidth = (w, persist = true) => {
      const clamped = clamp(w);
      shell.style.setProperty("--workbench-sidebar-width", `${clamped}px`);
      lastW = clamped;
      if (persist) {
        try { localStorage.setItem(STORAGE_KEY, String(clamped)); } catch (_) {}
      }
    };

    try {
      const savedW = Number.parseFloat(localStorage.getItem(STORAGE_KEY));
      if (Number.isFinite(savedW)) applyWidth(savedW, false);
    } catch (_) {}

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
      const isCollapsed = shell.classList.contains("sidebar-collapsed");
      if (isCollapsed) {
        if (raw >= 116) {
          window.ForecastApp?.setSidebarCollapsed?.(false, true);
          applyWidth(Math.max(minW, raw), false);
        }
        return;
      }
      if (raw < 108) {
        window.ForecastApp?.setSidebarCollapsed?.(true, true);
        return;
      }
      applyWidth(raw, false);
    });

    const endDrag = () => {
      if (startX === null) return;
      startX = null;
      handle.classList.remove("is-dragging");
      document.body.classList.remove("layout-resizing");
      if (moved) {
        if (!shell.classList.contains("sidebar-collapsed")) {
          applyWidth(lastW, true);
        }
        window.ForecastApp?.syncSidebarIndicator?.(true);
        notifyResize();
      }
    };

    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
    handle.addEventListener("dblclick", () => {
      window.ForecastApp?.setSidebarCollapsed?.(false);
      applyWidth(DEFAULT_W, true);
      notifyResize();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initResizer);
  } else {
    initResizer();
  }
})();
