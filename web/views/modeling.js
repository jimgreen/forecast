/* 预测建模与调度模块（预测点定义 · 模型训练 · 算法启动：各含专属大屏主页面与业务操作台） */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const A = () => window.ForecastAnalysis;
  const U = () => window.ForecastUIHelpers;
  const I = () => window.ForecastI18n;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  const num = (v, d = 1) => C().fmtNum(v, d);

  const STRATEGIES = [
    { id: "weighted_ensemble", name: "多模型加权平均集成" },
    { id: "hybrid_ridge", name: "混合特征岭回归" },
    { id: "ridge_baseline", name: "物理基线岭回归" },
    { id: "seasonal_persistence", name: "周期相似日加权" },
    { id: "nonlinear_boost", name: "气象分段非线性增强" },
  ];
  const SINGLE_STRATEGIES = STRATEGIES.filter((s) => s.id !== "weighted_ensemble");

  function domainOfPoint(pt) {
    if (!pt) return "renewable";
    if (pt.domain === "weather") return "weather";
    if (pt.domain === "load") return "load";
    return "renewable";
  }

  function specsForPoint(pt) {
    const p = C().palette();
    const dom = domainOfPoint(pt);
    if (dom === "weather") {
      return [
        { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1 },
        { key: "temperature_c", label: "气温", unit: "°C", color: p.c5 },
        { key: "solar_radiation_wm2", label: "辐射", unit: "W/m²", color: p.c2 },
      ];
    }
    if (dom === "load") {
      return [
        { key: "load_kw", label: "预测负荷", unit: "kW", color: p.c2, area: true },
        { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c1, dashed: true },
      ];
    }
    return [
      { key: "pv_power_kw", label: "光伏", unit: "kW", color: p.c1, area: true },
      { key: "wind_power_kw", label: "风电", unit: "kW", color: p.c3 },
      { key: "renewable_power_kw", label: "新能源合计", unit: "kW", color: p.c2, dashed: true },
    ];
  }

  function enrichRows(rows) {
    return (rows || []).map((r) => {
      const pv = A().finiteValue(r.pv_power_kw);
      const wind = A().finiteValue(r.wind_power_kw);
      const load = A().finiteValue(r.load_kw);
      const ren = pv !== null || wind !== null ? (pv || 0) + (wind || 0) : null;
      return {
        ...r,
        timestamp: r.timestamp || r.timestamp_utc,
        renewable_power_kw: r.renewable_power_kw ?? ren,
        net_load_kw: r.net_load_kw ?? (load !== null && ren !== null ? load - ren : null),
      };
    });
  }

  function renderPointTopologySvg(svg, points, onNodeClick) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = C().palette();
      const NS = "http://www.w3.org/2000/svg";
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : C().measureBox(svg, 760, 260);
      const W = box.width;
      const H = box.height;
      svg.replaceChildren();
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      const add = (tag, attrs = {}, txt) => {
        const n = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
        if (txt !== undefined) n.textContent = String(txt);
        svg.append(n);
        return n;
      };

      const weatherPts = points.filter((x) => x.domain === "weather");
      const renPts = points.filter((x) => x.domain === "renewable" || x.domain === "mixed");
      const loadPts = points.filter((x) => x.domain === "load");
      const colW = Math.max(118, Math.min(182, Math.round(W * 0.195)));

      const cols = [
        {
          title: "多源公开 NWP", x: Math.round(W * 0.125), color: p.c5, w: Math.min(colW, 148),
          items: [
            { id: "NWP-OM", name: "Open-Meteo", enabled: true, scope_level: "grid", isNwp: true },
            { id: "NWP-VC", name: "VisualCross", enabled: true, scope_level: "grid", isNwp: true },
            { id: "NWP-SC", name: "Solcast", enabled: true, scope_level: "grid", isNwp: true },
            { id: "NWP-MB", name: "Meteoblue", enabled: true, scope_level: "grid", isNwp: true },
          ],
        },
        { title: "本地微气象站", x: Math.round(W * 0.365), items: weatherPts, color: p.c1, w: colW },
        { title: "新能源预测点", x: Math.round(W * 0.625), items: renPts, color: p.c3, w: colW },
        { title: "负荷预测点", x: Math.round(W * 0.875), items: loadPts, color: p.c2, w: colW },
      ];

      const posMap = new Map();
      cols.forEach((col) => {
        add("rect", { x: col.x - col.w / 2, y: 4, width: col.w, height: 22, rx: 11, fill: p.labelBg, stroke: col.color, "stroke-opacity": 0.45, "stroke-width": 1 });
        add("text", { x: col.x, y: 18.5, fill: col.color, "font-size": 11, "font-weight": 700, "text-anchor": "middle" }, col.title);
        const count = Math.max(col.items.length, 1);
        const gap = (H - 36) / count;
        col.items.forEach((pt, idx) => {
          const y = 32 + gap * idx + gap / 2;
          posMap.set(pt.id, { x: col.x, y, w: col.w, color: col.color, pt, boxH: Math.max(26, Math.min(34, gap - 6)) });
        });
      });

      ["NWP-OM", "NWP-VC", "NWP-SC", "NWP-MB"].forEach((nid) => {
        const from = posMap.get(nid);
        if (!from) return;
        weatherPts.forEach((wp) => {
          const to = posMap.get(wp.id);
          if (!to) return;
          const mx = (from.x + from.w / 2 + to.x - to.w / 2) / 2;
          const dPath = `M ${from.x + from.w / 2} ${from.y} C ${mx} ${from.y}, ${mx} ${to.y}, ${to.x - to.w / 2} ${to.y}`;
          add("path", { d: dPath, fill: "none", stroke: p.c5, "stroke-width": 2.4, "stroke-opacity": 0.14 });
          add("path", { d: dPath, fill: "none", stroke: p.c5, "stroke-width": 1.35, "stroke-opacity": 0.56, "stroke-dasharray": "5 5", class: "topo-flow-link" });
        });
      });

      points.forEach((pt) => {
        if (pt.weather_point_id && posMap.has(pt.weather_point_id) && posMap.has(pt.id)) {
          const from = posMap.get(pt.weather_point_id);
          const to = posMap.get(pt.id);
          const mx = (from.x + from.w / 2 + to.x - to.w / 2) / 2;
          const dPath = `M ${from.x + from.w / 2} ${from.y} C ${mx} ${from.y}, ${mx} ${to.y}, ${to.x - to.w / 2} ${to.y}`;
          const linkCol = pt.domain === "load" ? p.c2 : p.ok;
          add("path", { d: dPath, fill: "none", stroke: linkCol, "stroke-width": 3, "stroke-opacity": 0.14 });
          add("path", { d: dPath, fill: "none", stroke: linkCol, "stroke-width": 1.6, "stroke-opacity": 0.72, "stroke-dasharray": "6 5", class: "topo-flow-link" });
        }
      });

      posMap.forEach(({ x, y, w, color, pt, boxH }) => {
        const g = add("g", { class: "topo-node", style: "cursor:pointer" });
        g.dataset.topoPt = pt.isNwp ? "__NWP__" : pt.id;
        if (typeof onNodeClick === "function") g.addEventListener("click", () => onNodeClick(g.dataset.topoPt));
        const hw = w / 2;
        const hh = boxH / 2;
        const rect = document.createElementNS(NS, "rect");
        Object.entries({ x: x - hw, y: y - hh, width: w, height: boxH, rx: 7, fill: p.labelBg, stroke: color, "stroke-width": 1.25 }).forEach(([k, v]) => rect.setAttribute(k, v));
        g.append(rect);
        const dot = document.createElementNS(NS, "circle");
        Object.entries({ cx: x - hw + 10, cy: y, r: 3.5, fill: pt.enabled ? color : p.danger }).forEach(([k, v]) => dot.setAttribute(k, v));
        g.append(dot);
        const t1 = document.createElementNS(NS, "text");
        Object.entries({ x: x - hw + 19, y: y - 1, fill: p.text, "font-size": 11, "font-weight": 600 }).forEach(([k, v]) => t1.setAttribute(k, v));
        const maxChars = Math.max(6, Math.floor((w - 28) / 11));
        t1.textContent = pt.isNwp ? pt.name : `${pt.id} ${pt.name.slice(0, maxChars)}`;
        g.append(t1);
        const t2 = document.createElementNS(NS, "text");
        Object.entries({ x: x - hw + 19, y: y + 11, fill: p.axis, "font-size": 10 }).forEach(([k, v]) => t2.setAttribute(k, v));
        t2.textContent = pt.isNwp ? "公开NWP源" : `${t(`scope.${pt.scope_level || "grid"}`)} · ${pt.active_model_count || 0}模`;
        g.append(t2);
      });
    };
    const init = C().measureBox(svg, 760, 260);
    draw(init.width, init.height);
    C().bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /* ==================== 1A. 预测点定义 · 大屏主页面 (/points/overview) ==================== */
  async function renderPointsScreen(ctx) {
    const { state, navigate } = ctx;
    const pts = state.points || [];
    const totalRen = pts.reduce((s, p) => s + Number(p.pv || 0) + Number(p.wind || 0), 0);
    const totalLoad = pts.reduce((s, p) => s + Number(p.load_capacity_kw || 0), 0);
    const linkedRate = pts.length ? (pts.filter((p) => p.weather_point_id || p.domain === "weather").length / pts.length) * 100 : 100;

    U().renderKpiStrip([
      { label: "独立预测点总数", value: String(pts.length), tone: "accent" },
      { label: "气象地点", value: String(pts.filter((p) => p.domain === "weather").length), tone: "ok" },
      { label: "全网 / 组合 / 单机", value: `${pts.filter((p) => p.scope_level === "grid").length} / ${pts.filter((p) => p.scope_level === "group").length} / ${pts.filter((p) => p.scope_level === "unit").length}` },
      { label: "新能源总装机", value: num(totalRen, 0), unit: "kW", tone: "ok" },
      { label: "额定负荷合计", value: num(totalLoad, 0), unit: "kW" },
      { label: "气象输入联动率", value: `${num(linkedRate, 0)}%`, tone: "accent" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: "4 源公开 NWP", path: "/data-sources/nwp/overview" },
          { label: `极地微气象站 (${pts.filter((p) => p.domain === "weather").length})`, path: "/data-sources/micro/overview" },
          { label: `风/光/荷独立预测点 (${pts.length})`, active: true, path: "/points" },
          { label: "三尺度模型绑定", path: "/training/overview" },
        ],
        [
          { label: "74°56'S 秦岭站血缘拓扑", tone: "accent", live: true },
          { label: `气象耦合联动 ${num(linkedRate, 0)}%`, tone: "ok" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>4 级数据血缘与预测点拓扑</h2>
            <button type="button" class="btn btn-primary" data-go="/points">点位定义台 →</button>
          </div>
          <svg class="chart-svg" id="ptScreenTopoSvg"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>点位业务域与粒度分布</h2>
            <span class="pill ok">五独立体系就绪</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box"><h3>按业务域占比</h3><svg class="chart-svg" id="ptScreenDomDonut"></svg></div>
            <div class="sub-card-box"><h3>按预测粒度占比</h3><svg class="chart-svg" id="ptScreenScopeDonut"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:0.85 1 0">
            <h3>气象联动覆盖率</h3>
            <svg class="chart-svg" id="ptScreenLinkGauge"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>各独立预测点装机 / 额定负荷对比 (kW)</h2>
            <span class="pill">光伏 · 风电 · 负荷</span>
          </div>
          <svg class="chart-svg" id="ptScreenCapBars"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>单点三尺度模型就绪概览</h2>
            <button type="button" class="btn-link" data-go="/points">配置三尺度模型 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>点位</th><th>粒度</th><th>气象输入</th><th class="num">模型数</th><th class="num">运行次</th><th>状态</th></tr></thead>
              <tbody>
                ${pts
                  .map(
                    (pt) => `<tr style="cursor:pointer" data-pick-go="${esc(pt.id)}">
                      <td><b>${esc(pt.name)}</b> <small style="color:var(--text-secondary)">${esc(pt.id)}</small></td>
                      <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
                      <td>${pt.weather_point_id ? `<span class="pill ok">${esc(pt.weather_point_id)}</span>` : "NWP+本地"}</td>
                      <td class="num">${pt.active_model_count ?? 0}</td>
                      <td class="num">${pt.run_count ?? 0}</td>
                      <td><span class="pill ${pt.enabled ? "ok" : "danger"}">${esc(t(pt.enabled ? "status.enabled" : "status.disabled"))}</span></td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    renderPointTopologySvg(document.getElementById("ptScreenTopoSvg"), pts, (topoPt) => {
      if (topoPt === "__NWP__") { navigate("/data-sources/nwp/overview"); return; }
      state.selectedPoint = topoPt;
      navigate("/points");
    });
    C().renderDonut(document.getElementById("ptScreenDomDonut"), [
      { label: "气象", value: pts.filter((x) => x.domain === "weather").length, unit: "点", color: p.c1 },
      { label: "新能源", value: pts.filter((x) => x.domain === "renewable" || x.domain === "mixed").length, unit: "点", color: p.c3 },
      { label: "负荷", value: pts.filter((x) => x.domain === "load").length, unit: "点", color: p.c2 },
    ], { centerLabel: "点" });
    C().renderDonut(document.getElementById("ptScreenScopeDonut"), [
      { label: "全网", value: pts.filter((x) => x.scope_level === "grid").length, unit: "点", color: p.c1 },
      { label: "组合", value: pts.filter((x) => x.scope_level === "group").length, unit: "点", color: p.c3 },
      { label: "单机", value: pts.filter((x) => x.scope_level === "unit").length, unit: "点", color: p.c5 },
    ], { centerLabel: "粒度" });
    C().renderGauge(document.getElementById("ptScreenLinkGauge"), linkedRate, { unit: "%", label: "气象输入联动", color: p.ok });
    C().renderCompareBars(
      document.getElementById("ptScreenCapBars"),
      pts.filter((x) => x.domain !== "weather").map((x) => ({
        label: `${x.id} ${x.name.slice(0, 7)}`,
        value: Number(x.pv || 0) + Number(x.wind || 0) + Number(x.load_capacity_kw || 0),
        highlight: x.scope_level === "grid",
      })),
      { width: 620, height: 200, digits: 0, unit: "kW" }
    );

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    stage.querySelectorAll("[data-pick-go]").forEach((tr) => tr.addEventListener("click", () => { state.selectedPoint = tr.dataset.pickGo; navigate("/points"); }));
    stage.querySelectorAll("[data-topo-pt]").forEach((g) => g.addEventListener("click", () => {
      if (g.dataset.topoPt === "__NWP__") { navigate("/data-sources/nwp/overview"); return; }
      state.selectedPoint = g.dataset.topoPt;
      navigate("/points");
    }));
  }

  /* ==================== 1B. 预测点定义 · 业务操作台 (/points) ==================== */
  async function renderPointsWork(ctx) {
    const { state, api, navigate } = ctx;
    const domFilter = state.activeDomain || "all";
    const scopeFilter = state.pointScopeFilter || "all";
    const domainPoints = state.pointsForDomain(domFilter);
    const visiblePoints = scopeFilter === "all" ? domainPoints : domainPoints.filter((p) => (p.scope_level || "grid") === scopeFilter);
    const activePt = visiblePoints.find((p) => p.id === state.selectedPoint) || visiblePoints[0] || state.points[0];
    if (activePt) state.selectedPoint = activePt.id;

    const settingsRes = await api.get("/api/settings");
    const allSettings = settingsRes.settings || {};
    const ptModelKey = activePt ? `pointModels.${activePt.id}` : "";
    const ptModelCfg = (ptModelKey && allSettings[ptModelKey]) || {
      week_ahead: "weighted_ensemble",
      day_ahead: "weighted_ensemble",
      ultrashort: "hybrid_ridge",
      auto_rolling: true,
    };

    const totalRen = state.points.reduce((s, p) => s + Number(p.pv || 0) + Number(p.wind || 0), 0);
    const totalLoad = state.points.reduce((s, p) => s + Number(p.load_capacity_kw || 0), 0);
    U().renderKpiStrip([
      { label: t("kpi.points"), value: `${state.points.filter((p) => p.enabled).length}/${state.points.length}`, tone: "accent" },
      { label: "气象地点", value: String(state.points.filter((p) => p.domain === "weather").length), tone: "ok" },
      { label: t("scope.grid"), value: String(state.points.filter((p) => p.scope_level === "grid").length) },
      { label: t("scope.group"), value: String(state.points.filter((p) => p.scope_level === "group").length) },
      { label: t("scope.unit"), value: String(state.points.filter((p) => p.scope_level === "unit").length) },
      { label: "新能源装机", value: num(totalRen, 0), unit: "kW", tone: "ok" },
      { label: "负荷额定", value: num(totalLoad, 0), unit: "kW" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="split-main-side">
        <section class="panel">
          <div class="panel-head">
            <h2>独立预测点台账 (${visiblePoints.length})</h2>
            <div class="panel-head-actions">
              <div class="seg-group" id="ptScopeSeg">
                ${["all", "grid", "group", "unit"].map((sc) => `<button type="button" class="seg-btn ${scopeFilter === sc ? "active" : ""}" data-scope="${sc}">${esc(t(`scope.${sc}`))}</button>`).join("")}
              </div>
              <button type="button" class="btn btn-primary" id="addPointBtn">＋ ${esc(t("action.newPoint"))}</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>编号 / 名称</th>
                  <th>业务域</th>
                  <th>粒度</th>
                  <th>气象输入点</th>
                  <th class="num">光/风/荷 (kW)</th>
                  <th class="num">模型</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${visiblePoints
                  .map(
                    (pt) => `<tr class="${pt.id === activePt?.id ? "selected" : ""}" data-select-pt="${esc(pt.id)}" style="cursor:pointer">
                      <td><b>${esc(pt.name)}</b> <small style="color:var(--text-secondary)">${esc(pt.id)}</small></td>
                      <td><span class="pill">${esc(t(`domain.${pt.domain || "mixed"}`))}</span></td>
                      <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
                      <td>${pt.weather_point_id ? `<span class="pill ok">${esc(pt.weather_point_id)}</span>` : "—"}</td>
                      <td class="num">${num(pt.pv, 0)}/${num(pt.wind, 0)}/${num(pt.load_capacity_kw, 0)}</td>
                      <td class="num">${pt.active_model_count ?? 0}</td>
                      <td><span class="pill ${pt.enabled ? "ok" : "danger"}">${esc(t(pt.enabled ? "status.enabled" : "status.disabled"))}</span></td>
                      <td>
                        <button type="button" class="btn-link" data-edit-pt="${esc(pt.id)}">${esc(t("action.edit"))}</button>
                        <button type="button" class="btn-link danger" data-del-pt="${esc(pt.id)}">${esc(t("action.delete"))}</button>
                      </td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="8" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>${esc(activePt ? `${activePt.name} · 三尺度模型` : "单点模型定义")}</h2>
            <div class="panel-head-actions">
              ${activePt ? `<button type="button" class="btn" id="ptGoTrainBtn">去训练 →</button><button type="button" class="btn btn-primary" id="ptSaveScaleModelsBtn">保存定义</button>` : ""}
            </div>
          </div>

          <div class="sub-card-box" style="margin-bottom:6px">
            <h3><span>周前 / 日前 / 日内三尺度模型</span><span class="pill ok">${esc(activePt?.id || "")}</span></h3>
            <div class="compact-form-grid" style="margin-top:4px">
              <label class="field"><span>周前模型 (7d)</span>
                <select id="ptWeekModel" class="ctrl">${STRATEGIES.map((s) => `<option value="${s.id}" ${ptModelCfg.week_ahead === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
              </label>
              <label class="field"><span>日前短期模型 (24h)</span>
                <select id="ptDayModel" class="ctrl">${STRATEGIES.map((s) => `<option value="${s.id}" ${ptModelCfg.day_ahead === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
              </label>
              <label class="field"><span>日内超短期模型 (4h/1h)</span>
                <select id="ptIntraModel" class="ctrl">${STRATEGIES.map((s) => `<option value="${s.id}" ${ptModelCfg.ultrashort === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
              </label>
              <label class="field"><span>误差超限滚动修正</span>
                <select id="ptAutoRoll" class="ctrl">
                  <option value="1" ${ptModelCfg.auto_rolling !== false ? "selected" : ""}>启用自动滚动修正</option>
                  <option value="0" ${ptModelCfg.auto_rolling === false ? "selected" : ""}>仅手动触发</option>
                </select>
              </label>
            </div>
          </div>

          <div class="visual-row-2" style="flex:0 0 120px;margin-bottom:6px">
            <div class="sub-card-box"><h3>独立点粒度构成</h3><svg class="chart-svg" id="ptScopeDonut"></svg></div>
            <div class="sub-card-box">
              <h3>独立绑定状态</h3>
              <div class="kv-list" style="margin-top:2px">
                <div class="kv-item"><span>坐标</span><strong class="num">${num(activePt?.lat, 3)}, ${num(activePt?.lon, 3)}</strong></div>
                <div class="kv-item"><span>气象输入</span><strong>${esc(activePt?.weather_point_id || "NWP+本地")}</strong></div>
                <div class="kv-item"><span>独立运行</span><strong class="num">${activePt?.run_count ?? 0} 次</strong></div>
                <div class="kv-item"><span>最新 MAE</span><strong class="num">${activePt?.latest_mae != null ? num(activePt.latest_mae, 2) : "—"}</strong></div>
              </div>
            </div>
          </div>

          <div class="sub-card-box" style="flex:1 1 auto">
            <h3><span>最新预测预览 (${esc(t(`horizon.${state.activeHorizon}`))})</span><span class="chart-readout" id="ptPreviewReadout">—</span></h3>
            <svg class="chart-svg" id="ptPreviewChart"></svg>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderDonut(document.getElementById("ptScopeDonut"), [
      { label: t("scope.grid"), value: state.points.filter((x) => x.scope_level === "grid").length, unit: "点", color: p.c1 },
      { label: t("scope.group"), value: state.points.filter((x) => x.scope_level === "group").length, unit: "点", color: p.c3 },
      { label: t("scope.unit"), value: state.points.filter((x) => x.scope_level === "unit").length, unit: "点", color: p.c2 },
    ], { centerLabel: "点" });

    if (activePt) {
      const kind = activePt.domain === "weather" ? "weather" : "energy";
      const fc = await api.get(`/api/forecast?point_id=${encodeURIComponent(activePt.id)}&horizon=${encodeURIComponent(state.activeHorizon)}&kind=${kind}`);
      const rows = enrichRows(fc.rows || []);
      C().renderLineChart(document.getElementById("ptPreviewChart"), rows, specsForPoint(activePt), {
        width: 520, height: 185, normalize: activePt.domain === "weather", readoutEl: document.getElementById("ptPreviewReadout"),
      });
    }

    stage.querySelectorAll("#ptScopeSeg [data-scope]").forEach((btn) => btn.addEventListener("click", () => { state.pointScopeFilter = btn.dataset.scope; renderPointsWork(ctx); }));
    stage.querySelectorAll("[data-select-pt]").forEach((tr) => tr.addEventListener("click", (e) => { if (e.target.closest("button")) return; state.selectedPoint = tr.dataset.selectPt; renderPointsWork(ctx); }));
    const openEditor = (pt) => ctx.openPointModal(pt, domFilter === "all" ? "renewable" : domFilter, async () => { await ctx.reloadMeta(); await renderPointsWork(ctx); });
    document.getElementById("addPointBtn")?.addEventListener("click", () => openEditor(null));
    stage.querySelectorAll("[data-edit-pt]").forEach((b) => b.addEventListener("click", () => openEditor(state.points.find((x) => x.id === b.dataset.editPt))));
    stage.querySelectorAll("[data-del-pt]").forEach((b) => b.addEventListener("click", () => {
      const pt = state.points.find((x) => x.id === b.dataset.delPt);
      ctx.confirmDanger(t("modal.confirmDeleteTitle"), t("modal.confirmDeletePoint", { id: pt.id, name: pt.name }), async () => {
        await api.post("/api/points/delete", { point_id: pt.id });
        ctx.toast(`已删除预测点 ${pt.id}`, "ok");
        await ctx.reloadMeta();
        await renderPointsWork(ctx);
      });
    }));
    document.getElementById("ptSaveScaleModelsBtn")?.addEventListener("click", async () => {
      await api.post("/api/settings", {
        [ptModelKey]: {
          week_ahead: document.getElementById("ptWeekModel").value,
          day_ahead: document.getElementById("ptDayModel").value,
          ultrashort: document.getElementById("ptIntraModel").value,
          auto_rolling: document.getElementById("ptAutoRoll").value === "1",
        },
      });
      ctx.toast(`已保存 ${activePt.name} 的三尺度模型定义`, "ok");
    });
    document.getElementById("ptGoTrainBtn")?.addEventListener("click", () => navigate("/training"));
  }

  /* ==================== 2A. 模型训练 · 大屏主页面 (/training/overview) ==================== */
  async function renderTrainingScreen(ctx) {
    const { state, api, navigate } = ctx;
    const [modelsRes, trnRes, updRes, cmp] = await Promise.all([
      api.get("/api/models?limit=100"),
      api.get("/api/training-runs?limit=60"),
      api.get("/api/model-updates?limit=40"),
      api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon, domain: state.activeDomain === "all" ? "renewable" : state.activeDomain }),
    ]);
    const models = modelsRes.models || [];
    const trns = trnRes.training_runs || [];
    const upds = updRes.updates || [];
    const okRate = trns.length ? (trns.filter((x) => x.status === "success").length / trns.length) * 100 : 100;
    const coveredPts = new Set(models.map((m) => m.point_id)).size;
    const covRate = state.points.length ? Math.min(100, (coveredPts / state.points.length) * 100) : 0;

    U().renderKpiStrip([
      { label: "已训模型版本", value: String(models.length), tone: "accent" },
      { label: "训练成功率", value: `${num(okRate, 1)}%`, tone: "ok" },
      { label: "滚动修正次", value: String(upds.length) },
      { label: "多模型候选", value: "4 策略 + 加权", tone: "ok" },
      { label: "气象训练源", value: "NWP + 本地微气象" },
      { label: "新能源去污", value: "未知限电上包络", tone: "accent" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: "NWP+微气象特征", path: "/data-sources/micro/overview" },
          { label: "极寒上包络去污", path: "/data-sources/history/overview" },
          { label: "4 候选策略并训", active: true, path: "/training" },
          { label: "1/RMSE 加权集成", path: "/evaluation/overview" },
        ],
        [
          { label: `训练成功率 ${num(okRate, 1)}%`, tone: "ok", live: true },
          { label: `点位覆盖 ${coveredPts}/${state.points.length}`, tone: "accent" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>4 候选模型 vs 加权集成 (${esc(state.pointName(state.selectedPoint))})</h2>
            <button type="button" class="btn btn-primary" data-go="/training">训练操作台 →</button>
          </div>
          <svg class="chart-svg" id="trnScreenCmpCols"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>训练质量与点位覆盖仪表</h2>
            <span class="pill ok">离线训练 + 滚动修正</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box"><h3>训练任务成功率</h3><svg class="chart-svg" id="trnScreenOkGauge"></svg></div>
            <div class="sub-card-box"><h3>独立点模型覆盖率</h3><svg class="chart-svg" id="trnScreenCovGauge"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>按策略分布的模型版本数</h3>
            <svg class="chart-svg" id="trnScreenStratDonut"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>各模型验证 RMSE 横向对比</h2>
            <span class="pill accent">${esc(t(`horizon.${state.activeHorizon}`))}</span>
          </div>
          <svg class="chart-svg" id="trnScreenRmseBars"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>最新模型版本榜单</h2>
            <button type="button" class="btn-link" data-go="/training">批量预训练 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>版本</th><th>预测点</th><th>策略</th><th>周期</th><th>状态</th></tr></thead>
              <tbody>
                ${models
                  .slice(0, 9)
                  .map(
                    (m) => `<tr>
                      <td class="num">${esc(m.version)}</td>
                      <td>${esc(state.pointName(m.point_id))}</td>
                      <td><b>${esc(m.model_type)}</b></td>
                      <td>${esc(t(`horizon.${m.horizon}`))}</td>
                      <td><span class="pill ${m.status === "active" ? "ok" : "danger"}">${esc(m.status)}</span></td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="5" class="empty-cell">暂无已持久化模型，进入操作台一键训练</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    const cModels = cmp.models || [];
    const ensM = cmp.ensemble || {};
    C().renderColumnChart(
      document.getElementById("trnScreenCmpCols"),
      [...cModels.map((m) => m.name.slice(0, 6)), "★加权集成"],
      [
        { label: "MAE", color: p.c1, values: [...cModels.map((m) => m.metrics?.mae || 0), ensM.metrics?.mae || 0] },
        { label: "RMSE", color: p.c2, values: [...cModels.map((m) => m.metrics?.rmse || 0), ensM.metrics?.rmse || 0] },
      ],
      { width: 640, height: 225, unit: "误差" }
    );
    C().renderGauge(document.getElementById("trnScreenOkGauge"), okRate, { unit: "%", label: "成功率", color: p.ok });
    C().renderGauge(document.getElementById("trnScreenCovGauge"), covRate, { unit: "%", label: `${coveredPts}/${state.points.length} 点`, color: p.c1 });
    C().renderDonut(document.getElementById("trnScreenStratDonut"), [
      { label: "混合岭回归", value: models.filter((m) => String(m.model_type).includes("hybrid")).length || 1, unit: "版", color: p.c1 },
      { label: "基线/相似日", value: models.filter((m) => String(m.model_type).includes("baseline") || String(m.model_type).includes("seasonal")).length || 1, unit: "版", color: p.c3 },
      { label: "非线性增强", value: models.filter((m) => String(m.model_type).includes("nonlinear")).length || 1, unit: "版", color: p.c5 },
    ], { centerLabel: "模型" });
    C().renderCompareBars(
      document.getElementById("trnScreenRmseBars"),
      [
        ...cModels.map((m) => ({ label: m.name, value: m.metrics?.rmse || 0 })),
        { label: "★ 加权平均集成", value: ensM.metrics?.rmse || 0, highlight: true },
      ],
      { width: 620, height: 195, digits: 3 }
    );

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
  }

  /* ==================== 2B. 模型训练 · 业务操作台 (/training) ==================== */
  async function renderTrainingWork(ctx) {
    const { state, api, navigate } = ctx;
    const pt = state.points.find((p) => p.id === state.selectedPoint) || state.points[0];
    const pointId = pt?.id || "P001";
    const horizon = state.activeHorizon || "day_ahead";
    const kind = pt?.domain === "weather" ? "weather" : "energy";

    const [modelsRes, trnRes, updRes] = await Promise.all([
      api.get(`/api/models?point_id=${encodeURIComponent(pointId)}&limit=60`),
      api.get("/api/training-runs?limit=40"),
      api.get("/api/model-updates?limit=30"),
    ]);
    const models = modelsRes.models || [];
    const trns = (trnRes.training_runs || []).filter((x) => !pointId || x.point_id === pointId);
    const updates = updRes.updates || [];

    U().renderKpiStrip([
      { label: "训练对象", value: `${pt?.name || pointId} (${pointId})`, tone: "accent" },
      { label: "预测周期", value: t(`horizon.${horizon}`) },
      { label: "已训模型数", value: String(models.length), tone: "ok" },
      { label: "本点训练次数", value: String(trns.length) },
      { label: "滚动修正次", value: String(updates.length) },
      { label: "数据预处理", value: kind === "weather" ? "公开NWP + 本地微气象融合" : "未知限电上包络去污", tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head">
            <h2>同预测点多模型预训练台 <span class="pill accent">${esc(pt?.name || pointId)}</span></h2>
            <div class="panel-head-actions">
              <select id="trnModeSel" class="ctrl">
                <option value="offline">离线全量训练</option>
                <option value="rolling">滚动窗口修正</option>
              </select>
              <select id="trnWinSel" class="ctrl">
                <option value="96">窗口 96点 (1天)</option>
                <option value="288">窗口 288点 (3天)</option>
                <option value="672" selected>窗口 672点 (7天)</option>
              </select>
              <button type="button" class="btn btn-primary" id="startMultiTrainBtn">⚡ 训练所选多模型</button>
            </div>
          </div>
          <div class="preset-chips" id="trnStratList">
            ${SINGLE_STRATEGIES.map((s) => `<label class="chip-btn active"><input type="checkbox" value="${s.id}" checked style="margin-right:4px;vertical-align:middle">${esc(s.name)}</label>`).join("")}
            <button type="button" class="btn-link" style="margin-left:auto" id="trnGoDsBtn">⚙ 调整${kind === "weather" ? "本地微气象" : "历史数据去污"}定义 →</button>
          </div>
        </section>

        <div class="split-main-side">
          <section class="panel">
            <div class="panel-head">
              <h2>已训练模型版本库 (${models.length})</h2>
              <span class="pill ok">同点位多模型独立存档</span>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>版本</th><th>模型策略</th><th>周期</th><th class="num">样本</th><th class="num">验证 MAE</th><th>训练时间</th><th>状态</th></tr></thead>
                <tbody>
                  ${models
                    .map((m) => {
                      const mv = Object.values(m.metrics || {}).find((v) => v && typeof v.mae === "number");
                      return `<tr>
                        <td class="num">${esc(m.version)}</td>
                        <td><b>${esc(m.model_name || m.model_type)}</b></td>
                        <td>${esc(t(`horizon.${m.horizon}`))}</td>
                        <td class="num">${mv?.sample_count ?? "—"}</td>
                        <td class="num">${mv?.mae != null ? num(mv.mae, 3) : "—"}</td>
                        <td class="num">${U().fmtTs(m.updated_at)}</td>
                        <td><span class="pill ${m.status === "active" ? "ok" : "danger"}">${esc(m.status)}</span></td>
                      </tr>`;
                    })
                    .join("") || `<tr><td colspan="7" class="empty-cell">点击上方「训练所选多模型」为该预测点构建多模型库</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>多模型验证 MAE 对比 & 滚动修正记录</h2>
              <button type="button" class="btn" id="quickRollBtn">↻ 快速滚动修正</button>
            </div>
            <div class="sub-card-box" style="flex:0 0 165px;margin-bottom:6px">
              <h3>模型库验证集 MAE 横向对比</h3>
              <svg class="chart-svg" id="trnMaeBars"></svg>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>时间</th><th>预测点</th><th>周期</th><th class="num">窗口</th><th>状态</th></tr></thead>
                <tbody>
                  ${updates
                    .slice(0, 14)
                    .map(
                      (u) => `<tr>
                        <td class="num">${U().fmtTs(u.created_at)}</td>
                        <td>${esc(state.pointName(u.point_id))}</td>
                        <td>${esc(t(`horizon.${u.horizon}`))}</td>
                        <td class="num">${u.window_size ?? "—"}</td>
                        <td>${U().statusPill(u.status)}</td>
                      </tr>`
                    )
                    .join("") || `<tr><td colspan="5" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    const barItems = models.slice(0, 6).map((m) => {
      const mv = Object.values(m.metrics || {}).find((v) => v && typeof v.mae === "number");
      return { label: m.model_type || m.version, value: mv?.mae || 0 };
    });
    C().renderCompareBars(document.getElementById("trnMaeBars"), barItems, { width: 440, height: 140, digits: 3 });

    document.getElementById("trnGoDsBtn")?.addEventListener("click", () => navigate(kind === "weather" ? "/data-sources/micro" : "/data-sources/history"));
    document.getElementById("startMultiTrainBtn").addEventListener("click", async (e) => {
      const strats = [...document.querySelectorAll("#trnStratList input:checked")].map((i) => i.value);
      if (!strats.length) { ctx.toast("请至少选择一种模型", "error"); return; }
      const mode = document.getElementById("trnModeSel").value;
      const win = Number(document.getElementById("trnWinSel").value || 672);
      e.currentTarget.disabled = true;
      try {
        for (const strat of strats) {
          await api.post("/api/train", { point_id: pointId, target_kind: kind, horizon, mode, window_size: win, strategy: strat });
        }
        ctx.toast(`已完成 ${pt?.name || pointId} 的 ${strats.length} 种模型训练`, "ok");
        await ctx.reloadMeta();
        await renderTrainingWork(ctx);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    document.getElementById("quickRollBtn").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        const win = Number(document.getElementById("trnWinSel").value || 672);
        await api.post("/api/model-update", { point_id: pointId, target_kind: kind, horizon, window_size: win, strategy: "hybrid_ridge" });
        ctx.toast("滚动修正完成", "ok");
        await renderTrainingWork(ctx);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
  }

  /* ==================== 3A. 算法启动 · 大屏主页面 (/launch/overview) ==================== */
  async function renderLaunchScreen(ctx) {
    const { state, api, navigate, refresh } = ctx;
    const [runsRes, schRes, ov] = await Promise.all([
      api.get("/api/runs?limit=120"),
      api.get("/api/schedules"),
      api.get(`/api/overview?scope=system&domain=all&point_id=${encodeURIComponent(state.selectedPoint)}`),
    ]);
    const runs = runsRes.runs || [];
    const schedules = schRes.schedules || [];
    const okCnt = runs.filter((r) => r.status === "success").length;
    const okRate = runs.length ? (okCnt / runs.length) * 100 : 100;
    const schOnRate = schedules.length ? (schedules.filter((s) => s.enabled).length / schedules.length) * 100 : 100;

    U().renderKpiStrip([
      { label: "累计启动次数", value: String(runs.length), tone: "accent" },
      { label: "任务成功率", value: `${num(okRate, 1)}%`, tone: "ok" },
      { label: "自动调度启用", value: `${schedules.filter((s) => s.enabled).length}/${schedules.length}`, tone: "ok" },
      { label: "周前就绪", value: ov.modules?.week_ahead?.run_id ? "已就绪" : "待启动", tone: "accent" },
      { label: "日前就绪", value: ov.modules?.day_ahead?.run_id ? "已就绪" : "待启动", tone: "ok" },
      { label: "日内就绪", value: ov.modules?.intraday?.run_id ? "已就绪" : "待启动", tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: "极地 NWP 同步", path: "/data-sources/nwp/overview" },
          { label: "气象 MOS 修正", path: "/data-sources/micro/overview" },
          { label: "源荷并行推理发射", active: true, path: "/launch" },
          { label: "15min 调度入库", path: "/realtime-monitor/overview" },
        ],
        [
          { label: `任务成功率 ${num(okRate, 1)}%`, tone: "ok", live: true },
          { label: `自动调度 ${schedules.filter((s) => s.enabled).length}/${schedules.length}`, tone: "accent" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>四尺度调度预测执行频次统计</h2>
            <div class="panel-head-actions">
              <button type="button" class="btn" id="launchScreenAllBtn">⚡ 立即启动</button>
              <button type="button" class="btn btn-primary" data-go="/launch">启动操作台 →</button>
            </div>
          </div>
          <svg class="chart-svg" id="launchScreenCols"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>调度任务可靠性监控</h2>
            <span class="pill ok">多线程并行引擎</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box"><h3>任务执行成功率</h3><svg class="chart-svg" id="launchScreenOkGauge"></svg></div>
            <div class="sub-card-box"><h3>自动调度在线率</h3><svg class="chart-svg" id="launchScreenSchGauge"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>触发来源构成</h3>
            <svg class="chart-svg" id="launchScreenTrigDonut"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三大调度周期发布态势</h2>
            <span class="pill accent">15 min 标准对齐</span>
          </div>
          <div class="module-cards-3">
            ${[
              { k: "week_ahead", title: "周前调度 (7d)", color: "var(--chart-c1)" },
              { k: "day_ahead", title: "日前调度 (24h)", color: "var(--chart-c3)" },
              { k: "intraday", title: "日内调度 (4h/1h)", color: "var(--chart-c2)" },
            ]
              .map((m) => {
                const md = ov.modules?.[m.k] || {};
                const ms = md.summary || {};
                return `<article class="drill-card" data-go="/launch">
                  <div class="drill-card-head"><strong>${m.title}</strong><span class="pill ok">${md.run_count || 0} 次</span></div>
                  <div class="drill-metrics">
                    <div class="drill-metric"><span>最新运行</span><b>${md.run_id ? esc(md.run_id.slice(-7)) : "—"}</b></div>
                    <div class="drill-metric"><span>输出点数</span><b>${ms.count ?? 0}</b></div>
                    <div class="drill-metric"><span>新能源峰</span><b>${num(ms.peak_renewable_kw, 0)} kW</b></div>
                    <div class="drill-metric"><span>负荷峰值</span><b>${num(ms.peak_load_kw, 0)} kW</b></div>
                  </div>
                  ${C().sparklineSvg((ov.series || []).slice(0, 24).map((r) => r.renewable_power_kw), m.color)}
                </article>`;
              })
              .join("")}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>自动定时任务队列</h2>
            <button type="button" class="btn-link" data-go="/launch">管理定时任务 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>任务名</th><th>周期</th><th class="num">频率</th><th>状态</th></tr></thead>
              <tbody>
                ${schedules
                  .map(
                    (s) => `<tr>
                      <td><b>${esc(s.name)}</b></td>
                      <td>${esc(t(`horizon.${s.horizon}`))}</td>
                      <td class="num">${s.cadence_minutes}m</td>
                      <td><span class="pill ${s.enabled ? "ok" : "danger"}">${esc(t(s.enabled ? "status.enabled" : "status.disabled"))}</span></td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    const hKeys = ["week_ahead", "day_ahead", "ultrashort", "hour_ahead"];
    C().renderColumnChart(
      document.getElementById("launchScreenCols"),
      ["周前 7d", "日前 24h", "日内 4h", "小时前 1h"],
      [
        { label: "成功", color: p.ok, values: hKeys.map((h) => runs.filter((r) => r.horizon === h && r.status === "success").length) },
        { label: "其他", color: p.warn, values: hKeys.map((h) => runs.filter((r) => r.horizon === h && r.status !== "success").length) },
      ],
      { width: 640, height: 225, stacked: true, unit: "次" }
    );
    C().renderGauge(document.getElementById("launchScreenOkGauge"), okRate, { unit: "%", label: "成功率", color: p.ok });
    C().renderGauge(document.getElementById("launchScreenSchGauge"), schOnRate, { unit: "%", label: "在线率", color: p.c1 });
    C().renderDonut(document.getElementById("launchScreenTrigDonut"), [
      { label: "人工", value: runs.filter((r) => r.trigger_type === "manual").length, unit: "次", color: p.c1 },
      { label: "定时", value: runs.filter((r) => r.trigger_type === "scheduled").length, unit: "次", color: p.c3 },
      { label: "基线/API", value: runs.filter((r) => r.trigger_type === "seed" || r.trigger_type === "api").length, unit: "次", color: p.c5 },
    ], { centerLabel: "触发" });

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    document.getElementById("launchScreenAllBtn").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", { point_ids: [state.selectedPoint], horizon: state.activeHorizon, kind: "combined", trigger: "manual" });
        ctx.toast("已触发调度预测", "ok");
        await refresh();
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
  }

  /* ==================== 3B. 算法启动 · 业务操作台 (/launch) ==================== */
  async function renderLaunchWork(ctx) {
    const { state, api, navigate } = ctx;
    const horizon = state.activeHorizon || "day_ahead";
    const enabledPts = state.pointsForDomain(state.activeDomain || "all").filter((p) => p.enabled);
    const [runsRes, schRes] = await Promise.all([api.get("/api/runs?limit=50"), api.get("/api/schedules")]);
    const runs = runsRes.runs || [];
    const schedules = schRes.schedules || [];
    const okRate = runs.length ? (runs.filter((r) => r.status === "success").length / runs.length) * 100 : 100;

    U().renderKpiStrip([
      { label: "当前周期", value: t(`horizon.${horizon}`), tone: "accent" },
      { label: "可启动点位", value: String(enabledPts.length) },
      { label: "近期运行", value: String(runs.length) },
      { label: "执行成功率", value: `${num(okRate, 1)}%`, tone: "ok" },
      { label: "自动定时任务", value: `${schedules.filter((s) => s.enabled).length}/${schedules.length}` },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head">
            <h2>预测算法启动与调度发布台</h2>
            <div class="panel-head-actions">
              <div class="preset-chips">
                <button type="button" class="chip-btn" data-pick="all">全选</button>
                <button type="button" class="chip-btn" data-pick="weather">气象点</button>
                <button type="button" class="chip-btn" data-pick="grid">全网</button>
                <button type="button" class="chip-btn" data-pick="group">组合</button>
                <button type="button" class="chip-btn" data-pick="unit">单机</button>
                <button type="button" class="chip-btn" data-pick="none">清空</button>
              </div>
              <select id="launchModeSel" class="ctrl">
                <option value="ensemble" selected>多模型加权平均集成输出</option>
                <option value="single">单模型快速预测</option>
              </select>
              <select id="launchDelaySel" class="ctrl">
                <option value="now">立即启动</option>
                <option value="15m">预约 +15 分钟</option>
                <option value="60m">预约 +1 小时</option>
              </select>
              <button type="button" class="btn" id="launchSyncNwpBtn">⚡ 同步多源 NWP</button>
              <button type="button" class="btn btn-primary" id="launchExecBtn">▶ 启动所选点预测</button>
            </div>
          </div>

          <div class="check-grid" id="launchGrid">
            ${enabledPts
              .map(
                (pt, i) => `<label class="check-tile ${i < 3 ? "is-checked" : ""}" data-dom="${esc(pt.domain)}" data-sc="${esc(pt.scope_level)}">
                  <input type="checkbox" value="${esc(pt.id)}" ${i < 3 ? "checked" : ""}>
                  <span class="tile-text">
                    <b>${esc(pt.name)}</b>
                    <small>${esc(pt.id)} · ${esc(t(`domain.${pt.domain || "mixed"}`))} · ${esc(t(`scope.${pt.scope_level || "grid"}`))}</small>
                  </span>
                </label>`
              )
              .join("")}
          </div>

          <div class="exec-steps" id="launchSteps">
            <div class="exec-step" data-s="1"><span class="step-no">1</span><span>气象预测输入就绪</span></div>
            <div class="exec-step" data-s="2"><span class="step-no">2</span><span>多模型并行推理计算</span></div>
            <div class="exec-step" data-s="3"><span class="step-no">3</span><span>加权平均集成落库</span></div>
            <div class="exec-step" data-s="4"><span class="step-no">4</span><span>调度输入与评价同步</span></div>
          </div>
        </section>

        <div class="split-main-side">
          <section class="panel">
            <div class="panel-head">
              <h2>近期启动记录 (${runs.length})</h2>
              <button type="button" class="btn-link" id="goLogsBtn">全部运行日志 →</button>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>运行编号</th><th>预测点</th><th>周期</th><th>类型</th><th>时间</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  ${runs
                    .slice(0, 18)
                    .map(
                      (r) => `<tr>
                        <td class="num">${esc(r.run_id)}</td>
                        <td>${esc(state.pointName(r.point_id))}</td>
                        <td>${esc(t(`horizon.${r.horizon}`))}</td>
                        <td>${esc(r.forecast_kind)}</td>
                        <td class="num">${U().fmtTs(r.started_at)}</td>
                        <td>${U().statusPill(r.status)}</td>
                        <td>
                          <button type="button" class="btn-link" data-watch-pt="${esc(r.point_id)}">实时监视</button>
                          ${r.status === "failed" ? `<button type="button" class="btn-link" data-retry="${esc(r.run_id)}">重试</button>` : ""}
                        </td>
                      </tr>`
                    )
                    .join("") || `<tr><td colspan="7" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>自动定时调度任务</h2>
              <button type="button" class="btn btn-primary" id="addSchBtn">＋ 新增定时</button>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>任务名</th><th>周期</th><th class="num">频率</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  ${schedules
                    .map(
                      (s) => `<tr>
                        <td><b>${esc(s.name)}</b></td>
                        <td>${esc(t(`horizon.${s.horizon}`))}</td>
                        <td class="num">${s.cadence_minutes}m</td>
                        <td><span class="pill ${s.enabled ? "ok" : "danger"}">${esc(t(s.enabled ? "status.enabled" : "status.disabled"))}</span></td>
                        <td><button type="button" class="btn-link danger" data-del-sch="${esc(s.schedule_id)}" data-sch-name="${esc(s.name)}">删除</button></td>
                      </tr>`
                    )
                    .join("") || `<tr><td colspan="5" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    const grid = document.getElementById("launchGrid");
    grid.querySelectorAll("input[type=checkbox]").forEach((cb) => cb.addEventListener("change", () => cb.closest(".check-tile").classList.toggle("is-checked", cb.checked)));
    stage.querySelectorAll("[data-pick]").forEach((btn) => btn.addEventListener("click", () => {
      const p = btn.dataset.pick;
      grid.querySelectorAll(".check-tile").forEach((tile) => {
        const cb = tile.querySelector("input");
        cb.checked = p === "all" ? true : p === "none" ? false : p === "weather" ? tile.dataset.dom === "weather" : tile.dataset.sc === p;
        tile.classList.toggle("is-checked", cb.checked);
      });
    }));

    const setStep = (n) => stage.querySelectorAll("#launchSteps .exec-step").forEach((el) => {
      const idx = Number(el.dataset.s);
      el.classList.toggle("done", idx < n);
      el.classList.toggle("active", idx === n);
    });

    document.getElementById("launchSyncNwpBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        const res = await api.post("/api/nwp-fetch", { point_id: "P008", horizon, mode: "forecast" });
        const cnt = (res.live_sources || []).length;
        ctx.toast(cnt > 0 ? `已在线同步 ${cnt} 个 NWP 信源` : "已刷新本地多源 NWP 缓存", "ok");
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });

    document.getElementById("launchExecBtn").addEventListener("click", async (e) => {
      const checked = [...grid.querySelectorAll("input:checked")].map((i) => i.value);
      if (!checked.length) { ctx.toast("请至少选择一个预测点", "error"); return; }
      const mode = document.getElementById("launchModeSel").value;
      const delay = document.getElementById("launchDelaySel").value;
      const scheduledAt = delay === "now" ? null : new Date(Date.now() + (delay === "15m" ? 15 : 60) * 60000).toISOString();
      e.currentTarget.disabled = true;
      setStep(1);
      try {
        setStep(2);
        if (mode === "ensemble" && !scheduledAt) {
          for (const pid of checked) {
            const pt = state.points.find((x) => x.id === pid);
            await api.post("/api/ensemble/compare", { point_id: pid, horizon, domain: domainOfPoint(pt), publish_ensemble: true });
          }
          setStep(4);
          ctx.toast(`已完成 ${checked.length} 个独立点的多模型加权平均预测发布`, "ok");
        } else {
          await api.post("/api/run", { point_ids: checked, horizon, kind: "combined", trigger: scheduledAt ? "scheduled" : "manual", scheduled_at: scheduledAt });
          setStep(4);
          ctx.toast(scheduledAt ? "已加入预约调度队列" : `已完成 ${checked.length} 个点位预测`, "ok");
        }
        setTimeout(() => renderLaunchWork(ctx), 300);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });

    document.getElementById("goLogsBtn").addEventListener("click", () => navigate("/logs"));
    stage.querySelectorAll("[data-watch-pt]").forEach((b) => b.addEventListener("click", () => { state.selectedPoint = b.dataset.watchPt; navigate("/realtime-monitor"); }));
    stage.querySelectorAll("[data-retry]").forEach((b) => b.addEventListener("click", async () => {
      await api.post("/api/run/retry", { run_id: b.dataset.retry });
      ctx.toast("重试执行完成", "ok");
      await renderLaunchWork(ctx);
    }));
    document.getElementById("addSchBtn").addEventListener("click", () => ctx.openScheduleModal(horizon, "combined", enabledPts, () => renderLaunchWork(ctx)));
    stage.querySelectorAll("[data-del-sch]").forEach((b) => b.addEventListener("click", () => {
      ctx.confirmDanger(t("modal.confirmDeleteTitle"), t("modal.confirmDeleteSchedule", { name: b.dataset.schName }), async () => {
        await api.post("/api/schedules/delete", { schedule_id: b.dataset.delSch });
        ctx.toast("已删除定时任务", "ok");
        await renderLaunchWork(ctx);
      });
    }));
  }

  window.ForecastModelingViews = {
    renderPointsScreen,
    renderPointsWork,
    renderTrainingScreen,
    renderTrainingWork,
    renderLaunchScreen,
    renderLaunchWork,
  };
})();
