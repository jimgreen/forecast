/* 主应用控制器：顶部三域硬隔离切换器（气象/新能源/负荷） + 左侧固定独立模块 */
(() => {
  "use strict";

  const R = () => window.ForecastRoutes;
  const I = () => window.ForecastI18n;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));

  const DOMAIN_META = {
    weather: { id: "weather", label: "气象预测", shortLabel: "气象", dbName: "weather.db", kind: "weather", primaryLbl: "实时风速" },
    renewable: { id: "renewable", label: "新能源预测", shortLabel: "新能源", dbName: "renewgen.db", kind: "renewable", primaryLbl: "新能源出力" },
    load: { id: "load", label: "负荷预测", shortLabel: "负荷", dbName: "load.db", kind: "load", primaryLbl: "实时负荷" },
  };

  const ICONS = {
    screen: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4M6 12l3-3 3 2 5-5"/></svg>',
    home: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
    datasources: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>',
    points: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><circle cx="12" cy="10" r="3"/><path d="M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11z"/></svg>',
    training: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M12 2v4m0 12v4M4.9 4.9l2.8 2.8m8.6 8.6 2.8 2.8M2 12h4m12 0h4M4.9 19.1l2.8-2.8m8.6-8.6 2.8-2.8"/><circle cx="12" cy="12" r="3"/></svg>',
    launch: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    monitor: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M2 12h4l3-7 4 14 3-7h6"/></svg>',
    stats: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M8 2v4M16 2v4M3 10h18M8 14h2v4H8zm5-2h2v6h-2z"/></svg>',
    evaluation: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M3 20h18M7 16v-5m5 5V6m5 10v-8"/></svg>',
    settings: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    logs: '<svg class="ui-nav-icon" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  };

  const DOMAIN_KEY = "forecast.activeDomain.v1";
  const savedDomain = (() => {
    try {
      const v = localStorage.getItem(DOMAIN_KEY);
      return DOMAIN_META[v] ? v : "renewable";
    } catch (_) {
      return "renewable";
    }
  })();

  const state = {
    points: [],
    objects: [],
    sampPoints: [],
    sampDbPath: "",
    activeDomain: savedDomain,
    selectedPointByDomain: { weather: "P008", renewable: "P001", load: "P001" },
    pointsSubTabByDomain: { weather: "config", renewable: "config", load: "config" },
    selectedPoint: savedDomain === "weather" ? "P008" : "P001",
    activeHorizon: "day_ahead",
    pointScopeFilter: "all",
    currentRoute: null,
    domainMeta(dom = null) {
      return DOMAIN_META[dom || this.activeDomain] || DOMAIN_META.renewable;
    },
    pointName(id) {
      return this.points.find((p) => p.id === id)?.name || id || "—";
    },
    /**
     * 严格按当前业务域过滤预测点，保证三域硬隔离：
     * - weather: 仅气象预测点（不含风光/负荷站）
     * - renewable: 仅新能源预测点（含装机的综合站）
     * - load: 仅负荷预测点（含负荷的综合站）
     */
    pointsForDomain(dom = null) {
      const target = dom || this.activeDomain || "renewable";
      if (target === "weather") {
        const list = this.points.filter((p) => p.domain === "weather");
        return list.length ? list : this.points.filter((p) => p.domain === "mixed");
      }
      if (target === "renewable") {
        const list = this.points.filter((p) => p.domain === "renewable" || (p.domain === "mixed" && (Number(p.pv) > 0 || Number(p.wind) > 0)));
        return list.length ? list : this.points;
      }
      if (target === "load") {
        const list = this.points.filter((p) => p.domain === "load" || (p.domain === "mixed" && Number(p.load_capacity_kw) > 0));
        return list.length ? list : this.points;
      }
      return this.points;
    },
    ensureDomainPoint() {
      const pts = this.pointsForDomain(this.activeDomain);
      const preferred = this.selectedPointByDomain[this.activeDomain] || this.selectedPoint;
      if (pts.some((p) => p.id === preferred)) {
        this.selectedPoint = preferred;
      } else if (pts.length) {
        this.selectedPoint = pts[0].id;
      }
      this.selectedPointByDomain[this.activeDomain] = this.selectedPoint;
      return this.selectedPoint;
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
    setTimeout(() => node.remove(), 3200);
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
      const btn = e.currentTarget;
      if (btn) btn.disabled = true;
      try {
        await onConfirm();
        closeModal();
      } catch (err) {
        toast(err.message, "error");
        if (btn) btn.disabled = false;
      }
    });
  }

  /**
   * 严格按当前业务域隔离的点位新增/编辑弹窗：
   * - 气象预测域：绝不出现风光容量、负荷容量或气象绑定
   * - 新能源预测域：仅出现光伏/风电装机 + 气象输入条件
   * - 负荷预测域：仅出现额定负荷 + 气象输入条件
   */
  function openPointModal(existing, domainHint, onSaved, coordOverride = null, scopeOverride = null) {
    const dom = domainHint || state.activeDomain || "renewable";
    const meta = DOMAIN_META[dom] || DOMAIN_META.renewable;
    const isNew = !existing;
    const weatherPts = state.points.filter((p) => p.domain === "weather");
    const nextUniquePointId = () => {
      let maxN = 0;
      const used = new Set((state.points || []).map((p) => String(p.id || "").toUpperCase()));
      for (const p of state.points || []) {
        const m = String(p.id || "").match(/^P(\d+)$/i);
        if (m) maxN = Math.max(maxN, Number(m[1]));
      }
      let cand = `P${String(maxN + 1).padStart(3, "0")}`;
      while (used.has(cand.toUpperCase())) {
        maxN += 1;
        cand = `P${String(maxN + 1).padStart(3, "0")}`;
      }
      return cand;
    };
    const defaultId = existing?.id || nextUniquePointId();
    const initLat = coordOverride?.lat ?? existing?.lat ?? -74.9369;
    const initLon = coordOverride?.lon ?? existing?.lon ?? 163.7145;
    const defaultScope = existing?.scope_level || scopeOverride || "grid";
    const sampPrefix = dom === "weather" ? "weather" : dom === "load" ? "load" : "renewgen";
    const defaultSamp = existing?.samp_point_id || `samp_${sampPrefix}_${defaultId.toLowerCase()}`;
    const sampCandidates = (() => {
      const seen = new Set();
      const out = [];
      for (const sp of state.sampPoints || []) {
        const sid = sp.samp_point_id || sp.name;
        if (sid && !seen.has(sid)) { seen.add(sid); out.push({ id: sid, desc: sp.source_table ? `${sp.source_table}.${sp.field_name || ""}` : "samp_define" }); }
      }
      for (const pt of state.points || []) {
        if (pt.samp_point_id && !seen.has(pt.samp_point_id)) { seen.add(pt.samp_point_id); out.push({ id: pt.samp_point_id, desc: pt.name }); }
      }
      if (!seen.has(defaultSamp)) out.push({ id: defaultSamp, desc: "建议点位" });
      return out;
    })();

    let domainFieldsHtml = "";
    if (dom === "weather") {
      domainFieldsHtml = `
        <label class="field"><span>SAMP 历史点位</span><input id="mPtSamp" list="mPtSampList" class="ctrl" value="${esc(defaultSamp)}" required placeholder="关联 SAMP 历史点位"></label>
        <label class="field"><span>纬度</span><input id="mPtLat" type="number" step="0.0001" class="ctrl" value="${Number(initLat).toFixed(4)}"></label>
        <label class="field"><span>经度</span><input id="mPtLon" type="number" step="0.0001" class="ctrl" value="${Number(initLon).toFixed(4)}"></label>
      `;
    } else if (dom === "renewable") {
      domainFieldsHtml = `
        <label class="field"><span>预测粒度</span>
          <select id="mPtScope" class="ctrl">
            <option value="grid" ${defaultScope === "grid" ? "selected" : ""}>全网</option>
            <option value="group" ${defaultScope === "group" ? "selected" : ""}>场群</option>
            <option value="unit" ${defaultScope === "unit" ? "selected" : ""}>单机</option>
          </select>
        </label>
        <label class="field"><span>气象输入条件</span>
          <select id="mPtWeather" class="ctrl">
            <option value="">无（自动匹配）</option>
            ${weatherPts.map((w) => `<option value="${esc(w.id)}" ${existing?.weather_point_id === w.id ? "selected" : ""}>${esc(w.id)} · ${esc(w.name)}</option>`).join("")}
          </select>
        </label>
        <label class="field"><span>SAMP 历史点位</span><input id="mPtSamp" list="mPtSampList" class="ctrl" value="${esc(defaultSamp)}" required placeholder="关联 SAMP 历史点位"></label>
        <label class="field"><span>光伏装机 (kW)</span><input id="mPtPv" type="number" min="0" class="ctrl" value="${existing?.pv ?? 120}"></label>
        <label class="field"><span>风电装机 (kW)</span><input id="mPtWind" type="number" min="0" class="ctrl" value="${existing?.wind ?? 140}"></label>
        <label class="field"><span>纬度</span><input id="mPtLat" type="number" step="0.0001" class="ctrl" value="${Number(initLat).toFixed(4)}"></label>
        <label class="field"><span>经度</span><input id="mPtLon" type="number" step="0.0001" class="ctrl" value="${Number(initLon).toFixed(4)}"></label>
      `;
    } else {
      domainFieldsHtml = `
        <label class="field"><span>预测粒度</span>
          <select id="mPtScope" class="ctrl">
            <option value="grid" ${defaultScope === "grid" ? "selected" : ""}>全站负荷</option>
            <option value="group" ${defaultScope === "group" ? "selected" : ""}>分区负荷</option>
            <option value="unit" ${defaultScope === "unit" ? "selected" : ""}>单体负荷</option>
          </select>
        </label>
        <label class="field"><span>气象输入条件</span>
          <select id="mPtWeather" class="ctrl">
            <option value="">无（自动匹配）</option>
            ${weatherPts.map((w) => `<option value="${esc(w.id)}" ${existing?.weather_point_id === w.id ? "selected" : ""}>${esc(w.id)} · ${esc(w.name)}</option>`).join("")}
          </select>
        </label>
        <label class="field"><span>SAMP 历史点位</span><input id="mPtSamp" list="mPtSampList" class="ctrl" value="${esc(defaultSamp)}" required placeholder="关联 SAMP 历史点位"></label>
        <label class="field"><span>额定负荷 (kW)</span><input id="mPtLoad" type="number" min="0" class="ctrl" value="${existing?.load_capacity_kw ?? 150}"></label>
        <label class="field"><span>纬度</span><input id="mPtLat" type="number" step="0.0001" class="ctrl" value="${Number(initLat).toFixed(4)}"></label>
        <label class="field"><span>经度</span><input id="mPtLon" type="number" step="0.0001" class="ctrl" value="${Number(initLon).toFixed(4)}"></label>
      `;
    }

    openModal({
      title: isNew ? `新增${meta.shortLabel}预测点` : `编辑${meta.shortLabel}预测点 · ${existing.id}`,
      bodyHtml: `
        <form id="ptModalForm" class="form-grid-2">
          <label class="field">
            <span>点位编号${isNew ? "" : "（唯一标识 · 锁定）"}</span>
            <input id="mPtId" class="ctrl mono ${isNew ? "" : "is-locked-field"}" value="${esc(defaultId)}" ${isNew ? 'required placeholder="全网唯一编号，如 P010"' : "readonly disabled tabindex=\"-1\""}>
            ${isNew ? `<small id="mPtIdErr" class="field-err" hidden></small>` : ""}
          </label>
          <label class="field"><span>点位名称</span><input id="mPtName" class="ctrl" value="${esc(existing?.name || "")}" required placeholder="输入${esc(meta.shortLabel)}点位名称"></label>
          ${domainFieldsHtml}
          <label class="field"><span>启用状态</span>
            <select id="mPtEnabled" class="ctrl">
              <option value="1" ${existing?.enabled !== false ? "selected" : ""}>启用</option>
              <option value="0" ${existing?.enabled === false ? "selected" : ""}>停用</option>
            </select>
          </label>
          <datalist id="mPtSampList">
            ${sampCandidates.map((s) => `<option value="${esc(s.id)}">${esc(s.desc)}</option>`).join("")}
          </datalist>
        </form>
      `,
      footHtml: `<button type="button" class="btn" id="mPtCancel">${esc(t("action.cancel"))}</button><button type="button" class="btn btn-primary" id="mPtSave">${esc(t("action.save"))}</button>`,
    });

    const existingIdMap = new Map((state.points || []).map((p) => [String(p.id || "").toUpperCase(), p.id]));
    const idInputEl = document.getElementById("mPtId");
    const idErrEl = document.getElementById("mPtIdErr");
    const checkUniqueNewId = () => {
      if (!isNew) return true;
      const raw = (idInputEl?.value || "").trim();
      const dup = raw ? existingIdMap.get(raw.toUpperCase()) : null;
      if (dup) {
        idInputEl?.classList.add("is-dup-error");
        if (idErrEl) { idErrEl.textContent = `点位编号 ${dup} 全网已存在，不可重复`; idErrEl.hidden = false; }
        return false;
      }
      idInputEl?.classList.remove("is-dup-error");
      if (idErrEl) { idErrEl.textContent = ""; idErrEl.hidden = true; }
      return true;
    };
    if (isNew && idInputEl) {
      idInputEl.addEventListener("input", checkUniqueNewId);
    }

    document.getElementById("mPtCancel").addEventListener("click", closeModal);
    document.getElementById("mPtSave").addEventListener("click", async () => {
      const name = document.getElementById("mPtName").value.trim();
      // 编辑模式强制锁定为原始唯一点号，绝不允许变更
      const id = isNew ? (idInputEl?.value || "").trim() : existing.id;
      const sampPointId = (document.getElementById("mPtSamp")?.value || "").trim();
      if (!id || !name) { toast("点位编号与名称不能为空", "error"); return; }
      if (isNew && !checkUniqueNewId()) { toast(`点位编号 ${id} 全网已存在，不可重复`, "error"); return; }
      if (!sampPointId) { toast("请关联 SAMP 历史数据点位", "error"); return; }
      const targetDomain = existing?.domain === "mixed" ? "mixed" : dom;
      const scope_level = dom === "weather" ? "grid" : (document.getElementById("mPtScope")?.value || existing?.scope_level || "grid");
      const weatherPt = dom === "weather" ? null : (document.getElementById("mPtWeather")?.value || null);
      try {
        await api.post("/api/points", {
          id,
          name,
          type: `${meta.label}点位`,
          domain: targetDomain,
          scope_level,
          weather_point_id: weatherPt,
          parent_point_id: null,
          samp_point_id: sampPointId,
          create_only: isNew,
          update_only: !isNew,
          lat: Number(document.getElementById("mPtLat")?.value ?? initLat),
          lon: Number(document.getElementById("mPtLon")?.value ?? initLon),
          pv: dom === "renewable" ? Number(document.getElementById("mPtPv").value || 0) : (existing?.pv ?? 0),
          wind: dom === "renewable" ? Number(document.getElementById("mPtWind").value || 0) : (existing?.wind ?? 0),
          load_capacity_kw: dom === "load" ? Number(document.getElementById("mPtLoad").value || 0) : (existing?.load_capacity_kw ?? 0),
          enabled: document.getElementById("mPtEnabled").value === "1",
          model: existing?.model || "多模型加权平均集成",
          source: dom === "weather" ? "公开NWP + 本地微气象" : `气象预测输入 (${weatherPt || "自动"})`,
        });
        closeModal();
        toast(`已保存${meta.shortLabel}预测点 ${id}`, "ok");
        await onSaved();
      } catch (err) {
        toast(err.message, "error");
      }
    });
  }

  function openScheduleModal(horizon, kind, points, onSaved) {
    const meta = DOMAIN_META[state.activeDomain] || DOMAIN_META.renewable;
    openModal({
      title: `新增${meta.label}定时任务`,
      bodyHtml: `
        <div class="form-grid-2">
          <label class="field"><span>任务名称</span><input id="mSchName" class="ctrl" value="${esc(meta.label)}·${esc(t(`horizon.${horizon}`))}"></label>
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
              <option value="__ALL__">全部启用${esc(meta.shortLabel)}点 (${points.length})</option>
              ${points.map((p) => `<option value="${esc(p.id)}">${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
            </select>
          </label>
          <label class="field"><span>启用状态</span>
            <select id="mSchEnabled" class="ctrl"><option value="1" selected>启用</option><option value="0">停用</option></select>
          </label>
        </div>
      `,
      footHtml: `<button type="button" class="btn" id="mSchCancel">${esc(t("action.cancel"))}</button><button type="button" class="btn btn-primary" id="mSchSave">${esc(t("action.save"))}</button>`,
    });
    document.getElementById("mSchCancel").addEventListener("click", closeModal);
    document.getElementById("mSchSave").addEventListener("click", async () => {
      const sel = document.getElementById("mSchPoint").value;
      const pointIds = sel === "__ALL__" ? points.map((p) => p.id) : [sel];
      try {
        await api.post("/api/schedules", {
          name: document.getElementById("mSchName").value.trim() || `${meta.label}定时任务`,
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

  /* ==================== 顶栏三域切换器 ==================== */
  function syncDomainSwitcherUI() {
    const dom = state.activeDomain;
    const meta = DOMAIN_META[dom] || DOMAIN_META.renewable;
    document.body.dataset.domain = dom;
    document.querySelectorAll("#globalDomainSwitcher [data-domain-switch]").forEach((btn) => {
      const active = btn.dataset.domainSwitch === dom;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    set("shDomain", meta.label);
    set("shDb", meta.dbName);
    set("shPrimaryLbl", meta.primaryLbl);
    set("ctxDbTag", meta.dbName);
  }

  function switchDomain(nextDomain) {
    if (!DOMAIN_META[nextDomain] || nextDomain === state.activeDomain) return;
    state.activeDomain = nextDomain;
    try { localStorage.setItem(DOMAIN_KEY, nextDomain); } catch (_) {}
    state.ensureDomainPoint();
    syncDomainSwitcherUI();
    renderCurrentRoute();
  }

  /* ==================== 固定扁平侧边栏 ==================== */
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
          `<div class="side-section-label">${esc(grp.label)}</div>` +
          grpItems
            .map((item) => {
              const active = route.id === item.id;
              return `<a class="nav-link ${active ? "active" : ""}" href="${item.path}" data-route="${item.path}" ${active ? 'aria-current="page"' : ""}>
                <span class="nav-ic">${ICONS[item.icon] || ""}</span>
                <span class="nav-txt">${esc(item.label)}</span>
              </a>`;
            })
            .join("")
        );
      })
      .join("");

    nav.querySelectorAll("a[data-route]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        navigate(a.dataset.route);
      });
    });
  }

  /* ==================== 极简上下文条（零重复控件） ==================== */
  function renderBreadcrumbAndContext(route) {
    const meta = state.domainMeta();
    const bc = document.getElementById("breadcrumb");
    if (bc) {
      bc.innerHTML = route.id === "screen"
        ? `<span>全站三域</span><span class="sep">/</span><strong>${esc(route.label || "全景大屏")}</strong>`
        : `<span>${esc(meta.label)}</span><span class="sep">/</span><strong>${esc(route.label || "预测总览")}</strong>`;
    }

    const ctxBar = document.getElementById("contextBar");
    const tabsEl = document.getElementById("contextTabs");
    const ctrlEl = document.getElementById("contextControls");
    const ctxMode = route.ctxMode || "none";
    if (ctxBar) ctxBar.hidden = false;
    if (tabsEl) tabsEl.hidden = ctxMode === "none" || ctxMode === "screen";
    if (ctxMode === "none" || ctxMode === "domain_only" || ctxMode === "screen") {
      if (ctrlEl) ctrlEl.innerHTML = "";
      return;
    }

    const pts = state.pointsForDomain(state.activeDomain);
    state.ensureDomainPoint();

    const horizons = [
      { id: "week_ahead", label: "周前 7d" },
      { id: "day_ahead", label: "日前 24h" },
      { id: "ultrashort", label: "日内 4h" },
    ];
    const todayIso = () => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const shiftIsoDay = (iso, delta) => {
      const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
      dt.setDate(dt.getDate() + delta);
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    };
    if (!state.evalDate) state.evalDate = todayIso();

    const showDate = ctxMode === "horizon_date";
    const showHorizon = ctxMode === "point_horizon" || ctxMode === "horizon_only" || ctxMode === "horizon_date";
    const showPointSelect = ctxMode === "point_only" || ctxMode === "point_horizon";
    ctrlEl.innerHTML =
      (showDate
        ? `<div class="time-stepper" aria-label="查询日期">
            <button type="button" class="btn time-step-btn" id="ctxEvalDatePrev" title="前一天">◀</button>
            <input type="date" id="ctxEvalDate" class="ctrl time-step-input" value="${esc(state.evalDate)}" aria-label="评价查询日期">
            <button type="button" class="btn time-step-btn" id="ctxEvalDateNext" title="后一天">▶</button>
          </div>`
        : "") +
      (showHorizon
        ? `<div class="seg-group" id="ctxHorizonSeg">${horizons.map((h) => `<button type="button" class="seg-btn ${state.activeHorizon === h.id ? "active" : ""}" data-ctx-h="${h.id}">${h.label}</button>`).join("")}</div>`
        : "") +
      (showPointSelect
        ? `<select id="ctxPointSelect" class="ctrl" style="min-width:190px" aria-label="预测点">
        ${pts.map((p) => `<option value="${esc(p.id)}" ${p.id === state.selectedPoint ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
      </select>`
        : "");

    const notifyContextChange = () => {
      if (typeof state._onContextChange === "function") {
        state._onContextChange();
      } else {
        renderCurrentRoute();
      }
    };

    ctrlEl.querySelectorAll("[data-ctx-h]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.activeHorizon === btn.dataset.ctxH) return;
        state.activeHorizon = btn.dataset.ctxH;
        ctrlEl.querySelectorAll("[data-ctx-h]").forEach((b) => b.classList.toggle("active", b.dataset.ctxH === state.activeHorizon));
        notifyContextChange();
      });
    });
    document.getElementById("ctxEvalDate")?.addEventListener("change", (e) => {
      if (e.target.value && e.target.value !== state.evalDate) {
        state.evalDate = e.target.value;
        notifyContextChange();
      }
    });
    document.getElementById("ctxEvalDatePrev")?.addEventListener("click", () => {
      state.evalDate = shiftIsoDay(state.evalDate, -1);
      const inp = document.getElementById("ctxEvalDate");
      if (inp) inp.value = state.evalDate;
      notifyContextChange();
    });
    document.getElementById("ctxEvalDateNext")?.addEventListener("click", () => {
      state.evalDate = shiftIsoDay(state.evalDate, 1);
      const inp = document.getElementById("ctxEvalDate");
      if (inp) inp.value = state.evalDate;
      notifyContextChange();
    });
    document.getElementById("ctxPointSelect")?.addEventListener("change", (e) => {
      state.selectedPoint = e.target.value;
      state.selectedPointByDomain[state.activeDomain] = state.selectedPoint;
      notifyContextChange();
    });
  }

  async function reloadMeta() {
    const [pRes, oRes, sRes] = await Promise.all([
      api.get("/api/points"),
      api.get("/api/objects"),
      api.get("/api/samp-points").catch(() => ({ points: [], db_path: "" })),
    ]);
    state.points = pRes.points || [];
    state.objects = oRes.objects || [];
    state.sampPoints = sRes.points || [];
    state.sampDbPath = sRes.db_path || "";
    state.ensureDomainPoint();
  }

  let renderSeq = 0;

  async function renderCurrentRoute() {
    const seq = ++renderSeq;
    state._onContextChange = null;
    const route = R().resolveRoute(location.pathname, location.search);
    state.currentRoute = route;
    state.ensureDomainPoint();
    document.body.dataset.route = route.routePath || route.path;
    document.body.dataset.pageId = route.id;
    document.body.classList.toggle("view-home", route.id === "home" || route.id === "screen");
    syncDomainSwitcherUI();

    const kpiStrip = document.getElementById("kpiStrip");
    if (kpiStrip) kpiStrip.hidden = route.id === "home";
    renderSidebar(route);
    renderBreadcrumbAndContext(route);

    const ctx = {
      route,
      state,
      domain: state.activeDomain,
      domainMeta: state.domainMeta(),
      api,
      toast,
      navigate,
      refresh: renderCurrentRoute,
      reloadMeta,
      confirmDanger,
      openPointModal,
      openScheduleModal,
      setContextChangeHandler: (fn) => { if (seq === renderSeq) state._onContextChange = fn; },
      isStale: () => seq !== renderSeq,
    };

    try {
      if (route.id === "screen") {
        await window.ForecastScreenView.renderGrandScreen(ctx);
      } else if (route.id === "home") {
        await window.ForecastHomeView.renderDomainHome(ctx);
      } else if (route.id === "points") {
        if (route.initialPointsTab) {
          if (route.initialPointsTab === "nwp" && state.activeDomain !== "weather") {
            state.activeDomain = "weather";
            try { localStorage.setItem(DOMAIN_KEY, "weather"); } catch (_) {}
            state.ensureDomainPoint();
            syncDomainSwitcherUI();
            ctx.domain = "weather";
            ctx.domainMeta = state.domainMeta("weather");
          }
          state.pointsSubTabByDomain[state.activeDomain] = route.initialPointsTab;
          if (location.pathname !== "/points") {
            try { history.replaceState(null, "", "/points"); } catch (_) {}
          }
        }
        await window.ForecastModelingViews.renderDomainPoints(ctx);
      } else if (route.id === "training") {
        await window.ForecastModelingViews.renderDomainTraining(ctx);
      } else if (route.id === "launch") {
        await window.ForecastModelingViews.renderDomainLaunch(ctx);
      } else if (route.id === "monitor") {
        await window.ForecastMonitorView.renderRealtimeMonitor(ctx);
      } else if (route.id === "stats") {
        await window.ForecastStatsViews.renderStatsWork(ctx);
      } else if (route.id === "evaluation") {
        await window.ForecastEvalAdminViews.renderEvaluationWork(ctx);
      } else if (route.id === "settings") {
        await window.ForecastEvalAdminViews.renderSettingsPage(ctx);
      } else if (route.id === "logs") {
        await window.ForecastEvalAdminViews.renderLogsPage(ctx);
      }
    } catch (err) {
      if (seq === renderSeq) toast(err.message || "页面加载失败", "error");
    }
  }

  /* ==================== 左栏控制：默认内嵌固定，可切换悬浮或隐藏 ==================== */
  const SB_MODE_KEY = "forecast.sidebar.mode.v3";
  const SB_VIS_KEY = "forecast.sidebar.visible";
  const sidebarState = {
    mode: localStorage.getItem(SB_MODE_KEY) === "floating" ? "floating" : "docked",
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
      if (sidebarState.mode === "floating") sidebarState.floatOpen = true;
      else {
        sidebarState.visible = true;
        try { localStorage.setItem(SB_VIS_KEY, "1"); } catch (_) {}
      }
      applySidebarLayout();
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

  function bindGlobalShortcuts() {
    window.addEventListener("keydown", (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      const inInput = tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable;
      if (e.key === "Escape") {
        if (!document.getElementById("modalBackdrop")?.hidden) { closeModal(); return; }
        if (sidebarState.mode === "floating" && sidebarState.floatOpen) { sidebarState.floatOpen = false; applySidebarLayout(); return; }
      }
      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() === "b") toggleSidebarVisibility();
    });
  }

  async function boot() {
    document.getElementById("modalCloseBtn")?.addEventListener("click", closeModal);
    document.getElementById("modalBackdrop")?.addEventListener("click", (e) => { if (e.target.id === "modalBackdrop") closeModal(); });
    document.querySelectorAll("#globalDomainSwitcher [data-domain-switch]").forEach((btn) => {
      btn.addEventListener("click", () => switchDomain(btn.dataset.domainSwitch));
    });
    initSidebarDockControls();
    updatePolarBadge();
    bindGlobalShortcuts();
    document.getElementById("globalRefreshBtn")?.addEventListener("click", async () => {
      await reloadMeta();
      await renderCurrentRoute();
      toast("数据已刷新", "ok");
    });
    document.querySelector(".workbench-brand")?.addEventListener("click", (e) => { e.preventDefault(); navigate("/screen"); });
    window.addEventListener("popstate", () => renderCurrentRoute());
    window.addEventListener("forecast:themechange", () => { if (state.currentRoute) renderCurrentRoute(); });
    window.addEventListener("forecast:langchange", () => { if (state.currentRoute) { renderCurrentRoute(); checkHealth(); } });

    startClock();
    await checkHealth();
    setInterval(() => { if (!document.hidden) checkHealth(); }, 15000);
    await reloadMeta();
    await renderCurrentRoute();
  }

  window.ForecastApp = { state, navigate, switchDomain, reloadMeta, renderCurrentRoute, DOMAIN_META };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
