/* 主应用控制器：4 分组 10 模块手风琴导航 · 智能上下文栏 · 自由左栏 · 快捷速达 · 11 大屏巡检 */
(() => {
  "use strict";

  const R = () => window.ForecastRoutes;
  const I = () => window.ForecastI18n;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));

  const ICONS = {
    home: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
    system: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
    datasources: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>',
    points: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><circle cx="12" cy="10" r="3"/><path d="M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11z"/></svg>',
    training: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M12 2v4m0 12v4M4.9 4.9l2.8 2.8m8.6 8.6 2.8 2.8M2 12h4m12 0h4M4.9 19.1l2.8-2.8m8.6-8.6 2.8-2.8"/><circle cx="12" cy="12" r="3"/></svg>',
    launch: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    monitor: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M2 12h4l3-7 4 14 3-7h6"/></svg>',
    stats: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M8 2v4M16 2v4M3 10h18M8 14h2v4H8zm5-2h2v6h-2z"/></svg>',
    evaluation: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M3 20h18M7 16v-5m5 5V6m5 10v-8"/></svg>',
    settings: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    logs: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  };

  const state = {
    points: [],
    objects: [],
    selectedPoint: "P001",
    activeDomain: "all",
    activeHorizon: "day_ahead",
    intradaySubHorizon: "ultrashort",
    pointScopeFilter: "all",
    currentRoute: null,
    pointName(id) {
      return this.points.find((p) => p.id === id)?.name || id || "—";
    },
    pointsForDomain(dom) {
      if (!dom || dom === "all") return this.points;
      if (dom === "weather") {
        const w = this.points.filter((p) => p.domain === "weather" || p.domain === "mixed");
        return w.length ? w : this.points;
      }
      if (dom === "renewable") {
        const r = this.points.filter((p) => p.domain === "renewable" || p.domain === "mixed" || Number(p.pv) > 0 || Number(p.wind) > 0);
        return r.length ? r : this.points;
      }
      if (dom === "load") {
        const l = this.points.filter((p) => p.domain === "load" || p.domain === "mixed" || (p.objects || []).includes("load"));
        return l.length ? l : this.points;
      }
      return this.points;
    },
  };

  const api = {
    async get(url) {
      const resp = await fetch(url);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      return data;
    },
    async post(url, body) {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      return data;
    },
  };

  function toast(msg, type = "info") {
    const region = document.getElementById("toastRegion");
    if (!region) return;
    const node = document.createElement("div");
    node.className = `toast ${type}`;
    node.textContent = msg;
    region.append(node);
    setTimeout(() => node.remove(), 3400);
  }

  /* ==================== 模态框与高危操作确认 ==================== */
  function closeModal() {
    document.getElementById("modalBackdrop").hidden = true;
    document.getElementById("modalBox").classList.remove("danger-modal");
  }

  function openModal({ title, bodyHtml, footHtml, danger = false, focusSelector = null }) {
    const backdrop = document.getElementById("modalBackdrop");
    const box = document.getElementById("modalBox");
    box.classList.toggle("danger-modal", danger);
    document.getElementById("modalTitle").textContent = title;
    document.getElementById("modalBody").innerHTML = bodyHtml;
    document.getElementById("modalFoot").innerHTML = footHtml;
    backdrop.hidden = false;
    if (focusSelector) box.querySelector(focusSelector)?.focus();
  }

  function confirmDanger(title, message, onConfirm) {
    openModal({
      title,
      danger: true,
      bodyHtml: `<p style="margin:0;line-height:1.6">${esc(message)}</p>`,
      footHtml: `<button type="button" class="btn" id="modalCancelBtn">${esc(t("action.cancel"))}</button><button type="button" class="btn btn-danger" id="modalDangerOkBtn">${esc(t("action.confirmDelete"))}</button>`,
      focusSelector: "#modalCancelBtn",
    });
    document.getElementById("modalCancelBtn").addEventListener("click", closeModal);
    document.getElementById("modalDangerOkBtn").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await onConfirm();
        closeModal();
      } catch (err) {
        toast(err.message, "error");
        e.currentTarget.disabled = false;
      }
    });
  }

  function openPointModal(existing, defaultDomainHint, onSaved) {
    const isNew = !existing;
    const weatherPts = state.points.filter((p) => p.domain === "weather");
    const parentCandidates = state.points.filter((p) => p.id !== existing?.id && p.scope_level !== "unit");
    const defaultDomain = existing?.domain || defaultDomainHint || "renewable";
    const defaultId = existing?.id || `P${String(state.points.length + 1).padStart(3, "0")}`;

    openModal({
      title: isNew ? t("action.newPoint") : `${t("action.edit")} · ${existing.id}`,
      bodyHtml: `
        <form id="ptModalForm" class="form-grid-2">
          <label class="field"><span>点位编号</span><input id="mPtId" class="ctrl" value="${esc(defaultId)}" ${isNew ? "required" : "readonly"}></label>
          <label class="field"><span>点位名称</span><input id="mPtName" class="ctrl" value="${esc(existing?.name || "")}" required placeholder="如：秦岭北坡 2# 风机"></label>
          <label class="field"><span>业务域</span>
            <select id="mPtDomain" class="ctrl">
              <option value="weather" ${defaultDomain === "weather" ? "selected" : ""}>气象地点</option>
              <option value="renewable" ${defaultDomain === "renewable" ? "selected" : ""}>新能源预测点</option>
              <option value="load" ${defaultDomain === "load" ? "selected" : ""}>负荷预测点</option>
              <option value="mixed" ${defaultDomain === "mixed" ? "selected" : ""}>综合微网</option>
            </select>
          </label>
          <label class="field"><span>预测粒度</span>
            <select id="mPtScope" class="ctrl">
              <option value="grid" ${(existing?.scope_level || "grid") === "grid" ? "selected" : ""}>全网预测</option>
              <option value="group" ${existing?.scope_level === "group" ? "selected" : ""}>组合预测</option>
              <option value="unit" ${existing?.scope_level === "unit" ? "selected" : ""}>单机预测</option>
            </select>
          </label>
          <label class="field"><span>绑定气象预测点（输入条件）</span>
            <select id="mPtWeather" class="ctrl">
              <option value="">无 / 自身融合</option>
              ${weatherPts.map((w) => `<option value="${esc(w.id)}" ${existing?.weather_point_id === w.id ? "selected" : ""}>${esc(w.id)} · ${esc(w.name)}</option>`).join("")}
            </select>
          </label>
          <label class="field"><span>上级汇总点</span>
            <select id="mPtParent" class="ctrl">
              <option value="">无（顶层）</option>
              ${parentCandidates.map((p) => `<option value="${esc(p.id)}" ${existing?.parent_point_id === p.id ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
            </select>
          </label>
          <label class="field"><span>纬度</span><input id="mPtLat" type="number" step="0.0001" class="ctrl" value="${existing?.lat ?? -74.9369}"></label>
          <label class="field"><span>经度</span><input id="mPtLon" type="number" step="0.0001" class="ctrl" value="${existing?.lon ?? 163.7145}"></label>
          <label class="field"><span>光伏容量 (kW)</span><input id="mPtPv" type="number" min="0" class="ctrl" value="${existing?.pv ?? (defaultDomain === "renewable" ? 120 : 0)}"></label>
          <label class="field"><span>风电容量 (kW)</span><input id="mPtWind" type="number" min="0" class="ctrl" value="${existing?.wind ?? (defaultDomain === "renewable" ? 140 : 0)}"></label>
          <label class="field"><span>额定负荷 (kW)</span><input id="mPtLoad" type="number" min="0" class="ctrl" value="${existing?.load_capacity_kw ?? (defaultDomain === "load" ? 150 : 0)}"></label>
          <label class="field"><span>启用状态</span>
            <select id="mPtEnabled" class="ctrl">
              <option value="1" ${existing?.enabled !== false ? "selected" : ""}>启用</option>
              <option value="0" ${existing?.enabled === false ? "selected" : ""}>停用</option>
            </select>
          </label>
        </form>
        <div class="preset-chips">
          <span style="font-size:11px;color:var(--text-secondary)">快捷容量预设:</span>
          ${[65, 120, 140, 260, 420].map((v) => `<button type="button" class="chip-btn" data-cap-preset="${v}">${v} kW</button>`).join("")}
        </div>
      `,
      footHtml: `<button type="button" class="btn" id="mPtCancel">${esc(t("action.cancel"))}</button><button type="button" class="btn btn-primary" id="mPtSave">${esc(t("action.save"))}</button>`,
    });

    document.querySelectorAll("[data-cap-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const v = Number(btn.dataset.capPreset);
        const dom = document.getElementById("mPtDomain").value;
        if (dom === "load") document.getElementById("mPtLoad").value = v;
        else document.getElementById("mPtWind").value = v;
      });
    });
    document.getElementById("mPtCancel").addEventListener("click", closeModal);
    document.getElementById("mPtSave").addEventListener("click", async () => {
      const name = document.getElementById("mPtName").value.trim();
      const id = document.getElementById("mPtId").value.trim();
      if (!id || !name) { toast("点位编号与名称不能为空", "error"); return; }
      const domain = document.getElementById("mPtDomain").value;
      const scope_level = document.getElementById("mPtScope").value;
      try {
        await api.post("/api/points", {
          id,
          name,
          type: `${t(`scope.${scope_level}`)}·${t(`domain.${domain}`)}`,
          domain,
          scope_level,
          weather_point_id: document.getElementById("mPtWeather").value || null,
          parent_point_id: document.getElementById("mPtParent").value || null,
          lat: Number(document.getElementById("mPtLat").value),
          lon: Number(document.getElementById("mPtLon").value),
          pv: Number(document.getElementById("mPtPv").value || 0),
          wind: Number(document.getElementById("mPtWind").value || 0),
          load_capacity_kw: Number(document.getElementById("mPtLoad").value || 0),
          enabled: document.getElementById("mPtEnabled").value === "1",
          model: existing?.model || "多模型加权平均集成",
          source: domain === "weather" ? "公开NWP + 本地微气象" : `气象预测输入 (${document.getElementById("mPtWeather").value || "自动"})`,
        });
        closeModal();
        toast(`已保存预测点 ${id}`, "ok");
        await onSaved();
      } catch (err) {
        toast(err.message, "error");
      }
    });
  }

  function openScheduleModal(horizon, kind, points, onSaved) {
    openModal({
      title: "新增自动定时预测",
      bodyHtml: `
        <div class="form-grid-2">
          <label class="field"><span>任务名称</span><input id="mSchName" class="ctrl" value="${esc(t(`horizon.${horizon}`))}自动调度"></label>
          <label class="field"><span>执行频率</span>
            <select id="mSchCadence" class="ctrl">
              <option value="15" ${horizon === "ultrashort" ? "selected" : ""}>每 15 分钟</option>
              <option value="60" ${horizon === "hour_ahead" ? "selected" : ""}>每 1 小时</option>
              <option value="1440" ${horizon === "day_ahead" ? "selected" : ""}>每天 (1440m)</option>
              <option value="10080" ${horizon === "week_ahead" ? "selected" : ""}>每周 (10080m)</option>
            </select>
          </label>
          <label class="field"><span>覆盖预测点</span>
            <select id="mSchPoint" class="ctrl">
              <option value="__ALL__">全部启用预测点 (${points.length})</option>
              ${points.map((p) => `<option value="${esc(p.id)}">${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
            </select>
          </label>
          <label class="field"><span>启用状态</span>
            <select id="mSchEnabled" class="ctrl"><option value="1" selected>启用</option><option value="0">停用</option></select>
          </label>
        </div>
      `,
      footHtml: `<button type="button" class="btn" id="mSchCancel">${esc(t("action.cancel"))}</button><button type="button" class="btn btn-primary" id="mSchSave">${esc(t("action.addSchedule"))}</button>`,
    });
    document.getElementById("mSchCancel").addEventListener("click", closeModal);
    document.getElementById("mSchSave").addEventListener("click", async () => {
      const sel = document.getElementById("mSchPoint").value;
      const pointIds = sel === "__ALL__" ? points.map((p) => p.id) : [sel];
      try {
        await api.post("/api/schedules", {
          name: document.getElementById("mSchName").value.trim() || "自动调度任务",
          point_ids: pointIds,
          forecast_kind: kind,
          horizon,
          cadence_minutes: Number(document.getElementById("mSchCadence").value),
          enabled: document.getElementById("mSchEnabled").value === "1",
        });
        closeModal();
        toast("定时任务已保存", "ok");
        await onSaved();
      } catch (err) {
        toast(err.message, "error");
      }
    });
  }

  /* ==================== 4 分组 10 模块手风琴侧边栏 ==================== */
  function renderSidebar(route) {
    const nav = document.getElementById("sidebarNav");
    if (!nav) return;
    const groups = R().NAV_GROUPS || [];
    const items = R().MAIN_NAV || [];

    nav.innerHTML = groups
      .map((grp) => {
        const grpItems = items.filter((it) => it.group === grp.id);
        if (!grpItems.length) return "";
        return (
          `<div class="side-section-label">${esc(t(grp.i18n))}</div>` +
          grpItems
            .map((item) => {
              const isModActive = route.id === item.id;
              const badgeText = item.badgeI18n ? t(item.badgeI18n) : (item.badge || "");
              if (!item.hasScreen) {
                return `<a class="nav-link ${isModActive ? "active" : ""}" href="${item.path}" data-route="${item.path}" ${isModActive ? 'aria-current="page"' : ""}>
                  <span class="nav-ic">${ICONS[item.icon] || ""}</span>
                  <span class="nav-txt">${esc(t(item.i18n))}</span>
                  <span class="nav-badge">${esc(badgeText)}</span>
                </a>`;
              }
              if (item.subCenters) {
                return `<details class="nav-branch" data-branch="${item.id}" ${isModActive ? "open" : ""}>
                  <summary class="nav-link ${isModActive ? "active" : ""}">
                    <span class="nav-ic">${ICONS[item.icon] || ""}</span>
                    <span class="nav-txt">${esc(t(item.i18n))}</span>
                    <span class="nav-badge">${esc(badgeText)}</span>
                  </summary>
                  <div class="nav-children">
                    ${item.subCenters
                      .map((sc) => {
                        const scActive = isModActive && route.subCenter === sc.key;
                        return `<a class="nav-link ${scActive ? "active" : ""}" href="${sc.screenPath}" data-route="${sc.screenPath}" ${scActive ? 'aria-current="page"' : ""}>
                          <span class="nav-txt">${esc(sc.label)}</span>
                        </a>`;
                      })
                      .join("")}
                  </div>
                </details>`;
              }
              const scrCur = isModActive && route.mode === "screen";
              const wrkCur = isModActive && route.mode === "work";
              return `<details class="nav-branch" data-branch="${item.id}" ${isModActive ? "open" : ""}>
                <summary class="nav-link ${isModActive ? "active" : ""}">
                  <span class="nav-ic">${ICONS[item.icon] || ""}</span>
                  <span class="nav-txt">${esc(t(item.i18n))}</span>
                  <span class="nav-badge">${esc(badgeText)}</span>
                </summary>
                <div class="nav-children">
                  <a class="nav-link ${scrCur ? "active" : ""}" href="${item.path}" data-route="${item.path}" ${scrCur ? 'aria-current="page"' : ""}>
                    <span class="nav-txt">${esc(t("nav.sub.screen"))}</span>
                  </a>
                  <a class="nav-link ${wrkCur ? "active" : ""}" href="${item.workPath}" data-route="${item.workPath}" ${wrkCur ? 'aria-current="page"' : ""}>
                    <span class="nav-txt">${esc(t("nav.sub.work"))}</span>
                  </a>
                </div>
              </details>`;
            })
            .join("")
        );
      })
      .join("");

    // 手风琴单展开：展开一个分组分支时自动折叠其他分支，保持目录清爽
    const branches = [...nav.querySelectorAll("details.nav-branch")];
    branches.forEach((d) => {
      d.addEventListener("toggle", () => {
        if (d.open) {
          branches.forEach((other) => {
            if (other !== d && other.open) other.open = false;
          });
        }
      });
    });

    nav.querySelectorAll("a[data-route]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        stopScreenTour(false);
        navigate(a.dataset.route);
      });
    });
  }

  /* ==================== 智能上下文栏（按页面 ctxMode 精准显隐） ==================== */
  function renderBreadcrumbAndContext(route) {
    const bc = document.getElementById("breadcrumb");
    const subTag = route.subLabel && route.subCenter !== "overview" ? route.subLabel : "";
    const modeLabel = route.hasScreen ? (route.mode === "screen" ? t("nav.sub.screen") : t("nav.sub.work")) : "";
    bc.innerHTML =
      `<a href="/home" data-route="/home">${esc(t("nav.main.cockpit"))}</a>` +
      (route.id !== "home" ? `<span class="sep">/</span><strong>${esc(t(route.i18n))}</strong>` : "") +
      (subTag ? `<span class="sep">/</span><span>${esc(subTag)}</span>` : "") +
      (modeLabel ? `<span class="sep">/</span><span style="color:var(--accent)">${esc(modeLabel)}</span>` : "");
    bc.querySelectorAll("a[data-route]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); navigate(a.dataset.route); }));

    const ctxBar = document.getElementById("contextBar");
    const ctxMode = route.ctxMode || "full";
    if (ctxMode === "none") {
      if (ctxBar) ctxBar.hidden = true;
      return;
    }
    if (ctxBar) ctxBar.hidden = false;

    const tabsEl = document.getElementById("contextTabs");
    const ctrlEl = document.getElementById("contextControls");
    const modeSwitchHtml = route.hasScreen
      ? `<div class="seg-group" style="margin-right:6px">
          <a class="seg-btn ${route.mode === "screen" ? "active" : ""}" href="${route.path}" data-route="${route.path}" style="display:inline-flex;align-items:center;text-decoration:none">${esc(t("ctx.screen"))}</a>
          <a class="seg-btn ${route.mode === "work" ? "active" : ""}" href="${route.workPath}" data-route="${route.workPath}" style="display:inline-flex;align-items:center;text-decoration:none">${esc(t("ctx.work"))}</a>
        </div>`
      : "";

    if (ctxMode === "mode_only") {
      // 数据源定义 & 统计分析：精简上下文栏，不展示重复的业务域/周期全量按钮，释放空间
      const subLinksHtml = route.subCenters
        ? `<div class="seg-group">
            ${route.subCenters
              .map((sc) => {
                const targetPath = route.mode === "work" && sc.key !== "overview" ? sc.workPath : sc.screenPath;
                const active = route.subCenter === sc.key;
                return `<a class="seg-btn ${active ? "active" : ""}" href="${targetPath}" data-route="${targetPath}" style="display:inline-flex;align-items:center;text-decoration:none">${esc(sc.label)}</a>`;
              })
              .join("")}
          </div>`
        : "";
      tabsEl.innerHTML = modeSwitchHtml + subLinksHtml;
      tabsEl.querySelectorAll("a[data-route]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); navigate(a.dataset.route); }));

      const pts = state.points || [];
      if (pts.length && !pts.some((p) => p.id === state.selectedPoint)) state.selectedPoint = pts[0].id;
      const horizons = [
        { id: "week_ahead", label: t("ctx.h.week_ahead") },
        { id: "day_ahead", label: t("ctx.h.day_ahead") },
        { id: "ultrashort", label: t("ctx.h.ultrashort") },
      ];
      ctrlEl.innerHTML =
        (route.id === "datasources"
          ? `<div class="seg-group" id="ctxHorizonSeg">${horizons.map((h) => `<button type="button" class="seg-btn ${state.activeHorizon === h.id ? "active" : ""}" data-ctx-h="${h.id}">${h.label}</button>`).join("")}</div>`
          : "") +
        `<select id="ctxPointSelect" class="ctrl" aria-label="独立预测点">
          ${pts.map((p) => `<option value="${esc(p.id)}" ${p.id === state.selectedPoint ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
        </select>`;
      ctrlEl.querySelectorAll("[data-ctx-h]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.activeHorizon = btn.dataset.ctxH;
          renderCurrentRoute();
        });
      });
      document.getElementById("ctxPointSelect")?.addEventListener("change", (e) => {
        state.selectedPoint = e.target.value;
        renderCurrentRoute();
      });
      return;
    }

    // full 模式：模式切换 + 业务域 + 周期 + 点位
    const domains = [
      { id: "all", label: t("ctx.allDomains") },
      { id: "weather", label: t("sub.weather") },
      { id: "renewable", label: t("sub.renewable") },
      { id: "load", label: t("sub.load") },
    ];
    tabsEl.innerHTML =
      modeSwitchHtml +
      domains.map((d) => `<button type="button" class="ctx-tab ${state.activeDomain === d.id ? "active" : ""}" data-ctx-dom="${d.id}">${esc(d.label)}</button>`).join("");
    tabsEl.querySelectorAll("a[data-route]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); navigate(a.dataset.route); }));
    tabsEl.querySelectorAll("[data-ctx-dom]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeDomain = btn.dataset.ctxDom;
        const pts = state.pointsForDomain(state.activeDomain);
        if (pts.length && !pts.some((p) => p.id === state.selectedPoint)) state.selectedPoint = pts[0].id;
        renderCurrentRoute();
      });
    });

    const pts = state.pointsForDomain(state.activeDomain);
    if (pts.length && !pts.some((p) => p.id === state.selectedPoint)) state.selectedPoint = pts[0].id;
    const horizons = [
      { id: "week_ahead", label: t("ctx.h.week_ahead") },
      { id: "day_ahead", label: t("ctx.h.day_ahead") },
      { id: "ultrashort", label: t("ctx.h.ultrashort") },
      { id: "hour_ahead", label: t("ctx.h.hour_ahead") },
    ];
    ctrlEl.innerHTML = `
      <div class="seg-group" id="ctxHorizonSeg">
        ${horizons.map((h) => `<button type="button" class="seg-btn ${state.activeHorizon === h.id ? "active" : ""}" data-ctx-h="${h.id}">${h.label}</button>`).join("")}
      </div>
      <select id="ctxPointSelect" class="ctrl" aria-label="独立预测点">
        ${pts.map((p) => `<option value="${esc(p.id)}" ${p.id === state.selectedPoint ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)} [${esc(t(`scope.${p.scope_level || "grid"}`))}]</option>`).join("")}
      </select>
    `;
    ctrlEl.querySelectorAll("[data-ctx-h]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeHorizon = btn.dataset.ctxH;
        if (btn.dataset.ctxH === "ultrashort" || btn.dataset.ctxH === "hour_ahead") state.intradaySubHorizon = btn.dataset.ctxH;
        renderCurrentRoute();
      });
    });
    document.getElementById("ctxPointSelect")?.addEventListener("change", (e) => {
      state.selectedPoint = e.target.value;
      renderCurrentRoute();
    });
  }

  async function reloadMeta() {
    const [pRes, oRes] = await Promise.all([api.get("/api/points"), api.get("/api/objects")]);
    state.points = pRes.points || [];
    state.objects = oRes.objects || [];
    if (state.points.length && !state.points.some((p) => p.id === state.selectedPoint)) {
      state.selectedPoint = state.points[0].id;
    }
  }

  let renderSeq = 0;

  async function renderCurrentRoute() {
    const seq = ++renderSeq;
    const route = R().resolveRoute(location.pathname, location.search);
    state.currentRoute = route;
    document.body.dataset.route = route.routePath || route.path;
    document.body.dataset.pageId = route.id;
    document.body.classList.toggle("view-home", route.id === "home");
    const kpiStrip = document.getElementById("kpiStrip");
    if (kpiStrip) kpiStrip.hidden = route.id === "home";
    renderSidebar(route);
    renderBreadcrumbAndContext(route);

    const ctx = {
      route,
      state,
      api,
      toast,
      navigate,
      refresh: renderCurrentRoute,
      reloadMeta,
      confirmDanger,
      openPointModal,
      openScheduleModal,
      isStale: () => seq !== renderSeq,
    };

    try {
      if (route.id === "home") {
        await window.ForecastHomeView.renderCockpitHome(ctx);
      } else if (route.id === "system") {
        await window.ForecastHomeView.renderSystemOverview(ctx);
      } else if (route.id === "datasources") {
        const ds = window.ForecastDataSourcesViews;
        if (route.mode === "screen") {
          if (route.subCenter === "nwp") await ds.renderNwpScreen(ctx);
          else if (route.subCenter === "micro") await ds.renderMicroScreen(ctx);
          else if (route.subCenter === "history") await ds.renderHistoryScreen(ctx);
          else await ds.renderOverviewScreen(ctx);
        } else {
          if (route.subCenter === "micro") await ds.renderMicroWork(ctx);
          else if (route.subCenter === "history") await ds.renderHistoryWork(ctx);
          else await ds.renderNwpWork(ctx);
        }
      } else if (route.id === "points") {
        const mod = window.ForecastModelingViews;
        await (route.mode === "screen" ? mod.renderPointsScreen(ctx) : mod.renderPointsWork(ctx));
      } else if (route.id === "training") {
        const mod = window.ForecastModelingViews;
        await (route.mode === "screen" ? mod.renderTrainingScreen(ctx) : mod.renderTrainingWork(ctx));
      } else if (route.id === "launch") {
        const mod = window.ForecastModelingViews;
        await (route.mode === "screen" ? mod.renderLaunchScreen(ctx) : mod.renderLaunchWork(ctx));
      } else if (route.id === "monitor") {
        const mon = window.ForecastMonitorView;
        await (route.mode === "screen" ? mon.renderMonitorScreen(ctx) : mon.renderRealtimeMonitor(ctx));
      } else if (route.id === "stats") {
        const st = window.ForecastStatsViews;
        await (route.mode === "screen" ? st.renderStatsScreen(ctx) : st.renderStatsWork(ctx));
      } else if (route.id === "evaluation") {
        const ea = window.ForecastEvalAdminViews;
        await (route.mode === "screen" ? ea.renderEvaluationScreen(ctx) : ea.renderEvaluationWork(ctx));
      } else if (route.id === "settings") {
        await window.ForecastEvalAdminViews.renderSettingsPage(ctx);
      } else if (route.id === "logs") {
        await window.ForecastEvalAdminViews.renderLogsPage(ctx);
      }
    } catch (err) {
      if (seq === renderSeq) toast(err.message || "页面加载失败", "error");
    }
  }

  /* ==================== 左栏自由控制：默认悬浮（SCADA 风格）· 可切内嵌固定 · 显示/隐藏 ==================== */
  const SB_MODE_KEY = "forecast.sidebar.mode.v2";
  const SB_VIS_KEY = "forecast.sidebar.visible";
  const sidebarState = {
    mode: localStorage.getItem(SB_MODE_KEY) === "docked" ? "docked" : "floating",
    visible: localStorage.getItem(SB_VIS_KEY) !== "0",
    floatOpen: false,
    beforeFullscreen: null,
  };

  function applySidebarLayout() {
    const shell = document.getElementById("workbenchShell");
    const visBtn = document.getElementById("sidebarVisBtn");
    const modeBtn = document.getElementById("sidebarModeBtn");
    const modeTag = document.getElementById("sidebarModeTag");
    const edgeHandle = document.getElementById("sidebarEdgeHandle");
    const backdrop = document.getElementById("sidebarFloatBackdrop");
    if (!shell) return;

    const isFloat = sidebarState.mode === "floating";
    shell.classList.toggle("sidebar-floating", isFloat);
    shell.classList.toggle("sidebar-float-open", isFloat && sidebarState.floatOpen);
    shell.classList.toggle("sidebar-hidden", !isFloat && !sidebarState.visible);
    if (isFloat || !sidebarState.visible) shell.classList.remove("layout-first-hidden");

    if (modeTag) modeTag.textContent = isFloat ? "悬浮" : "内嵌";
    if (modeBtn) {
      modeBtn.textContent = isFloat ? "内嵌" : "悬浮";
      modeBtn.classList.toggle("active", isFloat);
    }
    if (visBtn) {
      const shown = isFloat ? sidebarState.floatOpen : sidebarState.visible;
      visBtn.classList.toggle("active", shown);
    }
    if (backdrop) backdrop.hidden = !(isFloat && sidebarState.floatOpen);
    if (edgeHandle) edgeHandle.hidden = !((!isFloat && !sidebarState.visible) || (isFloat && !sidebarState.floatOpen));
  }

  function toggleSidebarVisibility() {
    if (sidebarState.mode === "floating") {
      sidebarState.floatOpen = !sidebarState.floatOpen;
    } else {
      sidebarState.visible = !sidebarState.visible;
      try { localStorage.setItem(SB_VIS_KEY, sidebarState.visible ? "1" : "0"); } catch (_) {}
    }
    applySidebarLayout();
  }

  function toggleSidebarMode() {
    if (sidebarState.mode === "docked") {
      sidebarState.mode = "floating";
      sidebarState.floatOpen = true;
    } else {
      sidebarState.mode = "docked";
      sidebarState.visible = true;
      sidebarState.floatOpen = false;
      try { localStorage.setItem(SB_VIS_KEY, "1"); } catch (_) {}
    }
    try { localStorage.setItem(SB_MODE_KEY, sidebarState.mode); } catch (_) {}
    applySidebarLayout();
  }

  function initSidebarDockControls() {
    document.getElementById("sidebarVisBtn")?.addEventListener("click", toggleSidebarVisibility);
    document.getElementById("sidebarModeBtn")?.addEventListener("click", toggleSidebarMode);
    document.getElementById("sidebarHideBtn")?.addEventListener("click", () => {
      if (sidebarState.mode === "floating") {
        sidebarState.floatOpen = false;
      } else {
        sidebarState.visible = false;
        try { localStorage.setItem(SB_VIS_KEY, "0"); } catch (_) {}
      }
      applySidebarLayout();
    });
    document.getElementById("sidebarFloatBackdrop")?.addEventListener("click", () => {
      sidebarState.floatOpen = false;
      applySidebarLayout();
    });
    const edge = document.getElementById("sidebarEdgeHandle");
    edge?.addEventListener("click", () => {
      if (sidebarState.mode === "floating") {
        sidebarState.floatOpen = true;
      } else {
        sidebarState.visible = true;
        try { localStorage.setItem(SB_VIS_KEY, "1"); } catch (_) {}
      }
      applySidebarLayout();
    });
    edge?.addEventListener("pointerenter", () => {
      if (sidebarState.mode === "floating" && !sidebarState.floatOpen) {
        sidebarState.floatOpen = true;
        applySidebarLayout();
      }
    });
    // 进入浏览器全屏时自动切换左栏为悬浮收起，退出全屏自动恢复
    document.addEventListener("fullscreenchange", () => {
      if (document.fullscreenElement) {
        if (sidebarState.mode === "docked" && sidebarState.visible) {
          sidebarState.beforeFullscreen = { mode: sidebarState.mode, visible: sidebarState.visible };
          sidebarState.mode = "floating";
          sidebarState.floatOpen = false;
          applySidebarLayout();
        }
      } else if (sidebarState.beforeFullscreen) {
        sidebarState.mode = sidebarState.beforeFullscreen.mode;
        sidebarState.visible = sidebarState.beforeFullscreen.visible;
        sidebarState.floatOpen = false;
        sidebarState.beforeFullscreen = null;
        applySidebarLayout();
      }
    });
    applySidebarLayout();
  }

  function navigate(targetPath) {
    if (sidebarState.mode === "floating" && sidebarState.floatOpen) {
      sidebarState.floatOpen = false;
      applySidebarLayout();
    }
    const url = new URL(targetPath, location.origin);
    history.pushState(null, "", url.pathname + url.search);
    renderCurrentRoute();
  }

  async function checkHealth() {
    const el = document.getElementById("connStatus");
    if (!el) return;
    try {
      const res = await api.get("/api/health");
      if (res.status !== "ok") throw new Error("unhealthy");
      el.textContent = t("ui.connected");
      el.classList.add("ok");
      el.classList.remove("error");
    } catch (_) {
      el.textContent = t("ui.disconnected");
      el.classList.remove("ok");
      el.classList.add("error");
    }
  }

  function startClock() {
    const el = document.getElementById("liveClock");
    if (!el) return;
    const tick = () => { el.textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false }); };
    tick();
    setInterval(tick, 1000);
  }

  let tourTimer = null;

  function stopScreenTour(notify = false) {
    if (!tourTimer) return;
    clearInterval(tourTimer);
    tourTimer = null;
    const btn = document.getElementById("screenTourBtn");
    if (btn) {
      btn.classList.remove("active");
      btn.innerHTML = '<svg class="ui-nav-icon" viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
    }
    if (notify) toast("已暂停大屏巡检轮播", "info");
  }

  function toggleScreenTour() {
    const btn = document.getElementById("screenTourBtn");
    if (tourTimer) {
      stopScreenTour(true);
      return;
    }
    const paths = R().SCREEN_TOUR_PATHS || ["/system"];
    let idx = Math.max(0, paths.indexOf(location.pathname));
    if (btn) {
      btn.classList.add("active");
      btn.innerHTML = '<svg class="ui-nav-icon" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
    }
    toast(`已开启 ${paths.length} 大屏自动巡检轮播（每 18 秒切换）`, "ok");
    tourTimer = setInterval(() => {
      if (document.hidden) return;
      idx = (idx + 1) % paths.length;
      navigate(paths[idx]);
    }, 18000);
  }

  function updatePolarBadge() {
    const el = document.getElementById("polarBadge");
    if (!el) return;
    const now = new Date();
    const start = new Date(now.getFullYear(), 0, 0);
    const doy = Math.floor((now - start) / 86400000);
    const decl = -23.44 * Math.cos((2 * Math.PI * (doy + 10)) / 365);
    const phase = decl <= -15.1 ? "☀ 极昼期" : decl >= 15.1 ? "☾ 极夜期" : "◐ 昼夜交替";
    el.textContent = `74°56'S · ${phase}`;
  }

  function openCommandPalette() {
    const navItems = R().MAIN_NAV || [];
    openModal({
      title: "快捷速达 · 极地指挥控制台 (Ctrl+K)",
      bodyHtml: `
        <div style="font-size:11px;color:var(--text-secondary);font-weight:600">10 大主目录与专属大屏（快捷键 1–9 / 0）</div>
        <div class="cmd-grid">
          ${navItems.map((it, idx) => `<button type="button" class="cmd-item" data-cmd-go="${esc(it.path)}"><span>${esc(t(it.i18n))}</span><span class="cmd-kbd">${idx === 9 ? "0" : idx + 1}</span></button>`).join("")}
        </div>
        <div style="font-size:11px;color:var(--text-secondary);font-weight:600;margin-top:4px">三大数据源配置中心 & 统计分析直达</div>
        <div class="cmd-grid">
          <button type="button" class="cmd-item" data-cmd-go="/data-sources/nwp/overview"><span>多源数值天气预报大屏</span><span class="cmd-kbd">NWP</span></button>
          <button type="button" class="cmd-item" data-cmd-go="/data-sources/micro/overview"><span>本地微气象配置大屏</span><span class="cmd-kbd">AWS</span></button>
          <button type="button" class="cmd-item" data-cmd-go="/data-sources/history/overview"><span>历史数据配置中心大屏</span><span class="cmd-kbd">HIST</span></button>
          <button type="button" class="cmd-item" data-cmd-go="/stats/overview"><span>日 / 月 / 年 统计分析大屏</span><span class="cmd-kbd">STAT</span></button>
          <button type="button" class="cmd-item" data-cmd-go="/stats"><span>按日/月/年精查对比台</span><span class="cmd-kbd">CSV</span></button>
        </div>
        <div style="font-size:11px;color:var(--text-secondary);font-weight:600;margin-top:4px">快捷操作（左栏自由控制 · 巡检 · 刷新）</div>
        <div class="cmd-grid">
          <button type="button" class="cmd-item" data-cmd-act="sb_vis"><span>显示 / 隐藏左侧目录</span><span class="cmd-kbd">B</span></button>
          <button type="button" class="cmd-item" data-cmd-act="sb_mode"><span>切换左栏 悬浮 / 内嵌</span><span class="cmd-kbd">Dock</span></button>
          <button type="button" class="cmd-item" data-cmd-act="tour"><span>开启 / 暂停 11 大屏巡检</span><span class="cmd-kbd">T</span></button>
          <button type="button" class="cmd-item" data-cmd-act="refresh"><span>强制刷新全部视图数据</span><span class="cmd-kbd">R</span></button>
        </div>
      `,
      footHtml: `<button type="button" class="btn" id="cmdCloseBtn">关闭 (Esc)</button>`,
    });
    document.getElementById("cmdCloseBtn")?.addEventListener("click", closeModal);
    document.querySelectorAll("[data-cmd-go]").forEach((b) => b.addEventListener("click", () => { closeModal(); stopScreenTour(false); navigate(b.dataset.cmdGo); }));
    document.querySelectorAll("[data-cmd-act]").forEach((b) => b.addEventListener("click", () => {
      closeModal();
      if (b.dataset.cmdAct === "tour") toggleScreenTour();
      else if (b.dataset.cmdAct === "sb_vis") toggleSidebarVisibility();
      else if (b.dataset.cmdAct === "sb_mode") toggleSidebarMode();
      else if (b.dataset.cmdAct === "refresh") { reloadMeta().then(() => renderCurrentRoute()); toast("数据已刷新", "ok"); }
    }));
  }

  function bindGlobalShortcuts() {
    window.addEventListener("keydown", (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      const inInput = tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openCommandPalette();
        return;
      }
      if (e.key === "Escape") {
        if (!document.getElementById("modalBackdrop")?.hidden) { closeModal(); return; }
        if (sidebarState.mode === "floating" && sidebarState.floatOpen) { sidebarState.floatOpen = false; applySidebarLayout(); return; }
      }
      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() === "b") {
        toggleSidebarVisibility();
        return;
      }
      if ((e.key >= "1" && e.key <= "9") || e.key === "0") {
        const idx = e.key === "0" ? 9 : Number(e.key) - 1;
        const nav = R().MAIN_NAV?.[idx];
        if (nav) { stopScreenTour(false); navigate(nav.path); }
      } else if (e.key === "[" || e.key === "]") {
        const pts = state.pointsForDomain(state.activeDomain);
        if (pts.length > 1) {
          const cur = Math.max(0, pts.findIndex((p) => p.id === state.selectedPoint));
          const nxt = (cur + (e.key === "]" ? 1 : -1) + pts.length) % pts.length;
          state.selectedPoint = pts[nxt].id;
          renderCurrentRoute();
        }
      } else if (e.key.toLowerCase() === "t") {
        toggleScreenTour();
      } else if (e.key.toLowerCase() === "r") {
        reloadMeta().then(() => renderCurrentRoute());
        toast("数据已刷新", "ok");
      }
    });
  }

  async function boot() {
    document.getElementById("modalCloseBtn")?.addEventListener("click", closeModal);
    document.getElementById("modalBackdrop")?.addEventListener("click", (e) => { if (e.target.id === "modalBackdrop") closeModal(); });
    document.getElementById("cmdPaletteBtn")?.addEventListener("click", openCommandPalette);
    document.getElementById("screenTourBtn")?.addEventListener("click", toggleScreenTour);
    initSidebarDockControls();
    updatePolarBadge();
    bindGlobalShortcuts();
    document.getElementById("globalRefreshBtn")?.addEventListener("click", async () => {
      await reloadMeta();
      await renderCurrentRoute();
      toast("数据已刷新", "ok");
    });
    document.querySelector(".workbench-brand")?.addEventListener("click", (e) => { e.preventDefault(); navigate("/home"); });
    window.addEventListener("popstate", () => renderCurrentRoute());
    window.addEventListener("forecast:themechange", () => { if (state.currentRoute) renderCurrentRoute(); });
    window.addEventListener("forecast:langchange", () => { if (state.currentRoute) { renderCurrentRoute(); checkHealth(); } });

    startClock();
    await checkHealth();
    setInterval(() => { if (!document.hidden) checkHealth(); }, 15000);
    await reloadMeta();
    await renderCurrentRoute();
  }

  window.ForecastApp = { state, navigate, reloadMeta, renderCurrentRoute };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
