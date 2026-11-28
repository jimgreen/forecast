/* 统计分析模块（新独立一级目录）：
 * 1. renderStatsScreen (/stats/overview)：同屏展示 当日各时刻 + 当月各日 + 当年各月 三周期全景对比与合格率仪表盘
 * 2. renderStatsWork   (/stats)         ：按日各时刻 / 按月各日 / 按年各月自由选期深度对比、误差分布与 CSV 导出
 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const Q = () => window.ForecastQuery;
  const U = () => window.ForecastUIHelpers;
  const I = () => window.ForecastI18n;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  const num = (v, d = 2) => C().fmtNum(v, d);

  const METRICS_BY_DOMAIN = {
    weather: [
      { id: "wind_speed_mps", label: "风速 (m/s)" },
      { id: "temperature_c", label: "气温 (°C)" },
      { id: "solar_radiation_wm2", label: "太阳辐射 (W/m²)" },
    ],
    renewable: [
      { id: "renewable_power_kw", label: "新能源总出力 (kW)" },
      { id: "pv_power_kw", label: "光伏出力 (kW)" },
      { id: "wind_power_kw", label: "风电出力 (kW)" },
    ],
    load: [{ id: "load_kw", label: "系统/节点负荷 (kW)" }],
    mixed: [
      { id: "renewable_power_kw", label: "新能源总出力 (kW)" },
      { id: "load_kw", label: "总负荷 (kW)" },
      { id: "pv_power_kw", label: "光伏出力 (kW)" },
      { id: "wind_power_kw", label: "风电出力 (kW)" },
      { id: "wind_speed_mps", label: "风速 (m/s)" },
      { id: "temperature_c", label: "气温 (°C)" },
      { id: "solar_radiation_wm2", label: "太阳辐射 (W/m²)" },
    ],
  };

  const statsState = {
    granularity: "day",
    target: "",
    metric: "renewable_power_kw",
    horizon: "day_ahead",
    chartType: "cols",
  };

  function defaultTargetFor(gran) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const y = now.getFullYear();
    const m = pad(now.getMonth() + 1);
    const d = pad(now.getDate());
    if (gran === "month") return `${y}-${m}`;
    if (gran === "year") return String(y);
    return `${y}-${m}-${d}`;
  }

  function renderPeriodPicker(gran, val) {
    const v = val || defaultTargetFor(gran);
    if (gran === "day") return `<input type="date" id="stTargetInput" class="ctrl" value="${esc(v.slice(0, 10))}">`;
    if (gran === "month") return `<input type="month" id="stTargetInput" class="ctrl" value="${esc(v.slice(0, 7))}">`;
    const y = Number(v) || new Date().getFullYear();
    return `<select id="stTargetInput" class="ctrl">${[y - 2, y - 1, y, y + 1].map((yr) => `<option value="${yr}" ${yr === y ? "selected" : ""}>${yr} 年</option>`).join("")}</select>`;
  }

  /* ==================== 1. 统计分析 · 专属大屏 (/stats/overview) ==================== */
  async function renderStatsScreen(ctx) {
    const { state, api, navigate } = ctx;
    const pt = state.points.find((p) => p.id === state.selectedPoint) || state.points[0];
    const pointId = pt?.id || "P001";
    const metricChoices = METRICS_BY_DOMAIN[pt?.domain || "mixed"] || METRICS_BY_DOMAIN.mixed;
    if (!metricChoices.some((m) => m.id === statsState.metric)) {
      statsState.metric = metricChoices[0].id;
    }

    const qs = new URLSearchParams({
      point_id: pointId,
      metric: statsState.metric,
      horizon: statsState.horizon,
    });
    const ov = await api.get(`/api/stats-overview?${qs}`);
    const dayP = ov.day || {};
    const monthP = ov.month || {};
    const yearP = ov.year || {};
    const dm = dayP.summary?.metrics || {};
    const mm = monthP.summary?.metrics || {};
    const ym = yearP.summary?.metrics || {};
    const unit = ov.unit || "";

    U().renderKpiStrip([
      { label: "统计点位", value: `${ov.point_id} · ${ov.point_name}`, tone: "accent" },
      { label: "当日合格率", value: `${num(dm.pass_rate, 1)}%`, tone: "ok" },
      { label: "当月合格率", value: `${num(mm.pass_rate, 1)}%`, tone: "ok" },
      { label: "当年合格率", value: `${num(ym.pass_rate, 1)}%`, tone: "accent" },
      { label: "当日均值", value: `${num(dayP.summary?.actual_avg, 1)}/${num(dayP.summary?.pred_avg, 1)}`, unit },
      { label: "月MAE · 年R²", value: `${num(mm.mae, 2)} · ${num(ym.r2, 3)}` },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: `当日 15min (${dayP.target?.slice(5) || "24h"})`, active: true, path: "/stats" },
          { label: `当月逐日 (${monthP.target || "30d"})`, path: "/stats" },
          { label: `当年极昼/极夜月度 (${yearP.target || "12m"})`, path: "/stats" },
          { label: "四线监视对照", path: "/realtime-monitor/overview" },
        ],
        [
          { label: `极地跨周期统计 · ${ov.point_id}`, tone: "accent", live: true },
          { label: `日/月/年合格 ${num(dm.pass_rate, 0)}%/${num(mm.pass_rate, 0)}%/${num(ym.pass_rate, 0)}%`, tone: "ok" },
          { label: `年度 R² ${num(ym.r2, 3)}`, tone: "ok" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>当日各时刻对比 (${esc(dayP.target || "")})</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <select id="stOvMetricSel" class="ctrl" aria-label="统计要素">
                ${metricChoices.map((m) => `<option value="${m.id}" ${m.id === statsState.metric ? "selected" : ""}>${esc(m.label)}</option>`).join("")}
              </select>
              <select id="stOvHorizonSel" class="ctrl" aria-label="对比尺度">
                <option value="ultrashort" ${statsState.horizon === "ultrashort" ? "selected" : ""}>日内 4h</option>
                <option value="day_ahead" ${statsState.horizon === "day_ahead" ? "selected" : ""}>日前 24h</option>
                <option value="week_ahead" ${statsState.horizon === "week_ahead" ? "selected" : ""}>周前 7d</option>
              </select>
              <button type="button" class="btn btn-primary" data-drill-gran="day">按日精查 →</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>实时值</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>预测值</span>
              </div>
              <span class="chart-readout" id="stOvDayReadout">MAE ${num(dm.mae, 2)} ${esc(unit)}</span>
            </div>
            <svg class="chart-svg" id="stOvDayChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>日 / 月 / 年 三周期合格率与误差总表</h2>
            <button type="button" class="btn-link" data-drill-gran="day">进入统计操作台 →</button>
          </div>
          <div class="visual-row-3" style="flex:0 0 110px">
            <div class="sub-card-box"><h3>当日各时刻</h3><svg class="chart-svg" id="stOvGDay"></svg></div>
            <div class="sub-card-box"><h3>当月各日</h3><svg class="chart-svg" id="stOvGMonth"></svg></div>
            <div class="sub-card-box"><h3>当年各月</h3><svg class="chart-svg" id="stOvGYear"></svg></div>
          </div>
          <div class="table-wrap" style="margin-top:6px;flex:1 1 0">
            <table class="data-table">
              <thead>
                <tr>
                  <th>周期</th>
                  <th class="num">实/预均值</th>
                  <th class="num">MAE</th>
                  <th class="num">RMSE</th>
                  <th class="num">R²</th>
                  <th class="num">合格率</th>
                </tr>
              </thead>
              <tbody>
                ${[
                  { g: "day", label: `当日 ${dayP.target?.slice(5) || "24h"}`, s: dayP.summary || {}, m: dm, hl: true },
                  { g: "month", label: `当月 ${monthP.target || "30d"}`, s: monthP.summary || {}, m: mm, hl: false },
                  { g: "year", label: `当年 ${yearP.target || "12m"}`, s: yearP.summary || {}, m: ym, hl: false },
                ]
                  .map(
                    (row) => `<tr class="${row.hl ? "selected" : ""}" style="cursor:pointer" data-drill-gran="${row.g}">
                      <td><b>${esc(row.label)}</b></td>
                      <td class="num"><b style="color:var(--ok)">${num(row.s.actual_avg, 1)}</b>/<span style="color:var(--accent)">${num(row.s.pred_avg, 1)}</span></td>
                      <td class="num"><b>${num(row.m.mae, 2)}</b></td>
                      <td class="num">${num(row.m.rmse, 2)}</td>
                      <td class="num">${num(row.m.r2, 3)}</td>
                      <td class="num"><span class="pill ${(row.m.pass_rate ?? 0) >= 85 ? "ok" : "warn"}">${num(row.m.pass_rate, 1)}%</span></td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>当月各日对比 (${esc(monthP.target || "")})</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <span class="pill ok">${(monthP.buckets || []).length} 日 · RMSE ${num(mm.rmse, 2)}</span>
              <button type="button" class="btn-link" data-drill-gran="month">按月精查 →</button>
            </div>
          </div>
          <svg class="chart-svg" id="stOvMonthChart"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>当年各月对比 (${esc(yearP.target || "")})</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <span class="pill accent">12 月 · RMSE ${num(ym.rmse, 2)}</span>
              <button type="button" class="btn-link" data-drill-gran="year">按年精查 →</button>
            </div>
          </div>
          <svg class="chart-svg" id="stOvYearChart"></svg>
        </section>
      </div>
    `;

    const p = C().palette();
    const dayRows = (dayP.buckets || []).map((b) => ({ timestamp: b.timestamp, actual_avg: b.actual_avg, pred_avg: b.pred_avg }));
    C().renderLineChart(
      document.getElementById("stOvDayChart"),
      dayRows,
      [
        { key: "actual_avg", label: "实时值", unit, color: p.ok, width: 2.4, area: true },
        { key: "pred_avg", label: "预测值", unit, color: p.c1, width: 2.0 },
      ],
      { width: 900, height: 245, tightY: statsState.metric === "temperature_c", readoutEl: document.getElementById("stOvDayReadout") }
    );

    C().renderGauge(document.getElementById("stOvGDay"), dm.pass_rate ?? 0, { unit: "%", label: "当日", color: p.ok });
    C().renderGauge(document.getElementById("stOvGMonth"), mm.pass_rate ?? 0, { unit: "%", label: "当月", color: p.c1 });
    C().renderGauge(document.getElementById("stOvGYear"), ym.pass_rate ?? 0, { unit: "%", label: "当年", color: p.c2 });

    const mBuckets = monthP.buckets || [];
    const mShown = mBuckets.length > 16 ? mBuckets.filter((_, i) => i % 2 === 0) : mBuckets;
    C().renderColumnChart(
      document.getElementById("stOvMonthChart"),
      mShown.map((b) => b.bucket),
      [
        { label: "实时均值", color: p.ok, values: mShown.map((b) => b.actual_avg ?? 0) },
        { label: "预测均值", color: p.c1, values: mShown.map((b) => b.pred_avg ?? 0) },
      ],
      { width: 720, height: 205, unit }
    );

    const yBuckets = yearP.buckets || [];
    C().renderColumnChart(
      document.getElementById("stOvYearChart"),
      yBuckets.map((b) => b.bucket),
      [
        { label: "实时均值", color: p.ok, values: yBuckets.map((b) => b.actual_avg ?? 0) },
        { label: "预测均值", color: p.c2, values: yBuckets.map((b) => b.pred_avg ?? 0) },
      ],
      { width: 720, height: 205, unit }
    );

    document.getElementById("stOvMetricSel")?.addEventListener("change", (e) => {
      statsState.metric = e.target.value;
      renderStatsScreen(ctx);
    });
    document.getElementById("stOvHorizonSel")?.addEventListener("change", (e) => {
      statsState.horizon = e.target.value;
      renderStatsScreen(ctx);
    });
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    stage.querySelectorAll("[data-drill-gran]").forEach((el) => {
      el.addEventListener("click", () => {
        statsState.granularity = el.dataset.drillGran;
        statsState.target = defaultTargetFor(statsState.granularity);
        navigate("/stats");
      });
    });
  }

  /* ==================== 2. 统计分析 · 按日/月/年操作台 (/stats) ==================== */
  async function renderStatsWork(ctx) {
    const { state, api, domain } = ctx;
    const activeDom = domain || state.activeDomain || "renewable";
    const domPts = state.pointsForDomain(activeDom);
    const pt = domPts.find((p) => p.id === state.selectedPoint) || domPts[0] || state.points[0];
    const pointId = pt?.id || (activeDom === "weather" ? "P008" : "P001");
    state.selectedPoint = pointId;
    const metricChoices = METRICS_BY_DOMAIN[activeDom] || METRICS_BY_DOMAIN.renewable;
    if (!metricChoices.some((m) => m.id === statsState.metric)) {
      statsState.metric = metricChoices[0].id;
    }
    const gran = statsState.granularity || "day";
    if (
      !statsState.target ||
      (gran === "day" && statsState.target.length !== 10) ||
      (gran === "month" && statsState.target.length !== 7) ||
      (gran === "year" && statsState.target.length !== 4)
    ) {
      statsState.target = defaultTargetFor(gran);
    }

    const qs = new URLSearchParams({
      point_id: pointId,
      granularity: gran,
      target: statsState.target,
      metric: statsState.metric,
      horizon: statsState.horizon,
    });
    const data = await api.get(`/api/period-stats?${qs}`);
    const buckets = data.buckets || [];
    const sum = data.summary || {};
    const om = sum.metrics || {};
    const unit = data.unit || "";
    const granTitle = gran === "day" ? `按日统计各时刻 (${data.target})` : gran === "month" ? `按月统计各日 (${data.target})` : `按年统计各月 (${data.target})`;
    const bucketColTitle = gran === "day" ? "时刻" : gran === "month" ? "日期" : "月份";
    const shortGran = gran === "day" ? `日 · ${data.target}` : gran === "month" ? `月 · ${data.target}` : `年 · ${data.target}`;

    U().renderKpiStrip([
      { label: "统计周期", value: shortGran, tone: "accent" },
      { label: "实时/预测均值", value: `${num(sum.actual_avg, 1)}/${num(sum.pred_avg, 1)}`, unit, tone: "ok" },
      { label: "实时/预测峰", value: `${num(sum.actual_max, 1)}/${num(sum.pred_max, 1)}`, unit },
      { label: "MAE", value: num(om.mae, 2), unit, tone: "accent" },
      { label: "RMSE", value: num(om.rmse, 2), unit },
      { label: "合格率", value: `${num(om.pass_rate, 1)}%`, tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel" style="padding:5px 9px">
          <div class="panel-head" style="margin:0;flex-wrap:wrap;gap:6px">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <div class="seg-group" id="psGranSeg">
                <button type="button" class="seg-btn ${gran === "day" ? "active" : ""}" data-gran="day">按日·各时刻</button>
                <button type="button" class="seg-btn ${gran === "month" ? "active" : ""}" data-gran="month">按月·各日</button>
                <button type="button" class="seg-btn ${gran === "year" ? "active" : ""}" data-gran="year">按年·各月</button>
              </div>
              <div id="psTargetWrap">${renderPeriodPicker(gran, statsState.target)}</div>
              <select id="psMetricSel" class="ctrl" aria-label="统计要素">
                ${metricChoices.map((m) => `<option value="${m.id}" ${m.id === statsState.metric ? "selected" : ""}>${esc(m.label)}</option>`).join("")}
              </select>
              <select id="psHorizonSel" class="ctrl" aria-label="对比尺度">
                <option value="ultrashort" ${statsState.horizon === "ultrashort" ? "selected" : ""}>日内超短期</option>
                <option value="day_ahead" ${statsState.horizon === "day_ahead" ? "selected" : ""}>日前短期</option>
                <option value="week_ahead" ${statsState.horizon === "week_ahead" ? "selected" : ""}>周前预测</option>
              </select>
            </div>
            <div class="panel-head-actions">
              <button type="button" class="btn btn-primary" id="psExportCsvBtn">${esc(t("action.exportCsv"))}</button>
            </div>
          </div>
        </section>

        <div class="dash-grid-sys">
          <section class="panel">
            <div class="panel-head">
              <h2>${esc(granTitle)} · 预测值 vs 实时值 (${esc(unit)})</h2>
              <div class="seg-group" id="psChartTypeSeg">
                <button type="button" class="seg-btn ${statsState.chartType === "cols" ? "active" : ""}" data-pct="cols">分组柱图</button>
                <button type="button" class="seg-btn ${statsState.chartType === "lines" ? "active" : ""}" data-pct="lines">双线曲线</button>
              </div>
            </div>
            <div class="chart-wrap">
              <div class="chart-legend">
                <div class="chart-legend-items">
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>实时值</span>
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>预测值</span>
                </div>
                <span class="chart-readout" id="psMainReadout">R² ${num(om.r2, 3)} · BIAS ${num(om.bias, 3)} ${esc(unit)}</span>
              </div>
              <svg class="chart-svg" id="psMainChart"></svg>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>周期合格率 & 分时段误差分布</h2>
              <span class="pill ok">nMAE ${num(om.nmae, 2)}%</span>
            </div>
            <div class="visual-row-2" style="flex:0 0 112px">
              <div class="sub-card-box"><h3>周期总合格率</h3><svg class="chart-svg" id="psPassGauge"></svg></div>
              <div class="sub-card-box"><h3>周期拟合度 R²</h3><svg class="chart-svg" id="psR2Gauge"></svg></div>
            </div>
            <div class="sub-card-box" style="margin-top:6px;flex:1 1 auto">
              <h3>各${bucketColTitle}偏差残差分布 (预测 - 实时)</h3>
              <svg class="chart-svg" id="psResidualChart"></svg>
            </div>
          </section>

          <section class="panel span-2-col">
            <div class="panel-head">
              <h2>${esc(granTitle)} 全维统计与误差明细表（实时 vs 预测）</h2>
              <span class="pill accent">${buckets.length} 个统计分桶${sum.actual_kwh != null ? ` · 实时 ${num(sum.actual_kwh, 0)} kWh / 预测 ${num(sum.pred_kwh, 0)} kWh` : ""}</span>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>${bucketColTitle}</th>
                    <th class="num">实时均值</th>
                    <th class="num">预测均值</th>
                    <th class="num">实时峰值</th>
                    <th class="num">预测峰值</th>
                    <th class="num">偏差 BIAS</th>
                    <th class="num">MAE</th>
                    <th class="num">RMSE</th>
                    <th class="num">nMAE%</th>
                    <th class="num">R²</th>
                    <th class="num">合格率</th>
                  </tr>
                </thead>
                <tbody>
                  ${buckets
                    .map(
                      (b) => `<tr>
                        <td class="num"><b>${esc(b.bucket)}</b></td>
                        <td class="num" style="color:var(--ok)"><b>${num(b.actual_avg, 2)}</b></td>
                        <td class="num" style="color:var(--accent)">${num(b.pred_avg, 2)}</td>
                        <td class="num">${num(b.actual_max, 2)}</td>
                        <td class="num">${num(b.pred_max, 2)}</td>
                        <td class="num">${num(b.bias, 3)}</td>
                        <td class="num"><b>${num(b.mae, 3)}</b></td>
                        <td class="num">${num(b.rmse, 3)}</td>
                        <td class="num">${num(b.nmae, 1)}%</td>
                        <td class="num">${num(b.r2, 3)}</td>
                        <td class="num"><span class="pill ${(b.pass_rate ?? 0) >= 85 ? "ok" : "warn"}">${num(b.pass_rate, 1)}%</span></td>
                      </tr>`
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    const p = C().palette();
    function drawPsMain() {
      const svg = document.getElementById("psMainChart");
      if (statsState.chartType === "cols") {
        const shown = buckets.length > 16 ? buckets.filter((_, i) => i % Math.ceil(buckets.length / 15) === 0) : buckets;
        C().renderColumnChart(
          svg,
          shown.map((b) => b.bucket),
          [
            { label: "实时值", color: p.ok, values: shown.map((b) => b.actual_avg ?? 0) },
            { label: "预测值", color: p.c1, values: shown.map((b) => b.pred_avg ?? 0) },
          ],
          { width: 880, height: 225, unit }
        );
      } else {
        C().renderLineChart(
          svg,
          buckets.map((b) => ({ timestamp: b.timestamp, actual_avg: b.actual_avg, pred_avg: b.pred_avg })),
          [
            { key: "actual_avg", label: "实时值", unit, color: p.ok, width: 2.5, area: true },
            { key: "pred_avg", label: "预测值", unit, color: p.c1, width: 2.1 },
          ],
          { width: 880, height: 225, tightY: statsState.metric === "temperature_c", readoutEl: document.getElementById("psMainReadout") }
        );
      }
    }
    drawPsMain();
    C().renderGauge(document.getElementById("psPassGauge"), om.pass_rate ?? 0, { unit: "%", label: "合格率", color: p.ok });
    C().renderGauge(document.getElementById("psR2Gauge"), Math.max(0, Math.min(100, Number(om.r2 || 0) * 100)), { unit: "%", label: "R²×100", color: p.c1 });
    C().renderResidualBarChart(
      document.getElementById("psResidualChart"),
      buckets.map((b) => ({ error: b.error || 0 })),
      { width: 460, height: 130, title: `各${bucketColTitle}偏差 (${unit})` }
    );

    stage.querySelectorAll("#psGranSeg [data-gran]").forEach((btn) => {
      btn.addEventListener("click", () => {
        statsState.granularity = btn.dataset.gran;
        statsState.target = defaultTargetFor(btn.dataset.gran);
        renderStatsWork(ctx);
      });
    });
    document.getElementById("stTargetInput")?.addEventListener("change", (e) => {
      statsState.target = e.target.value;
      renderStatsWork(ctx);
    });
    document.getElementById("psMetricSel")?.addEventListener("change", (e) => {
      statsState.metric = e.target.value;
      renderStatsWork(ctx);
    });
    document.getElementById("psHorizonSel")?.addEventListener("change", (e) => {
      statsState.horizon = e.target.value;
      renderStatsWork(ctx);
    });
    stage.querySelectorAll("#psChartTypeSeg [data-pct]").forEach((btn) => {
      btn.addEventListener("click", () => {
        statsState.chartType = btn.dataset.pct;
        stage.querySelectorAll("#psChartTypeSeg [data-pct]").forEach((b) => b.classList.toggle("active", b === btn));
        drawPsMain();
      });
    });
    document.getElementById("psExportCsvBtn")?.addEventListener("click", () => {
      Q().downloadCSV(
        buckets,
        ["bucket", "actual_avg", "pred_avg", "actual_max", "pred_max", "actual_min", "pred_min", "bias", "mae", "rmse", "nmae", "r2", "pass_rate"],
        `period-stats-${gran}-${data.target}-${pointId}`
      );
    });
  }

  window.ForecastStatsViews = { renderStatsScreen, renderStatsWork };
})();
