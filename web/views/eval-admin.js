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
    const mColors = [p.c1, p.c5, p.c2, p.c6];
    const merged = (ens.series || []).map((row, idx) => {
      const it = { timestamp: row.timestamp, ensemble: row[target] };
      models.forEach((m) => { it[m.strategy] = m.series?.[idx]?.[target]; });
      return it;
    });
    const specs = [
      ...models.map((m, i) => ({ key: m.strategy, label: m.name, unit: "", color: mColors[i % mColors.length], dashed: true, width: 1.5 })),
      { key: "ensemble", label: "★ 加权平均集成", unit: "", color: p.ok, width: 2.8, area: true },
    ];
    document.getElementById("evScrLegend").innerHTML = specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`).join("");
    C().renderLineChart(document.getElementById("evScrMainChart"), merged, specs, { width: 900, height: 245, readoutEl: document.getElementById("evScrReadout") });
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
              <div class="panel-head">
                <h2 id="evalMainTitle">${esc(state.selectedPoint)} · 多模型对比</h2>
                <div class="panel-head-actions" style="flex-wrap:nowrap">
                  <div class="seg-group" id="evalModeSeg">
                    <button type="button" class="seg-btn active" data-em="curves">曲线</button>
                    <button type="button" class="seg-btn" data-em="rmse">RMSE</button>
                    <button type="button" class="seg-btn" data-em="mae">MAE</button>
                  </div>
                  <button type="button" class="btn btn-primary" id="evalPublishBtn">★ 发布集成</button>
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
                <h2>误差与权重</h2>
                <div class="panel-head-actions" style="flex-wrap:nowrap">
                  <button type="button" class="btn" id="evalAutoWBtn">自动定权</button>
                  <button type="button" class="btn btn-primary" id="evalApplyWBtn">应用</button>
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
                  <thead><tr><th>运行编号</th><th>周期</th><th class="num">MAE</th><th class="num">RMSE</th><th>状态</th><th>操作</th></tr></thead>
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
    let evalLoadSeq = 0;

    function draw() {
      const p = C().palette();
      const models = ensembleData.models || [];
      const ens = ensembleData.ensemble || {};
      const em = ens.metrics || {};
      const hasData = Boolean(ensembleData.has_data && models.length);
      const availMax = ensembleData.available_date_range?.obs_max_date || ensembleData.available_date_range?.max_date || "";
      const evalDate = state.evalDate || fallbackDay;
      const horizon = state.activeHorizon || "day_ahead";
      const primaryTarget = ensembleData.primary_target || (domain === "weather" ? "wind_speed_mps" : domain === "load" ? "load_kw" : "renewable_power_kw");
      const mColors = [p.c1, p.c5, p.c2, p.c6];

      U().renderKpiStrip([
        { label: "MAE", value: num(em.mae, 3), tone: "ok" },
        { label: "RMSE", value: num(em.rmse, 3) },
        { label: "BIAS", value: num(em.bias, 3) },
        { label: "R²", value: em.r2 != null ? num(em.r2, 3) : "—", tone: "ok" },
        { label: "合格率", value: em.pass_rate != null ? `${num(em.pass_rate, 1)}%` : "—", tone: "ok" },
      ]);
      const r2Lbl = document.getElementById("evalGaugeR2");
      if (r2Lbl) r2Lbl.textContent = `R² ${num(em.r2, 3)}`;
      const titleEl = document.getElementById("evalMainTitle");
      if (titleEl) titleEl.textContent = `${state.selectedPoint} · 多模型对比`;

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
              .map(
                (m) => `<tr title="BIAS ${num(m.metrics?.bias, 3)}">
                  <td><b>${esc(m.name)}</b></td>
                  <td class="num">${num(m.metrics?.mae, 3)}</td>
                  <td class="num">${num(m.metrics?.rmse, 3)}</td>
                  <td class="num">${num(m.metrics?.r2, 3)}</td>
                  <td class="num">${m.metrics?.pass_rate != null ? `${num(m.metrics.pass_rate, 1)}%` : "—"}</td>
                  <td class="cell-inline-host"><input type="number" step="0.01" min="0" max="1" class="cell-inline-control num" data-ws="${esc(m.strategy)}" value="${Number(m.weight || 0).toFixed(2)}"></td>
                </tr>`
              )
              .join("") +
            `<tr class="selected" title="BIAS ${num(em.bias, 3)}">
              <td><b>★ ${esc(ens.name || "多模型加权集成")}</b></td>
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
          const item = { timestamp: row.timestamp, ensemble: row[primaryTarget] };
          models.forEach((m) => { item[m.strategy] = m.series?.[i]?.[primaryTarget]; });
          return item;
        });
        const specs = hasData
          ? [
              ...models.map((m, i) => ({ key: m.strategy, label: m.name, unit: "", color: mColors[i % mColors.length], dashed: true, width: 1.5 })),
              { key: "ensemble", label: "★ 加权平均集成", unit: "", color: p.ok, width: 2.8, area: true },
            ]
          : [];
        if (leg) leg.innerHTML = specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`).join("");
        C().renderLineChart(svg, merged, specs, { width: 880, height: 220, xAxisMode: horizon === "day_ahead" ? "day" : "auto", readoutEl: rdo });
      } else {
        const k = chartMode;
        if (leg) leg.innerHTML = `<span class="chart-legend-item">单模型 vs 加权平均 ${k.toUpperCase()}（越低越优）</span>`;
        if (rdo) rdo.textContent = hasData ? `集成 ${k.toUpperCase()}: ${num(em[k], 3)}` : "—";
        C().renderCompareBars(
          svg,
          hasData
            ? [
                ...models.map((m) => ({ label: m.name, value: m.metrics?.[k] || 0 })),
                { label: "★ 加权平均集成", value: em[k] || 0, highlight: true },
              ]
            : [],
          { width: 880, height: 220, digits: 3 }
        );
      }

      C().renderGauge(document.getElementById("evalGaugeSvg"), em.pass_rate ?? null, { unit: "%", label: "合格率", color: p.ok });
      const scatter = ensembleData.validation_scatter || [];
      if (diagMode === "scatter") {
        const dt = document.getElementById("evalDiagTitle");
        if (dt) dt.textContent = "预测 vs 实测相关性 (y=x)";
        C().renderScatterChart(document.getElementById("evalDiagSvg"), scatter, { width: 360, height: 195 });
      } else {
        const dt = document.getElementById("evalDiagTitle");
        if (dt) dt.textContent = "正负残差分布 (预测 - 实测)";
        C().renderResidualBarChart(document.getElementById("evalDiagSvg"), scatter, { width: 360, height: 195 });
      }
    }

    async function refreshEvalData() {
      const mySeq = ++evalLoadSeq;
      const pointId = state.selectedPoint;
      const horizon = state.activeHorizon || "day_ahead";
      const evalDate = state.evalDate || fallbackDay;
      const [cmp, evalRes] = await Promise.all([
        api.post("/api/ensemble/compare", { point_id: pointId, horizon, domain, target_date: evalDate }),
        api.get(`/api/evaluations?point_id=${encodeURIComponent(pointId)}&date=${encodeURIComponent(evalDate)}&limit=40`),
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
              return `<tr title="${esc(e.run_id)} · 样本 ${e.sample_count ?? 0}">
                <td class="num">${esc(String(e.run_id || "").slice(-11))}</td>
                <td>${esc(hShort)}</td>
                <td class="num">${e.mae != null ? num(e.mae, 2) : "—"}</td>
                <td class="num">${e.rmse != null ? num(e.rmse, 2) : "—"}</td>
                <td>${U().statusPill(e.status)}</td>
                <td><button type="button" class="btn-link" data-reval="${esc(e.run_id)}">重评</button></td>
              </tr>`;
            })
            .join("") || `<tr><td colspan="6" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;

        histTbody.querySelectorAll("[data-reval]").forEach((b) =>
          b.addEventListener("click", async () => {
            await api.post("/api/evaluate", { run_id: b.dataset.reval });
            ctx.toast(`已重新评价 ${b.dataset.reval}`, "ok");
            refreshEvalData();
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
    document.getElementById("evalAutoWBtn")?.addEventListener("click", async () => {
      ensembleData = await api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon || "day_ahead", domain, target_date: state.evalDate || fallbackDay, save_weights: true });
      draw();
      ctx.toast("已按验证集 1/RMSE 自动定权", "ok");
    });
    document.getElementById("evalApplyWBtn")?.addEventListener("click", async () => {
      ensembleData = await api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon || "day_ahead", domain, target_date: state.evalDate || fallbackDay, weights: readWeights(), save_weights: true });
      draw();
      ctx.toast("自定义加权权重已生效", "ok");
    });
    document.getElementById("evalPublishBtn")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (btn) btn.disabled = true;
      try {
        const res = await api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon || "day_ahead", domain, target_date: state.evalDate || fallbackDay, weights: readWeights(), save_weights: true, publish_ensemble: true });
        ensembleData = res;
        draw();
        ctx.toast(`已发布加权平均输出 (${res.published_run_id})`, "ok");
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { if (btn) btn.disabled = !Boolean(ensembleData.has_data && (ensembleData.models || []).length); }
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
    const [stRes, nwpRes, healthRes, obsRes] = await Promise.all([
      api.get("/api/settings"),
      api.get("/api/nwp-sources"),
      api.get("/api/health"),
      api.get("/api/observation-summary"),
    ]);
    const st = stRes.settings || {};
    const nwps = nwpRes.sources || [];
    const tables = healthRes.tables || {};
    const stations = obsRes.stations || [];

    U().renderKpiStrip([
      { label: "公开气象信源", value: `${nwps.filter((n) => n.enabled).length}/${nwps.length}`, tone: "ok" },
      { label: "NWP 缓存总点数", value: String(tables.nwp_forecasts ?? 0), tone: "accent" },
      { label: "气象融合窗口", value: String(st.biasWindow || 96), unit: "点" },
      { label: "未知限电去污", value: st.curtailmentCleaningPolicy === "none" ? "关闭" : `P${Math.round(Number(st.curtailmentEnvelopeQuantile || 0.85) * 100)} 上包络`, tone: "ok" },
      { label: "本地微气象站", value: String(stations.length), tone: "accent" },
      { label: "SQLite Schema", value: `v${healthRes.schema_version ?? 7}` },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <div class="split-main-side" style="flex:1 1 0">
          <section class="panel">
            <div class="panel-head">
              <h2>全局默认融合与去污策略</h2>
              <button type="button" class="btn btn-primary" id="saveAllSettingsBtn">${esc(t("action.save"))}</button>
            </div>
            <div class="compact-form-grid">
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
            </div>

            <div class="sub-card-box" style="margin-top:8px;flex:1 1 auto">
              <h3><span>本地微气象站接入清单 (${stations.length})</span><span class="pill ok">自动在线质控</span></h3>
              <div class="table-wrap" style="margin-top:4px">
                <table class="data-table">
                  <thead><tr><th>测站 / 来源</th><th class="num">样本数</th><th class="num">质量%</th><th>状态</th></tr></thead>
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
    document.getElementById("saveAllSettingsBtn").addEventListener("click", async () => {
      await api.post("/api/settings", {
        biasWindow: Number(document.getElementById("sBiasWin").value),
        curtailmentCleaningPolicy: document.getElementById("sCurtailPol").value,
        curtailmentEnvelopeQuantile: Number(document.getElementById("sCurtailQ").value),
        curtailmentDropRatio: Number(document.getElementById("sCurtailR").value),
        energyModel: document.getElementById("sDefStrat").value,
        tempCoupling: document.getElementById("sTempCoup").value,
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
              <select id="logStatusSel" class="ctrl">
                <option value="all">全部状态</option>
                <option value="success">仅成功</option>
                <option value="failed">仅失败</option>
              </select>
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
    const pager = Q().installPager(document.getElementById("logTableWrap"), document.getElementById("logTbody"), document.getElementById("logPagerHost"));

    function drawTable() {
      const stFilter = document.getElementById("logStatusSel").value;
      const thead = document.getElementById("logThead");
      const tbody = document.getElementById("logTbody");
      if (activeTab === "runs") {
        const list = runs.filter((r) => stFilter === "all" || r.status === stFilter);
        thead.innerHTML = `<tr><th>运行编号</th><th>预测点</th><th>周期</th><th>类型</th><th>触发</th><th>开始时间</th><th class="num">写入</th><th>状态</th><th>操作</th></tr>`;
        tbody.innerHTML = list.map((r) => `<tr>
          <td class="num">${esc(r.run_id)}</td>
          <td>${esc(state.pointName(r.point_id))}</td>
          <td>${esc(t(`horizon.${r.horizon}`))}</td>
          <td>${esc(r.forecast_kind)}</td>
          <td>${esc(r.trigger_type)}</td>
          <td class="num">${U().fmtTs(r.started_at)}</td>
          <td class="num">${r.rows_written ?? 0}</td>
          <td>${U().statusPill(r.status)}</td>
          <td>
            <button type="button" class="btn-link" data-log-watch="${esc(r.point_id)}">监视</button>
            ${r.status === "failed" ? `<button type="button" class="btn-link" data-log-retry="${esc(r.run_id)}">重试</button>` : ""}
          </td>
        </tr>`).join("") || `<tr><td colspan="9" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else if (activeTab === "train") {
        const list = trns.filter((r) => stFilter === "all" || r.status === stFilter);
        thead.innerHTML = `<tr><th>训练编号</th><th>预测点</th><th>周期</th><th>模式</th><th class="num">样本数</th><th>开始时间</th><th>状态</th></tr>`;
        tbody.innerHTML = list.map((r) => `<tr>
          <td class="num">${esc(r.training_id)}</td>
          <td>${esc(state.pointName(r.point_id))}</td>
          <td>${esc(t(`horizon.${r.horizon}`))}</td>
          <td>${esc(r.training_mode)}</td>
          <td class="num">${r.sample_count ?? 0}</td>
          <td class="num">${U().fmtTs(r.started_at)}</td>
          <td>${U().statusPill(r.status)}</td>
        </tr>`).join("") || `<tr><td colspan="7" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else if (activeTab === "updates") {
        thead.innerHTML = `<tr><th>更新编号</th><th>模型编号</th><th>预测点</th><th>周期</th><th class="num">窗口</th><th class="num">样本</th><th>时间</th><th>状态</th></tr>`;
        tbody.innerHTML = upds.map((u) => `<tr>
          <td class="num">${esc(u.update_id)}</td>
          <td class="num">${esc(u.model_id)}</td>
          <td>${esc(state.pointName(u.point_id))}</td>
          <td>${esc(t(`horizon.${u.horizon}`))}</td>
          <td class="num">${u.window_size ?? "—"}</td>
          <td class="num">${u.sample_count ?? 0}</td>
          <td class="num">${U().fmtTs(u.created_at)}</td>
          <td>${U().statusPill(u.status)}</td>
        </tr>`).join("") || `<tr><td colspan="8" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else {
        thead.innerHTML = `<tr><th>事件编号</th><th>预测点</th><th>起止时间</th><th class="num">弃电功率(kW)</th><th>原因</th><th>来源</th></tr>`;
        tbody.innerHTML = curts.map((c) => `<tr>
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
    document.getElementById("logStatusSel").addEventListener("change", drawTable);
    document.getElementById("logExportBtn").addEventListener("click", () => {
      const map = { runs, train: trns, updates: upds, curtail: curts };
      const list = map[activeTab] || [];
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
