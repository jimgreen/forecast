/* 实时监视模块：大屏主页面 (/realtime-monitor/overview) + 四线 8 维操作台 (/realtime-monitor)
 * 专注单点「周前 / 日前短期 / 日内超短期 / 实时值」四线同图与 8 种时间维度精度追踪。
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

  const TIME_MODES = [
    { id: "day", label: "当日" },
    { id: "month", label: "当月" },
    { id: "year", label: "当年" },
  ];

  const monitorState = {
    granularity: "day", // "day" | "month" | "year"
    metric: "",
    targetValue: "",
    errMetric: "mae",
    bottomMode: "err_lines",
    visibleLines: { actual: true, intraday: true, day_ahead: true, week_ahead: true, band: true },
    autoRefresh: false,
    timer: null,
  };

  function defaultTargetFor(gran) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const yyyy = now.getFullYear();
    const mm = pad(now.getMonth() + 1);
    const dd = pad(now.getDate());
    if (gran === "month") return `${yyyy}-${mm}`;
    if (gran === "year") return String(yyyy);
    return `${yyyy}-${mm}-${dd}`;
  }

  function shiftTargetValue(gran, val, delta) {
    const pad = (n) => String(n).padStart(2, "0");
    const cur = val || defaultTargetFor(gran);
    if (gran === "year") {
      const y = Number(String(cur).slice(0, 4)) || new Date().getFullYear();
      return String(y + delta);
    }
    if (gran === "month") {
      const m = String(cur).match(/^(\d{4})-(\d{2})/);
      const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1 + delta, 1) : new Date();
      return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}`;
    }
    const m = String(cur).match(/^(\d{4})-(\d{2})-(\d{2})/);
    const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta) : new Date();
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }

  function formatPeriodText(gran, val) {
    const v = val || defaultTargetFor(gran);
    if (gran === "year") return `${String(v).slice(0, 4)}年`;
    if (gran === "month") return String(v).slice(0, 7);
    return String(v).slice(0, 10);
  }

  function renderTargetPicker(gran, currentVal) {
    const val = currentVal || defaultTargetFor(gran);
    if (gran === "month") return `<input type="month" id="monTargetInput" class="ctrl time-step-input" value="${esc(val.slice(0, 7))}" aria-label="当前月份">`;
    if (gran === "year") {
      const y = Number(String(val).slice(0, 4)) || new Date().getFullYear();
      const yrs = [y - 3, y - 2, y - 1, y, y + 1, y + 2];
      return `<select id="monTargetInput" class="ctrl time-step-input" aria-label="当前年份">${yrs.map((yr) => `<option value="${yr}" ${yr === y ? "selected" : ""}>${yr} 年</option>`).join("")}</select>`;
    }
    return `<input type="date" id="monTargetInput" class="ctrl time-step-input" value="${esc(val.slice(0, 10))}" aria-label="当前日期">`;
  }

  /* ==================== 实时监视 · 大屏主页面 ==================== */
  let monOverlayWeather = false;

  async function renderMonitorScreen(ctx) {
    const { state, api, navigate } = ctx;
    const pt = state.points.find((x) => x.id === state.selectedPoint) || state.points[0];
    const [monToday, monMonth, monYear, dashToday] = await Promise.all([
      api.get(`/api/realtime-monitor?point_id=${encodeURIComponent(pt.id)}&window_mode=today`),
      api.get(`/api/realtime-monitor?point_id=${encodeURIComponent(pt.id)}&window_mode=this_month`),
      api.get(`/api/realtime-monitor?point_id=${encodeURIComponent(pt.id)}&window_mode=this_year`),
      api.get(`/api/daily-dashboard?point_id=${encodeURIComponent(pt.id)}&day=today`).catch(() => ({ series: [], realtime_snapshot: {} })),
    ]);
    const mI = monToday.metrics?.intraday || {};
    const mD = monToday.metrics?.day_ahead || {};
    const mW = monToday.metrics?.week_ahead || {};
    const dashSeries = dashToday.series || [];
    const wxByTs = new Map(dashSeries.map((r) => [String(r.timestamp || "").slice(0, 16), r]));
    const rows = (monToday.series || []).map((r, i) => {
      const w = wxByTs.get(String(r.timestamp || "").slice(0, 16)) || dashSeries[i] || {};
      return {
        ...r,
        polar_wind: w.wind_speed_actual ?? w.wind_speed_mps ?? null,
      };
    });
    const unit = monToday.unit || "";
    const snap = dashToday.realtime_snapshot || {};
    const wcMon = U().calcWindChill(snap.temperature_c, snap.wind_speed_mps);
    const impPct = mW.rmse && mI.rmse ? ((1 - mI.rmse / mW.rmse) * 100) : null;

    U().renderKpiStrip([
      { label: "监视主点", value: monToday.point_name, tone: "accent" },
      { label: "实时值", value: num(monToday.latest?.actual, 2), unit, tone: "ok" },
      { label: "日内合格率", value: mI.pass_rate != null ? `${num(mI.pass_rate, 1)}%` : "—", tone: "ok" },
      { label: "日前合格率", value: mD.pass_rate != null ? `${num(mD.pass_rate, 1)}%` : "—", tone: "accent" },
      { label: "周前合格率", value: mW.pass_rate != null ? `${num(mW.pass_rate, 1)}%` : "—", tone: "warn" },
      { label: "日/月/年 MAE", value: `${num(mI.mae, 2)} / ${num(monMonth.metrics?.intraday?.mae, 2)} / ${num(monYear.metrics?.intraday?.mae, 2)}`, unit },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: "周前 7d 基线", path: "/launch/overview" },
          { label: "日前 24h 校准", path: "/system" },
          { label: "日内 4h 滚动监视", active: true, path: "/realtime-monitor" },
          { label: "多周期统计", path: "/stats/overview" },
        ],
        [
          { label: `LIVE 风速 ${num(snap.wind_speed_mps, 1)}m/s · 风寒 ${wcMon != null ? num(wcMon, 1) : "—"}°C`, tone: wcMon != null && wcMon <= -20 ? "warn" : "accent", live: true },
          { label: impPct != null ? `日内较周前 RMSE ${impPct >= 0 ? "-" : "+"}${num(Math.abs(impPct), 1)}%` : "四线同步监视", tone: "ok" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>四线同图实时监视</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <button type="button" class="chip-btn ${monOverlayWeather ? "active" : ""}" id="monScrWxBtn">＋叠加风速耦合</button>
              <button type="button" class="btn" data-go="/stats/overview">日/月/年统计 →</button>
              <button type="button" class="btn btn-primary" data-go="/realtime-monitor">8 维精细监视 →</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="monScrLegend"></div>
              <span class="chart-readout" id="monScrReadout">—</span>
            </div>
            <svg class="chart-svg" id="monScrFourChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三尺度合格率 & 误差对比</h2>
            <span class="pill ok">当日 / 当月 / 当年</span>
          </div>
          <div class="visual-row-3" style="flex:0 0 112px">
            <div class="sub-card-box"><h3>日内超短期</h3><svg class="chart-svg" id="monScrG1"></svg></div>
            <div class="sub-card-box"><h3>日前短期</h3><svg class="chart-svg" id="monScrG2"></svg></div>
            <div class="sub-card-box"><h3>周前预测</h3><svg class="chart-svg" id="monScrG3"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>当日 / 当月 / 当年 三尺度 MAE 对比 (${esc(unit)})</h3>
            <svg class="chart-svg" id="monScrTimeCols"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>独立预测点实时态势墙</h2>
            <span class="pill">点击切换点位</span>
          </div>
          <div class="module-cards-3">
            ${(() => {
              const pool = state.pointsForDomain(state.activeDomain || "all");
              const picked = [
                pool.find((x) => x.domain === "mixed" || x.domain === "renewable"),
                pool.find((x) => x.domain === "load"),
                pool.find((x) => x.domain === "weather"),
              ].filter(Boolean);
              for (const cand of pool) {
                if (picked.length >= 3) break;
                if (!picked.some((p) => p.id === cand.id)) picked.push(cand);
              }
              return picked.slice(0, 3).map(
                (x, i) => `<article class="drill-card" data-watch-id="${esc(x.id)}">
                  <div class="drill-card-head"><strong>${esc(x.name)}</strong><span class="pill accent">${esc(t(`scope.${x.scope_level || "grid"}`))}</span></div>
                  <div class="drill-metrics">
                    <div class="drill-metric"><span>域 / 编号</span><b>${esc(t(`domain.${x.domain || "mixed"}`))} · ${esc(x.id)}</b></div>
                    <div class="drill-metric"><span>气象 / 容量</span><b>${x.weather_point_id ? esc(x.weather_point_id) : "自观测"}${Number(x.pv) + Number(x.wind) > 0 ? ` · ${num(Number(x.pv) + Number(x.wind), 0)}kW` : Number(x.load_capacity_kw) > 0 ? ` · ${num(x.load_capacity_kw, 0)}kW` : ""}</b></div>
                  </div>
                  ${C().sparklineSvg(rows.slice(i * 8, i * 8 + 28).map((r) => r.actual), ["var(--ok)", "var(--chart-c1)", "var(--chart-c2)"][i % 3])}
                  <div class="drill-card-foot"><span>四线对比 · 8 维误差</span><span style="color:var(--accent)">监视 →</span></div>
                </article>`
              ).join("");
            })()}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>当日三尺度误差收敛汇总</h2>
            <button type="button" class="btn-link" data-go="/realtime-monitor">8 维筛选 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>预测尺度</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">nMAE%</th><th class="num">R²</th><th class="num">合格率%</th></tr></thead>
              <tbody>
                <tr class="selected"><td><span class="pill ok">日内超短期</span></td><td class="num"><b>${num(mI.mae, 3)}</b></td><td class="num"><b>${num(mI.rmse, 3)}</b></td><td class="num">${num(mI.nmae, 2)}</td><td class="num">${num(mI.r2, 3)}</td><td class="num"><b>${num(mI.pass_rate, 1)}%</b></td></tr>
                <tr><td><span class="pill accent">日前短期</span></td><td class="num">${num(mD.mae, 3)}</td><td class="num">${num(mD.rmse, 3)}</td><td class="num">${num(mD.nmae, 2)}</td><td class="num">${num(mD.r2, 3)}</td><td class="num">${num(mD.pass_rate, 1)}%</td></tr>
                <tr><td><span class="pill warn">周前预测</span></td><td class="num">${num(mW.mae, 3)}</td><td class="num">${num(mW.rmse, 3)}</td><td class="num">${num(mW.nmae, 2)}</td><td class="num">${num(mW.r2, 3)}</td><td class="num">${num(mW.pass_rate, 1)}%</td></tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    function drawMonScrChart() {
      const specs = [
        { key: "actual", label: "实时值", unit, color: p.ok, width: 2.6, area: true },
        { key: "intraday", label: "日内", unit, color: p.c1, width: 2.0 },
        { key: "day_ahead", label: "日前", unit, color: p.c2, width: 1.7, dashed: true },
        { key: "week_ahead", label: "周前", unit, color: p.c5, width: 1.5, dashed: true },
      ];
      if (monOverlayWeather) {
        specs.push({ key: "polar_wind", label: "极地风速", unit: "m/s", color: p.c4, width: 1.8, dashed: true });
      }
      const showScrBand = !monOverlayWeather && rows.some((r) => r.p10 != null && r.p90 != null);
      const leg = document.getElementById("monScrLegend");
      if (leg) {
        leg.innerHTML =
          specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`).join("") +
          (showScrBand ? `<span class="chart-legend-item"><i class="legend-swatch" style="background:${p.c1};opacity:0.28"></i>P10–P90</span>` : "");
      }
      C().renderLineChart(document.getElementById("monScrFourChart"), rows, specs, {
        width: 900,
        height: 245,
        normalize: monOverlayWeather,
        band: showScrBand ? { lowerKey: "p10", upperKey: "p90", color: p.c1, label: "P10–P90", unit } : null,
        readoutEl: document.getElementById("monScrReadout"),
      });
    }
    drawMonScrChart();
    document.getElementById("monScrWxBtn")?.addEventListener("click", (e) => {
      monOverlayWeather = !monOverlayWeather;
      e.currentTarget.classList.toggle("active", monOverlayWeather);
      drawMonScrChart();
    });
    C().renderGauge(document.getElementById("monScrG1"), mI.pass_rate ?? null, { unit: "%", label: "日内", color: p.ok });
    C().renderGauge(document.getElementById("monScrG2"), mD.pass_rate ?? null, { unit: "%", label: "日前", color: p.c1 });
    C().renderGauge(document.getElementById("monScrG3"), mW.pass_rate ?? null, { unit: "%", label: "周前", color: p.c2 });
    C().renderColumnChart(
      document.getElementById("monScrTimeCols"),
      ["当日", "当月", "当年"],
      [
        { label: "日内", color: p.ok, values: [mI.mae ?? null, monMonth.metrics?.intraday?.mae ?? null, monYear.metrics?.intraday?.mae ?? null] },
        { label: "日前", color: p.c1, values: [mD.mae ?? null, monMonth.metrics?.day_ahead?.mae ?? null, monYear.metrics?.day_ahead?.mae ?? null] },
        { label: "周前", color: p.c2, values: [mW.mae ?? null, monMonth.metrics?.week_ahead?.mae ?? null, monYear.metrics?.week_ahead?.mae ?? null] },
      ],
      { width: 460, height: 130, unit }
    );

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    stage.querySelectorAll("[data-watch-id]").forEach((el) => el.addEventListener("click", () => { state.selectedPoint = el.dataset.watchId; navigate("/realtime-monitor"); }));
  }

  /* ==================== 实时监视 · 四线 8 维操作台 ==================== */
  async function renderRealtimeMonitor(ctx) {
    const { state, api, domain } = ctx;
    if (monitorState.timer) {
      clearInterval(monitorState.timer);
      monitorState.timer = null;
    }

    const activeDom = domain || state.activeDomain || "renewable";
    const domPts = state.pointsForDomain(activeDom);
    const pt0 = domPts.find((p) => p.id === state.selectedPoint) || domPts[0] || state.points[0];
    state.selectedPoint = pt0?.id || (activeDom === "weather" ? "P008" : "P001");
    const metricsForPoint = (dom, pt) => {
      if (dom === "weather") return METRICS_BY_DOMAIN.weather;
      if (dom === "load") return METRICS_BY_DOMAIN.load;
      if (dom === "renewable") {
        const hasPv = Number(pt?.pv || 0) > 0;
        const hasWind = Number(pt?.wind || 0) > 0;
        if (hasPv && hasWind) return METRICS_BY_DOMAIN.renewable;
        if (hasWind) return [{ id: "wind_power_kw", label: "风电出力 (kW)" }];
        if (hasPv) return [{ id: "pv_power_kw", label: "光伏出力 (kW)" }];
        return METRICS_BY_DOMAIN.renewable;
      }
      return METRICS_BY_DOMAIN[dom] || METRICS_BY_DOMAIN.renewable;
    };
    let metricChoices = metricsForPoint(activeDom, pt0);
    if (!metricChoices.some((m) => m.id === monitorState.metric)) {
      monitorState.metric = metricChoices[0].id;
    }

    const ensureTargetValue = () => {
      const gran = monitorState.granularity || "day";
      if (
        !monitorState.targetValue ||
        (gran === "day" && monitorState.targetValue.length !== 10) ||
        (gran === "month" && monitorState.targetValue.length !== 7) ||
        (gran === "year" && monitorState.targetValue.length !== 4)
      ) {
        monitorState.targetValue = defaultTargetFor(gran);
      }
      return gran;
    };
    const initGran = ensureTargetValue();

    const domMeta = ctx.domainMeta || state.domainMeta(activeDom);
    const searchKey = `monitor:${activeDom}`;
    const prevKw = state._treeSearchByKey?.[searchKey] || "";
    const PT = () => window.ForecastPointTree;

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="points-workspace" id="monitorWorkspace">
        ${PT().renderSingleSelectTreeShell({
          idPrefix: "monitor",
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
                <select id="monMetricSel" class="ctrl" style="max-width:150px" aria-label="监测变量">
                  ${metricChoices.map((m) => `<option value="${m.id}" ${m.id === monitorState.metric ? "selected" : ""}>${esc(m.label)}</option>`).join("")}
                </select>
                <div class="time-stepper" aria-label="时间单位步进">
                  <button type="button" class="btn time-step-btn" id="monStepPrevBtn" title="左移一个时间单位">◀</button>
                  <div class="seg-group" id="monTimeModeSeg">
                    ${TIME_MODES.map((tm) => `<button type="button" class="seg-btn ${initGran === tm.id ? "active" : ""}" data-tmode="${tm.id}">${esc(tm.label)}</button>`).join("")}
                  </div>
                  <button type="button" class="btn time-step-btn" id="monStepNextBtn" title="右移一个时间单位">▶</button>
                </div>
                <div id="monTargetWrap" style="display:inline-flex;align-items:center;gap:4px">
                  ${renderTargetPicker(initGran, monitorState.targetValue)}
                </div>
                <button type="button" class="btn btn-primary" id="monJumpDbBtn" hidden title="跳转至数据库最新有记录日期"></button>
              </div>
              <div class="panel-head-actions" style="flex-wrap:nowrap;flex-shrink:0">
                <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--text-secondary);cursor:pointer;white-space:nowrap">
                  <input type="checkbox" id="monAutoChk" ${monitorState.autoRefresh ? "checked" : ""}> 15s 刷新
                </label>
                <button type="button" class="btn btn-primary" id="monExportCsvBtn">${esc(t("action.exportCsv"))}</button>
              </div>
            </div>
          </section>

          <div class="dash-grid-sys">
            <section class="panel">
              <div class="panel-head" style="flex-wrap:nowrap;gap:6px">
                <h2 id="monFourTitle" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0">${esc(state.selectedPoint)} · 四线监视</h2>
                <div class="preset-chips" id="monLineToggleChips" style="flex-wrap:nowrap;flex-shrink:0">
                  <button type="button" class="chip-btn ${monitorState.visibleLines.actual ? "active" : ""}" data-line="actual">实时值</button>
                  <button type="button" class="chip-btn ${monitorState.visibleLines.intraday ? "active" : ""}" data-line="intraday">日内</button>
                  <button type="button" class="chip-btn ${monitorState.visibleLines.day_ahead ? "active" : ""}" data-line="day_ahead">日前</button>
                  <button type="button" class="chip-btn ${monitorState.visibleLines.week_ahead ? "active" : ""}" data-line="week_ahead">周前</button>
                  <button type="button" class="chip-btn ${monitorState.visibleLines.band ? "active" : ""}" data-line="band" title="显隐 P10–P90 概率置信带">P10-P90</button>
                </div>
              </div>
              <div class="chart-wrap">
                <div class="chart-legend">
                  <div class="chart-legend-items" id="monFourLegend"></div>
                  <span class="chart-readout" id="monFourReadout">—</span>
                </div>
                <svg class="chart-svg" id="monFourChart"></svg>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2>误差对比</h2>
                <div class="seg-group" id="monErrMetricSeg">
                  ${[["mae", "MAE"], ["rmse", "RMSE"], ["nmae", "nMAE%"], ["max_ae", "MaxAE"], ["r2", "R²"]].map(([k, lbl]) => `<button type="button" class="seg-btn ${monitorState.errMetric === k ? "active" : ""}" data-em="${k}">${lbl}</button>`).join("")}
                </div>
              </div>
              <div class="visual-row-3" style="flex:0 0 112px">
                <div class="sub-card-box"><h3><span>日内超短期</span><span class="pill ok">最优</span></h3><svg class="chart-svg" id="monGaugeIntra"></svg></div>
                <div class="sub-card-box"><h3><span>日前短期</span><span class="pill accent">24h</span></h3><svg class="chart-svg" id="monGaugeDay"></svg></div>
                <div class="sub-card-box"><h3><span>周前预测</span><span class="pill warn">7d</span></h3><svg class="chart-svg" id="monGaugeWeek"></svg></div>
              </div>
              <div class="sub-card-box" style="margin-top:6px;flex:1 1 auto">
                <h3 id="monErrBarTitle">周前 / 日前 / 日内 误差指标对比</h3>
                <svg class="chart-svg" id="monErrColChart"></svg>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2>瞬时误差追踪</h2>
                <div class="seg-group" id="monBottomSeg">
                  <button type="button" class="seg-btn ${monitorState.bottomMode === "err_lines" ? "active" : ""}" data-bm="err_lines">三尺度误差</button>
                  <button type="button" class="seg-btn ${monitorState.bottomMode === "intra_bar" ? "active" : ""}" data-bm="intra_bar">日内残差</button>
                  <button type="button" class="seg-btn ${monitorState.bottomMode === "day_bar" ? "active" : ""}" data-bm="day_bar">日前残差</button>
                </div>
              </div>
              <div class="chart-wrap">
                <div class="chart-legend">
                  <div class="chart-legend-items" id="monErrTrendLegend"></div>
                  <span class="chart-readout" id="monErrTrendReadout">—</span>
                </div>
                <svg class="chart-svg" id="monErrTrendChart"></svg>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <h2 id="monMatrixTitle">误差矩阵</h2>
                <span class="pill ok" id="monRmseDropPill">RMSE 降幅 —</span>
              </div>
              <div class="table-wrap">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>尺度</th>
                      <th class="num">MAE</th>
                      <th class="num">RMSE</th>
                      <th class="num">BIAS</th>
                      <th class="num">nMAE%</th>
                      <th class="num">R²</th>
                      <th class="num">合格率</th>
                    </tr>
                  </thead>
                  <tbody id="monMatrixTbody"></tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;

    let curData = null;
    let curRows = [];
    let curUnit = "";
    let curAvailMax = "";
    let monLoadSeq = 0;

    function bindTargetInput() {
      document.getElementById("monTargetInput")?.addEventListener("change", (e) => {
        if (e.target.value) {
          monitorState.targetValue = e.target.value;
          refreshMonitorData();
        }
      });
    }

    function syncTargetPickerDom(rebuildType = false) {
      const gran = ensureTargetValue();
      const wrap = document.getElementById("monTargetWrap");
      const existing = document.getElementById("monTargetInput");
      const wantTag = gran === "year" ? "SELECT" : "INPUT";
      const wantType = gran === "month" ? "month" : "date";
      if (!wrap) return;
      if (rebuildType || !existing || existing.tagName !== wantTag || (wantTag === "INPUT" && existing.type !== wantType)) {
        wrap.innerHTML = renderTargetPicker(gran, monitorState.targetValue);
        bindTargetInput();
      } else {
        existing.value = gran === "month" ? monitorState.targetValue.slice(0, 7) : gran === "year" ? monitorState.targetValue.slice(0, 4) : monitorState.targetValue.slice(0, 10);
      }
      const stepHint = gran === "day" ? "一天" : gran === "month" ? "一月" : "一年";
      const prevBtn = document.getElementById("monStepPrevBtn");
      const nextBtn = document.getElementById("monStepNextBtn");
      if (prevBtn) prevBtn.title = `左移${stepHint}`;
      if (nextBtn) nextBtn.title = `右移${stepHint}`;
      stage.querySelectorAll("#monTimeModeSeg [data-tmode]").forEach((b) => b.classList.toggle("active", b.dataset.tmode === gran));
    }

    function drawCharts() {
      const data = curData || {};
      const rows = curRows;
      const mW = data.metrics?.week_ahead || {};
      const mD = data.metrics?.day_ahead || {};
      const mI = data.metrics?.intraday || {};
      const unit = curUnit;
      const gran = monitorState.granularity || "day";
      const p = C().palette();
      const allLineSpecs = [
        { key: "actual", label: "实时值", unit, color: p.ok, width: 2.6, area: true },
        { key: "intraday", label: "日内超短期", unit, color: p.c1, width: 2.1 },
        { key: "day_ahead", label: "日前短期", unit, color: p.c2, width: 1.8, dashed: true },
        { key: "week_ahead", label: "周前预测", unit, color: p.c5, width: 1.6, dashed: true },
      ];
      const activeSpecs = allLineSpecs.filter((s) => monitorState.visibleLines[s.key]);
      const showBand = Boolean(monitorState.visibleLines.band && rows.some((r) => r.p10 != null && r.p90 != null));
      const fourLeg = document.getElementById("monFourLegend");
      if (fourLeg) {
        fourLeg.innerHTML =
          activeSpecs
            .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${s.label}</span>`)
            .join("") +
          (showBand ? `<span class="chart-legend-item"><i class="legend-swatch" style="background:${p.c1};opacity:0.28"></i>P10–P90</span>` : "");
      }
      C().renderLineChart(document.getElementById("monFourChart"), rows, activeSpecs, {
        width: 920,
        height: 255,
        xAxisMode: gran,
        band: showBand ? { lowerKey: "p10", upperKey: "p90", color: p.c1, label: "P10–P90", unit } : null,
        readoutEl: document.getElementById("monFourReadout"),
      });

      C().renderGauge(document.getElementById("monGaugeIntra"), mI.pass_rate ?? null, { unit: "%", label: "合格率", color: p.ok });
      C().renderGauge(document.getElementById("monGaugeDay"), mD.pass_rate ?? null, { unit: "%", label: "合格率", color: p.c1 });
      C().renderGauge(document.getElementById("monGaugeWeek"), mW.pass_rate ?? null, { unit: "%", label: "合格率", color: p.c2 });

      const emKey = monitorState.errMetric;
      const emUnit = emKey === "nmae" ? "%" : emKey === "r2" ? "" : unit;
      const barTitle = document.getElementById("monErrBarTitle");
      if (barTitle) barTitle.textContent = `周前 / 日前 / 日内 · ${emKey.toUpperCase()} 对比`;
      const hasErrBars = [mI[emKey], mD[emKey], mW[emKey]].some((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
      C().renderCompareBars(
        document.getElementById("monErrColChart"),
        hasErrBars
          ? [
              { label: "日内超短期", value: Math.max(0, Number(mI[emKey] || 0)), highlight: true },
              { label: "日前短期", value: Math.max(0, Number(mD[emKey] || 0)) },
              { label: "周前预测", value: Math.max(0, Number(mW[emKey] || 0)) },
            ]
          : [],
        { width: 460, height: 120, digits: 3, unit: emUnit }
      );

      const errSvg = document.getElementById("monErrTrendChart");
      const errLegend = document.getElementById("monErrTrendLegend");
      const errReadout = document.getElementById("monErrTrendReadout");
      if (monitorState.bottomMode === "err_lines") {
        const errSpecs = [
          { key: "err_intraday", label: "日内误差", unit, color: p.c1, width: 2.0 },
          { key: "err_day", label: "日前误差", unit, color: p.c2, width: 1.7, dashed: true },
          { key: "err_week", label: "周前误差", unit, color: p.c5, width: 1.5, dashed: true },
        ];
        if (errLegend) errLegend.innerHTML = errSpecs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${s.label}</span>`).join("");
        C().renderLineChart(errSvg, rows, errSpecs, { width: 520, height: 175, tightY: true, xAxisMode: gran, readoutEl: errReadout });
      } else {
        const field = monitorState.bottomMode === "intra_bar" ? "err_intraday" : "err_day";
        const lbl = monitorState.bottomMode === "intra_bar" ? "日内瞬时残差" : "日前瞬时残差";
        if (errLegend) errLegend.innerHTML = `<span class="chart-legend-item">${lbl} (${unit})</span>`;
        if (errReadout) errReadout.textContent = `BIAS ${num((field === "err_intraday" ? mI : mD).bias, 3)} ${unit}`;
        const validErrs = rows.filter((r) => r[field] != null && Number.isFinite(Number(r[field]))).slice(-48).map((r) => ({ error: Number(r[field]) }));
        C().renderResidualBarChart(errSvg, validErrs, { width: 520, height: 175, title: `${lbl} (预测 - 实测)` });
      }
    }

    const syncMetricChoicesForPoint = (pt) => {
      metricChoices = metricsForPoint(activeDom, pt);
      if (!metricChoices.some((m) => m.id === monitorState.metric)) {
        monitorState.metric = metricChoices[0].id;
      }
      const sel = document.getElementById("monMetricSel");
      if (sel) {
        sel.innerHTML = metricChoices
          .map((m) => `<option value="${m.id}" ${m.id === monitorState.metric ? "selected" : ""}>${esc(m.label)}</option>`)
          .join("");
        sel.value = monitorState.metric;
      }
    };

    async function refreshMonitorData() {
      const mySeq = ++monLoadSeq;
      const gran = ensureTargetValue();
      const pt = domPts.find((p) => p.id === state.selectedPoint) || domPts[0] || state.points[0];
      syncMetricChoicesForPoint(pt);
      const pointId = pt?.id || state.selectedPoint;
      const apiWindowMode = gran === "day" ? "date" : gran === "month" ? "month" : "year";
      const qs = new URLSearchParams({
        point_id: pointId,
        metric: monitorState.metric,
        window_mode: apiWindowMode,
        target_value: monitorState.targetValue,
      });
      const data = await api.get(`/api/realtime-monitor?${qs}`);
      if ((ctx.isStale && ctx.isStale()) || mySeq !== monLoadSeq) return;

      curData = data;
      curRows = data.series || [];
      curUnit = data.unit || "";
      curAvailMax = data.available_date_range?.obs_max_date || data.available_date_range?.max_date || "";

      const mW = data.metrics?.week_ahead || {};
      const mD = data.metrics?.day_ahead || {};
      const mI = data.metrics?.intraday || {};
      const latest = data.latest || {};
      const periodText = formatPeriodText(gran, monitorState.targetValue);

      const covPicp = data.interval_coverage?.picp_80;
      U().renderKpiStrip([
        { label: "实时值", value: num(latest.actual, 2), unit: curUnit, tone: "ok" },
        { label: "日内 MAE", value: num(mI.mae, 2), unit: curUnit, tone: "ok" },
        { label: "日前 MAE", value: num(mD.mae, 2), unit: curUnit },
        { label: "合格率", value: mI.pass_rate != null ? `${num(mI.pass_rate, 1)}%` : "—", tone: "ok" },
        { label: t("metric.coverage"), value: covPicp != null ? `${num(covPicp, 1)}%` : "—", tone: "accent" },
      ]);

      const fourTitle = document.getElementById("monFourTitle");
      if (fourTitle) fourTitle.textContent = `${pt?.id || pointId} · 四线监视 (${periodText})`;
      const matTitle = document.getElementById("monMatrixTitle");
      const covObj = data.interval_coverage || {};
      const srcHorLbl = covObj.source_horizon === "intraday" ? "日内" : covObj.source_horizon === "day_ahead" ? "日前" : covObj.source_horizon === "week_ahead" ? "周前" : "";
      if (matTitle) {
        const bwTxt = covObj.interval_width != null ? ` · 带宽 ${num(covObj.interval_width, 2)}` : "";
        matTitle.textContent = `误差矩阵 (${curUnit || "无量纲"}${bwTxt})`;
        matTitle.title = srcHorLbl ? `P10–P90 置信带基准尺度：${srcHorLbl} · 80% 覆盖率 ${covObj.picp_80 != null ? `${num(covObj.picp_80, 1)}%` : "—"}` : "";
      }
      const bandChip = stage.querySelector('#monLineToggleChips [data-line="band"]');
      if (bandChip && srcHorLbl) {
        bandChip.title = `显隐 P10–P90 概率置信带（基准：${srcHorLbl}${covObj.picp_80 != null ? ` · 覆盖 ${num(covObj.picp_80, 1)}%` : ""}${covObj.interval_width != null ? ` · 均宽 ${num(covObj.interval_width, 2)} ${curUnit}` : ""}）`;
      }
      const dropPill = document.getElementById("monRmseDropPill");
      if (dropPill) dropPill.textContent = `RMSE 降幅 ${mW.rmse && mI.rmse ? `${num((1 - mI.rmse / mW.rmse) * 100, 1)}%` : "—"}`;

      const jumpBtn = document.getElementById("monJumpDbBtn");
      if (jumpBtn) {
        if (!data.has_data && curAvailMax) {
          jumpBtn.textContent = `库内最新 ${curAvailMax}`;
          jumpBtn.hidden = false;
        } else {
          jumpBtn.hidden = true;
        }
      }

      const tbody = document.getElementById("monMatrixTbody");
      if (tbody) {
        tbody.innerHTML = [
          { label: "日内", m: mI, cls: "selected", badge: "ok" },
          { label: "日前", m: mD, cls: "", badge: "accent" },
          { label: "周前", m: mW, cls: "", badge: "warn" },
        ]
          .map(
            ({ label, m, cls, badge }) => `<tr class="${cls}" title="MAPE ${num(m.mape, 2)}% · MaxAE ${num(m.max_ae, 3)} · 样本 ${m.sample_count ?? 0}">
              <td><span class="pill ${badge}">${esc(label)}</span></td>
              <td class="num"><b>${num(m.mae, 3)}</b></td>
              <td class="num"><b>${num(m.rmse, 3)}</b></td>
              <td class="num">${num(m.bias, 3)}</td>
              <td class="num">${m.nmae != null ? `${num(m.nmae, 1)}%` : "—"}</td>
              <td class="num">${num(m.r2, 3)}</td>
              <td class="num"><b>${m.pass_rate != null ? `${num(m.pass_rate, 1)}%` : "—"}</b></td>
            </tr>`
          )
          .join("");
      }

      drawCharts();
    }

    PT().bindSingleSelectTreeShell({
      idPrefix: "monitor",
      domain: activeDom,
      points: domPts,
      selectedId: state.selectedPoint,
      searchStoreKey: searchKey,
      state,
      onSelect: () => refreshMonitorData(),
    });

    bindTargetInput();

    document.getElementById("monMetricSel")?.addEventListener("change", (e) => {
      monitorState.metric = e.target.value;
      refreshMonitorData();
    });
    stage.querySelectorAll("#monTimeModeSeg [data-tmode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (monitorState.granularity === btn.dataset.tmode) return;
        monitorState.granularity = btn.dataset.tmode;
        monitorState.targetValue = defaultTargetFor(monitorState.granularity);
        syncTargetPickerDom(true);
        refreshMonitorData();
      });
    });
    document.getElementById("monStepPrevBtn")?.addEventListener("click", () => {
      monitorState.targetValue = shiftTargetValue(monitorState.granularity || "day", monitorState.targetValue, -1);
      syncTargetPickerDom(false);
      refreshMonitorData();
    });
    document.getElementById("monStepNextBtn")?.addEventListener("click", () => {
      monitorState.targetValue = shiftTargetValue(monitorState.granularity || "day", monitorState.targetValue, 1);
      syncTargetPickerDom(false);
      refreshMonitorData();
    });
    document.getElementById("monJumpDbBtn")?.addEventListener("click", () => {
      if (!curAvailMax) return;
      const g = monitorState.granularity || "day";
      monitorState.targetValue = g === "year" ? curAvailMax.slice(0, 4) : g === "month" ? curAvailMax.slice(0, 7) : curAvailMax.slice(0, 10);
      syncTargetPickerDom(false);
      refreshMonitorData();
    });
    stage.querySelectorAll("#monLineToggleChips [data-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.dataset.line;
        monitorState.visibleLines[k] = !monitorState.visibleLines[k];
        if (k !== "band" && !["actual", "intraday", "day_ahead", "week_ahead"].some((x) => monitorState.visibleLines[x])) {
          monitorState.visibleLines[k] = true;
        }
        btn.classList.toggle("active", monitorState.visibleLines[k]);
        drawCharts();
      });
    });
    stage.querySelectorAll("#monErrMetricSeg [data-em]").forEach((btn) => {
      btn.addEventListener("click", () => {
        monitorState.errMetric = btn.dataset.em;
        stage.querySelectorAll("#monErrMetricSeg [data-em]").forEach((x) => x.classList.toggle("active", x === btn));
        drawCharts();
      });
    });
    stage.querySelectorAll("#monBottomSeg [data-bm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        monitorState.bottomMode = btn.dataset.bm;
        stage.querySelectorAll("#monBottomSeg [data-bm]").forEach((x) => x.classList.toggle("active", x === btn));
        drawCharts();
      });
    });
    document.getElementById("monAutoChk")?.addEventListener("change", (e) => {
      monitorState.autoRefresh = e.target.checked;
      if (monitorState.timer) { clearInterval(monitorState.timer); monitorState.timer = null; }
      if (monitorState.autoRefresh) {
        monitorState.timer = setInterval(() => {
          if (state.currentRoute?.id === "monitor" && !document.hidden) refreshMonitorData();
        }, 15000);
      }
    });
    if (monitorState.autoRefresh) {
      monitorState.timer = setInterval(() => {
        if (state.currentRoute?.id === "monitor" && !document.hidden) refreshMonitorData();
      }, 15000);
    }
    ctx.onCleanup?.(() => {
      if (monitorState.timer) {
        clearInterval(monitorState.timer);
        monitorState.timer = null;
      }
    });
    document.getElementById("monExportCsvBtn")?.addEventListener("click", () => {
      Q().downloadCSV(curRows, ["timestamp", "actual", "intraday", "day_ahead", "week_ahead", "p10", "p90", "err_intraday", "err_day", "err_week"], `realtime-monitor-${state.selectedPoint}-${monitorState.granularity}-${monitorState.targetValue}`);
    });

    await refreshMonitorData();
  }

  window.ForecastMonitorView = { renderMonitorScreen, renderRealtimeMonitor };
})();
