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
    aggMode: "energy", // 按月/按年功率类统计口径："energy"（电量 kWh）| "power"（平均功率 kW）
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

  function shiftPeriodTarget(gran, val, delta) {
    const pad = (n) => String(n).padStart(2, "0");
    const cur = val || defaultTargetFor(gran);
    if (gran === "year") return String((Number(String(cur).slice(0, 4)) || new Date().getFullYear()) + delta);
    if (gran === "month") {
      const m = String(cur).match(/^(\d{4})-(\d{2})/);
      const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1 + delta, 1) : new Date();
      return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}`;
    }
    const m = String(cur).match(/^(\d{4})-(\d{2})-(\d{2})/);
    const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta) : new Date();
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }

  function formatBucketAxisLabel(gran, bucketStr) {
    const s = String(bucketStr || "");
    if (gran === "month") {
      const d = Number(s.slice(-2));
      return Number.isFinite(d) && d > 0 ? `${d}日` : s;
    }
    if (gran === "year") {
      const m = Number(s.slice(-2));
      return Number.isFinite(m) && m > 0 ? `${m}月` : s;
    }
    return s;
  }

  function renderPeriodPicker(gran, val) {
    const v = val || defaultTargetFor(gran);
    if (gran === "day") return `<input type="date" id="stTargetInput" class="ctrl time-step-input" value="${esc(v.slice(0, 10))}">`;
    if (gran === "month") return `<input type="month" id="stTargetInput" class="ctrl time-step-input" value="${esc(v.slice(0, 7))}">`;
    const y = Number(v) || new Date().getFullYear();
    return `<select id="stTargetInput" class="ctrl time-step-input">${[y - 2, y - 1, y, y + 1].map((yr) => `<option value="${yr}" ${yr === y ? "selected" : ""}>${yr} 年</option>`).join("")}</select>`;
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
      { label: "当日合格率", value: dm.pass_rate != null ? `${num(dm.pass_rate, 1)}%` : "—", tone: "ok" },
      { label: "当月合格率", value: mm.pass_rate != null ? `${num(mm.pass_rate, 1)}%` : "—", tone: "ok" },
      { label: "当年合格率", value: ym.pass_rate != null ? `${num(ym.pass_rate, 1)}%` : "—", tone: "accent" },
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
                      <td class="num">${row.m.pass_rate != null ? `<span class="pill ${row.m.pass_rate >= 85 ? "ok" : "warn"}">${num(row.m.pass_rate, 1)}%</span>` : "—"}</td>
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

    C().renderGauge(document.getElementById("stOvGDay"), dm.pass_rate ?? null, { unit: "%", label: "当日", color: p.ok });
    C().renderGauge(document.getElementById("stOvGMonth"), mm.pass_rate ?? null, { unit: "%", label: "当月", color: p.c1 });
    C().renderGauge(document.getElementById("stOvGYear"), ym.pass_rate ?? null, { unit: "%", label: "当年", color: p.c2 });

    const mBuckets = monthP.buckets || [];
    const mShown = mBuckets.length > 16 ? mBuckets.filter((_, i) => i % 2 === 0) : mBuckets;
    C().renderColumnChart(
      document.getElementById("stOvMonthChart"),
      mShown.map((b) => b.bucket),
      [
        { label: "实时均值", color: p.ok, values: mShown.map((b) => b.actual_avg ?? null) },
        { label: "预测均值", color: p.c1, values: mShown.map((b) => b.pred_avg ?? null) },
      ],
      { width: 720, height: 205, unit }
    );

    const yBuckets = yearP.buckets || [];
    C().renderColumnChart(
      document.getElementById("stOvYearChart"),
      yBuckets.map((b) => b.bucket),
      [
        { label: "实时均值", color: p.ok, values: yBuckets.map((b) => b.actual_avg ?? null) },
        { label: "预测均值", color: p.c2, values: yBuckets.map((b) => b.pred_avg ?? null) },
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
    const pt0 = domPts.find((p) => p.id === state.selectedPoint) || domPts[0] || state.points[0];
    state.selectedPoint = pt0?.id || (activeDom === "weather" ? "P008" : "P001");
    const metricChoices = METRICS_BY_DOMAIN[activeDom] || METRICS_BY_DOMAIN.renewable;
    if (!metricChoices.some((m) => m.id === statsState.metric)) {
      statsState.metric = metricChoices[0].id;
    }

    const ensureStatsTarget = () => {
      const gran = statsState.granularity || "day";
      if (
        !statsState.target ||
        (gran === "day" && statsState.target.length !== 10) ||
        (gran === "month" && statsState.target.length !== 7) ||
        (gran === "year" && statsState.target.length !== 4)
      ) {
        statsState.target = defaultTargetFor(gran);
      }
      return gran;
    };
    const initGran = ensureStatsTarget();

    const domMeta = ctx.domainMeta || state.domainMeta(activeDom);
    const searchKey = `stats:${activeDom}`;
    const prevKw = state._treeSearchByKey?.[searchKey] || "";
    const PT = () => window.ForecastPointTree;

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="points-workspace" id="statsWorkspace">
        ${PT().renderSingleSelectTreeShell({
          idPrefix: "stats",
          domain: activeDom,
          domainMeta: domMeta,
          points: domPts,
          selectedId: state.selectedPoint,
          keyword: prevKw,
        })}
        <div class="points-main-col">
          <section class="panel compact-form-panel" style="padding:5px 9px">
            <div class="panel-head" style="margin:0;flex-wrap:nowrap;gap:6px">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:nowrap;min-width:0">
                <div class="time-stepper">
                  <button type="button" class="btn time-step-btn" id="psStepPrevBtn" title="上一个周期">◀</button>
                  <div class="seg-group" id="psGranSeg">
                    <button type="button" class="seg-btn ${initGran === "day" ? "active" : ""}" data-gran="day">按日</button>
                    <button type="button" class="seg-btn ${initGran === "month" ? "active" : ""}" data-gran="month">按月</button>
                    <button type="button" class="seg-btn ${initGran === "year" ? "active" : ""}" data-gran="year">按年</button>
                  </div>
                  <button type="button" class="btn time-step-btn" id="psStepNextBtn" title="下一个周期">▶</button>
                </div>
                <div id="psTargetWrap">${renderPeriodPicker(initGran, statsState.target)}</div>
                <button type="button" class="btn" id="psJumpDbBtn" hidden title="跳转至数据库最新有记录周期"></button>
                <select id="psMetricSel" class="ctrl" style="max-width:132px" aria-label="统计要素">
                  ${metricChoices.map((m) => `<option value="${m.id}" ${m.id === statsState.metric ? "selected" : ""}>${esc(m.label)}</option>`).join("")}
                </select>
                <select id="psHorizonSel" class="ctrl" style="max-width:92px" aria-label="对比尺度">
                  <option value="ultrashort" ${statsState.horizon === "ultrashort" ? "selected" : ""}>日内 4h</option>
                  <option value="day_ahead" ${statsState.horizon === "day_ahead" ? "selected" : ""}>日前 24h</option>
                  <option value="week_ahead" ${statsState.horizon === "week_ahead" ? "selected" : ""}>周前 7d</option>
                </select>
                <div class="seg-group" id="psAggModeSeg" aria-label="统计口径" hidden>
                  <button type="button" class="seg-btn ${statsState.aggMode !== "power" ? "active" : ""}" data-agg="energy">电量</button>
                  <button type="button" class="seg-btn ${statsState.aggMode === "power" ? "active" : ""}" data-agg="power">均功</button>
                </div>
              </div>
              <div class="panel-head-actions" style="flex-wrap:nowrap;flex-shrink:0">
                <div class="seg-group" id="psChartTypeSeg">
                  <button type="button" class="seg-btn ${statsState.chartType === "cols" ? "active" : ""}" data-pct="cols">柱图</button>
                  <button type="button" class="seg-btn ${statsState.chartType === "lines" ? "active" : ""}" data-pct="lines">曲线</button>
                </div>
                <button type="button" class="btn btn-primary" id="psExportCsvBtn">${esc(t("action.exportCsv"))}</button>
              </div>
            </div>
          </section>

          <div class="dash-grid-sys">
            <section class="panel">
              <div class="panel-head">
                <h2 id="psMainTitle">周期统计</h2>
              </div>
              <div class="chart-wrap">
                <div class="chart-legend">
                  <div class="chart-legend-items" id="psMainLegend"></div>
                  <span class="chart-readout" id="psMainReadout">—</span>
                </div>
                <svg class="chart-svg" id="psMainChart"></svg>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2>合格率与拟合度</h2>
                <span class="pill ok" id="psNmaePill">nMAE —</span>
              </div>
              <div class="visual-row-2" style="flex:1 1 auto">
                <div class="sub-card-box"><h3>周期总合格率</h3><svg class="chart-svg" id="psPassGauge"></svg></div>
                <div class="sub-card-box"><h3>周期拟合度 R²</h3><svg class="chart-svg" id="psR2Gauge"></svg></div>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2 id="psResTitle">偏差分布</h2>
                <span class="pill" id="psBiasPill">—</span>
              </div>
              <svg class="chart-svg" id="psResidualChart"></svg>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2 id="psTableTitle">统计明细</h2>
                <span class="pill accent" id="psBucketPill">—</span>
              </div>
              <div class="table-wrap">
                <table class="data-table">
                  <thead id="psTableHead"></thead>
                  <tbody id="psTableBody"></tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;

    let curData = null;
    let curAvailMax = "";
    let psSeq = 0;

    function bindTargetPicker() {
      document.getElementById("stTargetInput")?.addEventListener("change", (e) => {
        if (e.target.value) {
          statsState.target = e.target.value;
          refreshStatsData();
        }
      });
    }

    function syncPeriodPickerDom(rebuildType = false) {
      const gran = ensureStatsTarget();
      const wrap = document.getElementById("psTargetWrap");
      const existing = document.getElementById("stTargetInput");
      const wantTag = gran === "year" ? "SELECT" : "INPUT";
      const wantType = gran === "month" ? "month" : "date";
      if (wrap) {
        if (rebuildType || !existing || existing.tagName !== wantTag || (wantTag === "INPUT" && existing.type !== wantType)) {
          wrap.innerHTML = renderPeriodPicker(gran, statsState.target);
          bindTargetPicker();
        } else {
          existing.value = gran === "month" ? statsState.target.slice(0, 7) : gran === "year" ? statsState.target.slice(0, 4) : statsState.target.slice(0, 10);
        }
      }
      stage.querySelectorAll("#psGranSeg [data-gran]").forEach((b) => b.classList.toggle("active", b.dataset.gran === gran));
    }

    function renderStatsContent() {
      const data = curData;
      if (!data) return;
      const gran = statsState.granularity || "day";
      const buckets = data.buckets || [];
      const sum = data.summary || {};
      const om = sum.metrics || {};
      const rawUnit = data.unit || "";
      const isPowerMetric = ["renewable_power_kw", "pv_power_kw", "wind_power_kw", "load_kw"].includes(statsState.metric);
      const supportEnergyAgg = (gran === "month" || gran === "year") && isPowerMetric;
      const useEnergy = supportEnergyAgg && statsState.aggMode !== "power";
      const displayUnit = useEnergy ? "kWh" : rawUnit;
      const aggTitleLabel = useEnergy ? "电量" : supportEnergyAgg ? "平均功率" : "各时刻";
      const granTitle =
        gran === "day"
          ? `按日各时刻 (${data.target})`
          : gran === "month"
          ? `按月各日${aggTitleLabel} (${data.target})`
          : `按年各月${aggTitleLabel} (${data.target})`;
      const bucketColTitle = gran === "day" ? "时刻" : gran === "month" ? "日期" : "月份";
      const actColLabel = useEnergy ? "实测电量" : supportEnergyAgg ? "实测均功" : "实时均";
      const prdColLabel = useEnergy ? "预测电量" : supportEnergyAgg ? "预测均功" : "预测均";
      const biasColLabel = useEnergy ? "电量偏差" : "BIAS";
      const valDigits = useEnergy ? (gran === "year" ? 0 : 1) : 2;
      const bucketActVal = (b) => (useEnergy ? (b.actual_kwh ?? null) : (b.actual_avg ?? null));
      const bucketPrdVal = (b) => (useEnergy ? (b.pred_kwh ?? null) : (b.pred_avg ?? null));
      const bucketErrVal = (b) => (useEnergy ? (b.error_kwh ?? null) : (b.error ?? b.bias ?? null));

      const aggSeg = document.getElementById("psAggModeSeg");
      if (aggSeg) {
        aggSeg.hidden = !supportEnergyAgg;
        aggSeg.querySelectorAll("[data-agg]").forEach((b) => b.classList.toggle("active", (b.dataset.agg === "energy") === useEnergy));
      }

      const jumpBtn = document.getElementById("psJumpDbBtn");
      if (jumpBtn) {
        if (!data.has_data && curAvailMax) {
          jumpBtn.textContent = `库内最新 ${curAvailMax}`;
          jumpBtn.hidden = false;
        } else {
          jumpBtn.hidden = true;
        }
      }

      if (supportEnergyAgg) {
        U().renderKpiStrip([
          { label: "实/预电量", value: `${num(sum.actual_kwh, 0)}/${num(sum.pred_kwh, 0)}`, unit: "kWh", tone: "ok" },
          { label: "实/预均功", value: `${num(sum.actual_avg, 1)}/${num(sum.pred_avg, 1)}`, unit: rawUnit, tone: "accent" },
          { label: useEnergy ? "均日/月MAE" : "MAE", value: useEnergy ? num(sum.kwh_mae, 1) : num(om.mae, 2), unit: displayUnit },
          { label: "合格率", value: om.pass_rate != null ? `${num(om.pass_rate, 1)}%` : "—", tone: "ok" },
        ]);
      } else {
        U().renderKpiStrip([
          { label: "实/预均值", value: `${num(sum.actual_avg, 1)}/${num(sum.pred_avg, 1)}`, unit: rawUnit, tone: "ok" },
          { label: "MAE", value: num(om.mae, 2), unit: rawUnit, tone: "accent" },
          { label: "RMSE", value: num(om.rmse, 2), unit: rawUnit },
          { label: "合格率", value: om.pass_rate != null ? `${num(om.pass_rate, 1)}%` : "—", tone: "ok" },
        ]);
      }

      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setTxt("psMainTitle", `${state.selectedPoint} · ${granTitle} (${displayUnit})`);
      setTxt("psMainReadout", `R² ${num(om.r2, 3)} · ${useEnergy ? `偏差 ${num(sum.kwh_bias, 1)}` : `BIAS ${num(om.bias, 3)}`} ${displayUnit}`);
      setTxt("psNmaePill", `nMAE ${om.nmae != null ? `${num(om.nmae, 2)}%` : "—"}`);
      setTxt("psResTitle", `各${bucketColTitle}${useEnergy ? "电量" : "功率"}偏差分布`);
      setTxt("psBiasPill", `${useEnergy ? `均偏 ${num(sum.kwh_bias, 1)}` : `BIAS ${num(om.bias, 3)}`} ${displayUnit}`);
      setTxt("psTableTitle", `统计明细 (${displayUnit})`);
      setTxt("psBucketPill", `${buckets.length} 桶${sum.actual_kwh != null ? ` · ${num(sum.actual_kwh, 0)} kWh` : ""}`);

      const leg = document.getElementById("psMainLegend");
      if (leg) {
        leg.innerHTML = `<span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>${esc(actColLabel)}</span>
          <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>${esc(prdColLabel)}</span>`;
      }

      const thead = document.getElementById("psTableHead");
      if (thead) {
        thead.innerHTML = `<tr><th>${bucketColTitle}</th><th class="num">${esc(actColLabel)}</th><th class="num">${esc(prdColLabel)}</th><th class="num">${esc(biasColLabel)}</th><th class="num">MAE</th><th class="num">合格率</th></tr>`;
      }
      const tbody = document.getElementById("psTableBody");
      if (tbody) {
        tbody.innerHTML = buckets
          .map(
            (b) => `<tr title="均功 ${num(b.actual_avg, 2)}/${num(b.pred_avg, 2)} ${esc(rawUnit)}${b.actual_kwh != null ? ` · 电量 ${num(b.actual_kwh, 1)}/${num(b.pred_kwh, 1)} kWh` : ""} · R² ${num(b.r2, 3)}">
              <td class="num"><b>${esc(b.bucket)}</b></td>
              <td class="num" style="color:var(--ok)"><b>${num(bucketActVal(b), valDigits)}</b></td>
              <td class="num" style="color:var(--accent)">${num(bucketPrdVal(b), valDigits)}</td>
              <td class="num">${num(bucketErrVal(b), valDigits)}</td>
              <td class="num"><b>${num(b.mae, 2)}</b></td>
              <td class="num">${b.pass_rate != null ? `<span class="pill ${b.pass_rate >= 85 ? "ok" : "warn"}">${num(b.pass_rate, 0)}%</span>` : "—"}</td>
            </tr>`
          )
          .join("");
      }

      const p = C().palette();
      const svg = document.getElementById("psMainChart");
      if (statsState.chartType === "cols") {
        let shown = buckets;
        if (buckets.length > 16) {
          const step = Math.ceil(buckets.length / 15);
          shown = buckets.filter((_, i) => i % step === 0 || i === buckets.length - 1);
        }
        C().renderColumnChart(
          svg,
          shown.map((b) => formatBucketAxisLabel(gran, b.bucket)),
          [
            { label: actColLabel, color: p.ok, values: shown.map((b) => bucketActVal(b)) },
            { label: prdColLabel, color: p.c1, values: shown.map((b) => bucketPrdVal(b)) },
          ],
          { width: 880, height: 225, unit: displayUnit }
        );
      } else {
        C().renderLineChart(
          svg,
          buckets.map((b) => ({ timestamp: b.timestamp, axis_label: formatBucketAxisLabel(gran, b.bucket), act_v: bucketActVal(b), prd_v: bucketPrdVal(b) })),
          [
            { key: "act_v", label: actColLabel, unit: displayUnit, color: p.ok, width: 2.5, area: true },
            { key: "prd_v", label: prdColLabel, unit: displayUnit, color: p.c1, width: 2.1 },
          ],
          { width: 880, height: 225, tightY: statsState.metric === "temperature_c", xAxisMode: gran, readoutEl: document.getElementById("psMainReadout") }
        );
      }
      C().renderGauge(document.getElementById("psPassGauge"), om.pass_rate ?? null, { unit: "%", label: "合格率", color: p.ok });
      C().renderGauge(document.getElementById("psR2Gauge"), om.r2 != null ? Math.max(0, Math.min(100, Number(om.r2) * 100)) : null, { unit: "%", label: "R²×100", color: p.c1 });
      const validResBuckets = buckets
        .map((b) => ({ error: bucketErrVal(b) }))
        .filter((x) => x.error !== null && x.error !== undefined && Number.isFinite(Number(x.error)));
      C().renderResidualBarChart(
        document.getElementById("psResidualChart"),
        validResBuckets,
        { width: 460, height: 130, title: `各${bucketColTitle}${useEnergy ? "电量" : ""}偏差 (${displayUnit})` }
      );
    }

    async function refreshStatsData() {
      const mySeq = ++psSeq;
      const gran = ensureStatsTarget();
      const qs = new URLSearchParams({
        point_id: state.selectedPoint,
        granularity: gran,
        target: statsState.target,
        metric: statsState.metric,
        horizon: statsState.horizon,
      });
      const data = await api.get(`/api/period-stats?${qs}`);
      if ((ctx.isStale && ctx.isStale()) || mySeq !== psSeq) return;
      curData = data;
      curAvailMax = data.available_date_range?.obs_max_date || data.available_date_range?.max_date || "";
      renderStatsContent();
    }

    PT().bindSingleSelectTreeShell({
      idPrefix: "stats",
      domain: activeDom,
      points: domPts,
      selectedId: state.selectedPoint,
      searchStoreKey: searchKey,
      state,
      onSelect: () => refreshStatsData(),
    });

    bindTargetPicker();

    stage.querySelectorAll("#psGranSeg [data-gran]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (statsState.granularity === btn.dataset.gran) return;
        statsState.granularity = btn.dataset.gran;
        statsState.target = defaultTargetFor(btn.dataset.gran);
        syncPeriodPickerDom(true);
        refreshStatsData();
      });
    });
    document.getElementById("psStepPrevBtn")?.addEventListener("click", () => {
      statsState.target = shiftPeriodTarget(statsState.granularity || "day", statsState.target, -1);
      syncPeriodPickerDom(false);
      refreshStatsData();
    });
    document.getElementById("psStepNextBtn")?.addEventListener("click", () => {
      statsState.target = shiftPeriodTarget(statsState.granularity || "day", statsState.target, 1);
      syncPeriodPickerDom(false);
      refreshStatsData();
    });
    document.getElementById("psJumpDbBtn")?.addEventListener("click", () => {
      if (!curAvailMax) return;
      const g = statsState.granularity || "day";
      statsState.target = g === "year" ? curAvailMax.slice(0, 4) : g === "month" ? curAvailMax.slice(0, 7) : curAvailMax.slice(0, 10);
      syncPeriodPickerDom(false);
      refreshStatsData();
    });
    stage.querySelectorAll("#psAggModeSeg [data-agg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (statsState.aggMode === btn.dataset.agg) return;
        statsState.aggMode = btn.dataset.agg;
        renderStatsContent();
      });
    });
    document.getElementById("psMetricSel")?.addEventListener("change", (e) => {
      statsState.metric = e.target.value;
      refreshStatsData();
    });
    document.getElementById("psHorizonSel")?.addEventListener("change", (e) => {
      statsState.horizon = e.target.value;
      refreshStatsData();
    });
    stage.querySelectorAll("#psChartTypeSeg [data-pct]").forEach((btn) => {
      btn.addEventListener("click", () => {
        statsState.chartType = btn.dataset.pct;
        stage.querySelectorAll("#psChartTypeSeg [data-pct]").forEach((b) => b.classList.toggle("active", b === btn));
        renderStatsContent();
      });
    });
    document.getElementById("psExportCsvBtn")?.addEventListener("click", () => {
      Q().downloadCSV(
        curData?.buckets || [],
        ["bucket", "actual_kwh", "pred_kwh", "error_kwh", "actual_avg", "pred_avg", "actual_max", "pred_max", "actual_min", "pred_min", "bias", "mae", "rmse", "nmae", "r2", "pass_rate"],
        `period-stats-${statsState.granularity}-${curData?.target || statsState.target}-${state.selectedPoint}`
      );
    });

    await refreshStatsData();
  }

  window.ForecastStatsViews = { renderStatsScreen, renderStatsWork };
})();
