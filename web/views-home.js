/* 总览大屏主页面（当日 / 次日 · 气象 · 新能源 · 负荷 · 实时 全景第一屏）与公共 UI 助手 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const I = () => window.ForecastI18n;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  const num = (v, d = 1) => C().fmtNum(v, d);

  function fmtTs(ts) {
    if (!ts) return "—";
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return String(ts);
    return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  }

  function statusPill(st) {
    const cls = st === "success" ? "ok" : st === "failed" ? "danger" : st === "running" ? "accent" : "warn";
    return `<span class="pill ${cls}">${esc(t(`status.${st}`))}</span>`;
  }

  function renderKpiStrip(items) {
    const strip = document.getElementById("kpiStrip");
    if (!strip) return;
    strip.innerHTML = items
      .map(
        (it) => `<div class="kpi-item">
          <span class="kpi-lbl">${esc(it.label)}</span>
          <span class="kpi-val ${it.tone || ""}">${esc(it.value)}</span>
          ${it.unit ? `<span class="kpi-unit">${esc(it.unit)}</span>` : ""}
        </div>`
      )
      .join("");
  }

  function calcWindChill(tempC, windMps) {
    const tc = Number(tempC);
    const vKmh = Math.max(0, Number(windMps)) * 3.6;
    if (!Number.isFinite(tc)) return null;
    if (tc > 10 || vKmh < 4.8) return tc;
    return 13.12 + 0.6215 * tc - 11.37 * Math.pow(vKmh, 0.16) + 0.3965 * tc * Math.pow(vKmh, 0.16);
  }

  let sysDayMode = "today";
  let sysPowerView = "all";
  let sysWeatherView = "wind_speed_mps";
  let sysErrView = "table";

  async function renderSystemOverview(ctx) {
    const { api, state, navigate, refresh } = ctx;
    const pts = state.points || [];
    const data = await api.get(`/api/daily-dashboard?point_id=${encodeURIComponent(state.selectedPoint)}&day=${encodeURIComponent(sysDayMode)}`);
    const rows = data.series || [];
    const snap = data.realtime_snapshot || {};
    const stats = data.stats || [];
    const pr = data.pass_rates || {};
    const ds = data.data_sources || {};
    const wcTemp = calcWindChill(snap.temperature_c, snap.wind_speed_mps);
    const dayLabel = sysDayMode === "tomorrow" ? `次日 ${data.date_str}` : `当日 ${data.date_str}`;

    renderKpiStrip([
      { label: "调度日", value: dayLabel, tone: "accent" },
      { label: "实时新能源", value: num(snap.renewable_power_kw, 1), unit: "kW", tone: "ok" },
      { label: "实时负荷", value: num(snap.load_kw, 1), unit: "kW" },
      { label: "实时渗透率", value: num(snap.penetration_pct, 1), unit: "%", tone: "accent" },
      { label: "风速 / 风寒", value: `${num(snap.wind_speed_mps, 1)} m/s · ${wcTemp != null ? num(wcTemp, 1) : "—"}°C`, tone: wcTemp != null && wcTemp <= -20 ? "warn" : "" },
      { label: "综合合格率", value: `${num(pr.overall, 1)}%`, tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>源荷预测与实时</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <select id="sysPtSelect" class="ctrl" style="width:136px;max-width:136px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" aria-label="主屏站点">
                ${pts.map((pt) => `<option value="${esc(pt.id)}" ${pt.id === state.selectedPoint ? "selected" : ""}>${esc(pt.id)} · ${esc(pt.name)}</option>`).join("")}
              </select>
              <div class="seg-group" id="sysDaySeg">
                <button type="button" class="seg-btn ${sysDayMode === "today" ? "active" : ""}" data-sday="today">当日</button>
                <button type="button" class="seg-btn ${sysDayMode === "tomorrow" ? "active" : ""}" data-sday="tomorrow">次日</button>
              </div>
              <div class="seg-group" id="sysPowerSeg">
                <button type="button" class="seg-btn ${sysPowerView === "all" ? "active" : ""}" data-spv="all">全部</button>
                <button type="button" class="seg-btn ${sysPowerView === "ren" ? "active" : ""}" data-spv="ren">新能源</button>
                <button type="button" class="seg-btn ${sysPowerView === "load" ? "active" : ""}" data-spv="load">负荷</button>
              </div>
              <a class="btn" href="/api/dispatch-input?horizon=day_ahead&point_id=${encodeURIComponent(state.selectedPoint)}&format=csv">导出</a>
              <button type="button" class="btn btn-primary" id="sysQuickRunBtn">▶ 预测</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="sysMainLegend"></div>
              <span class="chart-readout" id="sysMainReadout">—</span>
            </div>
            <svg class="chart-svg" id="sysMainChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>合格率 & 气象实时</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="sysWeatherSeg">
                <button type="button" class="seg-btn ${sysWeatherView === "wind_speed_mps" ? "active" : ""}" data-swv="wind_speed_mps">风速</button>
                <button type="button" class="seg-btn ${sysWeatherView === "temperature_c" ? "active" : ""}" data-swv="temperature_c">气温</button>
                <button type="button" class="seg-btn ${sysWeatherView === "solar_radiation_wm2" ? "active" : ""}" data-swv="solar_radiation_wm2">辐射</button>
                <button type="button" class="seg-btn ${sysWeatherView === "all" ? "active" : ""}" data-swv="all">三要素</button>
              </div>
              <button type="button" class="chip-btn active" data-nav="/data-sources/overview">NWP ${ds.nwp_enabled ?? 5}/${ds.nwp_total ?? 5}</button>
            </div>
          </div>
          <div class="visual-row-3" style="flex:0 0 112px">
            <div class="sub-card-box"><h3>气象合格率</h3><svg class="chart-svg" id="sysPassWeather"></svg></div>
            <div class="sub-card-box"><h3>新能源合格率</h3><svg class="chart-svg" id="sysPassRen"></svg></div>
            <div class="sub-card-box"><h3>负荷合格率</h3><svg class="chart-svg" id="sysPassLoad"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3 style="margin-bottom:2px">
              <span id="sysWeatherTitle">气象预测 vs 实时气象</span>
              <span class="chart-readout" id="sysWeatherReadout" style="padding:1px 6px;font-size:10.5px">—</span>
            </h3>
            <svg class="chart-svg" id="sysWeatherChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>全要素统计（实时 · 极值 · 均值 · 电量）</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <button type="button" class="btn-link" data-nav="/stats/overview">日/月/年统计 →</button>
              <button type="button" class="btn-link" data-nav="/realtime-monitor/overview">四线监视 →</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>预测要素</th>
                  <th class="num">实时值</th>
                  <th class="num">最大值</th>
                  <th class="num">最小值</th>
                  <th class="num">平均值</th>
                  <th class="num">日电量 / 单位</th>
                </tr>
              </thead>
              <tbody>
                ${stats
                  .map((s) => `<tr class="${s.key === "renewable_power_kw" || s.key === "load_kw" ? "selected" : ""}">
                    <td><b>${esc(s.label)}</b></td>
                    <td class="num" style="color:var(--ok)"><b>${num(s.realtime, s.unit === "W/m²" ? 0 : 2)}</b></td>
                    <td class="num">${num(s.max, s.unit === "W/m²" ? 0 : 2)}</td>
                    <td class="num">${num(s.min, s.unit === "W/m²" ? 0 : 2)}</td>
                    <td class="num"><b>${num(s.avg, s.unit === "W/m²" ? 0 : 2)}</b></td>
                    <td class="num">${s.energy_kwh != null ? `${num(s.energy_kwh, 1)} kWh` : esc(s.unit)}</td>
                  </tr>`)
                  .join("")}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>预测误差统计与合格率</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="sysErrSeg">
                <button type="button" class="seg-btn ${sysErrView === "table" ? "active" : ""}" data-sev="table">误差表</button>
                <button type="button" class="seg-btn ${sysErrView === "bars" ? "active" : ""}" data-sev="bars">合格率</button>
                <button type="button" class="seg-btn ${sysErrView === "runs" ? "active" : ""}" data-sev="runs">任务</button>
              </div>
              <button type="button" class="btn-link" data-nav="/evaluation/overview">评价 →</button>
            </div>
          </div>
          <div id="sysErrTablePane" class="table-wrap" ${sysErrView !== "table" ? "hidden" : ""}>
            <table class="data-table">
              <thead>
                <tr>
                  <th>预测项</th>
                  <th class="num">MAE</th>
                  <th class="num">RMSE</th>
                  <th class="num">nMAE%</th>
                  <th class="num">R²</th>
                  <th class="num">合格率</th>
                </tr>
              </thead>
              <tbody>
                ${stats
                  .map((s) => {
                    const m = s.metrics || {};
                    return `<tr class="${s.key === "renewable_power_kw" || s.key === "load_kw" ? "selected" : ""}" title="BIAS ${num(m.bias, 3)} ${esc(s.unit)}">
                      <td><b>${esc(s.label)}</b></td>
                      <td class="num"><b>${num(m.mae, 2)}</b></td>
                      <td class="num">${num(m.rmse, 2)}</td>
                      <td class="num">${num(m.nmae, 1)}%</td>
                      <td class="num">${num(m.r2, 3)}</td>
                      <td class="num"><span class="pill ${(m.pass_rate ?? 0) >= 85 ? "ok" : "warn"}">${num(m.pass_rate, 1)}%</span></td>
                    </tr>`;
                  })
                  .join("")}
              </tbody>
            </table>
          </div>
          <div id="sysErrBarsPane" style="display:flex;flex:1 1 auto;min-height:0" ${sysErrView !== "bars" ? "hidden" : ""}>
            <svg class="chart-svg" id="sysErrPassBars"></svg>
          </div>
          <div id="sysErrRunsPane" class="table-wrap" ${sysErrView !== "runs" ? "hidden" : ""}>
            <table class="data-table">
              <thead><tr><th>预测点</th><th>周期</th><th>状态</th><th class="num">点数</th><th>操作</th></tr></thead>
              <tbody>
                ${(data.recent_runs || [])
                  .slice(0, 8)
                  .map(
                    (r) => `<tr>
                      <td title="${esc(r.run_id)}">${esc(state.pointName(r.point_id))}</td>
                      <td>${esc(r.horizon === "week_ahead" ? "周前 7d" : r.horizon === "day_ahead" ? "日前 24h" : r.horizon === "ultrashort" ? "日内 4h" : "小时前 1h")}</td>
                      <td>${statusPill(r.status)}</td>
                      <td class="num">${r.rows_written ?? 0}</td>
                      <td><button type="button" class="btn-link" data-nav="/realtime-monitor">监视</button></td>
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

    function drawPowerChart() {
      let specs;
      if (sysPowerView === "ren") {
        specs = [
          { key: "renewable_power_kw", label: "新能源预测", unit: "kW", color: p.c1, width: 2.2, area: true },
          { key: "renewable_actual", label: "新能源实时", unit: "kW", color: p.ok, width: 2.5 },
          { key: "pv_power_kw", label: "光伏预测", unit: "kW", color: p.c2, width: 1.5, dashed: true },
          { key: "wind_power_kw", label: "风电预测", unit: "kW", color: p.c3, width: 1.5, dashed: true },
        ];
      } else if (sysPowerView === "load") {
        specs = [
          { key: "load_kw", label: "负荷预测", unit: "kW", color: p.c2, width: 2.2, area: true },
          { key: "load_actual", label: "负荷实时", unit: "kW", color: p.ok, width: 2.5 },
          { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c5, width: 1.7, dashed: true },
        ];
      } else {
        specs = [
          { key: "renewable_power_kw", label: "新能源预测", unit: "kW", color: p.c1, width: 2.0, area: true },
          { key: "renewable_actual", label: "新能源实时", unit: "kW", color: p.ok, width: 2.3 },
          { key: "load_kw", label: "负荷预测", unit: "kW", color: p.c2, width: 2.0 },
          { key: "load_actual", label: "负荷实时", unit: "kW", color: p.c4, width: 2.2 },
          { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c5, width: 1.5, dashed: true },
        ];
      }
      document.getElementById("sysMainLegend").innerHTML = specs
        .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`)
        .join("");
      C().renderLineChart(document.getElementById("sysMainChart"), rows, specs, {
        width: 920,
        height: 270,
        readoutEl: document.getElementById("sysMainReadout"),
      });
    }

    function drawWeatherChart() {
      let specs;
      let normalize = false;
      let tightY = false;
      const titleEl = document.getElementById("sysWeatherTitle");
      if (sysWeatherView === "temperature_c") {
        specs = [
          { key: "temperature_c", label: "预测气温", unit: "°C", color: p.c4, width: 2.0 },
          { key: "temperature_actual", label: "实时气温", unit: "°C", color: p.ok, width: 2.3 },
        ];
        tightY = true;
        if (titleEl) titleEl.textContent = "气温预测 vs 实时气温 (°C)";
      } else if (sysWeatherView === "solar_radiation_wm2") {
        specs = [
          { key: "solar_radiation_wm2", label: "预测辐射", unit: "W/m²", color: p.c2, width: 2.0, area: true },
          { key: "solar_radiation_actual", label: "实时辐射", unit: "W/m²", color: p.ok, width: 2.3 },
        ];
        if (titleEl) titleEl.textContent = "太阳辐射预测 vs 实时辐射 (W/m²)";
      } else if (sysWeatherView === "all") {
        specs = [
          { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1, width: 1.9 },
          { key: "temperature_c", label: "气温", unit: "°C", color: p.c4, width: 1.8 },
          { key: "solar_radiation_wm2", label: "辐射", unit: "W/m²", color: p.c2, width: 1.8, area: true },
        ];
        normalize = true;
        if (titleEl) titleEl.textContent = "极地气象三要素归一化预测曲线";
      } else {
        specs = [
          { key: "wind_speed_mps", label: "预测风速", unit: "m/s", color: p.c1, width: 2.0, area: true },
          { key: "wind_speed_actual", label: "实时风速", unit: "m/s", color: p.ok, width: 2.3 },
        ];
        if (titleEl) titleEl.textContent = "风速预测 vs 实时风速 (m/s)";
      }
      C().renderLineChart(document.getElementById("sysWeatherChart"), rows, specs, {
        width: 520,
        height: 145,
        normalize,
        tightY,
        readoutEl: document.getElementById("sysWeatherReadout"),
      });
    }

    drawPowerChart();
    drawWeatherChart();

    C().renderGauge(document.getElementById("sysPassWeather"), pr.weather ?? 0, { unit: "%", label: "气象", color: p.c1 });
    C().renderGauge(document.getElementById("sysPassRen"), pr.renewable ?? 0, { unit: "%", label: "新能源", color: p.ok });
    C().renderGauge(document.getElementById("sysPassLoad"), pr.load ?? 0, { unit: "%", label: "负荷", color: p.c2 });
    C().renderCompareBars(
      document.getElementById("sysErrPassBars"),
      stats.map((s) => ({ label: s.label, value: Number(s.metrics?.pass_rate || 0), highlight: s.key === "renewable_power_kw" || s.key === "load_kw" })),
      { width: 480, height: 190, digits: 1, unit: "%" }
    );

    document.getElementById("sysPtSelect")?.addEventListener("change", (e) => {
      state.selectedPoint = e.target.value;
      renderSystemOverview(ctx);
    });
    stage.querySelectorAll("#sysDaySeg [data-sday]").forEach((btn) => {
      btn.addEventListener("click", () => {
        sysDayMode = btn.dataset.sday;
        renderSystemOverview(ctx);
      });
    });
    stage.querySelectorAll("#sysPowerSeg [data-spv]").forEach((btn) => {
      btn.addEventListener("click", () => {
        sysPowerView = btn.dataset.spv;
        stage.querySelectorAll("#sysPowerSeg [data-spv]").forEach((b) => b.classList.toggle("active", b === btn));
        drawPowerChart();
      });
    });
    stage.querySelectorAll("#sysWeatherSeg [data-swv]").forEach((btn) => {
      btn.addEventListener("click", () => {
        sysWeatherView = btn.dataset.swv;
        stage.querySelectorAll("#sysWeatherSeg [data-swv]").forEach((b) => b.classList.toggle("active", b === btn));
        drawWeatherChart();
      });
    });
    stage.querySelectorAll("#sysErrSeg [data-sev]").forEach((btn) => {
      btn.addEventListener("click", () => {
        sysErrView = btn.dataset.sev;
        stage.querySelectorAll("#sysErrSeg [data-sev]").forEach((b) => b.classList.toggle("active", b === btn));
        document.getElementById("sysErrTablePane").hidden = sysErrView !== "table";
        document.getElementById("sysErrBarsPane").hidden = sysErrView !== "bars";
        document.getElementById("sysErrRunsPane").hidden = sysErrView !== "runs";
      });
    });
    stage.querySelectorAll("[data-nav]").forEach((el) => {
      el.addEventListener("click", () => navigate(el.dataset.nav));
    });
    document.getElementById("sysQuickRunBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", { point_ids: [state.selectedPoint], horizon: "day_ahead", kind: "combined", trigger: "manual" });
        ctx.toast("已触发日前全链预测并刷新当日/次日大屏", "ok");
        await refresh();
      } catch (err) {
        ctx.toast(err.message, "error");
      } finally {
        e.currentTarget.disabled = false;
      }
    });
  }

  const helpers = { renderKpiStrip, fmtTs, statusPill, calcWindChill };
  window.ForecastUIHelpers = helpers;
  window.ForecastHomeView = { renderSystemOverview };
  window.ForecastDashboardViews = { renderSystemOverview, ...helpers };
})();
