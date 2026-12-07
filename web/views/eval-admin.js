/* 预测评价（大屏 + 多模型定权集成操作台）、系统参数配置与运行日志审计模块 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const Q = () => window.ForecastQuery;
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
    { id: "gbdt_tree", name: "梯度提升树 (GBDT)" },
  ];

  function domainOfPoint(pt) {
    if (!pt) return "renewable";
    if (pt.domain === "weather") return "weather";
    if (pt.domain === "load") return "load";
    return "renewable";
  }

  /* ==================== 1. 预测评价 · 大屏主页面 (/evaluation/overview) ==================== */
  async function renderEvaluationScreen(ctx) {
    const { state, api, navigate } = ctx;
    const pt = state.points.find((x) => x.id === state.selectedPoint) || state.points[0];
    const domain = domainOfPoint(pt);
    const [cmp, evalRes] = await Promise.all([
      api.post("/api/ensemble/compare", { point_id: pt.id, horizon: state.activeHorizon, domain }),
      api.get("/api/evaluations?limit=50"),
    ]);
    const models = cmp.models || [];
    const ens = cmp.ensemble || {};
    const em = ens.metrics || {};
    const evals = evalRes.evaluations || [];

    U().renderKpiStrip([
      { label: "评价主点", value: pt.name, tone: "accent" },
      { label: "加权平均 MAE", value: num(em.mae, 3), tone: "ok" },
      { label: "加权平均 RMSE", value: num(em.rmse, 3) },
      { label: "决定系数 R²", value: num(em.r2, 3), tone: "ok" },
      { label: "集成合格率", value: `${num(em.pass_rate, 1)}%`, tone: "ok" },
      { label: "参与集成模型", value: `${models.length} 种` },
      { label: "评价总记录", value: String(evals.length) },
    ]);

    const bestSingleRmse = models.length ? Math.min(...models.map((m) => Number(m.metrics?.rmse || Infinity))) : null;
    const ensGain = bestSingleRmse && Number.isFinite(bestSingleRmse) && em.rmse ? ((1 - em.rmse / bestSingleRmse) * 100) : null;

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: `${models.length} 候选模型同场竞技`, path: "/training/overview" },
          { label: "极地误差诊断矩阵", path: "/evaluation" },
          { label: "1/RMSE 动态定权集成", active: true, path: "/evaluation" },
          { label: "最优曲线调度发布", path: "/home" },
        ],
        [
          { label: ensGain != null ? `集成较最优单模 RMSE ${ensGain >= 0 ? "-" : "+"}${num(Math.abs(ensGain), 1)}%` : "多模加权集成", tone: "ok", live: true },
          { label: `R² ${num(em.r2, 3)} · 合格 ${num(em.pass_rate, 1)}%`, tone: "accent" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>多模型横向对比 & 加权平均集成</h2>
            <button type="button" class="btn btn-primary" data-go="/evaluation">定权与滚动修正 →</button>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="evScrLegend"></div>
              <span class="chart-readout" id="evScrReadout">—</span>
            </div>
            <svg class="chart-svg" id="evScrMainChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>集成合格率 & 相关性散点诊断</h2>
            <span class="pill ok">y = x 基准</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box" style="flex:0.75 1 0">
              <h3>集成调度合格率</h3>
              <svg class="chart-svg" id="evScrPassGauge"></svg>
            </div>
            <div class="sub-card-box" style="flex:1.25 1 0">
              <h3>预测 vs 实测散点图</h3>
              <svg class="chart-svg" id="evScrScatter"></svg>
            </div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:0.9 1 0">
            <h3>验证窗口正负残差分布</h3>
            <svg class="chart-svg" id="evScrResidual"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>单模型 vs 加权平均 RMSE 对比</h2>
            <span class="pill accent">自动 1/RMSE 权重</span>
          </div>
          <svg class="chart-svg" id="evScrBars"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>多模型权重与误差排行</h2>
            <button type="button" class="btn-link" data-go="/evaluation">调节权重并发布 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>模型</th><th class="num">权重</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">R²</th><th class="num">合格率</th></tr></thead>
              <tbody>
                ${models
                  .map(
                    (m) => `<tr>
                      <td><b>${esc(m.name)}</b></td>
                      <td class="num">${num(m.weight * 100, 0)}%</td>
                      <td class="num">${num(m.metrics?.mae, 3)}</td>
                      <td class="num">${num(m.metrics?.rmse, 3)}</td>
                      <td class="num">${num(m.metrics?.r2, 3)}</td>
                      <td class="num">${num(m.metrics?.pass_rate, 1)}%</td>
                    </tr>`
                  )
                  .join("")}
                <tr class="selected">
                  <td><b>★ 多模型加权平均集成</b></td>
                  <td class="num"><b>100%</b></td>
                  <td class="num"><b>${num(em.mae, 3)}</b></td>
                  <td class="num"><b>${num(em.rmse, 3)}</b></td>
                  <td class="num"><b>${num(em.r2, 3)}</b></td>
                  <td class="num"><b>${num(em.pass_rate, 1)}%</b></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    const target = cmp.primary_target;
    const mColors = [p.c1, p.c5, p.c2, p.c6, p.c3];
    const merged = (ens.series || []).map((row, idx) => {
      const it = { timestamp: row.timestamp, ensemble: row[target], p10: row[`${target}_p10`], p90: row[`${target}_p90`] };
      models.forEach((m) => { it[m.strategy] = m.series?.[idx]?.[target]; });
      return it;
    });
    const specs = [
      ...models.map((m, i) => ({ key: m.strategy, label: m.name, unit: "", color: mColors[i % mColors.length], dashed: true, width: 1.5 })),
      { key: "ensemble", label: "★ 加权平均集成", unit: "", color: p.ok, width: 2.8, area: true },
    ];
    document.getElementById("evScrLegend").innerHTML =
      specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`).join("") +
      `<span class="chart-legend-item"><i class="legend-swatch" style="background:${p.ok};opacity:0.28"></i>P10–P90 置信带</span>`;
    C().renderLineChart(document.getElementById("evScrMainChart"), merged, specs, {
      width: 900,
      height: 245,
      band: { lowerKey: "p10", upperKey: "p90", color: p.ok, label: "P10–P90" },
      readoutEl: document.getElementById("evScrReadout"),
    });
    C().renderGauge(document.getElementById("evScrPassGauge"), em.pass_rate ?? null, { unit: "%", label: "合格率", color: p.ok });
    C().renderScatterChart(document.getElementById("evScrScatter"), cmp.validation_scatter || [], { width: 320, height: 145 });
    C().renderResidualBarChart(document.getElementById("evScrResidual"), cmp.validation_scatter || [], { width: 460, height: 115 });
    C().renderCompareBars(document.getElementById("evScrBars"), [
      ...models.map((m) => ({ label: m.name, value: m.metrics?.rmse || 0 })),
      { label: "★ 加权平均集成", value: em.rmse || 0, highlight: true },
    ], { width: 620, height: 195, digits: 3 });

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
  }

  /* ==================== 2. 预测评价 · 多模型定权集成操作台 (/evaluation) ==================== */
  async function renderEvaluationWork(ctx) {
    const { state, api } = ctx;
    const domain = ctx.domain || state.activeDomain || "renewable";
    const domPts = state.pointsForDomain(domain);
    const pt0 = domPts.find((p) => p.id === state.selectedPoint) || domPts[0] || state.points[0];
    state.selectedPoint = pt0?.id || (domain === "weather" ? "P008" : "P001");
    const nowD = new Date();
    const fallbackDay = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, "0")}-${String(nowD.getDate()).padStart(2, "0")}`;
    if (!state.evalDate) state.evalDate = fallbackDay;

    const domMeta = ctx.domainMeta || state.domainMeta(domain);
    const searchKey = `eval:${domain}`;
    const prevKw = state._treeSearchByKey?.[searchKey] || "";
    const PT = () => window.ForecastPointTree;

    const TARGET_META_MAP = {
      wind_speed_mps: { id: "wind_speed_mps", label: "风速", unit: "m/s" },
      temperature_c: { id: "temperature_c", label: "气温", unit: "°C" },
      solar_radiation_wm2: { id: "solar_radiation_wm2", label: "辐射", unit: "W/m²" },
      pv_power_kw: { id: "pv_power_kw", label: "光伏", unit: "kW" },
      wind_power_kw: { id: "wind_power_kw", label: "风电", unit: "kW" },
      load_kw: { id: "load_kw", label: "负荷", unit: "kW" },
    };
    const DOMAIN_TARGETS =
      domain === "weather"
        ? [TARGET_META_MAP.wind_speed_mps, TARGET_META_MAP.temperature_c, TARGET_META_MAP.solar_radiation_wm2]
        : domain === "renewable"
        ? [TARGET_META_MAP.wind_power_kw, TARGET_META_MAP.pv_power_kw]
        : [TARGET_META_MAP.load_kw];
    let activeTarget = DOMAIN_TARGETS[0].id;

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="points-workspace" id="evalWorkspace">
        ${PT().renderSingleSelectTreeShell({
          idPrefix: "eval",
          domain,
          domainMeta: domMeta,
          points: domPts,
          selectedId: state.selectedPoint,
          keyword: prevKw,
        })}
        <div class="points-main-col">
          <div class="dash-grid-sub">
            <section class="panel">
              <div class="panel-head" style="flex-wrap:nowrap;gap:4px">
                <h2 id="evalMainTitle" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0">${esc(state.selectedPoint)} · 对比</h2>
                <div class="panel-head-actions" style="flex-wrap:nowrap;gap:4px;flex-shrink:0">
                  ${domain === "weather" ? `<select id="evalLocalCalSel" class="ctrl" style="width:98px" aria-label="本地微气象校准">
                    <option value="auto">校准: 默认</option>
                    <option value="1">校准: 启用</option>
                    <option value="0">校准: 关闭</option>
                  </select>` : ""}
                  <div class="seg-group" id="evalTargetSeg" style="flex-shrink:0;${DOMAIN_TARGETS.length <= 1 ? "display:none" : ""}">${DOMAIN_TARGETS.map((tm) => `<button type="button" class="seg-btn ${tm.id === activeTarget ? "active" : ""}" data-eval-target="${tm.id}">${esc(tm.label)}</button>`).join("")}</div>
                  <button type="button" class="chip-btn active" id="evalBandBtn" style="white-space:nowrap;flex-shrink:0" title="显隐 P10–P90 概率置信带">P10-90</button>
                  <div class="seg-group" id="evalModeSeg" style="flex-shrink:0">
                    <button type="button" class="seg-btn active" data-em="curves">曲线</button>
                    <button type="button" class="seg-btn" data-em="rmse">RMSE</button>
                    <button type="button" class="seg-btn" data-em="mae">MAE</button>
                  </div>
                </div>
              </div>
              <div class="chart-wrap">
                <div class="chart-legend">
                  <div class="chart-legend-items" id="evalLegend"></div>
                  <span class="chart-readout" id="evalReadout">—</span>
                </div>
                <svg class="chart-svg" id="evalMainSvg"></svg>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <div style="display:inline-flex;align-items:center;gap:5px;min-width:0">
                  <h2>误差与权重</h2>
                  <span class="pill" id="evalSeasonPill" hidden></span>
                </div>
                <div class="panel-head-actions" style="flex-wrap:nowrap">
                  <button type="button" class="btn" id="evalAutoWBtn">自动定权</button>
                  <button type="button" class="btn" id="evalApplyWBtn">应用</button>
                  <button type="button" class="btn btn-primary" id="evalPublishBtn">★ 发布集成</button>
                </div>
              </div>
              <div class="table-wrap" style="flex:1 1 0">
                <table class="data-table">
                  <thead><tr><th>模型策略</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">R²</th><th class="num">合格率</th><th class="num">权重</th></tr></thead>
                  <tbody id="evalModelsTbody"></tbody>
                </table>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2>误差诊断与合格率</h2>
                <div class="seg-group" id="evalDiagSeg">
                  <button type="button" class="seg-btn active" data-dg="scatter">散点图</button>
                  <button type="button" class="seg-btn" data-dg="residual">残差图</button>
                </div>
              </div>
              <div class="visual-row-2" style="flex:1 1 auto">
                <div class="sub-card-box" style="flex:1.45 1 0">
                  <h3 id="evalDiagTitle">预测 vs 实测相关性 (y=x)</h3>
                  <svg class="chart-svg" id="evalDiagSvg"></svg>
                </div>
                <div class="sub-card-box" style="flex:0.65 1 0">
                  <h3><span>集成合格率</span><span class="num" id="evalGaugeR2">R² —</span></h3>
                  <svg class="chart-svg" id="evalGaugeSvg"></svg>
                </div>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2>评价记录</h2>
                <div class="panel-head-actions">
                  <button type="button" class="btn" id="evalPendingBtn">刷新待评</button>
                </div>
              </div>
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>运行编号</th><th>周期</th><th class="num">样本</th><th class="num">MAE</th><th class="num">合格率</th><th>状态</th><th>操作</th></tr></thead>
                  <tbody id="evalHistoryTbody"></tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;

    let ensembleData = { models: [], ensemble: { metrics: {}, series: [] }, has_data: false };
    let chartMode = "curves";
    let diagMode = "scatter";
    let showBand = true;
    let evalLoadSeq = 0;

    function draw() {
      const p = C().palette();
      const models = ensembleData.models || [];
      const ens = ensembleData.ensemble || {};
      const hasData = Boolean(ensembleData.has_data && models.length);
      const availMax = ensembleData.available_date_range?.obs_max_date || ensembleData.available_date_range?.max_date || "";
      const evalDate = state.evalDate || fallbackDay;
      const horizon = state.activeHorizon || "day_ahead";
      const availTargets = Array.isArray(ensembleData.targets) && ensembleData.targets.length
        ? ensembleData.targets.filter((tid) => TARGET_META_MAP[tid])
        : DOMAIN_TARGETS.map((x) => x.id);
      if (!availTargets.includes(activeTarget)) activeTarget = availTargets[0] || DOMAIN_TARGETS[0].id;
      const targetSeg = document.getElementById("evalTargetSeg");
      if (targetSeg) {
        if (availTargets.length > 1) {
          targetSeg.style.display = "";
          targetSeg.innerHTML = availTargets
            .map((tid) => {
              const tm = TARGET_META_MAP[tid] || { id: tid, label: tid };
              return `<button type="button" class="seg-btn ${tid === activeTarget ? "active" : ""}" data-eval-target="${tid}">${esc(tm.label)}</button>`;
            })
            .join("");
          targetSeg.querySelectorAll("[data-eval-target]").forEach((b) =>
            b.addEventListener("click", () => {
              activeTarget = b.dataset.evalTarget;
              draw();
            })
          );
        } else {
          targetSeg.style.display = "none";
        }
      }
      const primaryTarget = availTargets.includes(activeTarget)
        ? activeTarget
        : (ensembleData.primary_target || (domain === "load" ? "load_kw" : "wind_power_kw"));
      const targetMeta = TARGET_META_MAP[primaryTarget] || null;
      const targetUnit = targetMeta ? targetMeta.unit : "kW";
      const targetMetricsOf = (metObj) => {
        if (!metObj) return {};
        if (metObj.by_target && metObj.by_target[primaryTarget]) {
          return metObj.by_target[primaryTarget];
        }
        return metObj;
      };
      const em = targetMetricsOf(ens.metrics || {});
      const mColors = [p.c1, p.c5, p.c2, p.c6, p.c3];

      U().renderKpiStrip([
        { label: "MAE", value: num(em.mae, 3), unit: targetUnit, tone: "ok" },
        { label: "RMSE", value: num(em.rmse, 3), unit: targetUnit },
        { label: "R²", value: em.r2 != null ? num(em.r2, 3) : "—", tone: "ok" },
        { label: "合格率", value: em.pass_rate != null ? `${num(em.pass_rate, 1)}%` : "—", tone: "ok" },
        { label: t("metric.coverage"), value: em.picp_80 != null ? `${num(em.picp_80, 1)}%` : "—", tone: "accent" },
      ]);
      const r2Lbl = document.getElementById("evalGaugeR2");
      if (r2Lbl) r2Lbl.textContent = `R² ${num(em.r2, 3)}`;
      const titleEl = document.getElementById("evalMainTitle");
      const ph = ensembleData.polar_season_phase;
      const phLbl = ph === "polar_day" ? t("season.polar_day") : ph === "polar_night" ? t("season.polar_night") : ph === "transition" ? t("season.transition") : "";
      if (titleEl) {
        titleEl.textContent = targetMeta ? `${state.selectedPoint} · ${targetMeta.label}` : `${state.selectedPoint} · 对比`;
        titleEl.title = `${state.selectedPoint}${targetMeta ? ` · ${targetMeta.label} (${targetMeta.unit})` : ""}${phLbl ? ` · ${phLbl}` : ""}`;
      }
      const evSeasonPill = document.getElementById("evalSeasonPill");
      if (evSeasonPill) {
        if (phLbl) {
          evSeasonPill.className = `pill ${ph === "polar_day" ? "warn" : ph === "polar_night" ? "accent" : ""}`.trim();
          evSeasonPill.textContent = phLbl;
          evSeasonPill.hidden = false;
        } else {
          evSeasonPill.hidden = true;
        }
      }

      const autoBtn = document.getElementById("evalAutoWBtn");
      const applyBtn = document.getElementById("evalApplyWBtn");
      const pubBtn = document.getElementById("evalPublishBtn");
      if (autoBtn) autoBtn.disabled = !hasData;
      if (applyBtn) applyBtn.disabled = !hasData;
      if (pubBtn) pubBtn.disabled = !hasData;

      const tbodyEl = document.getElementById("evalModelsTbody");
      if (tbodyEl) {
        if (!hasData) {
          tbodyEl.innerHTML = `<tr><td colspan="6" class="empty-cell">
            <span>数据库在 ${esc(evalDate)} 暂无可验证实测数据</span>
            ${availMax ? ` <button type="button" class="btn-link" id="evalJumpDbBtn" style="margin-left:8px">库内最新 ${esc(availMax)} →</button>` : ""}
          </td></tr>`;
          document.getElementById("evalJumpDbBtn")?.addEventListener("click", () => {
            state.evalDate = availMax;
            const dateInp = document.getElementById("ctxEvalDate");
            if (dateInp) dateInp.value = availMax;
            refreshEvalData();
          });
        } else {
          tbodyEl.innerHTML =
            models
              .map((m) => {
                const mm = targetMetricsOf(m.metrics);
                return `<tr title="BIAS ${num(mm.bias, 3)} ${esc(targetUnit)}">
                  <td><b>${esc(m.name)}</b></td>
                  <td class="num">${num(mm.mae, 3)}</td>
                  <td class="num">${num(mm.rmse, 3)}</td>
                  <td class="num">${num(mm.r2, 3)}</td>
                  <td class="num">${mm.pass_rate != null ? `${num(mm.pass_rate, 1)}%` : "—"}</td>
                  <td class="cell-inline-host"><input type="number" step="0.01" min="0" max="1" class="cell-inline-control num" data-ws="${esc(m.strategy)}" value="${Number(m.weight || 0).toFixed(2)}"></td>
                </tr>`;
              })
              .join("") +
            `<tr class="selected" title="BIAS ${num(em.bias, 3)} ${esc(targetUnit)}${em.picp_80 != null ? ` · 80%覆盖 ${num(em.picp_80, 1)}%` : ""}${em.interval_width != null ? ` · 平均带宽 ${num(em.interval_width, 3)} ${esc(targetUnit)}` : ""}">
              <td><b>★ ${esc(ens.name || "多模型加权集成")}</b>${em.interval_width != null ? ` <small class="mono" style="color:var(--text-tertiary)">±${num(Number(em.interval_width) / 2, 2)}</small>` : ""}</td>
              <td class="num"><b>${num(em.mae, 3)}</b></td>
              <td class="num"><b>${num(em.rmse, 3)}</b></td>
              <td class="num"><b>${num(em.r2, 3)}</b></td>
              <td class="num"><b>${em.pass_rate != null ? `${num(em.pass_rate, 1)}%` : "—"}</b></td>
              <td class="num"><b>1.00</b></td>
            </tr>`;
        }
      }

      const svg = document.getElementById("evalMainSvg");
      const leg = document.getElementById("evalLegend");
      const rdo = document.getElementById("evalReadout");
      if (chartMode === "curves") {
        const ensSeries = ens.series || [];
        const merged = ensSeries.map((row, i) => {
          const item = {
            timestamp: row.timestamp,
            ensemble: row[primaryTarget],
            p10: row[`${primaryTarget}_p10`],
            p90: row[`${primaryTarget}_p90`],
          };
          models.forEach((m) => { item[m.strategy] = m.series?.[i]?.[primaryTarget]; });
          return item;
        });
        const specs = hasData
          ? [
              ...models.map((m, i) => ({ key: m.strategy, label: m.name, unit: targetUnit, color: mColors[i % mColors.length], dashed: true, width: 1.5 })),
              { key: "ensemble", label: "★ 加权平均集成", unit: targetUnit, color: p.ok, width: 2.8, area: true },
            ]
          : [];
        if (leg) {
          leg.innerHTML =
            specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`).join("") +
            (hasData && showBand ? `<span class="chart-legend-item"><i class="legend-swatch" style="background:${p.ok};opacity:0.28"></i>P10–P90</span>` : "");
        }
        C().renderLineChart(svg, merged, specs, {
          width: 880,
          height: 220,
          tightY: primaryTarget === "temperature_c",
          xAxisMode: horizon === "day_ahead" ? "day" : "auto",
          band: hasData && showBand ? { lowerKey: "p10", upperKey: "p90", color: p.ok, label: "P10–P90", unit: targetUnit } : null,
          readoutEl: rdo,
        });
      } else {
        const k = chartMode;
        if (leg) leg.innerHTML = `<span class="chart-legend-item">单模型 vs 加权平均 ${k.toUpperCase()} (${esc(targetUnit)}，越低越优)</span>`;
        if (rdo) rdo.textContent = hasData ? `集成 ${k.toUpperCase()}: ${num(em[k], 3)} ${targetUnit}` : "—";
        C().renderCompareBars(
          svg,
          hasData
            ? [
                ...models.map((m) => ({ label: m.name, value: targetMetricsOf(m.metrics)?.[k] || 0 })),
                { label: "★ 加权平均集成", value: em[k] || 0, highlight: true },
              ]
            : [],
          { width: 880, height: 220, digits: 3 }
        );
      }

      C().renderGauge(document.getElementById("evalGaugeSvg"), em.pass_rate ?? null, { unit: "%", label: "合格率", color: p.ok });
      const scatterMap = ensembleData.validation_scatter_by_target || {};
      const scatter = Array.isArray(scatterMap[primaryTarget])
        ? scatterMap[primaryTarget]
        : (ensembleData.validation_scatter || []);
      if (diagMode === "scatter") {
        const dt = document.getElementById("evalDiagTitle");
        if (dt) dt.textContent = targetMeta ? `${targetMeta.label} 预测 vs 实测相关性 (y=x)` : "预测 vs 实测相关性 (y=x)";
        C().renderScatterChart(document.getElementById("evalDiagSvg"), scatter, { width: 360, height: 195 });
      } else {
        const dt = document.getElementById("evalDiagTitle");
        if (dt) dt.textContent = targetMeta ? `${targetMeta.label} 正负残差分布 (${targetMeta.unit})` : "正负残差分布 (预测 - 实测)";
        C().renderResidualBarChart(document.getElementById("evalDiagSvg"), scatter, { width: 360, height: 195 });
      }
    }

    const evalCalPayload = () => {
      if (domain !== "weather") return {};
      const v = document.getElementById("evalLocalCalSel")?.value;
      return v === "1" ? { use_local_weather: true } : v === "0" ? { use_local_weather: false } : {};
    };

    async function refreshEvalData() {
      const mySeq = ++evalLoadSeq;
      const pointId = state.selectedPoint;
      const horizon = state.activeHorizon || "day_ahead";
      const evalDate = state.evalDate || fallbackDay;
      const [cmp, evalRes] = await Promise.all([
        api.post("/api/ensemble/compare", { point_id: pointId, horizon, domain, target_date: evalDate, ...evalCalPayload() }),
        api.get(`/api/evaluations?point_id=${encodeURIComponent(pointId)}&domain=${encodeURIComponent(domain)}&date=${encodeURIComponent(evalDate)}&limit=40`),
      ]);
      if ((ctx.isStale && ctx.isStale()) || mySeq !== evalLoadSeq) return;

      ensembleData = cmp;
      const evaluations = evalRes.evaluations || [];
      const histTbody = document.getElementById("evalHistoryTbody");
      if (histTbody) {
        histTbody.innerHTML =
          evaluations
            .map((e) => {
              const hShort = e.horizon === "week_ahead" ? "周前 7d" : e.horizon === "ultrashort" ? "日内 4h" : "日前 24h";
              const pr = e.pass_rate ?? e.coverage;
              return `<tr title="${esc(e.run_id)} · RMSE ${e.rmse != null ? num(e.rmse, 3) : "—"}">
                <td class="num">${esc(String(e.run_id || "").slice(-11))}</td>
                <td>${esc(hShort)}</td>
                <td class="num">${e.sample_count ?? 0}</td>
                <td class="num">${e.mae != null ? num(e.mae, 2) : "—"}</td>
                <td class="num">${pr != null ? `${num(pr, 1)}%` : "—"}</td>
                <td>${U().statusPill(e.status)}</td>
                <td>
                  <button type="button" class="btn-link" data-reval="${esc(e.run_id)}">重评</button>
                  <button type="button" class="btn-link" data-ev-watch="${esc(e.point_id || pointId)}">监视</button>
                </td>
              </tr>`;
            })
            .join("") || `<tr><td colspan="7" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;

        histTbody.querySelectorAll("[data-reval]").forEach((b) =>
          b.addEventListener("click", async () => {
            await api.post("/api/evaluate", { run_id: b.dataset.reval });
            ctx.toast(`已重新评价 ${b.dataset.reval}`, "ok");
            refreshEvalData();
          })
        );
        histTbody.querySelectorAll("[data-ev-watch]").forEach((b) =>
          b.addEventListener("click", () => {
            state.selectedPoint = b.dataset.evWatch;
            ctx.navigate?.("/realtime-monitor");
          })
        );
      }
      draw();
    }

    PT().bindSingleSelectTreeShell({
      idPrefix: "eval",
      domain,
      points: domPts,
      selectedId: state.selectedPoint,
      searchStoreKey: searchKey,
      state,
      onSelect: () => refreshEvalData(),
    });

    const readWeights = () => {
      const w = {};
      stage.querySelectorAll("[data-ws]").forEach((inp) => { w[inp.dataset.ws] = Math.max(0, Number(inp.value || 0)); });
      return w;
    };

    document.getElementById("evalLocalCalSel")?.addEventListener("change", () => refreshEvalData());
    document.getElementById("evalBandBtn")?.addEventListener("click", (e) => {
      showBand = !showBand;
      e.currentTarget.classList.toggle("active", showBand);
      draw();
    });
    stage.querySelectorAll("#evalTargetSeg [data-eval-target]").forEach((b) => b.addEventListener("click", () => {
      activeTarget = b.dataset.evalTarget;
      draw();
    }));
    stage.querySelectorAll("#evalModeSeg [data-em]").forEach((b) => b.addEventListener("click", () => {
      chartMode = b.dataset.em;
      stage.querySelectorAll("#evalModeSeg [data-em]").forEach((x) => x.classList.toggle("active", x === b));
      draw();
    }));
    stage.querySelectorAll("#evalDiagSeg [data-dg]").forEach((b) => b.addEventListener("click", () => {
      diagMode = b.dataset.dg;
      stage.querySelectorAll("#evalDiagSeg [data-dg]").forEach((x) => x.classList.toggle("active", x === b));
      draw();
    }));
    document.getElementById("evalAutoWBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const run = async () => {
        ensembleData = await api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon || "day_ahead", domain, target_date: state.evalDate || fallbackDay, save_weights: true, ...evalCalPayload() });
        draw();
        ctx.toast("已按验证集 1/RMSE 自动定权", "ok");
      };
      if (ctx.withLoading) ctx.withLoading(btn, run); else run();
    });
    document.getElementById("evalApplyWBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const run = async () => {
        ensembleData = await api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon || "day_ahead", domain, target_date: state.evalDate || fallbackDay, weights: readWeights(), save_weights: true, ...evalCalPayload() });
        draw();
        ctx.toast("自定义加权权重已生效", "ok");
      };
      if (ctx.withLoading) ctx.withLoading(btn, run); else run();
    });
    document.getElementById("evalPublishBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const run = async () => {
        try {
          const res = await api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon || "day_ahead", domain, target_date: state.evalDate || fallbackDay, weights: readWeights(), save_weights: true, publish_ensemble: true, ...evalCalPayload() });
          ensembleData = res;
          draw();
          ctx.toast(`已发布加权平均输出 (${res.published_run_id})`, "ok");
        } catch (err) { ctx.toast(err.message, "error"); }
      };
      if (ctx.withLoading) ctx.withLoading(btn, run); else run();
    });
    document.getElementById("evalPendingBtn")?.addEventListener("click", async () => {
      const res = await api.post("/api/evaluate-pending", { limit: 200 });
      ctx.toast(`已刷新：完成 ${res.completed} 条，待实测 ${res.pending} 条`, "ok");
      refreshEvalData();
    });

    ctx.setContextChangeHandler?.(refreshEvalData);
    await refreshEvalData();
  }

  /* ==================== 3. 参数配置（全局预测策略 & SQLite 数据仓，零重复 NWP 配置） ==================== */
  async function renderSettingsPage(ctx) {
    const { api, navigate } = ctx;
    const [stRes, nwpRes, healthRes, obsRes, rollRes] = await Promise.all([
      api.get("/api/settings"),
      api.get("/api/nwp-sources"),
      api.get("/api/health"),
      api.get("/api/observation-summary"),
      api.get("/api/rolling-update/status").catch(() => ({ config: {}, recent_updates: [] })),
    ]);
    const st = stRes.settings || {};
    const nwps = nwpRes.sources || [];
    const tables = healthRes.tables || {};
    const stations = obsRes.stations || [];
    const rollCfg = rollRes?.config || {};

    const localWxCal = String(st.localWeatherCalibration || "enabled") === "disabled" ? "disabled" : "enabled";
    const autoRollEn = st.autoRollingUpdateEnabled !== false;
    const autoRollInt = Number(st.autoRollingIntervalHours || 24);
    const autoRollWin = Number(st.autoRollingWindowDays || 30);
    const autoRollGuard = String(st.autoRollingGuardMode || "anti_degrade") === "always_activate" ? "always_activate" : "anti_degrade";

    U().renderKpiStrip([
      { label: "公开气象信源", value: `${nwps.filter((n) => n.enabled).length}/${nwps.length}`, tone: "ok" },
      { label: "NWP 缓存总点数", value: String(tables.nwp_forecasts ?? 0), tone: "accent" },
      { label: "微气象校准", value: localWxCal === "disabled" ? "关闭" : "启用", tone: localWxCal === "disabled" ? "warn" : "ok" },
      { label: "自动滚动更新", value: autoRollEn ? `每 ${autoRollInt}h · ${autoRollWin}天` : "关闭", tone: autoRollEn ? "ok" : "warn" },
      { label: "未知限电去污", value: st.curtailmentCleaningPolicy === "none" ? "关闭" : `P${Math.round(Number(st.curtailmentEnvelopeQuantile || 0.85) * 100)} 上包络`, tone: "ok" },
      { label: "本地微气象站", value: String(stations.length), tone: "accent" },
    ]);

    const srcNameMap = new Map(nwps.map((n) => [n.source_id, n.name]));
    const wxPoints = (ctx.state?.points || []).filter((p) => p.domain === "weather");
    const topWeightText = (wMap) => {
      if (!wMap || typeof wMap !== "object") return "默认先验";
      const entries = Object.entries(wMap).sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
      if (!entries.length) return "默认先验";
      const [sid, w] = entries[0];
      return `${srcNameMap.get(sid) || sid} ${Math.round(Number(w) * 100)}%`;
    };
    const nwpAutoRows = wxPoints.map((wp) => {
      const wm = st[`nwpWeightsByPoint.${wp.id}`] || st.nwpWeightsByMetric || {};
      return `<tr>
        <td><b>${esc(wp.id)} · ${esc(wp.name)}</b></td>
        <td class="num">${esc(topWeightText(wm.wind_speed_mps))}</td>
        <td class="num">${esc(topWeightText(wm.temperature_c))}</td>
        <td class="num">${esc(topWeightText(wm.solar_radiation_wm2))}</td>
        <td><button type="button" class="btn-link" data-jump-nwp="${esc(wp.id)}">赛马 →</button></td>
      </tr>`;
    }).join("");

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <div class="split-main-side" style="flex:1 1 0">
          <section class="panel">
            <div class="panel-head">
              <h2>全局默认融合与去污策略</h2>
              <div class="panel-head-actions" style="flex-wrap:nowrap;gap:4px">
                <button type="button" class="btn" id="runAllRollBtn" title="按当前滚动窗口与防退化守卫，立即对全站生效模型执行一次滚动更新${rollCfg.last_run_at ? ` · 上次 ${U().fmtTs(rollCfg.last_run_at)}` : ""}">${esc(t("rolling.runAll"))}</button>
                <button type="button" class="btn-link" id="settingsGoRollLogsBtn">${esc(t("rolling.audit"))}</button>
                <button type="button" class="btn btn-primary" id="saveAllSettingsBtn">${esc(t("action.save"))}</button>
              </div>
            </div>
            <div class="compact-form-grid">
              <label class="field"><span>本地微气象历史校准</span>
                <select id="sLocalWxCal" class="ctrl">
                  <option value="enabled" ${localWxCal === "enabled" ? "selected" : ""}>启用</option>
                  <option value="disabled" ${localWxCal === "disabled" ? "selected" : ""}>关闭</option>
                </select>
              </label>
              <label class="field"><span>NWP + 本地微气象融合窗口</span>
                <select id="sBiasWin" class="ctrl">
                  ${[48, 96, 192, 672].map((v) => `<option value="${v}" ${(st.biasWindow || 96) == v ? "selected" : ""}>${v} 点 (${v / 4}h)</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>未知限电历史数据去污</span>
                <select id="sCurtailPol" class="ctrl">
                  <option value="upper_envelope_filter" ${(st.curtailmentCleaningPolicy || "upper_envelope_filter") === "upper_envelope_filter" ? "selected" : ""}>无监督物理上包络过滤</option>
                  <option value="none" ${st.curtailmentCleaningPolicy === "none" ? "selected" : ""}>关闭去污</option>
                </select>
              </label>
              <label class="field"><span>上包络分位阈值</span>
                <select id="sCurtailQ" class="ctrl">
                  ${[0.75, 0.80, 0.85, 0.90].map((v) => `<option value="${v}" ${Number(st.curtailmentEnvelopeQuantile || 0.85) === v ? "selected" : ""}>P${Math.round(v * 100)}</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>疑似限电剔除比例</span>
                <select id="sCurtailR" class="ctrl">
                  ${[0.35, 0.45, 0.55, 0.65].map((v) => `<option value="${v}" ${Number(st.curtailmentDropRatio || 0.45) === v ? "selected" : ""}>&lt; ${Math.round(v * 100)}% 包络</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>默认调度输出策略</span>
                <select id="sDefStrat" class="ctrl">
                  ${STRATEGIES.map((s) => `<option value="${s.id}" ${(st.energyModel || "weighted_ensemble") === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>极地负荷温度耦合</span>
                <select id="sTempCoup" class="ctrl">
                  <option value="polar_heating" ${(st.tempCoupling || "polar_heating") === "polar_heating" ? "selected" : ""}>极地低温风寒采暖增强</option>
                  <option value="standard" ${st.tempCoupling === "standard" ? "selected" : ""}>标准气象耦合</option>
                </select>
              </label>
              <label class="field"><span>自动滚动更新</span>
                <select id="sAutoRollEn" class="ctrl">
                  <option value="1" ${autoRollEn ? "selected" : ""}>启用</option>
                  <option value="0" ${!autoRollEn ? "selected" : ""}>关闭</option>
                </select>
              </label>
              <label class="field"><span>滚动更新周期</span>
                <select id="sAutoRollInt" class="ctrl">
                  ${[
                    [24, "每 24 小时"],
                    [72, "每 3 天 (72h)"],
                    [168, "每 7 天 (168h)"],
                  ].map(([v, lbl]) => `<option value="${v}" ${autoRollInt === v ? "selected" : ""}>${lbl}</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>滚动训练窗口</span>
                <select id="sAutoRollWin" class="ctrl">
                  ${[14, 30, 90].map((v) => `<option value="${v}" ${autoRollWin === v ? "selected" : ""}>${v} 天 (${v * 96} 点)</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>防退化守卫</span>
                <select id="sAutoRollGuard" class="ctrl">
                  <option value="anti_degrade" ${autoRollGuard === "anti_degrade" ? "selected" : ""}>开启（劣化自动保旧）</option>
                  <option value="always_activate" ${autoRollGuard === "always_activate" ? "selected" : ""}>关闭（始终切新版）</option>
                </select>
              </label>
            </div>

            <div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;flex:1 1 auto;min-height:0">
              <div class="sub-card-box" style="flex:1 1 0;min-height:0">
                <h3><span>多源 NWP 自动定权概况</span><span class="pill accent">1/RMSE²</span></h3>
                <div class="table-wrap" style="margin-top:4px">
                  <table class="data-table">
                    <thead><tr><th>气象站</th><th class="num">风速主导</th><th class="num">气温主导</th><th class="num">辐射主导</th><th>操作</th></tr></thead>
                    <tbody>${nwpAutoRows || `<tr><td colspan="5" class="empty-cell">暂无气象站定义</td></tr>`}</tbody>
                  </table>
                </div>
              </div>
              <div class="sub-card-box" style="flex:1.1 1 0;min-height:0">
                <h3><span>本地微气象站 (${stations.length})</span><span class="pill ok">在线质控</span></h3>
                <div class="table-wrap" style="margin-top:4px">
                  <table class="data-table">
                    <thead><tr><th>测站 / 来源</th><th class="num">样本</th><th class="num">质量%</th><th>状态</th></tr></thead>
                    <tbody>
                      ${stations.length
                        ? stations.map((s) => `<tr>
                            <td><b>${esc(s.name)}</b></td>
                            <td class="num">${s.sample_count ?? 0}</td>
                            <td class="num">${num(s.quality, 1)}%</td>
                            <td><span class="pill ok">${esc(s.status || "在线")}</span></td>
                          </tr>`).join("")
                        : `<tr><td colspan="4" class="empty-cell">暂无本地微气象入库</td></tr>`}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>SQLite3 三库分仓 & RTDB Native 数据仓监控</h2>
              <div class="panel-head-actions">
                <span class="pill ok">RTDB Native 可读写</span>
                <span class="pill accent">Schema v${healthRes.schema_version ?? 8}</span>
              </div>
            </div>
            <div class="kv-list" style="grid-template-columns:1fr;margin-bottom:6px;flex:0 0 auto">
              <div class="kv-item"><span>新能源预测库 (renewgen.db)</span><strong class="num" title="${esc(healthRes.databases?.renewgen || healthRes.path || "")}">${esc(healthRes.databases?.renewgen || healthRes.path || "—")}</strong></div>
              <div class="kv-item"><span>负荷预测库 (load.db)</span><strong class="num" title="${esc(healthRes.databases?.load || "")}">${esc(healthRes.databases?.load || "—")}</strong></div>
              <div class="kv-item"><span>气象预测库 (weather.db)</span><strong class="num" title="${esc(healthRes.databases?.weather || "")}">${esc(healthRes.databases?.weather || "—")}</strong></div>
            </div>
            <svg class="chart-svg" id="settingsDbBars"></svg>
          </section>
        </div>
      </div>
    `;

    C().renderCompareBars(
      document.getElementById("settingsDbBars"),
      [
        { label: "新能源预测 (renewgen)", value: tables.renewgen_forecasts ?? tables.energy_forecasts ?? 0, highlight: true },
        { label: "负荷预测 (load)", value: tables.load_forecasts ?? 0, highlight: true },
        { label: "气象预测 (weather)", value: tables.weather_forecasts ?? 0, highlight: true },
        { label: "NWP 多源 (weather)", value: tables.nwp_forecasts ?? 0 },
        { label: "微气象实测 (weather)", value: tables.weather_observations ?? 0 },
        { label: "新能源实测 (renewgen)", value: tables.renewgen_measurements ?? 0 },
        { label: "负荷实测 (load)", value: tables.load_measurements ?? 0 },
      ],
      { width: 520, height: 220, digits: 0, unit: "行" }
    );

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-jump-nwp]").forEach((b) => b.addEventListener("click", () => {
      if (ctx.state) {
        ctx.state.activeDomain = "weather";
        ctx.state.selectedPoint = b.dataset.jumpNwp;
        if (ctx.state.selectedPointByDomain) ctx.state.selectedPointByDomain.weather = b.dataset.jumpNwp;
        if (ctx.state.pointsSubTabByDomain) ctx.state.pointsSubTabByDomain.weather = "nwp";
      }
      navigate("/points");
    }));
    document.getElementById("settingsGoRollLogsBtn")?.addEventListener("click", () => {
      if (ctx.state) ctx.state._pendingLogTab = "updates";
      navigate("/logs");
    });
    document.getElementById("runAllRollBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const run = async () => {
        try {
          const res = await api.post("/api/rolling-update/run", { force: true });
          if (res?.status === "busy") {
            ctx.toast(res.message || "自动滚动更新正在执行中，请稍候", "warn");
            return;
          }
          const act = res?.activated ?? 0;
          const kept = res?.kept_previous ?? 0;
          const failed = res?.failed ?? 0;
          ctx.toast(`全站滚动更新完成：切新版 ${act} / 防退化保旧 ${kept}${failed ? ` / 失败 ${failed}` : ""}`, failed ? "warn" : "ok");
          await renderSettingsPage(ctx);
        } catch (err) {
          ctx.toast(err.message, "error");
        }
      };
      if (ctx.withLoading) ctx.withLoading(btn, run);
      else run();
    });
    document.getElementById("saveAllSettingsBtn").addEventListener("click", async () => {
      await api.post("/api/settings", {
        localWeatherCalibration: document.getElementById("sLocalWxCal").value,
        biasWindow: Number(document.getElementById("sBiasWin").value),
        curtailmentCleaningPolicy: document.getElementById("sCurtailPol").value,
        curtailmentEnvelopeQuantile: Number(document.getElementById("sCurtailQ").value),
        curtailmentDropRatio: Number(document.getElementById("sCurtailR").value),
        energyModel: document.getElementById("sDefStrat").value,
        tempCoupling: document.getElementById("sTempCoup").value,
        autoRollingUpdateEnabled: document.getElementById("sAutoRollEn").value === "1",
        autoRollingIntervalHours: Number(document.getElementById("sAutoRollInt").value || 24),
        autoRollingWindowDays: Number(document.getElementById("sAutoRollWin").value || 30),
        autoRollingGuardMode: document.getElementById("sAutoRollGuard").value || "anti_degrade",
      });
      ctx.toast("全局预测融合与去污策略已保存", "ok");
      await renderSettingsPage(ctx);
    });
  }

  /* ==================== 4. 运行日志（审计大屏：状态环图 + 频次柱图 + 四类日志分页表） ==================== */
  async function renderLogsPage(ctx) {
    const { state, api, navigate } = ctx;
    const [runsRes, trnRes, updRes, curRes] = await Promise.all([
      api.get("/api/runs?limit=150"),
      api.get("/api/training-runs?limit=100"),
      api.get("/api/model-updates?limit=100"),
      api.get("/api/curtailment-events?limit=100"),
    ]);
    const runs = runsRes.runs || [];
    const trns = trnRes.training_runs || [];
    const upds = updRes.updates || [];
    const curts = curRes.events || [];
    const okCnt = runs.filter((r) => r.status === "success").length;
    const failCnt = runs.filter((r) => r.status === "failed").length;

    U().renderKpiStrip([
      { label: "预测运行日志", value: String(runs.length), tone: "accent" },
      { label: "成功", value: String(okCnt), tone: "ok" },
      { label: "失败", value: String(failCnt), tone: failCnt > 0 ? "danger" : "" },
      { label: "模型训练日志", value: String(trns.length) },
      { label: "滚动修正日志", value: String(upds.length) },
      { label: "弃电事件记录", value: String(curts.length) },
    ]);

    const schCnt = runs.filter((r) => r.trigger_type === "scheduled").length;
    const manCnt = runs.filter((r) => r.trigger_type === "manual").length;
    const ptCountsMap = new Map();
    runs.forEach((r) => {
      if (!r.point_id) return;
      ptCountsMap.set(r.point_id, (ptCountsMap.get(r.point_id) || 0) + 1);
    });
    const topPts = [...ptCountsMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([pid, cnt], i) => ({
        label: `${pid} ${String(state.pointName(pid)).slice(0, 6)}`,
        value: cnt,
        highlight: i === 0,
      }));

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <div class="visual-row-3" style="flex:0 0 156px">
          <section class="panel">
            <div class="panel-head">
              <h2>运行状态分布</h2>
              <div class="panel-head-actions">
                <span class="pill">定时 ${schCnt} · 手动 ${manCnt}</span>
                <span class="pill ok">${runs.length ? num((okCnt / runs.length) * 100, 1) : "—"}%</span>
              </div>
            </div>
            <svg class="chart-svg" id="logStatusDonut"></svg>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>按预测周期执行频次</h2><span class="pill accent">周前 / 日前 / 日内</span></div>
            <svg class="chart-svg" id="logHorizonCols"></svg>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>点位执行分布 (Top 5)</h2><span class="pill">${ptCountsMap.size} 点</span></div>
            <svg class="chart-svg" id="logPointBars"></svg>
          </section>
        </div>

        <section class="panel" style="flex:1 1 auto">
          <div class="panel-head">
            <div class="seg-group" id="logTabSeg">
              <button type="button" class="seg-btn active" data-ltab="runs">预测运行 (${runs.length})</button>
              <button type="button" class="seg-btn" data-ltab="train">模型训练 (${trns.length})</button>
              <button type="button" class="seg-btn" data-ltab="updates">滚动修正 (${upds.length})</button>
              <button type="button" class="seg-btn" data-ltab="curtail">弃电事件 (${curts.length})</button>
            </div>
            <div class="panel-head-actions">
              <select id="logDomainSel" class="ctrl" style="width:94px" aria-label="业务域筛选">
                <option value="all">全部域</option>
                <option value="weather">气象</option>
                <option value="renewable">新能源</option>
                <option value="load">负荷</option>
              </select>
              <select id="logPointSel" class="ctrl" style="width:128px" aria-label="点位筛选">
                <option value="all">全部点位</option>
                ${(state.points || []).map((pt) => `<option value="${esc(pt.id)}">${esc(pt.id)} · ${esc(String(pt.name || "").slice(0, 6))}</option>`).join("")}
              </select>
              <select id="logStatusSel" class="ctrl" style="width:94px" aria-label="状态筛选">
                <option value="all">全部状态</option>
                <option value="success">仅成功</option>
                <option value="failed">仅失败</option>
              </select>
              <a class="btn" href="/runtime-logs" target="_blank" rel="noopener" title="按天运行日志文件 (.log)">运行日志 (.log)</a>
              <button type="button" class="btn btn-primary" id="logExportBtn">${esc(t("action.exportCsv"))}</button>
            </div>
          </div>
          <div class="table-wrap" id="logTableWrap">
            <table class="data-table"><thead id="logThead"></thead><tbody id="logTbody"></tbody></table>
          </div>
          <div id="logPagerHost"></div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderDonut(document.getElementById("logStatusDonut"), [
      { label: "成功", value: okCnt, unit: "次", color: p.ok },
      { label: "失败", value: failCnt, unit: "次", color: p.danger },
      { label: "其他", value: Math.max(0, runs.length - okCnt - failCnt), unit: "次", color: p.warn },
    ], { centerLabel: "运行" });

    C().renderColumnChart(
      document.getElementById("logHorizonCols"),
      ["周前(7d)", "日前(24h)", "日内4h", "日内1h"],
      [{
        label: "执行次数",
        color: p.c1,
        values: ["week_ahead", "day_ahead", "ultrashort", "hour_ahead"].map((h) => runs.filter((r) => r.horizon === h).length),
      }],
      { width: 380, height: 112, unit: "次" }
    );

    C().renderCompareBars(
      document.getElementById("logPointBars"),
      topPts,
      { width: 380, height: 112, digits: 0, unit: "次" }
    );

    let activeTab = "runs";
    if (state._pendingLogTab && ["runs", "train", "updates", "curt"].includes(state._pendingLogTab)) {
      activeTab = state._pendingLogTab;
      state._pendingLogTab = null;
      stage.querySelectorAll("#logTabSeg [data-ltab]").forEach((x) => x.classList.toggle("active", x.dataset.ltab === activeTab));
    }
    const pager = Q().installPager(document.getElementById("logTableWrap"), document.getElementById("logTbody"), document.getElementById("logPagerHost"));

    const ptDomainMap = new Map((state.points || []).map((pt) => [pt.id, pt.domain || "mixed"]));
    const domainOfRecord = (rec, kindField) => {
      if (rec.domain && rec.domain !== "all") return rec.domain;
      if (rec[kindField] === "weather") return "weather";
      const pd = ptDomainMap.get(rec.point_id);
      if (pd === "weather" || pd === "renewable" || pd === "load") return pd;
      return "mixed";
    };
    const domainPill = (d) =>
      d === "weather"
        ? `<span class="pill accent">气象</span>`
        : d === "renewable"
        ? `<span class="pill ok">新能源</span>`
        : d === "load"
        ? `<span class="pill warn">负荷</span>`
        : `<span class="pill">综合</span>`;

    function getFilteredList(tab) {
      const stFilter = document.getElementById("logStatusSel")?.value || "all";
      const domFilter = document.getElementById("logDomainSel")?.value || "all";
      const ptFilter = document.getElementById("logPointSel")?.value || "all";
      const matchCommon = (r, kindField, hasStatus = true) => {
        if (hasStatus && stFilter !== "all" && r.status !== stFilter) return false;
        if (ptFilter !== "all" && r.point_id !== ptFilter) return false;
        if (domFilter !== "all") {
          const d = domainOfRecord(r, kindField);
          if (d !== domFilter && !(d === "mixed" && domFilter !== "weather")) return false;
        }
        return true;
      };
      if (tab === "runs") return runs.filter((r) => matchCommon(r, "forecast_kind", true));
      if (tab === "train") return trns.filter((r) => matchCommon(r, "target_kind", true));
      if (tab === "updates") return upds.filter((r) => matchCommon(r, "target_kind", true));
      return curts.filter((r) => matchCommon(r, "technology", false));
    }

    function drawTable() {
      const thead = document.getElementById("logThead");
      const tbody = document.getElementById("logTbody");
      const list = getFilteredList(activeTab);
      if (activeTab === "runs") {
        thead.innerHTML = `<tr><th>运行编号</th><th>点位</th><th>周期</th><th>域 / 类型</th><th>使用模型</th><th>触发</th><th>开始时间</th><th class="num">写入</th><th>状态</th><th>错误信息</th><th>操作</th></tr>`;
        tbody.innerHTML = list.map((r) => {
          const d = domainOfRecord(r, "forecast_kind");
          const modelCell = r.model_id
            ? `<span class="pill ok mono" title="${esc(r.model_id)} · ${esc(r.model_name || "")}">${esc(String(r.model_id).slice(-10))}</span>`
            : `<span class="pill" title="${esc(r.model_name || "在线兜底")}">${esc(r.model_name || "在线兜底")}</span>`;
          return `<tr title="${esc(r.error_message || "")}">
            <td class="num">${esc(r.run_id)}</td>
            <td>${esc(state.pointName(r.point_id))}</td>
            <td>${esc(t(`horizon.${r.horizon}`))}</td>
            <td>${domainPill(d)}</td>
            <td>${modelCell}</td>
            <td>${esc(r.trigger_type)}</td>
            <td class="num">${U().fmtTs(r.started_at)}</td>
            <td class="num">${r.rows_written ?? 0}</td>
            <td>${U().statusPill(r.status)}</td>
            <td class="mono" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.error_message || "")}">${esc(r.error_message || "—")}</td>
            <td>
              <button type="button" class="btn-link" data-log-watch="${esc(r.point_id)}">监视</button>
              ${r.status === "failed" ? `<button type="button" class="btn-link" data-log-retry="${esc(r.run_id)}">重试</button>` : ""}
            </td>
          </tr>`;
        }).join("") || `<tr><td colspan="11" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else if (activeTab === "train") {
        thead.innerHTML = `<tr><th>训练编号</th><th>点位</th><th>域</th><th>产出模型</th><th>周期</th><th>模式</th><th class="num">样本数</th><th>开始时间</th><th>状态</th><th>错误信息</th></tr>`;
        tbody.innerHTML = list.map((r) => `<tr title="${esc(r.error_message || "")}">
          <td class="num">${esc(r.training_id)}</td>
          <td>${esc(state.pointName(r.point_id))}</td>
          <td>${domainPill(domainOfRecord(r, "target_kind"))}</td>
          <td class="mono">${r.model_id ? esc(String(r.model_id).slice(-10)) : "—"}</td>
          <td>${esc(t(`horizon.${r.horizon}`))}</td>
          <td>${esc(r.training_mode)}</td>
          <td class="num">${r.sample_count ?? 0}</td>
          <td class="num">${U().fmtTs(r.started_at)}</td>
          <td>${U().statusPill(r.status)}</td>
          <td class="mono" style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.error_message || "")}">${esc(r.error_message || "—")}</td>
        </tr>`).join("") || `<tr><td colspan="10" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else if (activeTab === "updates") {
        const stratName = (sid) => STRATEGIES.find((s) => s.id === sid)?.name || sid || "—";
        const seasonLabel = (ph) => (ph === "polar_day" ? "极昼" : ph === "polar_night" ? "极夜" : ph === "transition" ? "过渡季" : "—");
        thead.innerHTML = `<tr><th>更新编号</th><th>点位</th><th>周期</th><th>算法策略</th><th>季相</th><th class="num">窗口/样本</th><th>守卫结果</th><th>时间</th></tr>`;
        tbody.innerHTML = list.map((u) => {
          const det = u.details && typeof u.details === "object" ? u.details : {};
          const kept = det.guard_action === "kept_previous" || u.status === "guarded_keep";
          const maePair = det.previous_mae != null && det.new_mae != null
            ? ` <small class="mono" style="color:var(--text-tertiary)">${num(det.previous_mae, 3)}→${num(det.new_mae, 3)}</small>`
            : "";
          const guardCell = kept
            ? `<span class="pill warn" title="${esc(det.reason || "新版本误差退化，自动保留旧版")}">${esc(t("rolling.guardKept"))}</span>${maePair}`
            : `<span class="pill ok" title="新模型已切换生效">${esc(t("rolling.guardActivated"))}</span>${maePair}`;
          const maeTip = det.previous_mae != null && det.new_mae != null ? `旧MAE ${num(det.previous_mae, 4)} → 新MAE ${num(det.new_mae, 4)}` : "";
          return `<tr title="${esc([u.model_id, maeTip, det.reason].filter(Boolean).join(" · "))}">
            <td class="num">${esc(u.update_id)}</td>
            <td>${esc(state.pointName(u.point_id))}</td>
            <td>${esc(t(`horizon.${u.horizon}`))}</td>
            <td>${esc(stratName(det.strategy))}</td>
            <td>${esc(seasonLabel(det.polar_season_phase))}</td>
            <td class="num">${u.window_size ?? "—"} / ${u.sample_count ?? 0}</td>
            <td>${guardCell}</td>
            <td class="num">${U().fmtTs(u.created_at)}</td>
          </tr>`;
        }).join("") || `<tr><td colspan="8" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else {
        thead.innerHTML = `<tr><th>事件编号</th><th>点位</th><th>起止时间</th><th class="num">弃电功率(kW)</th><th>原因</th><th>来源</th></tr>`;
        tbody.innerHTML = list.map((c) => `<tr>
          <td class="num">${esc(c.event_id)}</td>
          <td>${esc(state.pointName(c.point_id))}</td>
          <td class="num">${U().fmtTs(c.start_time_utc)} — ${U().fmtTs(c.end_time_utc)}</td>
          <td class="num">${num(c.curtailed_power_kw, 1)}</td>
          <td>${esc(c.reason || "—")}</td>
          <td>${esc(c.source)}</td>
        </tr>`).join("") || `<tr><td colspan="6" class="empty-cell">暂无已确认弃电事件</td></tr>`;
      }
      tbody.querySelectorAll("[data-log-watch]").forEach((b) => b.addEventListener("click", () => { state.selectedPoint = b.dataset.logWatch; navigate("/realtime-monitor"); }));
      tbody.querySelectorAll("[data-log-retry]").forEach((b) => b.addEventListener("click", async () => { await api.post("/api/run/retry", { run_id: b.dataset.logRetry }); ctx.toast("重试完成", "ok"); await renderLogsPage(ctx); }));
      pager.refresh();
    }

    drawTable();
    stage.querySelectorAll("#logTabSeg [data-ltab]").forEach((b) => b.addEventListener("click", () => {
      activeTab = b.dataset.ltab;
      stage.querySelectorAll("#logTabSeg [data-ltab]").forEach((x) => x.classList.toggle("active", x === b));
      drawTable();
    }));
    document.getElementById("logDomainSel")?.addEventListener("change", drawTable);
    document.getElementById("logPointSel")?.addEventListener("change", drawTable);
    document.getElementById("logStatusSel")?.addEventListener("change", drawTable);
    document.getElementById("logExportBtn").addEventListener("click", () => {
      const list = getFilteredList(activeTab);
      if (!list.length) { ctx.toast("当前无可导出记录", "error"); return; }
      Q().downloadCSV(list, Object.keys(list[0]), `forecast-log-${activeTab}`);
    });
  }

  window.ForecastEvalAdminViews = {
    renderEvaluationScreen,
    renderEvaluationWork,
    renderSettingsPage,
    renderLogsPage,
  };
})();
