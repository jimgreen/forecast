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

  /* ==================== 全局统一时区管理器（UTC 默认 / 北京时间 UTC+8，消除图/表 8h 错位） ==================== */
  const TZ_KEY = "forecast.timeZoneMode.v1";
  const TimeMgr = (() => {
    let mode = "utc";
    try {
      const saved = localStorage.getItem(TZ_KEY);
      if (saved === "local" || saved === "utc") mode = saved;
    } catch (_) {}
    const pad = (n) => String(n).padStart(2, "0");
    const getMode = () => mode;
    const setMode = (next) => {
      mode = next === "local" ? "local" : "utc";
      try { localStorage.setItem(TZ_KEY, mode); } catch (_) {}
      window.dispatchEvent(new CustomEvent("forecast:tzchange", { detail: { mode } }));
    };
    const toggle = () => setMode(mode === "utc" ? "local" : "utc");
    const format = (ts, withSec = false) => {
      if (!ts) return "—";
      const d = new Date(ts);
      if (!Number.isFinite(d.getTime())) return String(ts);
      const useUtc = mode === "utc";
      const mo = pad((useUtc ? d.getUTCMonth() : d.getMonth()) + 1);
      const dd = pad(useUtc ? d.getUTCDate() : d.getDate());
      const hh = pad(useUtc ? d.getUTCHours() : d.getHours());
      const mm = pad(useUtc ? d.getUTCMinutes() : d.getMinutes());
      if (!withSec) return `${mo}-${dd} ${hh}:${mm}`;
      const ss = pad(useUtc ? d.getUTCSeconds() : d.getSeconds());
      return `${hh}:${mm}:${ss} ${useUtc ? "UTC" : "UTC+8"}`;
    };
    const clockParts = (ts) => {
      const s = String(ts || "");
      const d = new Date(s);
      if (!Number.isFinite(d.getTime())) return null;
      const useUtc = mode === "utc";
      return {
        y: useUtc ? d.getUTCFullYear() : d.getFullYear(),
        mo: (useUtc ? d.getUTCMonth() : d.getMonth()) + 1,
        d: useUtc ? d.getUTCDate() : d.getDate(),
        hh: pad(useUtc ? d.getUTCHours() : d.getHours()),
        mm: pad(useUtc ? d.getUTCMinutes() : d.getMinutes()),
      };
    };
    return { getMode, setMode, toggle, format, clockParts };
  })();
  window.ForecastTime = TimeMgr;

  let routeAbortController = null;
  let routeCleanups = [];

  function runRouteCleanups() {
    for (const fn of routeCleanups) {
      try { fn(); } catch (_) {}
    }
    routeCleanups = [];
    if (routeAbortController) {
      try { routeAbortController.abort(); } catch (_) {}
    }
    routeAbortController = typeof AbortController === "function" ? new AbortController() : null;
  }

  async function parseApiResponse(resp) {
    const text = await resp.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 120)}`);
        return { raw: text };
      }
    }
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  const api = {
    async get(url, opts = {}) {
      const signal = opts.signal ?? (opts.noAbort ? undefined : routeAbortController?.signal);
      const resp = await fetch(url, signal ? { signal } : undefined);
      return parseApiResponse(resp);
    },
    async post(url, body, opts = {}) {
      const signal = opts.signal ?? undefined;
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
        ...(signal ? { signal } : {}),
      });
      return parseApiResponse(resp);
    },
    async del(url, opts = {}) {
      const signal = opts.signal ?? undefined;
      const resp = await fetch(url, {
        method: "DELETE",
        ...(signal ? { signal } : {}),
      });
      return parseApiResponse(resp);
    },
  };

  async function withLoading(btn, fn) {
    if (!btn) return fn();
    if (btn.disabled) return undefined;
    btn.disabled = true;
    btn.classList.add("is-loading");
    try {
      return await fn();
    } finally {
      btn.classList.remove("is-loading");
      btn.disabled = false;
    }
  }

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

  /* ==================== 高质感侧边栏：滑动指示器 + 手风琴 + 折叠图标轨 + 浮出菜单 + 拖拽排序 ==================== */
  const SB_ACC_KEY = "forecast.sidebar.acc.v1";
  const SB_ORDER_KEY = "forecast.sidebar.order.v1";

  function readJsonStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writeJsonStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {}
  }

  const sidebarAccState = readJsonStorage(SB_ACC_KEY, {});
  const sidebarOrderState = readJsonStorage(SB_ORDER_KEY, {});
  let sidebarBuilt = false;
  let sidebarResizeObs = null;
  let flyoutCloseTimer = null;
  let flyoutActiveGroup = null;
  let dragCtx = null;

  function getOrderedGroupItems(groupId) {
    const items = (R().MAIN_NAV || []).filter((it) => it.group === groupId);
    const saved = Array.isArray(sidebarOrderState[groupId]) ? sidebarOrderState[groupId] : [];
    if (!saved.length) return items;
    const rank = new Map(saved.map((id, idx) => [id, idx]));
    return [...items].sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id) : 9999;
      const rb = rank.has(b.id) ? rank.get(b.id) : 9999;
      return ra - rb;
    });
  }

  function isGroupOpen(groupId) {
    return sidebarAccState[groupId] !== false;
  }

  function setGroupOpen(groupId, open, persist = true) {
    sidebarAccState[groupId] = Boolean(open);
    if (persist) writeJsonStorage(SB_ACC_KEY, sidebarAccState);
    const groupEl = document.querySelector(`#sidebarNav .acc-group[data-acc-group="${groupId}"]`);
    if (!groupEl) return;
    groupEl.classList.toggle("is-open", Boolean(open));
    const head = groupEl.querySelector(".acc-head");
    if (head) head.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function syncSidebarIndicator(instant = false) {
    const nav = document.getElementById("sidebarNav");
    const indicator = document.getElementById("sidebarNavIndicator");
    if (!nav || !indicator) return;
    const activeLink = nav.querySelector(".nav-link.active");
    if (!activeLink) {
      indicator.classList.remove("is-ready");
      return;
    }

    const shell = document.getElementById("workbenchShell");
    const isCollapsed = shell?.classList.contains("sidebar-collapsed") && !shell.classList.contains("sidebar-floating");
    const grp = activeLink.closest(".acc-group");
    const targetEl = !isCollapsed && grp && !grp.classList.contains("is-open")
      ? grp.querySelector(".acc-head") || activeLink
      : activeLink;

    const navRect = nav.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    if (targetRect.height < 4) return;

    const y = Math.round(targetRect.top - navRect.top + nav.scrollTop);
    const h = Math.round(targetRect.height);
    const shouldInstant = instant || !indicator.classList.contains("is-ready");

    if (shouldInstant) {
      indicator.style.transition = "none";
      indicator.style.transform = `translate3d(0, ${y}px, 0)`;
      indicator.style.height = `${h}px`;
      void indicator.offsetHeight;
      indicator.style.transition = "";
      indicator.classList.add("is-ready");
    } else {
      indicator.style.transform = `translate3d(0, ${y}px, 0)`;
      indicator.style.height = `${h}px`;
      indicator.classList.add("is-ready");
    }
  }

  function clearFlyoutTimer() {
    if (flyoutCloseTimer) {
      clearTimeout(flyoutCloseTimer);
      flyoutCloseTimer = null;
    }
  }

  function closeFlyout(immediate = false) {
    clearFlyoutTimer();
    const flyout = document.getElementById("sidebarFlyout");
    if (!flyout) return;
    if (immediate) {
      flyout.hidden = true;
      flyoutActiveGroup = null;
      return;
    }
    flyoutCloseTimer = setTimeout(() => {
      flyout.hidden = true;
      flyoutActiveGroup = null;
      flyoutCloseTimer = null;
    }, 150);
  }

  function openFlyoutForGroup(groupId, triggerEl) {
    const shell = document.getElementById("workbenchShell");
    if (!shell || !shell.classList.contains("sidebar-collapsed") || shell.classList.contains("sidebar-floating")) {
      return;
    }
    const flyout = document.getElementById("sidebarFlyout");
    if (!flyout || !triggerEl) return;
    clearFlyoutTimer();

    const groups = R().NAV_GROUPS || [];
    const grp = groups.find((g) => g.id === groupId);
    const grpItems = getOrderedGroupItems(groupId);
    if (!grp || !grpItems.length) return;

    const activeId = state.currentRoute?.id || "";
    flyoutActiveGroup = groupId;
    flyout.innerHTML =
      `<div class="flyout-group-head">${esc(grp.label)}</div>` +
      grpItems
        .map((item) => {
          const active = item.id === activeId;
          return `<a class="flyout-item ${active ? "active" : ""}" href="${item.path}" data-route="${item.path}" role="menuitem">
            <span class="nav-ic">${ICONS[item.icon] || ""}</span>
            <span>${esc(item.label)}</span>
          </a>`;
        })
        .join("");

    flyout.querySelectorAll("a[data-route]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        closeFlyout(true);
        navigate(a.dataset.route);
      });
    });

    flyout.hidden = false;
    const rect = triggerEl.getBoundingClientRect();
    const sidebarRect = document.getElementById("workbenchSidebar")?.getBoundingClientRect();
    const flyRect = flyout.getBoundingClientRect();
    const left = Math.round((sidebarRect ? sidebarRect.right : rect.right) + 6);
    const maxTop = Math.max(52, window.innerHeight - flyRect.height - 10);
    const top = Math.max(52, Math.min(Math.round(rect.top - 4), maxTop));
    flyout.style.left = `${left}px`;
    flyout.style.top = `${top}px`;
  }

  function clearDragIndicators(nav) {
    nav?.querySelectorAll(".nav-link.is-dragging, .nav-link.drop-before, .nav-link.drop-after").forEach((el) => {
      el.classList.remove("is-dragging", "drop-before", "drop-after");
    });
  }

  function persistGroupOrderFromDom(groupId) {
    const listEl = document.querySelector(`#sidebarNav .acc-inner[data-acc-list="${groupId}"]`);
    if (!listEl) return;
    const ids = [...listEl.querySelectorAll(".nav-link[data-item-id]")].map((el) => el.dataset.itemId);
    if (ids.length) {
      sidebarOrderState[groupId] = ids;
      writeJsonStorage(SB_ORDER_KEY, sidebarOrderState);
    }
  }

  function moveNavItemByDelta(linkEl, delta) {
    const groupId = linkEl?.dataset?.groupId;
    const listEl = linkEl?.closest(".acc-inner");
    if (!groupId || !listEl) return false;
    const links = [...listEl.querySelectorAll(".nav-link[data-item-id]")];
    const idx = links.indexOf(linkEl);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= links.length) return false;
    if (delta < 0) {
      listEl.insertBefore(linkEl, links[targetIdx]);
    } else {
      listEl.insertBefore(linkEl, links[targetIdx].nextSibling);
    }
    persistGroupOrderFromDom(groupId);
    linkEl.focus();
    requestAnimationFrame(() => syncSidebarIndicator(false));
    return true;
  }

  function bindSidebarDelegation(nav) {
    if (nav.dataset.bound === "1") return;
    nav.dataset.bound = "1";

    const flyout = document.getElementById("sidebarFlyout");
    if (flyout && flyout.dataset.bound !== "1") {
      flyout.dataset.bound = "1";
      flyout.addEventListener("mouseenter", clearFlyoutTimer);
      flyout.addEventListener("mouseleave", () => closeFlyout(false));
    }

    // 手风琴展开/收起 & 导航路由切换
    nav.addEventListener("click", (e) => {
      const head = e.target.closest(".acc-head[data-acc-toggle]");
      if (head) {
        const shell = document.getElementById("workbenchShell");
        if (shell?.classList.contains("sidebar-collapsed") && !shell.classList.contains("sidebar-floating")) {
          return;
        }
        const gid = head.dataset.accToggle;
        setGroupOpen(gid, !isGroupOpen(gid), true);
        requestAnimationFrame(() => syncSidebarIndicator(false));
        setTimeout(() => syncSidebarIndicator(false), 220);
        return;
      }

      if (e.target.closest(".nav-drag-handle")) {
        e.preventDefault();
        return;
      }

      const link = e.target.closest("a.nav-link[data-route]");
      if (link) {
        e.preventDefault();
        closeFlyout(true);
        navigate(link.dataset.route);
      }
    });

    // ④ 折叠图标轨态悬停 / 聚焦浮出子菜单
    nav.addEventListener("mouseover", (e) => {
      const link = e.target.closest("a.nav-link[data-group-id]");
      if (!link) return;
      openFlyoutForGroup(link.dataset.groupId, link);
    });
    nav.addEventListener("focusin", (e) => {
      const link = e.target.closest("a.nav-link[data-group-id]");
      if (!link) return;
      openFlyoutForGroup(link.dataset.groupId, link);
    });
    nav.addEventListener("mouseleave", () => {
      if (flyoutActiveGroup) closeFlyout(false);
    });

    // ⑥ 仅按住 6 点句柄启动同组 HTML5 拖拽排序，绝不干扰单击切路由
    nav.addEventListener("pointerdown", (e) => {
      const handle = e.target.closest(".nav-drag-handle");
      if (!handle) return;
      const link = handle.closest(".nav-link");
      if (link) link.setAttribute("draggable", "true");
    });
    const resetDraggables = () => {
      nav.querySelectorAll('.nav-link[draggable="true"]').forEach((el) => el.setAttribute("draggable", "false"));
    };
    window.addEventListener("pointerup", resetDraggables);

    nav.addEventListener("dragstart", (e) => {
      const link = e.target.closest(".nav-link[data-item-id]");
      if (!link || link.getAttribute("draggable") !== "true") {
        e.preventDefault();
        return;
      }
      dragCtx = { groupId: link.dataset.groupId, itemId: link.dataset.itemId, el: link };
      link.classList.add("is-dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", link.dataset.itemId || "");
      }
    });

    nav.addEventListener("dragover", (e) => {
      if (!dragCtx) return;
      const target = e.target.closest(".nav-link[data-item-id]");
      if (!target || target === dragCtx.el || target.dataset.groupId !== dragCtx.groupId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      nav.querySelectorAll(".nav-link.drop-before, .nav-link.drop-after").forEach((el) => {
        if (el !== target) el.classList.remove("drop-before", "drop-after");
      });
      const rect = target.getBoundingClientRect();
      const before = e.clientY < rect.top + rect.height / 2;
      target.classList.toggle("drop-before", before);
      target.classList.toggle("drop-after", !before);
    });

    nav.addEventListener("drop", (e) => {
      if (!dragCtx) return;
      const target = e.target.closest(".nav-link[data-item-id]");
      if (!target || target === dragCtx.el || target.dataset.groupId !== dragCtx.groupId) return;
      e.preventDefault();
      const listEl = target.closest(".acc-inner");
      if (listEl) {
        const before = target.classList.contains("drop-before");
        if (before) listEl.insertBefore(dragCtx.el, target);
        else listEl.insertBefore(dragCtx.el, target.nextSibling);
        persistGroupOrderFromDom(dragCtx.groupId);
      }
      clearDragIndicators(nav);
      resetDraggables();
      dragCtx = null;
      requestAnimationFrame(() => syncSidebarIndicator(true));
    });

    nav.addEventListener("dragend", () => {
      clearDragIndicators(nav);
      resetDraggables();
      dragCtx = null;
      requestAnimationFrame(() => syncSidebarIndicator(true));
    });

    // 手风琴展开动画结束 & 滚动/尺寸变更时自动校准滑动指示器
    nav.addEventListener("transitionend", (e) => {
      if (e.propertyName === "grid-template-rows") syncSidebarIndicator(false);
    });
    nav.parentElement?.addEventListener("scroll", () => syncSidebarIndicator(true), { passive: true });

    if (typeof ResizeObserver === "function" && !sidebarResizeObs) {
      sidebarResizeObs = new ResizeObserver(() => syncSidebarIndicator(true));
      sidebarResizeObs.observe(nav);
    }
  }

  function buildSidebarDom(nav, route) {
    const groups = R().NAV_GROUPS || [];
    const activeItem = (R().MAIN_NAV || []).find((it) => it.id === route.id);
    if (activeItem) sidebarAccState[activeItem.group] = true;

    nav.innerHTML =
      `<span class="nav-indicator" id="sidebarNavIndicator" aria-hidden="true"></span>` +
      groups
        .map((grp) => {
          const grpItems = getOrderedGroupItems(grp.id);
          if (!grpItems.length) return "";
          const open = isGroupOpen(grp.id);
          return `
            <section class="acc-group ${open ? "is-open" : ""}" data-acc-group="${esc(grp.id)}">
              <button type="button" class="acc-head" data-acc-toggle="${esc(grp.id)}" aria-expanded="${open ? "true" : "false"}">
                <span class="acc-title">${esc(grp.label)}</span>
                <span class="acc-caret" aria-hidden="true">▸</span>
              </button>
              <div class="acc-children">
                <div class="acc-inner" data-acc-list="${esc(grp.id)}">
                  ${grpItems
                    .map((item) => {
                      const active = route.id === item.id;
                      return `<a class="nav-link ${active ? "active" : ""}" href="${item.path}" data-route="${item.path}" data-item-id="${esc(item.id)}" data-group-id="${esc(grp.id)}" draggable="false" title="${esc(item.label)}" ${active ? 'aria-current="page"' : ""}>
                        <span class="nav-ic">${ICONS[item.icon] || ""}</span>
                        <span class="nav-txt">${esc(item.label)}</span>
                        <span class="nav-drag-handle" title="按住拖动排序 · Alt+↑/↓ 键盘调序" aria-hidden="true">⋮⋮</span>
                      </a>`;
                    })
                    .join("")}
                </div>
              </div>
            </section>
          `;
        })
        .join("");

    sidebarBuilt = true;
    bindSidebarDelegation(nav);
    requestAnimationFrame(() => syncSidebarIndicator(true));
  }

  function renderSidebar(route, forceRebuild = false) {
    const nav = document.getElementById("sidebarNav");
    if (!nav) return;

    if (!sidebarBuilt || forceRebuild) {
      buildSidebarDom(nav, route);
      return;
    }

    const activeItem = (R().MAIN_NAV || []).find((it) => it.id === route.id);
    if (activeItem && !isGroupOpen(activeItem.group)) {
      setGroupOpen(activeItem.group, true, true);
    }

    nav.querySelectorAll("a.nav-link[data-item-id]").forEach((a) => {
      const active = a.dataset.itemId === route.id;
      a.classList.toggle("active", active);
      if (active) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });

    requestAnimationFrame(() => syncSidebarIndicator(false));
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

  function syncUrlContextParams() {
    try {
      const url = new URL(location.href);
      const routeId = state.currentRoute?.id || "";
      if (state.activeDomain && routeId !== "screen" && routeId !== "settings" && routeId !== "logs") {
        url.searchParams.set("domain", state.activeDomain);
      } else {
        url.searchParams.delete("domain");
      }
      if (state.selectedPoint && ["home", "points", "training", "monitor", "stats", "evaluation"].includes(routeId)) {
        url.searchParams.set("point", state.selectedPoint);
      } else {
        url.searchParams.delete("point");
      }
      if (state.activeHorizon && ["training", "launch", "evaluation"].includes(routeId)) {
        url.searchParams.set("horizon", state.activeHorizon);
      } else {
        url.searchParams.delete("horizon");
      }
      if (routeId === "evaluation" && state.evalDate) {
        url.searchParams.set("date", state.evalDate);
      } else {
        url.searchParams.delete("date");
      }
      const nextHref = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : "");
      if (nextHref !== location.pathname + location.search) {
        history.replaceState(null, "", nextHref);
      }
    } catch (_) {}
  }

  function hydrateContextFromUrl() {
    try {
      const qs = new URLSearchParams(location.search);
      const d = qs.get("domain");
      if (d && DOMAIN_META[d]) {
        state.activeDomain = d;
        try { localStorage.setItem(DOMAIN_KEY, d); } catch (_) {}
      }
      const pt = qs.get("point");
      if (pt) {
        state.selectedPoint = pt;
        state.selectedPointByDomain[state.activeDomain] = pt;
      }
      const h = qs.get("horizon");
      if (h && ["week_ahead", "day_ahead", "ultrashort"].includes(h)) {
        state.activeHorizon = h;
      }
      const dt = qs.get("date");
      if (dt && /^\d{4}-\d{2}-\d{2}$/.test(dt)) {
        state.evalDate = dt;
      }
    } catch (_) {}
  }

  let renderSeq = 0;

  async function renderCurrentRoute() {
    const seq = ++renderSeq;
    runRouteCleanups();
    state._onContextChange = null;
    const route = R().resolveRoute(location.pathname, location.search);
    state.currentRoute = route;
    state.ensureDomainPoint();
    syncUrlContextParams();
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
      withLoading,
      syncUrl: syncUrlContextParams,
      onCleanup: (fn) => {
        if (typeof fn === "function" && seq === renderSeq) routeCleanups.push(fn);
      },
      setContextChangeHandler: (fn) => {
        if (seq === renderSeq) {
          state._onContextChange = () => {
            syncUrlContextParams();
            return fn();
          };
        }
      },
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
      if (err && err.name === "AbortError") return;
      if (seq === renderSeq) toast(err.message || "页面加载失败", "error");
    }
  }

  /* ==================== 左栏控制：内嵌/悬浮/隐藏 + ② 折叠式图标轨持久化 ==================== */
  const SB_MODE_KEY = "forecast.sidebar.mode.v3";
  const SB_VIS_KEY = "forecast.sidebar.visible";
  const SB_COLLAPSE_KEY = "forecast.sidebar.collapsed.v1";
  const sidebarState = {
    mode: localStorage.getItem(SB_MODE_KEY) === "floating" ? "floating" : "docked",
    visible: localStorage.getItem(SB_VIS_KEY) !== "0",
    collapsed: localStorage.getItem(SB_COLLAPSE_KEY) === "1",
    floatOpen: false,
    beforeFullscreen: null,
  };

  function applySidebarLayout() {
    const shell = document.getElementById("workbenchShell");
    const visBtn = document.getElementById("sidebarVisBtn");
    const modeBtn = document.getElementById("sidebarModeBtn");
    const collapseBtn = document.getElementById("sidebarCollapseBtn");
    const modeTag = document.getElementById("sidebarModeTag");
    const edgeHandle = document.getElementById("sidebarEdgeHandle");
    const backdrop = document.getElementById("sidebarFloatBackdrop");
    if (!shell) return;

    const isFloat = sidebarState.mode === "floating";
    const isCollapsed = !isFloat && sidebarState.visible && sidebarState.collapsed;
    shell.classList.toggle("sidebar-floating", isFloat);
    shell.classList.toggle("sidebar-float-open", isFloat && sidebarState.floatOpen);
    shell.classList.toggle("sidebar-hidden", !isFloat && !sidebarState.visible);
    shell.classList.toggle("sidebar-collapsed", isCollapsed);
    if (isFloat || !sidebarState.visible) shell.classList.remove("layout-first-hidden");
    if (!isCollapsed) closeFlyout(true);

    if (modeTag) modeTag.textContent = isFloat ? "悬浮" : "内嵌";
    if (modeBtn) {
      modeBtn.textContent = isFloat ? "内嵌" : "悬浮";
      modeBtn.classList.toggle("active", isFloat);
    }
    if (collapseBtn) {
      collapseBtn.hidden = isFloat;
      collapseBtn.textContent = isCollapsed ? "»" : "«";
      collapseBtn.title = isCollapsed ? "展开侧边栏" : "收起为图标轨";
      collapseBtn.setAttribute("aria-label", isCollapsed ? "展开侧边栏" : "收起为图标轨");
      collapseBtn.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
      collapseBtn.classList.toggle("active", isCollapsed);
    }
    if (visBtn) {
      const shown = isFloat ? sidebarState.floatOpen : sidebarState.visible;
      visBtn.classList.toggle("active", shown);
    }
    if (backdrop) backdrop.hidden = !(isFloat && sidebarState.floatOpen);
    if (edgeHandle) edgeHandle.hidden = !((!isFloat && !sidebarState.visible) || (isFloat && !sidebarState.floatOpen));
    requestAnimationFrame(() => syncSidebarIndicator(true));
  }

  function setSidebarCollapsed(collapsed, silent = false) {
    const next = Boolean(collapsed);
    if (sidebarState.mode === "floating") {
      sidebarState.mode = "docked";
      sidebarState.floatOpen = false;
      try { localStorage.setItem(SB_MODE_KEY, "docked"); } catch (_) {}
    }
    if (!sidebarState.visible) {
      sidebarState.visible = true;
      try { localStorage.setItem(SB_VIS_KEY, "1"); } catch (_) {}
    }
    sidebarState.collapsed = next;
    try { localStorage.setItem(SB_COLLAPSE_KEY, next ? "1" : "0"); } catch (_) {}
    closeFlyout(true);
    applySidebarLayout();
    if (!silent) {
      setTimeout(() => {
        syncSidebarIndicator(true);
        window.dispatchEvent(new Event("resize"));
      }, 215);
    }
  }

  function toggleSidebarVisibility() {
    if (sidebarState.mode === "floating") {
      sidebarState.floatOpen = !sidebarState.floatOpen;
    } else {
      sidebarState.visible = !sidebarState.visible;
      try { localStorage.setItem(SB_VIS_KEY, sidebarState.visible ? "1" : "0"); } catch (_) {}
    }
    applySidebarLayout();
    setTimeout(() => window.dispatchEvent(new Event("resize")), 215);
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
    setTimeout(() => window.dispatchEvent(new Event("resize")), 215);
  }

  function initSidebarDockControls() {
    document.getElementById("sidebarVisBtn")?.addEventListener("click", toggleSidebarVisibility);
    document.getElementById("sidebarModeBtn")?.addEventListener("click", toggleSidebarMode);
    document.getElementById("sidebarCollapseBtn")?.addEventListener("click", () => {
      setSidebarCollapsed(!sidebarState.collapsed, false);
    });
    document.getElementById("sidebarHideBtn")?.addEventListener("click", () => {
      if (sidebarState.mode === "floating") {
        sidebarState.floatOpen = false;
      } else {
        sidebarState.visible = false;
        try { localStorage.setItem(SB_VIS_KEY, "0"); } catch (_) {}
      }
      applySidebarLayout();
      setTimeout(() => window.dispatchEvent(new Event("resize")), 215);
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
      setTimeout(() => window.dispatchEvent(new Event("resize")), 215);
    });
    document.getElementById("workbenchShell")?.addEventListener("transitionend", (e) => {
      if (e.target.id === "workbenchShell" && e.propertyName === "grid-template-columns") {
        syncSidebarIndicator(true);
        window.dispatchEvent(new Event("resize"));
      }
    });
    document.addEventListener("click", (e) => {
      const flyout = document.getElementById("sidebarFlyout");
      if (!flyout || flyout.hidden) return;
      if (!flyout.contains(e.target) && !e.target.closest("#sidebarNav")) {
        closeFlyout(true);
      }
    });
    applySidebarLayout();
  }

  function navigate(targetPath) {
    closeFlyout(true);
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
      const res = await api.get("/api/health", { noAbort: true });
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
    const tick = () => { el.textContent = TimeMgr.format(new Date().toISOString(), true); };
    tick();
    el.addEventListener("click", () => {
      TimeMgr.toggle();
      tick();
      toast(`时间基准已切换为 ${TimeMgr.getMode() === "utc" ? "UTC 协调世界时" : "北京时间 (UTC+8)"}`, "ok");
    });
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
        const flyout = document.getElementById("sidebarFlyout");
        if (flyout && !flyout.hidden) { closeFlyout(true); return; }
        if (!document.getElementById("modalBackdrop")?.hidden) { closeModal(); return; }
        if (sidebarState.mode === "floating" && sidebarState.floatOpen) { sidebarState.floatOpen = false; applySidebarLayout(); return; }
      }
      // ⑥ 键盘无障碍顺序微调：焦点在侧栏导航项时按 Alt + ↑ / ↓
      if (!inInput && e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const link = e.target?.closest?.("#sidebarNav .nav-link[data-item-id]");
        if (link && moveNavItemByDelta(link, e.key === "ArrowUp" ? -1 : 1)) {
          e.preventDefault();
          return;
        }
      }
      // Alt + 1/2/3 快速切换 气象 / 新能源 / 负荷 三域
      if (!inInput && e.altKey && !e.ctrlKey && !e.metaKey) {
        if (e.key === "1") { e.preventDefault(); switchDomain("weather"); return; }
        if (e.key === "2") { e.preventDefault(); switchDomain("renewable"); return; }
        if (e.key === "3") { e.preventDefault(); switchDomain("load"); return; }
      }
      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "b") { toggleSidebarVisibility(); return; }
      if (k === "/") {
        const searchInp = document.querySelector('#viewStage input[type="search"]');
        if (searchInp) { e.preventDefault(); searchInp.focus(); searchInp.select?.(); }
        return;
      }
      if (k === "r") {
        e.preventDefault();
        renderCurrentRoute();
        return;
      }
      if (e.key === "[" || e.key === "]") {
        const stepId = e.key === "["
          ? ["#ctxEvalDatePrev", "#monStepPrevBtn", "#scrDatePrev"]
          : ["#ctxEvalDateNext", "#monStepNextBtn", "#scrDateNext"];
        for (const sel of stepId) {
          const btn = document.querySelector(sel);
          if (btn && !btn.hidden && !btn.disabled) { e.preventDefault(); btn.click(); return; }
        }
      }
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
    const manualBtn = document.getElementById("manualMenuBtn");
    const manualPop = document.getElementById("manualPopover");
    if (manualBtn && manualPop) {
      const closeManualMenu = () => {
        manualPop.hidden = true;
        manualBtn.setAttribute("aria-expanded", "false");
      };
      const positionManualPop = () => {
        const rect = manualBtn.getBoundingClientRect();
        manualPop.style.top = `${Math.round(rect.bottom + 6)}px`;
        manualPop.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
      };
      manualBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const nextOpen = manualPop.hidden;
        if (nextOpen) positionManualPop();
        manualPop.hidden = !nextOpen;
        manualBtn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
      });
      window.addEventListener("resize", () => { if (!manualPop.hidden) positionManualPop(); });
      manualPop.querySelectorAll("a").forEach((a) => a.addEventListener("click", () => closeManualMenu()));
      document.addEventListener("click", (e) => {
        if (!manualPop.hidden && !manualPop.contains(e.target) && !manualBtn.contains(e.target)) closeManualMenu();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !manualPop.hidden) closeManualMenu();
      });
    }
    document.querySelector(".workbench-brand")?.addEventListener("click", (e) => { e.preventDefault(); navigate("/screen"); });
    window.addEventListener("popstate", () => { hydrateContextFromUrl(); renderCurrentRoute(); });
    // 图表与组件已全量绑定 CSS Design Tokens，切主题 0ms 实时生效，无需重拉后端 API 引发闪烁
    window.addEventListener("forecast:tzchange", () => { if (state.currentRoute) renderCurrentRoute(); });
    window.addEventListener("forecast:langchange", () => {
      if (state.currentRoute) {
        renderSidebar(state.currentRoute, true);
        renderCurrentRoute();
        checkHealth();
      }
    });

    hydrateContextFromUrl();
    startClock();
    await checkHealth();
    setInterval(() => { if (!document.hidden) checkHealth(); }, 15000);
    await reloadMeta();
    await renderCurrentRoute();
  }

  window.ForecastApp = {
    state,
    navigate,
    switchDomain,
    reloadMeta,
    renderCurrentRoute,
    setSidebarCollapsed,
    syncSidebarIndicator,
    DOMAIN_META,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
