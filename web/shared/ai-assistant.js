/* 南极考察站新能源预测平台 · DeepSeek + Agent Harness 实用化 AI 控制台浮窗
 * 特性：8 向自由缩放 + 拖拽移动 + 跟随主画面 14 套主题 + 左侧可筛选/可删历史指令栏
 *     + 独立「日志 / 结果 / 分屏」三态主区 + 指令排队/插入/重排/撤回/删除 + 多人独立 client_id 隔离
 */
(() => {
  "use strict";

  const KEY_CLIENT = "forecast.aiClientId.v1";
  const KEY_SESSION = "forecast.aiSessionId.v1";
  const KEY_GEOM = "forecast.aiWindowGeom.v1";
  const KEY_SB_OPEN = "forecast.aiSbOpen.v1";
  const KEY_SB_MODE = "forecast.aiSbMode.v1";
  const KEY_SB_W = "forecast.aiSbW.v1";
  const KEY_SPLIT_W = "forecast.aiSplitW.v1";
  const KEY_LOCAL_HIST = "forecast.aiLocalHistory.v1";

  const I = () => window.ForecastI18n;
  const App = () => window.ForecastApp;
  const t = (k, p) => {
    let s = I() ? I().t(k, p) : k;
    if (p && typeof p === "object") {
      Object.entries(p).forEach(([pk, pv]) => {
        s = s.replace(`{${pk}}`, String(pv));
      });
    }
    return s;
  };
  const esc = (v) =>
    String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));

  function genId(prefix) {
    const rnd = Math.random().toString(16).slice(2, 10);
    return `${prefix}-${Date.now().toString(36)}-${rnd}`;
  }

  /**
   * 兼容局域网非 HTTPS 与原生 <dialog open> 顶层焦点隔离的安全剪贴板复制。
   * 优先尝试 navigator.clipboard.writeText，失败或不可用时回退 textarea + execCommand('copy')。
   */
  function safeCopyText(text) {
    const content = String(text ?? "");
    const fallbackCopy = () => {
      try {
        const ta = document.createElement("textarea");
        ta.value = content;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-9999px";
        ta.style.left = "-9999px";
        ta.style.opacity = "0";
        ta.style.pointerEvents = "none";
        const openDialogs = document.querySelectorAll("dialog[open]");
        const container = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : (document.body || document.documentElement);
        const prevActive = document.activeElement;
        container.appendChild(ta);
        ta.focus({ preventScroll: true });
        ta.select();
        ta.setSelectionRange(0, content.length);
        let ok = false;
        try {
          ok = document.execCommand("copy");
        } finally {
          ta.remove();
          if (prevActive && typeof prevActive.focus === "function") {
            try { prevActive.focus({ preventScroll: true }); } catch (_) {}
          }
        }
        return ok;
      } catch (_) {
        return false;
      }
    };

    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function" && window.isSecureContext) {
      return navigator.clipboard.writeText(content).then(
        () => true,
        () => fallbackCopy(),
      );
    }
    return Promise.resolve(fallbackCopy());
  }

  function loadClientId() {
    try {
      const saved = (localStorage.getItem(KEY_CLIENT) || "").trim();
      if (saved) return saved;
      const fresh = `usr-${Math.random().toString(16).slice(2, 10)}`;
      localStorage.setItem(KEY_CLIENT, fresh);
      return fresh;
    } catch (_) {
      return `usr-${Math.random().toString(16).slice(2, 10)}`;
    }
  }

  function loadLocalHistory() {
    try {
      const arr = JSON.parse(localStorage.getItem(KEY_LOCAL_HIST) || "[]");
      return Array.isArray(arr) ? arr.slice(0, 100) : [];
    } catch (_) {
      return [];
    }
  }

  function saveLocalHistory(list) {
    try {
      localStorage.setItem(KEY_LOCAL_HIST, JSON.stringify((list || []).slice(0, 100)));
    } catch (_) {}
  }

  function loadGeom() {
    try {
      const g = JSON.parse(localStorage.getItem(KEY_GEOM) || "null");
      if (g && Number.isFinite(g.w) && Number.isFinite(g.h)) return g;
    } catch (_) {}
    return { w: 780, h: 640, left: null, top: null };
  }

  const aiState = {
    open: false,
    maximized: false,
    configOpen: false,
    clientId: loadClientId(),
    sessionId: (() => {
      try { return localStorage.getItem(KEY_SESSION) || ""; } catch (_) { return ""; }
    })(),
    geom: loadGeom(),
    sbOpen: (() => {
      try {
        const v = localStorage.getItem(KEY_SB_OPEN);
        return v === null ? true : v === "1";
      } catch (_) { return true; }
    })(),
    sbMode: (() => {
      try { return localStorage.getItem(KEY_SB_MODE) === "floating" ? "floating" : "docked"; } catch (_) { return "docked"; }
    })(),
    sbWidth: (() => {
      try {
        const w = parseInt(localStorage.getItem(KEY_SB_W) || "", 10);
        return Number.isFinite(w) && w >= 170 && w <= 380 ? w : 228;
      } catch (_) { return 228; }
    })(),
    splitPct: (() => {
      try {
        const p = parseFloat(localStorage.getItem(KEY_SPLIT_W) || "");
        return Number.isFinite(p) && p >= 25 && p <= 72 ? p : 44;
      } catch (_) { return 44; }
    })(),
    activeTab: "log", // "log" | "result" | "split"
    sbSearch: "",
    sbTimeFilter: "all",
    sbStatusFilter: "all",
    activeTaskId: null, // 当前运行中的 task_id
    activeAbort: null,
    selectedTaskId: "", // 结果直览与历史栏选中的 task_id
    queue: [], // [{ id, text, createdAt }]
    queueCollapsed: false,
    history: loadLocalHistory(), // 按时间倒序存储每个已完成/运行中指令卡片
    messages: [], // 日志页时间正序消息流
    config: {
      mode: "offline_harness",
      model: "deepseek-chat",
      base_url: "https://api.deepseek.com",
      has_api_key: false,
      api_key_masked: "",
      max_steps: 6,
      require_approval_for_write: true,
      tools_count: 14,
    },
    confirmCallback: null,
    ctxTargetTaskId: null,
    inputHistIdx: -1,
    inputHistDraft: "",
    inputHistSnap: [],
  };

  function getPageContext() {
    const app = App();
    const st = app ? app.state : null;
    const domain = st?.activeDomain || "renewable";
    const pointId = st?.selectedPoint || (domain === "weather" ? "P008" : "P001");
    const horizon = st?.activeHorizon || "day_ahead";
    const route = st?.currentRoute?.path || window.location.pathname || "/home";
    const dateInput = document.querySelector("#ctxEvalDate, #monDateInput, #scrDateInput, input[type='date']");
    const dateVal = dateInput && dateInput.value ? dateInput.value : "";
    return { route, domain, point_id: pointId, horizon, date: dateVal || null };
  }

  async function apiReq(url, opts = {}) {
    const headers = {
      "Content-Type": "application/json",
      "X-Client-Id": aiState.clientId,
      ...(opts.headers || {}),
    };
    const resp = await fetch(url, { ...opts, headers });
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { throw new Error(`HTTP ${resp.status}: ${text.slice(0, 120)}`); }
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  function formatTimeShort(tsMs) {
    if (!tsMs) return "—";
    const d = new Date(tsMs);
    if (!Number.isFinite(d.getTime())) return "—";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function stripBrief(md) {
    return String(md || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/[#>*_`~|\-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function highlightKw(text, kw) {
    const raw = String(text || "");
    if (!kw) return esc(raw);
    const safeKw = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    try {
      return raw
        .split(new RegExp(`(${safeKw})`, "gi"))
        .map((part, idx) => (idx % 2 === 1 ? `<mark class="ai-sb-hl">${esc(part)}</mark>` : esc(part)))
        .join("");
    } catch (_) {
      return esc(raw);
    }
  }

  /** 安全 Markdown 渲染（支持标题、粗体、代码、列表、引用与表格）。 */
  function renderMarkdown(md) {
    const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
    const parts = [];
    let inList = false;
    let i = 0;

    const inlineFmt = (s) =>
      esc(s)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

    const closeList = () => {
      if (inList) { parts.push("</ul>"); inList = false; }
    };

    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) { closeList(); i += 1; continue; }
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|\s*:?-{2,}/.test(lines[i + 1].trim())) {
        closeList();
        const parseRow = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const headers = parseRow(trimmed);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) { rows.push(parseRow(lines[i])); i += 1; }
        parts.push(
          `<table class="ai-md-table"><thead><tr>${headers.map((h) => `<th>${inlineFmt(h)}</th>`).join("")}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td>${inlineFmt(r[ci] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`
        );
        continue;
      }
      if (trimmed.startsWith("### ")) { closeList(); parts.push(`<h4>${inlineFmt(trimmed.slice(4))}</h4>`); }
      else if (trimmed.startsWith("## ")) { closeList(); parts.push(`<h3>${inlineFmt(trimmed.slice(3))}</h3>`); }
      else if (trimmed.startsWith("> ")) { closeList(); parts.push(`<blockquote>${inlineFmt(trimmed.slice(2))}</blockquote>`); }
      else if (/^[-*•]\s+/.test(trimmed)) {
        if (!inList) { parts.push("<ul>"); inList = true; }
        parts.push(`<li>${inlineFmt(trimmed.replace(/^[-*•]\s+/, ""))}</li>`);
      } else {
        closeList();
        parts.push(`<p>${inlineFmt(trimmed)}</p>`);
      }
      i += 1;
    }
    closeList();
    return parts.join("");
  }

  /* ==================== 历史过滤、增删与服务端同步 ==================== */
  function getFilteredHistory() {
    const kw = aiState.sbSearch.trim().toLowerCase();
    const now = Date.now();
    const today0 = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();
    const minTs =
      aiState.sbTimeFilter === "today" ? today0 :
      aiState.sbTimeFilter === "24h" ? now - 24 * 3600 * 1000 :
      aiState.sbTimeFilter === "7d" ? now - 7 * 24 * 3600 * 1000 :
      aiState.sbTimeFilter === "30d" ? now - 30 * 24 * 3600 * 1000 : 0;

    return aiState.history.filter((it) => {
      if (minTs && (it.created_ts || 0) < minTs) return false;
      if (aiState.sbStatusFilter !== "all" && (it.status || "done") !== aiState.sbStatusFilter) return false;
      if (!kw) return true;
      const hay = `${it.prompt || ""} ${(it.steers || []).join(" ")} ${it.reply || ""}`.toLowerCase();
      return hay.includes(kw);
    });
  }

  function upsertHistoryEntry(entry) {
    const idx = aiState.history.findIndex((h) => h.task_id === entry.task_id);
    if (idx >= 0) aiState.history[idx] = { ...aiState.history[idx], ...entry };
    else aiState.history.unshift(entry);
    aiState.history = aiState.history.slice(0, 100);
    saveLocalHistory(aiState.history);
  }

  async function syncServerHistory() {
    try {
      const res = await apiReq(`/api/ai/history?limit=80&client_id=${encodeURIComponent(aiState.clientId)}`);
      const remote = Array.isArray(res.items) ? res.items : [];
      const byId = new Map();
      aiState.history.forEach((h) => byId.set(h.task_id, h));
      remote.forEach((r) => {
        if (!byId.has(r.task_id) || byId.get(r.task_id).status !== "working") {
          byId.set(r.task_id, r);
        }
      });
      aiState.history = Array.from(byId.values())
        .sort((a, b) => (b.created_ts || 0) - (a.created_ts || 0))
        .slice(0, 100);
      saveLocalHistory(aiState.history);
      if (!aiState.selectedTaskId && aiState.history.length) {
        aiState.selectedTaskId = aiState.history[0].task_id;
      }
      renderSidebar();
      renderResultPane();
    } catch (_) {}
  }

  async function deleteHistoryIds(taskIds) {
    const targets = taskIds.filter((id) => id && id !== aiState.activeTaskId);
    if (!targets.length) return;
    const set = new Set(targets);
    aiState.history = aiState.history.filter((h) => !set.has(h.task_id));
    aiState.messages = aiState.messages.filter((m) => !set.has(m.task_id));
    saveLocalHistory(aiState.history);
    if (set.has(aiState.selectedTaskId)) {
      aiState.selectedTaskId = aiState.history[0]?.task_id || "";
    }
    await Promise.all(
      targets.map((tid) =>
        apiReq(`/api/ai/history/${encodeURIComponent(tid)}?client_id=${encodeURIComponent(aiState.clientId)}`, {
          method: "DELETE",
        }).catch(() => {})
      )
    );
    renderSidebar();
    renderMessages();
    renderResultPane();
  }

  async function clearAllHistory() {
    const keepId = aiState.activeTaskId;
    aiState.history = keepId ? aiState.history.filter((h) => h.task_id === keepId) : [];
    aiState.messages = keepId ? aiState.messages.filter((m) => m.task_id === keepId) : [];
    aiState.selectedTaskId = aiState.history[0]?.task_id || "";
    saveLocalHistory(aiState.history);
    await apiReq("/api/ai/history/clear", {
      method: "POST",
      body: JSON.stringify({ client_id: aiState.clientId }),
    }).catch(() => {});
    renderSidebar();
    renderMessages();
    renderResultPane();
  }

  /* ==================== 窗口几何尺寸应用与 8 向拖拽缩放 ==================== */
  function clampGeom(g) {
    const maxW = Math.max(420, window.innerWidth - 16);
    const maxH = Math.max(440, window.innerHeight - 52);
    const w = Math.max(420, Math.min(maxW, Math.round(g.w || 780)));
    const h = Math.max(440, Math.min(maxH, Math.round(g.h || 640)));
    let left = g.left;
    let top = g.top;
    if (left !== null && Number.isFinite(left)) {
      left = Math.max(8, Math.min(window.innerWidth - w - 8, Math.round(left)));
    }
    if (top !== null && Number.isFinite(top)) {
      top = Math.max(42, Math.min(window.innerHeight - 60, Math.round(top)));
    }
    return { w, h, left, top };
  }

  function applyWindowGeom(dlg) {
    if (!dlg) return;
    dlg.classList.toggle("is-maximized", aiState.maximized);
    if (aiState.maximized) return;
    aiState.geom = clampGeom(aiState.geom);
    dlg.style.width = `${aiState.geom.w}px`;
    dlg.style.height = `${aiState.geom.h}px`;
    if (aiState.geom.left !== null && aiState.geom.top !== null) {
      dlg.style.left = `${aiState.geom.left}px`;
      dlg.style.top = `${aiState.geom.top}px`;
      dlg.style.right = "auto";
      dlg.style.bottom = "auto";
    } else {
      dlg.style.left = "";
      dlg.style.top = "";
      dlg.style.right = "16px";
      dlg.style.bottom = "14px";
    }
    dlg.style.setProperty("--ai-sb-w", `${aiState.sbWidth}px`);
    dlg.style.setProperty("--ai-split-log-w", `${aiState.splitPct}%`);
    updateResponsiveLayout(dlg);
  }

  function saveGeom() {
    try { localStorage.setItem(KEY_GEOM, JSON.stringify(aiState.geom)); } catch (_) {}
  }

  function updateResponsiveLayout(dlg) {
    if (!dlg) return;
    const width = dlg.offsetWidth || aiState.geom.w;
    const shell = dlg.querySelector("#aiBodyShell");
    const splitBtn = dlg.querySelector("#aiTabSplit");
    if (splitBtn) splitBtn.style.display = width >= 720 ? "inline-flex" : "none";
    if (aiState.activeTab === "split" && width < 720) {
      aiState.activeTab = "result";
      syncTabDom(dlg);
    }
    if (shell) {
      const effectiveFloat = aiState.sbMode === "floating" || width < 620;
      shell.classList.toggle("sb-hidden", !aiState.sbOpen);
      shell.classList.toggle("sb-floating", effectiveFloat);
    }
  }

  /* ==================== 主视图渲染（Shell / 侧栏 / 日志 / 结果 / 队列） ==================== */
  function renderDialogShell() {
    const dlg = document.getElementById("aiAssistantDialog");
    if (!dlg) return;
    const ctx = getPageContext();
    const isLive = aiState.config.mode === "deepseek" && aiState.config.has_api_key;
    const modeLabel = isLive ? `${t("ai.mode.deepseek")} · ${aiState.config.model}` : t("ai.mode.offline");

    dlg.innerHTML = `
      <div class="ai-rz ai-rz-n" data-rz="n"></div>
      <div class="ai-rz ai-rz-s" data-rz="s"></div>
      <div class="ai-rz ai-rz-w" data-rz="w"></div>
      <div class="ai-rz ai-rz-e" data-rz="e"></div>
      <div class="ai-rz ai-rz-nw" data-rz="nw"></div>
      <div class="ai-rz ai-rz-ne" data-rz="ne"></div>
      <div class="ai-rz ai-rz-sw" data-rz="sw"></div>
      <div class="ai-rz ai-rz-se" data-rz="se" title="${esc(t("ai.win.resetSize"))}"></div>

      <div class="ai-head" id="aiDragHandle">
        <div class="ai-head-left">
          <button type="button" class="ai-hbtn ${aiState.sbOpen ? "active" : ""}" id="aiSbToggleBtn" title="${esc(t("ai.sb.toggle"))}">☰</button>
          <span class="ai-head-title">${esc(t("ai.title"))}</span>
          <span class="ai-mode-pill ${isLive ? "is-live" : "is-offline"}" id="aiModePill">${esc(modeLabel)}</span>
        </div>
        <div class="ai-head-actions">
          <button type="button" class="ai-hbtn ${aiState.configOpen ? "active" : ""}" id="aiCfgToggleBtn" title="${esc(t("ai.config"))}">⚙</button>
          <button type="button" class="ai-hbtn" id="aiResetBtn" title="${esc(t("ai.reset"))}">↺</button>
          <button type="button" class="ai-hbtn ${aiState.maximized ? "active" : ""}" id="aiMaxBtn" title="${esc(t("ai.win.max"))}">${aiState.maximized ? "❐" : "□"}</button>
          <button type="button" class="ai-hbtn" id="aiCloseBtn" title="${esc(t("ai.close"))}">×</button>
        </div>
      </div>

      <div class="ai-ctx-strip">
        <div class="ai-ctx-tags">
          <span class="ai-ctx-chip">${esc(ctx.domain)}</span>
          <span class="ai-ctx-chip">${esc(ctx.point_id)}</span>
          <span class="ai-ctx-chip">${esc(ctx.horizon)}</span>
          <span class="ai-ctx-chip">${esc(ctx.route)}</span>
          <span class="ai-ctx-chip" id="aiClientChip" style="cursor:pointer" title="点击复制本终端隔离 ID">${esc(aiState.clientId)}</span>
        </div>
        <span style="font-family:var(--font-mono);font-size:11px;white-space:nowrap">MCP ${esc(aiState.config.tools_count || 14)}T</span>
      </div>

      <form class="ai-cfg-panel" id="aiCfgPanel" ${aiState.configOpen ? "" : "hidden"}>
        <div class="ai-cfg-field">
          <label for="aiCfgModel">${esc(t("ai.cfg.model"))}</label>
          <select id="aiCfgModel">
            <option value="deepseek-chat" ${aiState.config.model === "deepseek-chat" ? "selected" : ""}>deepseek-chat</option>
            <option value="deepseek-reasoner" ${aiState.config.model === "deepseek-reasoner" ? "selected" : ""}>deepseek-reasoner</option>
          </select>
        </div>
        <div class="ai-cfg-field">
          <label for="aiCfgMaxSteps">${esc(t("ai.cfg.maxSteps"))}</label>
          <select id="aiCfgMaxSteps">
            ${[4, 6, 8, 10].map((n) => `<option value="${n}" ${Number(aiState.config.max_steps) === n ? "selected" : ""}>${n}</option>`).join("")}
          </select>
        </div>
        <div class="ai-cfg-field full">
          <label for="aiCfgBaseUrl">${esc(t("ai.cfg.baseUrl"))}</label>
          <input id="aiCfgBaseUrl" type="text" value="${esc(aiState.config.base_url || "https://api.deepseek.com")}">
        </div>
        <div class="ai-cfg-field full">
          <label for="aiCfgApiKey">${esc(t("ai.cfg.apiKey"))} ${aiState.config.has_api_key ? `(${esc(aiState.config.api_key_masked)})` : ""}</label>
          <input id="aiCfgApiKey" type="password" autocomplete="off" placeholder="${esc(t("ai.cfg.apiKeyPh"))}">
        </div>
        <label class="ai-cfg-check">
          <input id="aiCfgApproval" type="checkbox" ${aiState.config.require_approval_for_write !== false ? "checked" : ""}>
          <span>${esc(t("ai.cfg.approval"))}</span>
        </label>
        <div class="ai-cfg-foot">
          <span class="ai-cfg-status" id="aiCfgStatus">${aiState.config.has_api_key ? "DeepSeek Key 已配置" : "离线 Harness 就绪"}</span>
          <div style="display:inline-flex;gap:5px">
            ${aiState.config.has_api_key ? `<button type="button" class="ai-hbtn" id="aiCfgClearKeyBtn">${esc(t("ai.cfg.clearKey"))}</button>` : ""}
            <button type="button" class="ai-hbtn" id="aiCfgTestBtn">${esc(t("ai.cfg.test"))}</button>
            <button type="submit" class="ai-send-btn" style="height:24px;padding:0 9px;font-size:11.5px">${esc(t("ai.cfg.save"))}</button>
          </div>
        </div>
      </form>

      <div class="ai-body-shell" id="aiBodyShell">
        <div class="ai-sb-backdrop" id="aiSbBackdrop"></div>
        <aside class="ai-sb" id="aiSidebar" aria-label="${esc(t("ai.sb.title"))}">
          <div class="ai-sb-head">
            <div class="ai-sb-title-wrap">
              <span class="ai-sb-title">${esc(t("ai.sb.title"))}</span>
              <span class="ai-sb-count" id="aiSbCount">0</span>
            </div>
            <div class="ai-sb-actions">
              <button type="button" class="ai-hbtn" id="aiSbSyncBtn" title="${esc(t("ai.sb.sync"))}">↻</button>
              <button type="button" class="ai-hbtn ${aiState.sbMode === "docked" ? "active" : ""}" id="aiSbModeBtn" title="${esc(t("ai.sb.float"))}">📌</button>
              <button type="button" class="ai-hbtn" id="aiSbClearBtn" title="${esc(t("ai.sb.clearAll"))}">🗑</button>
            </div>
          </div>
          <div class="ai-sb-filters">
            <div class="ai-sb-search-row">
              <input id="aiSbSearch" class="ai-sb-search" type="search" value="${esc(aiState.sbSearch)}" placeholder="${esc(t("ai.sb.search"))}">
            </div>
            <div class="ai-sb-select-row">
              <select id="aiSbTime" class="ai-sb-select">
                <option value="all" ${aiState.sbTimeFilter === "all" ? "selected" : ""}>${esc(t("ai.filter.all"))}</option>
                <option value="today" ${aiState.sbTimeFilter === "today" ? "selected" : ""}>${esc(t("ai.filter.today"))}</option>
                <option value="24h" ${aiState.sbTimeFilter === "24h" ? "selected" : ""}>${esc(t("ai.filter.24h"))}</option>
                <option value="7d" ${aiState.sbTimeFilter === "7d" ? "selected" : ""}>${esc(t("ai.filter.7d"))}</option>
                <option value="30d" ${aiState.sbTimeFilter === "30d" ? "selected" : ""}>${esc(t("ai.filter.30d"))}</option>
              </select>
              <select id="aiSbStatus" class="ai-sb-select">
                <option value="all" ${aiState.sbStatusFilter === "all" ? "selected" : ""}>${esc(t("ai.filter.statusAll"))}</option>
                <option value="done" ${aiState.sbStatusFilter === "done" ? "selected" : ""}>${esc(t("ai.status.done"))}</option>
                <option value="working" ${aiState.sbStatusFilter === "working" ? "selected" : ""}>${esc(t("ai.status.working"))}</option>
                <option value="error" ${aiState.sbStatusFilter === "error" ? "selected" : ""}>${esc(t("ai.status.error"))}</option>
                <option value="cancelled" ${aiState.sbStatusFilter === "cancelled" ? "selected" : ""}>${esc(t("ai.status.cancelled"))}</option>
              </select>
            </div>
          </div>
          <div class="ai-sb-list" id="aiSbList"><div class="ai-sb-indicator" id="aiSbIndicator"></div></div>
          <div class="ai-sb-resizer" id="aiSbResizer" title="拖拽调整宽度，双击复位"></div>
        </aside>

        <div class="ai-workspace">
          <div class="ai-tab-bar">
            <div class="ai-tab-group" role="tablist">
              <button type="button" class="ai-tab-btn" id="aiTabLog" data-tab="log" role="tab">
                <span>${esc(t("ai.tab.log"))}</span>
                <span class="ai-tab-pill" id="aiBadgeLog" style="display:none"></span>
              </button>
              <button type="button" class="ai-tab-btn" id="aiTabResult" data-tab="result" role="tab">
                <span>${esc(t("ai.tab.result"))}</span>
                <span class="ai-tab-pill ok" id="aiBadgeResult" style="display:none"></span>
              </button>
              <button type="button" class="ai-tab-btn" id="aiTabSplit" data-tab="split" role="tab">
                <span>${esc(t("ai.tab.split"))}</span>
              </button>
            </div>
            <div class="ai-res-tools" id="aiResTools" style="display:none">
              <button type="button" class="ai-hbtn" id="aiResPrevBtn" title="${esc(t("ai.res.prev"))}">‹</button>
              <button type="button" class="ai-hbtn" id="aiResNextBtn" title="${esc(t("ai.res.next"))}">›</button>
              <span class="ai-res-tag" id="aiResTag">—</span>
              <button type="button" class="ai-hbtn" id="aiResPrintBtn" title="${esc(t("ai.res.print"))}">🖨</button>
              <button type="button" class="ai-hbtn" id="aiResDlBtn" title="${esc(t("ai.res.download"))}">⬇</button>
              <button type="button" class="ai-hbtn" id="aiResFsBtn" title="${esc(t("ai.res.fullscreen"))}">⛶</button>
            </div>
          </div>

          <div class="ai-stage" id="aiStage">
            <div class="ai-pane" id="aiPaneLog" role="tabpanel">
              <div class="ai-messages" id="aiMessages"></div>
              <button type="button" class="ai-scroll-bottom" id="aiScrollBottomBtn" title="回到底部">↓</button>
            </div>
            <div class="ai-split-resizer" id="aiSplitResizer" title="拖拽调节分屏比例，双击复位"></div>
            <div class="ai-pane" id="aiPaneResult" role="tabpanel">
              <div class="ai-result-view" id="aiResultView"></div>
            </div>
          </div>

          <div class="ai-composer">
            <div class="ai-queue-panel" id="aiQueuePanel">
              <div class="ai-queue-head" id="aiQueueHead">
                <div style="display:inline-flex;align-items:center;gap:6px">
                  <span>${esc(t("ai.queue.title"))}</span>
                  <span class="ai-queue-count" id="aiQueueCount">0</span>
                </div>
                <span id="aiQueueCaret">▾</span>
              </div>
              <div class="ai-queue-list" id="aiQueueList"></div>
            </div>

            <div class="ai-quick-bar" id="aiQuickBar">
              <button type="button" class="ai-quick-chip" data-quick="dispatch">${esc(t("ai.quick.dispatch"))}</button>
              <button type="button" class="ai-quick-chip" data-quick="eval">${esc(t("ai.quick.eval"))}</button>
              <button type="button" class="ai-quick-chip" data-quick="nwp">${esc(t("ai.quick.nwp"))}</button>
              <button type="button" class="ai-quick-chip" data-quick="run">${esc(t("ai.quick.run"))}</button>
            </div>

            <form class="ai-input-bar" id="aiInputForm">
              <textarea class="ai-input" id="aiPromptInput" rows="1" placeholder="${esc(t("ai.placeholder"))}"></textarea>
              <button type="button" class="ai-stop-btn" id="aiStopBtn" style="display:none">${esc(t("ai.stop"))}</button>
              <button type="submit" class="ai-send-btn" id="aiSendBtn">${esc(t("ai.send"))}</button>
            </form>
          </div>
        </div>
      </div>

      <div class="ai-confirm-mask" id="aiConfirmMask">
        <div class="ai-confirm-box" role="alertdialog" aria-modal="true">
          <div class="ai-confirm-msg" id="aiConfirmMsg"></div>
          <div class="ai-confirm-foot">
            <button type="button" class="ai-btn-cancel" id="aiConfirmCancel">${esc(t("ai.approve.reject"))}</button>
            <button type="button" class="ai-btn-confirm" id="aiConfirmOk" style="background:var(--danger);color:#fff">${esc(t("ai.approve.confirm"))}</button>
          </div>
        </div>
      </div>
    `;

    ensureContextMenu();
    applyWindowGeom(dlg);
    bindDialogEvents(dlg);
    syncTabDom(dlg);
    renderSidebar();
    renderMessages();
    renderResultPane();
    renderQueue();
  }

  function ensureContextMenu() {
    let menu = document.getElementById("aiSbCtxMenu");
    if (!menu) {
      menu = document.createElement("div");
      menu.id = "aiSbCtxMenu";
      menu.className = "ai-ctx-menu";
      menu.setAttribute("role", "menu");
      document.body.appendChild(menu);
    }
    menu.innerHTML = `
      <button type="button" class="ai-ctx-item" id="aiCtxReuse">${esc(t("ai.sb.reuse"))}</button>
      <button type="button" class="ai-ctx-item danger" id="aiCtxDelOne">${esc(t("ai.sb.delOne"))}</button>
      <button type="button" class="ai-ctx-item danger" id="aiCtxDelFiltered"></button>
      <button type="button" class="ai-ctx-item" id="aiCtxSync">${esc(t("ai.sb.sync"))}</button>
      <div class="ai-ctx-sep"></div>
      <button type="button" class="ai-ctx-item danger" id="aiCtxClearAll">${esc(t("ai.sb.clearAll"))}</button>
    `;
    menu.querySelector("#aiCtxReuse")?.addEventListener("click", () => {
      const target = aiState.history.find((h) => h.task_id === aiState.ctxTargetTaskId);
      closeCtxMenu();
      if (!target) return;
      const inp = document.getElementById("aiPromptInput");
      if (inp) { inp.value = target.prompt || ""; inp.focus(); }
    });
    menu.querySelector("#aiCtxDelOne")?.addEventListener("click", () => {
      const target = aiState.history.find((h) => h.task_id === aiState.ctxTargetTaskId);
      closeCtxMenu();
      if (!target || target.task_id === aiState.activeTaskId) return;
      openConfirm(`${t("ai.confirm.delOne")}\n「${(target.prompt || "").slice(0, 40)}」`, () => deleteHistoryIds([target.task_id]));
    });
    menu.querySelector("#aiCtxDelFiltered")?.addEventListener("click", () => {
      closeCtxMenu();
      const ids = getFilteredHistory().filter((h) => h.task_id !== aiState.activeTaskId).map((h) => h.task_id);
      if (!ids.length) return;
      openConfirm(t("ai.confirm.delFiltered", { n: ids.length }), () => deleteHistoryIds(ids));
    });
    menu.querySelector("#aiCtxSync")?.addEventListener("click", () => { closeCtxMenu(); syncServerHistory(); });
    menu.querySelector("#aiCtxClearAll")?.addEventListener("click", () => {
      closeCtxMenu();
      openConfirm(t("ai.confirm.clearAll"), () => clearAllHistory());
    });
  }

  function closeCtxMenu() {
    document.getElementById("aiSbCtxMenu")?.classList.remove("open");
    aiState.ctxTargetTaskId = null;
  }

  function openCtxMenu(ev, taskId) {
    ev.preventDefault();
    ev.stopPropagation();
    const menu = document.getElementById("aiSbCtxMenu");
    if (!menu) return;
    aiState.ctxTargetTaskId = taskId || null;
    const isWorking = taskId && taskId === aiState.activeTaskId;
    const reuseBtn = menu.querySelector("#aiCtxReuse");
    const delOneBtn = menu.querySelector("#aiCtxDelOne");
    const delFiltBtn = menu.querySelector("#aiCtxDelFiltered");
    if (reuseBtn) reuseBtn.style.display = taskId ? "flex" : "none";
    if (delOneBtn) delOneBtn.style.display = taskId && !isWorking ? "flex" : "none";
    const filtered = getFilteredHistory().filter((h) => h.task_id !== aiState.activeTaskId);
    const isSubset = filtered.length > 0 && filtered.length < aiState.history.length;
    if (delFiltBtn) {
      delFiltBtn.style.display = isSubset ? "flex" : "none";
      if (isSubset) delFiltBtn.textContent = t("ai.sb.delFiltered", { n: filtered.length });
    }
    menu.classList.add("open");
    const mw = menu.offsetWidth || 160;
    const mh = menu.offsetHeight || 110;
    menu.style.left = `${Math.max(8, Math.min(ev.clientX, window.innerWidth - mw - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(ev.clientY, window.innerHeight - mh - 8))}px`;
  }

  function openConfirm(msg, onConfirm) {
    const mask = document.getElementById("aiConfirmMask");
    const msgEl = document.getElementById("aiConfirmMsg");
    if (!mask || !msgEl) return;
    msgEl.textContent = msg;
    aiState.confirmCallback = onConfirm;
    mask.classList.add("open");
    document.getElementById("aiConfirmCancel")?.focus();
  }

  function closeConfirm() {
    document.getElementById("aiConfirmMask")?.classList.remove("open");
    aiState.confirmCallback = null;
  }

  function syncTabDom(dlg) {
    if (!dlg) dlg = document.getElementById("aiAssistantDialog");
    if (!dlg) return;
    const tab = aiState.activeTab;
    const isSplit = tab === "split";
    dlg.querySelector("#aiStage")?.classList.toggle("is-split", isSplit);
    dlg.querySelector("#aiTabLog")?.classList.toggle("active", tab === "log");
    dlg.querySelector("#aiTabResult")?.classList.toggle("active", tab === "result");
    dlg.querySelector("#aiTabSplit")?.classList.toggle("active", isSplit);
    dlg.querySelector("#aiPaneLog")?.classList.toggle("active", tab === "log" || isSplit);
    dlg.querySelector("#aiPaneResult")?.classList.toggle("active", tab === "result" || isSplit);
    const showResTools = (tab === "result" || isSplit) && Boolean(aiState.selectedTaskId);
    const toolsEl = dlg.querySelector("#aiResTools");
    if (toolsEl) toolsEl.style.display = showResTools ? "inline-flex" : "none";
    updateBadges();
  }

  function switchTab(nextTab) {
    const dlg = document.getElementById("aiAssistantDialog");
    const w = dlg?.offsetWidth || aiState.geom.w;
    aiState.activeTab = nextTab === "split" ? (w >= 720 ? "split" : "result") : nextTab === "result" ? "result" : "log";
    syncTabDom(dlg);
    if (aiState.activeTab === "result" || aiState.activeTab === "split") renderResultPane();
  }

  function updateBadges() {
    const bLog = document.getElementById("aiBadgeLog");
    const bRes = document.getElementById("aiBadgeResult");
    const stopBtn = document.getElementById("aiStopBtn");
    if (bLog) {
      if (aiState.activeTaskId) {
        bLog.textContent = aiState.queue.length ? `1+${aiState.queue.length}` : "RUN";
        bLog.style.display = "inline-flex";
      } else {
        bLog.style.display = "none";
      }
    }
    if (stopBtn) stopBtn.style.display = aiState.activeTaskId ? "inline-flex" : "none";
    if (bRes) {
      const doneCnt = aiState.history.filter((h) => h.status === "done").length;
      if (doneCnt > 0) {
        bRes.textContent = String(doneCnt);
        bRes.style.display = "inline-flex";
      } else {
        bRes.style.display = "none";
      }
    }
  }

  function syncSidebarIndicator() {
    const listEl = document.getElementById("aiSbList");
    const ind = document.getElementById("aiSbIndicator");
    if (!listEl || !ind) return;
    const active = listEl.querySelector(".ai-sb-item.is-selected");
    if (!active) { ind.classList.remove("is-ready"); return; }
    const lr = listEl.getBoundingClientRect();
    const ar = active.getBoundingClientRect();
    const y = ar.top - lr.top + listEl.scrollTop + 5;
    const h = Math.max(14, ar.height - 10);
    ind.style.transform = `translate3d(0, ${Math.round(y)}px, 0)`;
    ind.style.height = `${Math.round(h)}px`;
    ind.classList.add("is-ready");
  }

  function renderSidebar() {
    const listEl = document.getElementById("aiSbList");
    const countEl = document.getElementById("aiSbCount");
    if (!listEl) return;
    const items = getFilteredHistory();
    if (countEl) {
      countEl.textContent = items.length === aiState.history.length ? String(items.length) : `${items.length}/${aiState.history.length}`;
    }

    listEl.innerHTML = `<div class="ai-sb-indicator" id="aiSbIndicator"></div>`;
    if (!items.length) {
      listEl.insertAdjacentHTML("beforeend", `<div class="ai-sb-empty">${esc(t("ai.sb.empty"))}</div>`);
      return;
    }

    const kw = aiState.sbSearch.trim();
    const frag = document.createDocumentFragment();
    items.forEach((it) => {
      const isSel = it.task_id === aiState.selectedTaskId;
      const isWork = it.task_id === aiState.activeTaskId || it.status === "working";
      const badgeCls = isWork ? "work" : it.status === "done" ? "ok" : "err";
      const badgeTxt = isWork ? t("ai.status.working") : t(`ai.status.${it.status || "done"}`);
      const steers = Array.isArray(it.steers) ? it.steers : [];

      const el = document.createElement("div");
      el.className = `ai-sb-item ${isSel ? "is-selected" : ""}`;
      el.dataset.taskId = it.task_id;
      el.innerHTML = `
        <div class="ai-sb-item-head">
          <div class="ai-sb-item-q" title="${esc(it.prompt)}">${highlightKw(it.prompt || "—", kw)}</div>
          ${isWork ? "" : `<button type="button" class="ai-sb-item-del" title="${esc(t("ai.sb.delOne"))}">×</button>`}
        </div>
        ${steers.length ? `<div class="ai-sb-item-steers">${steers.map((s) => `<div class="ai-sb-item-steer">↳ ${highlightKw(s, kw)}</div>`).join("")}</div>` : ""}
        <div class="ai-sb-item-ans">${highlightKw(stripBrief(it.reply) || "—", kw)}</div>
        <div class="ai-sb-item-meta">
          <span>${esc(formatTimeShort(it.created_ts))}</span>
          <span class="ai-sb-badge ${badgeCls}">${esc(badgeTxt)}</span>
        </div>
      `;
      el.addEventListener("click", () => {
        aiState.selectedTaskId = it.task_id;
        renderSidebar();
        renderResultPane();
        if (aiState.activeTab === "log") switchTab("result");
        else syncTabDom();
        if (document.getElementById("aiBodyShell")?.classList.contains("sb-floating")) {
          aiState.sbOpen = false;
          updateResponsiveLayout(document.getElementById("aiAssistantDialog"));
        }
      });
      el.addEventListener("contextmenu", (ev) => openCtxMenu(ev, it.task_id));
      el.querySelector(".ai-sb-item-del")?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openConfirm(`${t("ai.confirm.delOne")}\n「${(it.prompt || "").slice(0, 40)}」`, () => deleteHistoryIds([it.task_id]));
      });
      frag.appendChild(el);
    });
    listEl.appendChild(frag);
    requestAnimationFrame(syncSidebarIndicator);
    updateResultNavButtons();
  }

  function renderMessages() {
    const box = document.getElementById("aiMessages");
    if (!box) return;
    if (!aiState.messages.length) {
      const ctx = getPageContext();
      box.innerHTML = `
        <div class="ai-msg assistant">
          <div class="ai-bubble">
            <h4>${esc(ctx.point_id)} · ${esc(ctx.domain)} · ${esc(ctx.horizon)}</h4>
            <p>已挂载 <strong>${esc(aiState.config.tools_count || 14)}</strong> 个 <code>forecast_*</code> 工具。执行期间可继续发指令排队或「插入当前」补充修正；左侧可浏览与删除历史记录，顶部可切独立「结果」页或宽屏「分屏」。</p>
          </div>
        </div>
      `;
      updateBadges();
      return;
    }

    box.innerHTML = aiState.messages
      .map((m, idx) => {
        if (m.role === "user") {
          return `
            <div class="ai-msg user">
              <div class="ai-msg-meta"><span>${esc(formatTimeShort(m.created_ts))}</span></div>
              <div class="ai-bubble">${esc(m.content)}</div>
            </div>
          `;
        }
        const reasonHtml = m.reasoning
          ? `<details class="ai-reason-box"><summary>${esc(t("ai.reasoning.label"))}</summary><div class="ai-reason-body">${esc(m.reasoning)}</div></details>`
          : "";
        const traceList = Array.isArray(m.tool_trace) ? m.tool_trace : [];
        const traceHtml = traceList.length
          ? `<details class="ai-trace-box"><summary>${esc(t("ai.trace.label"))} (${traceList.length})</summary><div class="ai-trace-list">${traceList
              .map(
                (tr) =>
                  `<div class="ai-trace-item ${tr.status === "error" ? "is-err" : tr.status === "rejected" ? "is-rej" : ""}">` +
                  `<span class="ai-trace-name">${esc(tr.tool)}</span>` +
                  `<span class="ai-trace-sum" title="${esc(tr.summary)}">${esc(tr.summary)}</span>` +
                  `<span class="ai-trace-ms">${esc(tr.duration_ms ?? 0)}ms</span></div>`
              )
              .join("")}</div></details>`
          : "";

        const steers = Array.isArray(m.steers) ? m.steers : [];
        const steersHtml = steers.length
          ? `<div class="ai-msg-steers">${steers
              .map((s) => `<div class="ai-msg-steer-row"><span>↳ ${esc(s)}</span><span class="ai-sb-badge ok">${esc(t("ai.queue.inject"))}</span></div>`)
              .join("")}</div>`
          : "";

        const approvals = Array.isArray(m.pending_approvals) ? m.pending_approvals : [];
        const approvalsHtml = approvals
          .map((ap) => {
            const isHigh = ap.destructive || ap.risk_level === "high_risk_write";
            const doneState = ap._decision;
            return `
              <div class="ai-approval-card ${isHigh ? "is-high" : ""}" data-approval-id="${esc(ap.approval_id)}">
                <div class="ai-approval-head">
                  <span>${esc(ap.title || ap.tool)}</span>
                  <span class="ai-approval-badge">${esc(isHigh ? t("ai.approve.high") : t("ai.approve.write"))}</span>
                </div>
                <pre class="ai-approval-args">${esc(JSON.stringify(ap.arguments || {}, null, 2))}</pre>
                <div class="ai-approval-impact">${esc(ap.impact || "")}</div>
                <div class="ai-approval-btns">
                  ${
                    doneState
                      ? `<span style="font-size:11.5px;font-weight:600">${esc(doneState === "approved" ? t("ai.approve.done") : t("ai.approve.rejected"))}</span>`
                      : `<button type="button" class="ai-btn-cancel" data-apr-act="reject" data-apr-id="${esc(ap.approval_id)}">${esc(t("ai.approve.reject"))}</button>
                         <button type="button" class="ai-btn-confirm" data-apr-act="approve" data-apr-id="${esc(ap.approval_id)}">${esc(t("ai.approve.confirm"))}</button>`
                  }
                </div>
              </div>
            `;
          })
          .join("");

        const actions = Array.isArray(m.ui_actions) ? m.ui_actions : [];
        const navBtns = actions
          .map((a, ai) => `<button type="button" class="ai-action-btn" data-ui-msg="${idx}" data-ui-idx="${ai}">${esc(a.label)}</button>`)
          .join("");

        const utilBtns = !m.loading
          ? `<div style="display:inline-flex;gap:4px">
               ${m.task_id ? `<button type="button" class="ai-hbtn" data-open-res="${esc(m.task_id)}">${esc(t("ai.viewResult"))}</button>` : ""}
               <button type="button" class="ai-hbtn" data-copy-msg="${idx}">${esc(t("ai.copy"))}</button>
               ${m.prompt && (m.status === "error" || m.status === "cancelled") ? `<button type="button" class="ai-hbtn" data-retry-msg="${idx}">${esc(t("ai.retry"))}</button>` : ""}
             </div>`
          : "";

        return `
          <div class="ai-msg assistant">
            <div class="ai-msg-meta">
              <span>${esc(formatTimeShort(m.created_ts))}</span>
              ${m.model ? `<span>${esc(m.model)}</span>` : ""}
              ${m.duration_ms ? `<span>${esc(m.duration_ms)}ms</span>` : ""}
              ${steers.length ? `<span class="ai-sb-badge ok">${esc(t("ai.steer.badge", { n: steers.length }))}</span>` : ""}
            </div>
            ${reasonHtml}
            ${traceHtml}
            ${steersHtml}
            <div class="ai-bubble">${m.loading ? `<span style="color:var(--text-secondary)">${esc(t("ai.thinking"))}</span>` : renderMarkdown(m.content)}</div>
            ${approvalsHtml}
            <div class="ai-msg-acts">
              <div class="ai-action-row">${navBtns}</div>
              ${utilBtns}
            </div>
          </div>
        `;
      })
      .join("");

    box.querySelectorAll("[data-apr-act]").forEach((btn) => {
      btn.addEventListener("click", () => handleApprovalDecision(btn.dataset.aprId, btn.dataset.aprAct === "approve"));
    });
    box.querySelectorAll("[data-ui-msg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = aiState.messages[Number(btn.dataset.uiMsg)];
        const act = m?.ui_actions?.[Number(btn.dataset.uiIdx)];
        if (act) executeUiAction(act);
      });
    });
    box.querySelectorAll("[data-open-res]").forEach((btn) => {
      btn.addEventListener("click", () => {
        aiState.selectedTaskId = btn.dataset.openRes;
        renderSidebar();
        switchTab(aiState.activeTab === "split" ? "split" : "result");
      });
    });
    box.querySelectorAll("[data-copy-msg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = aiState.messages[Number(btn.dataset.copyMsg)];
        if (m) {
          safeCopyText(m.content || "").then((ok) => {
            if (!ok) return;
            btn.textContent = `✓ ${t("ai.copied")}`;
            setTimeout(() => { btn.textContent = t("ai.copy"); }, 1200);
          });
        }
      });
    });
    box.querySelectorAll("[data-retry-msg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = aiState.messages[Number(btn.dataset.retryMsg)];
        if (m && m.prompt) dispatchOrQueue(m.prompt);
      });
    });

    const pendingCancel = box.querySelector(".ai-approval-card .ai-btn-cancel");
    if (pendingCancel) pendingCancel.focus();
    box.scrollTop = box.scrollHeight;
    updateBadges();
  }

  function updateResultNavButtons() {
    const items = getFilteredHistory();
    const idx = items.findIndex((it) => it.task_id === aiState.selectedTaskId);
    const prevBtn = document.getElementById("aiResPrevBtn");
    const nextBtn = document.getElementById("aiResNextBtn");
    if (prevBtn) prevBtn.disabled = items.length <= 1 || idx <= 0;
    if (nextBtn) nextBtn.disabled = items.length <= 1 || idx < 0 || idx >= items.length - 1;
  }

  function stepResult(delta) {
    const items = getFilteredHistory();
    if (!items.length) return;
    let idx = items.findIndex((it) => it.task_id === aiState.selectedTaskId);
    idx = idx < 0 ? 0 : idx + delta;
    if (idx < 0 || idx >= items.length) return;
    aiState.selectedTaskId = items[idx].task_id;
    renderSidebar();
    renderResultPane();
  }

  function renderResultPane() {
    const view = document.getElementById("aiResultView");
    const tag = document.getElementById("aiResTag");
    if (!view) return;
    const item = aiState.history.find((h) => h.task_id === aiState.selectedTaskId) || aiState.history[0] || null;
    if (!item) {
      view.innerHTML = `<div class="ai-result-empty">${esc(t("ai.res.empty"))}</div>`;
      if (tag) tag.textContent = "—";
      syncTabDom();
      return;
    }
    aiState.selectedTaskId = item.task_id;
    if (tag) {
      tag.textContent = (item.prompt || "—").slice(0, 28);
      tag.title = item.prompt || "";
    }
    const ctx = item.context || {};
    const steers = Array.isArray(item.steers) ? item.steers : [];
    const traces = Array.isArray(item.tool_trace) ? item.tool_trace : [];
    const actions = Array.isArray(item.ui_actions) ? item.ui_actions : [];

    view.innerHTML = `
      <div class="ai-result-card">
        <div class="ai-result-head">
          <div>
            <div class="ai-result-title">${esc(item.prompt || "—")}</div>
            <div class="ai-result-sub">
              ${esc(formatTimeShort(item.created_ts))} · ${esc(ctx.point_id || "P001")} · ${esc(ctx.domain || "renewable")} · ${esc(item.model || "offline-harness")} ${item.duration_ms ? `· ${esc(item.duration_ms)}ms` : ""}
            </div>
          </div>
          <span class="ai-sb-badge ${item.status === "done" ? "ok" : item.status === "working" ? "work" : "err"}">${esc(t(`ai.status.${item.status || "done"}`))}</span>
        </div>
        ${steers.length ? `<div class="ai-msg-steers" style="margin-bottom:8px">${steers.map((s) => `<div class="ai-msg-steer-row"><span>↳ ${esc(s)}</span></div>`).join("")}</div>` : ""}
        ${item.reasoning ? `<details class="ai-reason-box" style="margin-bottom:8px"><summary>${esc(t("ai.reasoning.label"))}</summary><div class="ai-reason-body">${esc(item.reasoning)}</div></details>` : ""}
        <div>${renderMarkdown(item.reply || "—")}</div>
        ${actions.length ? `<div class="ai-action-row" style="margin-top:10px">${actions.map((a, i) => `<button type="button" class="ai-action-btn" data-res-act="${i}">${esc(a.label)}</button>`).join("")}</div>` : ""}
      </div>
      ${
        traces.length
          ? `<div class="ai-result-card">
               <h4 style="margin-bottom:6px">${esc(t("ai.trace.label"))} (${traces.length})</h4>
               <table class="ai-md-table">
                 <thead><tr><th>工具</th><th>结果摘要</th><th>耗时</th></tr></thead>
                 <tbody>${traces.map((tr) => `<tr><td><code>${esc(tr.tool)}</code></td><td>${esc(tr.summary || "—")}</td><td>${esc(tr.duration_ms ?? 0)} ms</td></tr>`).join("")}</tbody>
               </table>
             </div>`
          : ""
      }
    `;
    view.querySelectorAll("[data-res-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = actions[Number(btn.dataset.resAct)];
        if (act) executeUiAction(act);
      });
    });
    updateResultNavButtons();
    syncTabDom();
  }

  function exportResultHtml() {
    const item = aiState.history.find((h) => h.task_id === aiState.selectedTaskId);
    if (!item) return;
    const cs = getComputedStyle(document.documentElement);
    const v = (name, fb) => (cs.getPropertyValue(name) || "").trim() || fb;
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(item.prompt)}</title>
<style>
  body{margin:0;padding:24px;background:${v("--bg-canvas", "#0b0f19")};color:${v("--text-primary", "#f8fafc")};font-family:${v("--font-sans", "sans-serif")};line-height:1.6;}
  .card{max-width:920px;margin:0 auto;padding:18px 22px;border-radius:10px;background:${v("--bg-surface", "#111827")};border:1px solid ${v("--border-strong", "#334155")};}
  h1{font-size:18px;margin:0 0 8px;color:${v("--accent", "#38bdf8")};}
  .meta{font-size:12px;color:${v("--text-secondary", "#94a3b8")};margin-bottom:14px;}
  table{width:100%;border-collapse:collapse;margin:10px 0;font-size:13px;}
  th,td{padding:6px 10px;border:1px solid ${v("--border-color", "#334155")};text-align:left;}
  th{background:${v("--bg-subtle", "#1e293b")};}
  code{padding:1px 5px;border-radius:4px;background:${v("--bg-subtle", "#1e293b")};font-family:monospace;}
</style></head><body><div class="card"><h1>${esc(item.prompt)}</h1><div class="meta">${esc(formatTimeShort(item.created_ts))} · ${esc(item.model || "")}</div>${renderMarkdown(item.reply || "")}</div></body></html>`;
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ai-result-${item.task_id}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  /* ==================== 等候序列托盘（排队 / 插入当前 / 上下移 / 拖拽 / 撤回 / 删除） ==================== */
  function renderQueue() {
    const panel = document.getElementById("aiQueuePanel");
    const countEl = document.getElementById("aiQueueCount");
    const listEl = document.getElementById("aiQueueList");
    const caretEl = document.getElementById("aiQueueCaret");
    if (!panel || !listEl) return;

    const items = aiState.queue;
    panel.classList.toggle("show", items.length > 0);
    panel.classList.toggle("collapsed", aiState.queueCollapsed);
    if (countEl) countEl.textContent = String(items.length);
    if (caretEl) caretEl.textContent = aiState.queueCollapsed ? "▸" : "▾";
    listEl.innerHTML = "";
    if (!items.length) return;

    let dragIdx = -1;
    items.forEach((q, idx) => {
      const row = document.createElement("div");
      row.className = "ai-queue-item";
      if (items.length > 1) {
        row.draggable = true;
        row.addEventListener("dragstart", (e) => { dragIdx = idx; row.classList.add("is-dragging"); e.dataTransfer?.setData("text/plain", String(idx)); });
        row.addEventListener("dragend", () => { dragIdx = -1; row.classList.remove("is-dragging"); listEl.querySelectorAll(".ai-queue-item").forEach((el) => el.classList.remove("drag-over-top", "drag-over-bottom")); });
        row.addEventListener("dragover", (e) => {
          if (dragIdx < 0 || dragIdx === idx) return;
          e.preventDefault();
          const above = e.clientY - row.getBoundingClientRect().top < row.offsetHeight / 2;
          row.classList.toggle("drag-over-top", above);
          row.classList.toggle("drag-over-bottom", !above);
        });
        row.addEventListener("dragleave", () => row.classList.remove("drag-over-top", "drag-over-bottom"));
        row.addEventListener("drop", (e) => {
          if (dragIdx < 0 || dragIdx === idx) return;
          e.preventDefault();
          const above = e.clientY - row.getBoundingClientRect().top < row.offsetHeight / 2;
          let target = above ? idx : idx + 1;
          if (dragIdx < target) target -= 1;
          moveQueueItem(dragIdx, target);
        });
      }

      row.innerHTML = `
        <div class="ai-queue-main">
          <span class="ai-queue-idx">${idx + 1}</span>
          <span class="ai-queue-text" title="${esc(q.text)}">${esc(q.text)}</span>
        </div>
        <div class="ai-queue-acts">
          ${items.length > 1 ? `<button type="button" class="ai-qbtn" data-qa="up" ${idx === 0 ? "disabled" : ""} title="${esc(t("ai.queue.up"))}">↑</button><button type="button" class="ai-qbtn" data-qa="down" ${idx === items.length - 1 ? "disabled" : ""} title="${esc(t("ai.queue.down"))}">↓</button>` : ""}
          <button type="button" class="ai-qbtn inject" data-qa="inject" title="${esc(t("ai.queue.injectTip"))}">↳ ${esc(t("ai.queue.inject"))}</button>
          <button type="button" class="ai-qbtn" data-qa="edit" title="${esc(t("ai.queue.edit"))}">✎</button>
          <button type="button" class="ai-qbtn del" data-qa="del" title="${esc(t("ai.queue.del"))}">×</button>
        </div>
      `;
      row.querySelector('[data-qa="up"]')?.addEventListener("click", () => moveQueueItem(idx, idx - 1));
      row.querySelector('[data-qa="down"]')?.addEventListener("click", () => moveQueueItem(idx, idx + 1));
      row.querySelector('[data-qa="inject"]')?.addEventListener("click", () => injectQueueItem(q.id));
      row.querySelector('[data-qa="edit"]')?.addEventListener("click", () => recallQueueItem(q.id));
      row.querySelector('[data-qa="del"]')?.addEventListener("click", () => removeQueueItem(q.id));
      listEl.appendChild(row);
    });
    updateBadges();
  }

  function enqueueCommand(text) {
    aiState.queue.push({ id: genId("Q"), text, createdAt: Date.now() });
    aiState.queueCollapsed = false;
    renderQueue();
  }

  function moveQueueItem(from, to) {
    if (from < 0 || to < 0 || from >= aiState.queue.length || to >= aiState.queue.length || from === to) return;
    const [moved] = aiState.queue.splice(from, 1);
    aiState.queue.splice(to, 0, moved);
    renderQueue();
  }

  function recallQueueItem(qid) {
    const idx = aiState.queue.findIndex((q) => q.id === qid);
    if (idx < 0) return;
    const [item] = aiState.queue.splice(idx, 1);
    renderQueue();
    const inp = document.getElementById("aiPromptInput");
    if (inp) {
      const cur = inp.value.trim();
      inp.value = cur ? `${item.text}\n${cur}` : item.text;
      inp.focus();
    }
  }

  function removeQueueItem(qid) {
    aiState.queue = aiState.queue.filter((q) => q.id !== qid);
    renderQueue();
  }

  async function injectQueueItem(qid) {
    const idx = aiState.queue.findIndex((q) => q.id === qid);
    if (idx < 0) return;
    const [item] = aiState.queue.splice(idx, 1);
    renderQueue();

    if (!aiState.activeTaskId) {
      await runTaskNow(item.text);
      return;
    }
    try {
      const res = await apiReq("/api/ai/steer", {
        method: "POST",
        body: JSON.stringify({ client_id: aiState.clientId, task_id: aiState.activeTaskId, text: item.text }),
      });
      if (res.injected) {
        const activeMsg = aiState.messages.slice().reverse().find((m) => m.task_id === aiState.activeTaskId && m.role === "assistant");
        if (activeMsg) {
          activeMsg.steers = Array.isArray(activeMsg.steers) ? [...activeMsg.steers, item.text] : [item.text];
          renderMessages();
        }
        const h = aiState.history.find((x) => x.task_id === aiState.activeTaskId);
        if (h) {
          h.steers = Array.isArray(h.steers) ? [...h.steers, item.text] : [item.text];
          renderSidebar();
        }
      } else {
        // 原任务恰好已结束，直接立即执行该指令
        await runTaskNow(item.text);
      }
    } catch (_) {
      await runTaskNow(item.text);
    }
  }

  function flushNextQueued() {
    if (aiState.activeTaskId || !aiState.queue.length) return;
    const next = aiState.queue.shift();
    renderQueue();
    if (next) runTaskNow(next.text);
  }

  /* ==================== 核心发送、中止与审批执行 ==================== */
  async function dispatchOrQueue(text) {
    const msg = String(text || "").trim();
    if (!msg) return;
    const inp = document.getElementById("aiPromptInput");
    if (inp) inp.value = "";
    aiState.inputHistIdx = -1;

    if (aiState.activeTaskId) {
      enqueueCommand(msg);
      return;
    }
    await runTaskNow(msg);
  }

  async function runTaskNow(msg) {
    const tid = genId("T");
    const now = Date.now();
    const ctx = getPageContext();
    aiState.activeTaskId = tid;
    aiState.selectedTaskId = tid;
    if (aiState.activeTab === "result") switchTab("log");

    aiState.messages.push({ role: "user", task_id: tid, content: msg, created_ts: now });
    const loadingEntry = {
      role: "assistant",
      task_id: tid,
      prompt: msg,
      content: "",
      status: "working",
      loading: true,
      steers: [],
      created_ts: now + 1,
    };
    aiState.messages.push(loadingEntry);

    upsertHistoryEntry({
      task_id: tid,
      prompt: msg,
      reply: t("ai.thinking"),
      status: "working",
      mode: aiState.config.mode,
      model: aiState.config.model,
      context: ctx,
      steers: [],
      tool_trace: [],
      ui_actions: [],
      created_ts: now,
    });
    renderSidebar();
    renderMessages();

    const ctrl = new AbortController();
    aiState.activeAbort = ctrl;

    try {
      const res = await apiReq("/api/ai/chat", {
        method: "POST",
        signal: ctrl.signal,
        body: JSON.stringify({
          client_id: aiState.clientId,
          session_id: aiState.sessionId || null,
          task_id: tid,
          message: msg,
          context: ctx,
        }),
      });
      if (res.session_id) {
        aiState.sessionId = res.session_id;
        try { localStorage.setItem(KEY_SESSION, res.session_id); } catch (_) {}
      }
      const idx = aiState.messages.indexOf(loadingEntry);
      const finalMsg = {
        role: "assistant",
        task_id: res.task_id || tid,
        prompt: msg,
        content: res.reply || "—",
        status: res.status || "done",
        model: res.model || "",
        duration_ms: res.duration_ms || 0,
        reasoning: res.reasoning || null,
        tool_trace: res.tool_trace || [],
        steers: res.steers || loadingEntry.steers || [],
        pending_approvals: res.pending_approvals || [],
        ui_actions: res.ui_actions || [],
        created_ts: Date.now(),
      };
      if (idx >= 0) aiState.messages[idx] = finalMsg;
      else aiState.messages.push(finalMsg);

      upsertHistoryEntry({
        task_id: finalMsg.task_id,
        prompt: msg,
        reply: finalMsg.content,
        reasoning: finalMsg.reasoning,
        status: finalMsg.status,
        mode: res.mode || aiState.config.mode,
        model: finalMsg.model,
        context: ctx,
        steers: finalMsg.steers,
        tool_trace: finalMsg.tool_trace,
        ui_actions: finalMsg.ui_actions,
        duration_ms: finalMsg.duration_ms,
        created_ts: now,
      });
      aiState.selectedTaskId = finalMsg.task_id;

      if (res.refresh_required && App()) {
        await App().reloadMeta();
        await App().renderCurrentRoute();
      }
    } catch (err) {
      const aborted = err && err.name === "AbortError";
      const idx = aiState.messages.indexOf(loadingEntry);
      const errMsg = {
        role: "assistant",
        task_id: tid,
        prompt: msg,
        content: aborted ? "已中止当前指令。" : `> 请求失败：${err.message || err}`,
        status: aborted ? "cancelled" : "error",
        steers: loadingEntry.steers || [],
        created_ts: Date.now(),
      };
      if (idx >= 0) aiState.messages[idx] = errMsg;
      upsertHistoryEntry({
        task_id: tid,
        prompt: msg,
        reply: errMsg.content,
        status: errMsg.status,
        context: ctx,
        steers: errMsg.steers,
        created_ts: now,
      });
    } finally {
      aiState.activeTaskId = null;
      aiState.activeAbort = null;
      renderSidebar();
      renderMessages();
      renderResultPane();
      flushNextQueued();
    }
  }

  async function cancelCurrentTask() {
    const tid = aiState.activeTaskId;
    if (!tid) return;
    apiReq("/api/ai/cancel", {
      method: "POST",
      body: JSON.stringify({ client_id: aiState.clientId, task_id: tid }),
    }).catch(() => {});
    if (aiState.activeAbort) {
      try { aiState.activeAbort.abort(); } catch (_) {}
    }
  }

  async function handleApprovalDecision(approvalId, approved) {
    document.querySelectorAll(`[data-apr-id="${CSS.escape(approvalId)}"]`).forEach((el) => { el.disabled = true; });
    const loadingEntry = { role: "assistant", content: "", loading: true, created_ts: Date.now() };
    aiState.messages.push(loadingEntry);
    renderMessages();
    try {
      const res = await apiReq("/api/ai/approve", {
        method: "POST",
        body: JSON.stringify({ client_id: aiState.clientId, approval_id: approvalId, approved }),
      });
      for (const m of aiState.messages) {
        if (Array.isArray(m.pending_approvals)) {
          for (const ap of m.pending_approvals) {
            if (ap.approval_id === approvalId) ap._decision = approved ? "approved" : "rejected";
          }
        }
      }
      const idx = aiState.messages.indexOf(loadingEntry);
      const finalMsg = {
        role: "assistant",
        task_id: aiState.selectedTaskId || genId("APR"),
        content: res.reply || "—",
        status: "done",
        model: res.model || "",
        reasoning: res.reasoning || null,
        tool_trace: res.tool_trace || [],
        pending_approvals: res.pending_approvals || [],
        ui_actions: res.ui_actions || [],
        created_ts: Date.now(),
      };
      if (idx >= 0) aiState.messages[idx] = finalMsg;
      if (res.refresh_required && App()) {
        await App().reloadMeta();
        await App().renderCurrentRoute();
      }
    } catch (err) {
      const idx = aiState.messages.indexOf(loadingEntry);
      if (idx >= 0) aiState.messages[idx] = { role: "assistant", content: `> 审批执行失败：${err.message || err}`, status: "error", created_ts: Date.now() };
    } finally {
      renderMessages();
      renderResultPane();
    }
  }

  async function executeUiAction(act) {
    const app = App();
    if (!app) return;
    if (act.type === "refresh") { await app.reloadMeta(); await app.renderCurrentRoute(); return; }
    if (act.type === "navigate") {
      if (act.point_id) {
        app.state.selectedPoint = act.point_id;
        if (act.domain && app.state.selectedPointByDomain) app.state.selectedPointByDomain[act.domain] = act.point_id;
      }
      if (act.log_tab) app.state._pendingLogTab = act.log_tab;
      if (act.domain && act.domain !== app.state.activeDomain) app.switchDomain(act.domain, { skipRender: true });
      app.navigate(act.route || "/home");
    }
  }

  /* ==================== 事件绑定（8 向缩放 / 拖拽 / 侧栏 / 分屏 / 快捷键） ==================== */
  function bindDialogEvents(dlg) {
    dlg.querySelector("#aiCloseBtn")?.addEventListener("click", () => setOpen(false));
    dlg.querySelector("#aiMaxBtn")?.addEventListener("click", () => {
      aiState.maximized = !aiState.maximized;
      renderDialogShell();
    });
    dlg.querySelector("#aiCfgToggleBtn")?.addEventListener("click", () => {
      aiState.configOpen = !aiState.configOpen;
      renderDialogShell();
    });
    dlg.querySelector("#aiSbToggleBtn")?.addEventListener("click", () => {
      aiState.sbOpen = !aiState.sbOpen;
      try { localStorage.setItem(KEY_SB_OPEN, aiState.sbOpen ? "1" : "0"); } catch (_) {}
      dlg.querySelector("#aiSbToggleBtn")?.classList.toggle("active", aiState.sbOpen);
      updateResponsiveLayout(dlg);
      if (aiState.sbOpen) requestAnimationFrame(syncSidebarIndicator);
    });
    dlg.querySelector("#aiSbBackdrop")?.addEventListener("click", () => {
      aiState.sbOpen = false;
      updateResponsiveLayout(dlg);
    });
    dlg.querySelector("#aiSbModeBtn")?.addEventListener("click", () => {
      aiState.sbMode = aiState.sbMode === "docked" ? "floating" : "docked";
      try { localStorage.setItem(KEY_SB_MODE, aiState.sbMode); } catch (_) {}
      dlg.querySelector("#aiSbModeBtn")?.classList.toggle("active", aiState.sbMode === "docked");
      updateResponsiveLayout(dlg);
    });
    dlg.querySelector("#aiSbSyncBtn")?.addEventListener("click", () => syncServerHistory());
    dlg.querySelector("#aiSbClearBtn")?.addEventListener("click", () => openConfirm(t("ai.confirm.clearAll"), () => clearAllHistory()));
    dlg.querySelector("#aiSidebar")?.addEventListener("contextmenu", (ev) => openCtxMenu(ev, null));

    dlg.querySelector("#aiClientChip")?.addEventListener("click", (e) => {
      const el = e.currentTarget;
      safeCopyText(aiState.clientId).then((ok) => {
        if (!ok || !el) return;
        el.textContent = `✓ ${aiState.clientId}`;
        setTimeout(() => { el.textContent = aiState.clientId; }, 1200);
      });
    });

    dlg.querySelector("#aiResetBtn")?.addEventListener("click", async () => {
      if (aiState.sessionId) {
        await apiReq("/api/ai/session/reset", {
          method: "POST",
          body: JSON.stringify({ client_id: aiState.clientId, session_id: aiState.sessionId }),
        }).catch(() => {});
      }
      aiState.sessionId = "";
      try { localStorage.removeItem(KEY_SESSION); } catch (_) {}
      aiState.messages = [];
      renderMessages();
    });

    // 侧栏筛选
    dlg.querySelector("#aiSbSearch")?.addEventListener("input", (e) => { aiState.sbSearch = e.target.value; renderSidebar(); });
    dlg.querySelector("#aiSbTime")?.addEventListener("change", (e) => { aiState.sbTimeFilter = e.target.value; renderSidebar(); });
    dlg.querySelector("#aiSbStatus")?.addEventListener("change", (e) => { aiState.sbStatusFilter = e.target.value; renderSidebar(); });
    dlg.querySelector("#aiSbList")?.addEventListener("scroll", syncSidebarIndicator, { passive: true });

    // 侧栏右缘拖拽调宽
    const sbRz = dlg.querySelector("#aiSbResizer");
    if (sbRz) {
      sbRz.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = aiState.sbWidth;
        sbRz.classList.add("is-dragging");
        document.body.classList.add("ai-is-resizing");
        const onMove = (ev) => {
          aiState.sbWidth = Math.max(170, Math.min(380, Math.round(startW + (ev.clientX - startX))));
          dlg.style.setProperty("--ai-sb-w", `${aiState.sbWidth}px`);
        };
        const onUp = () => {
          sbRz.classList.remove("is-dragging");
          document.body.classList.remove("ai-is-resizing");
          try { localStorage.setItem(KEY_SB_W, String(aiState.sbWidth)); } catch (_) {}
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
          syncSidebarIndicator();
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });
      sbRz.addEventListener("dblclick", () => {
        aiState.sbWidth = 228;
        dlg.style.setProperty("--ai-sb-w", "228px");
        try { localStorage.setItem(KEY_SB_W, "228"); } catch (_) {}
      });
    }

    // 三态分页与结果页工具
    dlg.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });
    dlg.querySelector("#aiResPrevBtn")?.addEventListener("click", () => stepResult(-1));
    dlg.querySelector("#aiResNextBtn")?.addEventListener("click", () => stepResult(1));
    dlg.querySelector("#aiResPrintBtn")?.addEventListener("click", () => window.print());
    dlg.querySelector("#aiResDlBtn")?.addEventListener("click", exportResultHtml);
    dlg.querySelector("#aiResFsBtn")?.addEventListener("click", () => {
      const vp = dlg.querySelector("#aiResultView");
      if (!vp) return;
      if (document.fullscreenElement === vp) document.exitFullscreen?.().catch(() => {});
      else vp.requestFullscreen?.().catch(() => {});
    });

    // 分屏拖拽条
    const splitRz = dlg.querySelector("#aiSplitResizer");
    const stageEl = dlg.querySelector("#aiStage");
    if (splitRz && stageEl) {
      splitRz.addEventListener("mousedown", (e) => {
        if (aiState.activeTab !== "split") return;
        e.preventDefault();
        splitRz.classList.add("is-dragging");
        document.body.classList.add("ai-is-resizing");
        const onMove = (ev) => {
          const rect = stageEl.getBoundingClientRect();
          if (rect.width <= 0) return;
          aiState.splitPct = Math.max(25, Math.min(72, Number((((ev.clientX - rect.left) / rect.width) * 100).toFixed(1))));
          dlg.style.setProperty("--ai-split-log-w", `${aiState.splitPct}%`);
        };
        const onUp = () => {
          splitRz.classList.remove("is-dragging");
          document.body.classList.remove("ai-is-resizing");
          try { localStorage.setItem(KEY_SPLIT_W, String(aiState.splitPct)); } catch (_) {}
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });
      splitRz.addEventListener("dblclick", () => {
        aiState.splitPct = 44;
        dlg.style.setProperty("--ai-split-log-w", "44%");
      });
    }

    // 日志区回到底部浮标
    const msgBox = dlg.querySelector("#aiMessages");
    const scrollBtn = dlg.querySelector("#aiScrollBottomBtn");
    if (msgBox && scrollBtn) {
      msgBox.addEventListener("scroll", () => {
        scrollBtn.classList.toggle("show", msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight > 120);
      }, { passive: true });
      scrollBtn.addEventListener("click", () => { msgBox.scrollTop = msgBox.scrollHeight; });
    }

    // 队列折叠与中止
    dlg.querySelector("#aiQueueHead")?.addEventListener("click", () => {
      aiState.queueCollapsed = !aiState.queueCollapsed;
      renderQueue();
    });
    dlg.querySelector("#aiStopBtn")?.addEventListener("click", cancelCurrentTask);

    // 快捷指令芯片
    dlg.querySelectorAll("[data-quick]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const ctx = getPageContext();
        const prompts = {
          dispatch: `生成 ${ctx.point_id} 的 ${ctx.horizon} 调度简报，列出风光负荷峰值、P10/P90 区间与建议储能旋转备用裕度`,
          eval: `对 ${ctx.point_id}（${ctx.domain} 域）做五模型精度诊断与四线监视误差分析`,
          nwp: "分析气象站 P008 的 5 路 NWP 赛马排名与本地微气象校准效果",
          run: `触发 ${ctx.point_id}（${ctx.domain} 域）的日前预测计算`,
        };
        dispatchOrQueue(prompts[chip.dataset.quick] || prompts.dispatch);
      });
    });

    // 输入表单与 ArrowUp/ArrowDown 历史翻阅
    const input = dlg.querySelector("#aiPromptInput");
    const form = dlg.querySelector("#aiInputForm");
    if (input) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          dispatchOrQueue(input.value);
          return;
        }
        if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.ctrlKey && !e.altKey) {
          const histPrompts = aiState.history.map((h) => h.prompt).filter(Boolean).reverse();
          if (!histPrompts.length) return;
          if (e.key === "ArrowUp") {
            if (aiState.inputHistIdx === -1) {
              if (input.value.slice(0, input.selectionStart || 0).includes("\n")) return;
              aiState.inputHistDraft = input.value;
              aiState.inputHistSnap = histPrompts;
              aiState.inputHistIdx = histPrompts.length - 1;
            } else if (aiState.inputHistIdx > 0) {
              aiState.inputHistIdx -= 1;
            }
            e.preventDefault();
            input.value = aiState.inputHistSnap[aiState.inputHistIdx] || "";
          } else if (aiState.inputHistIdx !== -1) {
            e.preventDefault();
            if (aiState.inputHistIdx < aiState.inputHistSnap.length - 1) {
              aiState.inputHistIdx += 1;
              input.value = aiState.inputHistSnap[aiState.inputHistIdx] || "";
            } else {
              aiState.inputHistIdx = -1;
              input.value = aiState.inputHistDraft;
            }
          }
        }
      });
    }
    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      dispatchOrQueue(input ? input.value : "");
    });

    // DeepSeek 配置表单
    const cfgForm = dlg.querySelector("#aiCfgPanel");
    const statusEl = dlg.querySelector("#aiCfgStatus");
    const readCfg = () => ({
      model: dlg.querySelector("#aiCfgModel")?.value || "deepseek-chat",
      max_steps: Number(dlg.querySelector("#aiCfgMaxSteps")?.value || 6),
      base_url: dlg.querySelector("#aiCfgBaseUrl")?.value?.trim() || "https://api.deepseek.com",
      api_key: dlg.querySelector("#aiCfgApiKey")?.value?.trim() || "",
      require_approval_for_write: Boolean(dlg.querySelector("#aiCfgApproval")?.checked),
    });
    cfgForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        aiState.config = await apiReq("/api/ai/config", { method: "POST", body: JSON.stringify(readCfg()) });
        aiState.configOpen = false;
        renderDialogShell();
      } catch (err) {
        if (statusEl) { statusEl.textContent = err.message || String(err); statusEl.className = "ai-cfg-status err"; }
      }
    });
    dlg.querySelector("#aiCfgTestBtn")?.addEventListener("click", async () => {
      if (statusEl) { statusEl.textContent = "测试中…"; statusEl.className = "ai-cfg-status"; }
      try {
        const res = await apiReq("/api/ai/test", { method: "POST", body: JSON.stringify(readCfg()) });
        if (statusEl) {
          statusEl.textContent = res.ok ? `连通正常 · ${res.latency_ms}ms` : res.error || "连接失败";
          statusEl.className = `ai-cfg-status ${res.ok ? "ok" : "err"}`;
        }
      } catch (err) {
        if (statusEl) { statusEl.textContent = err.message || String(err); statusEl.className = "ai-cfg-status err"; }
      }
    });
    dlg.querySelector("#aiCfgClearKeyBtn")?.addEventListener("click", async () => {
      const saved = await apiReq("/api/ai/config", { method: "POST", body: JSON.stringify({ clear_api_key: true }) }).catch(() => null);
      if (saved) { aiState.config = saved; renderDialogShell(); }
    });

    // 二次确认框事件
    dlg.querySelector("#aiConfirmCancel")?.addEventListener("click", closeConfirm);
    dlg.querySelector("#aiConfirmOk")?.addEventListener("click", () => {
      const fn = aiState.confirmCallback;
      closeConfirm();
      if (fn) fn();
    });

    // 标题栏拖拽移动
    const handle = dlg.querySelector("#aiDragHandle");
    if (handle) {
      handle.addEventListener("mousedown", (e) => {
        if (aiState.maximized || e.target.closest("button")) return;
        const rect = dlg.getBoundingClientRect();
        const offX = e.clientX - rect.left;
        const offY = e.clientY - rect.top;
        document.body.classList.add("ai-is-resizing");
        const onMove = (ev) => {
          aiState.geom.left = Math.max(8, Math.min(window.innerWidth - rect.width - 8, ev.clientX - offX));
          aiState.geom.top = Math.max(42, Math.min(window.innerHeight - 60, ev.clientY - offY));
          dlg.style.right = "auto";
          dlg.style.bottom = "auto";
          dlg.style.left = `${Math.round(aiState.geom.left)}px`;
          dlg.style.top = `${Math.round(aiState.geom.top)}px`;
        };
        const onUp = () => {
          document.body.classList.remove("ai-is-resizing");
          saveGeom();
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });
      handle.addEventListener("dblclick", (e) => {
        if (e.target.closest("button")) return;
        aiState.maximized = !aiState.maximized;
        renderDialogShell();
      });
    }

    // 8 向自由拖拽调节窗口宽高
    dlg.querySelectorAll(".ai-rz").forEach((rz) => {
      rz.addEventListener("mousedown", (e) => {
        if (aiState.maximized) return;
        e.preventDefault();
        e.stopPropagation();
        const dir = rz.dataset.rz || "se";
        const rect = dlg.getBoundingClientRect();
        const sx = e.clientX;
        const sy = e.clientY;
        const start = { left: rect.left, top: rect.top, w: rect.width, h: rect.height };
        document.body.classList.add("ai-is-resizing");

        const onMove = (ev) => {
          const dx = ev.clientX - sx;
          const dy = ev.clientY - sy;
          let { left, top, w, h } = start;
          if (dir.includes("e")) w = start.w + dx;
          if (dir.includes("s")) h = start.h + dy;
          if (dir.includes("w")) { w = start.w - dx; left = start.left + dx; }
          if (dir.includes("n")) { h = start.h - dy; top = start.top + dy; }
          const minW = 420, minH = 440;
          const maxW = window.innerWidth - 16, maxH = window.innerHeight - 50;
          if (w < minW) { if (dir.includes("w")) left -= minW - w; w = minW; }
          if (w > maxW) { w = maxW; }
          if (h < minH) { if (dir.includes("n")) top -= minH - h; h = minH; }
          if (h > maxH) { h = maxH; }
          left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
          if (top + h > window.innerHeight - 10) {
            top = Math.max(42, window.innerHeight - 10 - h);
            h = Math.min(h, window.innerHeight - 10 - top);
          }
          top = Math.max(42, Math.min(window.innerHeight - h - 10, top));
          aiState.geom = { w: Math.round(w), h: Math.round(h), left: Math.round(left), top: Math.round(top) };
          applyWindowGeom(dlg);
        };
        const onUp = () => {
          document.body.classList.remove("ai-is-resizing");
          saveGeom();
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
          syncSidebarIndicator();
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });
    });

    dlg.querySelector(".ai-rz-se")?.addEventListener("dblclick", () => {
      aiState.maximized = false;
      aiState.geom = { w: 780, h: 640, left: null, top: null };
      saveGeom();
      renderDialogShell();
    });
  }

  async function refreshConfig() {
    try { aiState.config = await apiReq("/api/ai/config"); } catch (_) {}
  }

  async function setOpen(nextOpen) {
    aiState.open = Boolean(nextOpen);
    const dlg = document.getElementById("aiAssistantDialog");
    const btn = document.getElementById("aiAssistantBtn");
    const fab = document.getElementById("aiFabBtn");
    if (btn) btn.setAttribute("aria-expanded", String(aiState.open));
    if (fab) fab.hidden = aiState.open;
    if (!dlg) return;
    dlg.hidden = !aiState.open;
    if (aiState.open) {
      await refreshConfig();
      renderDialogShell();
      syncServerHistory();
      dlg.querySelector("#aiPromptInput")?.focus();
    } else {
      closeCtxMenu();
    }
  }

  function init() {
    document.getElementById("aiAssistantBtn")?.addEventListener("click", () => setOpen(!aiState.open));
    document.getElementById("aiFabBtn")?.addEventListener("click", () => setOpen(true));
    document.addEventListener("click", closeCtxMenu);

    document.addEventListener("keydown", (e) => {
      if (e.altKey && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        setOpen(!aiState.open);
        return;
      }
      if (!aiState.open) return;
      if (e.key === "Escape") {
        if (document.getElementById("aiConfirmMask")?.classList.contains("open")) closeConfirm();
        else if (document.getElementById("aiSbCtxMenu")?.classList.contains("open")) closeCtxMenu();
        else setOpen(false);
      } else if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        stepResult(-1);
      } else if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        stepResult(1);
      }
    });

    window.addEventListener("resize", () => {
      if (aiState.open) applyWindowGeom(document.getElementById("aiAssistantDialog"));
    });
    window.addEventListener("forecast:langchange", () => { if (aiState.open) renderDialogShell(); });
    window.addEventListener("popstate", () => { if (aiState.open) renderDialogShell(); });

    window.ForecastAIAssistant = {
      open: () => setOpen(true),
      close: () => setOpen(false),
      toggle: () => setOpen(!aiState.open),
      send: dispatchOrQueue,
      enqueue: enqueueCommand,
      switchTab,
      state: aiState,
    };
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
