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

  function polarRegimeLabel(windMps, solarWm2, wcTemp) {
    if (Number(windMps || 0) >= 12) return { text: "强风主导 · 风电满发", tone: "ok" };
    if (Number(solarWm2 || 0) >= 260) return { text: "极昼高辐照 · 光伏主力", tone: "ok" };
    if (wcTemp != null && wcTemp <= -20) return { text: "极寒强风寒 · 采暖抬升", tone: "warn" };
    return { text: "极地多源稳态耦合", tone: "accent" };
  }

  /**
   * 渲染极地极端环境 × 能源气象耦合单行全息脉冲管线（供全部大屏主页面复用）
   */
  function polarPipeHtml(nodes = [], chips = []) {
    const nodeHtml = nodes
      .map((n, idx) => {
        const sep = idx > 0 ? `<span class="polar-pipe-arrow">▸▸</span>` : "";
        const navAttr = n.path ? ` data-nav="${esc(n.path)}"` : "";
        return `${sep}<button type="button" class="polar-pipe-node ${n.active ? "is-active" : ""}"${navAttr}><i class="polar-pipe-dot"></i>${esc(n.label)}</button>`;
      })
      .join("");
    const chipHtml = chips
      .map((c) => `<span class="polar-live-chip ${esc(c.tone || "")}">${c.live ? `<i class="polar-live-dot"></i>` : ""}${esc(c.label)}</span>`)
      .join("");
    return `<div class="polar-pipe-flow"><div class="polar-pipe-nodes">${nodeHtml}</div><div class="polar-pipe-metrics">${chipHtml}</div></div>`;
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
    syncSidebarHealth(snap, pr, wcTemp);
    const windKeySys = hasVariance(rows, "wind_speed_actual") ? "wind_speed_actual" : "wind_speed_mps";
    const windPKeySys = windKeySys === "wind_speed_actual" && hasVariance(rows, "wind_actual") ? "wind_actual" : "wind_power_kw";
    const tempKeySys = hasVariance(rows, "temperature_actual") ? "temperature_actual" : "temperature_c";
    const rWindSys = calcPearson(rows, windKeySys, windPKeySys);
    const rTempSys = calcPearson(rows, tempKeySys, "load_kw");
    const regimeSys = polarRegimeLabel(snap.wind_speed_mps, snap.solar_radiation_wm2, wcTemp);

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
      ${polarPipeHtml(
        [
          { label: `多源 NWP ${ds.nwp_enabled ?? 5}/${ds.nwp_total ?? 5}`, path: "/data-sources/nwp/overview" },
          { label: "本地微气象 MOS", path: "/data-sources/micro/overview" },
          { label: "历史去污建模", path: "/data-sources/history/overview" },
          { label: "源荷联合预测", active: true, path: "/home" },
        ],
        [
          { label: regimeSys.text, tone: regimeSys.tone, live: true },
          { label: `风→风电 r=${rWindSys != null ? (rWindSys >= 0 ? "+" : "") + rWindSys.toFixed(2) : "—"}`, tone: "ok" },
          { label: `温→负荷 r=${rTempSys != null ? (rTempSys >= 0 ? "+" : "") + rTempSys.toFixed(2) : "—"}`, tone: "accent" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>源荷预测与实时</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <select id="sysPtSelect" class="ctrl" style="width:176px;max-width:176px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" aria-label="主屏站点">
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
                <button type="button" class="seg-btn ${sysPowerView === "couple" ? "active" : ""}" data-spv="couple">能气耦合</button>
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
      let normalize = false;
      if (sysPowerView === "couple") {
        specs = [
          { key: windKeySys, label: "极地风速", unit: "m/s", color: p.c1, width: 2.0, dashed: true },
          { key: windPKeySys, label: "风电出力", unit: "kW", color: p.ok, width: 2.3, area: true },
          { key: tempKeySys, label: "极地气温", unit: "°C", color: p.c4, width: 1.7, dashed: true },
          { key: "load_kw", label: "采暖负荷", unit: "kW", color: p.warn, width: 2.0 },
        ];
        normalize = true;
      } else if (sysPowerView === "ren") {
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
        height: 255,
        normalize,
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

  function syncSidebarHealth(snap, pr, wcTemp) {
    const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    set("shRen", `${num(snap.renewable_power_kw, 1)} kW`);
    set("shLoad", `${num(snap.load_kw, 1)} kW`);
    set("shPass", `${num(pr.overall, 1)}%`);
    set("shWx", `${num(snap.wind_speed_mps, 1)}m/s · ${wcTemp != null ? num(wcTemp, 0) : "—"}°C`);
  }

  function calcPearson(rows, xKey, yKey) {
    const pts = (rows || [])
      .map((r) => [Number(r[xKey]), Number(r[yKey])])
      .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
    if (pts.length < 3) return null;
    const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
    const my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    let sxx = 0, syy = 0, sxy = 0;
    for (const [x, y] of pts) {
      const dx = x - mx, dy = y - my;
      sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
    }
    if (sxx < 1e-9 || syy < 1e-9) return 0;
    return sxy / Math.sqrt(sxx * syy);
  }

  function drawCockpitFlows(rWind, rSolar, rTemp) {
    const svg = document.getElementById("heroFlowSvg");
    const stage = document.getElementById("heroStage");
    const hub = document.getElementById("heroCenterHud");
    if (!svg || !stage || !hub) return;
    const sr = stage.getBoundingClientRect();
    if (sr.width < 40 || sr.height < 40) return;
    svg.setAttribute("viewBox", `0 0 ${sr.width.toFixed(0)} ${sr.height.toFixed(0)}`);
    const hr = hub.getBoundingClientRect();
    const cx = hr.left - sr.left + hr.width / 2;
    const cy = hr.top - sr.top + hr.height / 2;
    const fmtR = (r) => (r == null ? "—" : `r=${r >= 0 ? "+" : ""}${r.toFixed(2)}`);
    const links = [
      { id: "hNodeWind", color: "var(--chart-c1)", side: "left", tag: `风速→风电 ${fmtR(rWind)}` },
      { id: "hNodeSolar", color: "var(--chart-c2)", side: "left", tag: `辐照→光伏 ${fmtR(rSolar)}` },
      { id: "hNodeTemp", color: "var(--chart-c4)", side: "left", tag: `气温→负荷 ${fmtR(rTemp)}` },
      { id: "hNodeRen", color: "var(--ok)", side: "right", tag: "风电响应" },
      { id: "hNodePv", color: "var(--chart-c2)", side: "right", tag: "光伏响应" },
      { id: "hNodeLoad", color: "var(--warn)", side: "right", tag: "极寒负荷" },
    ];
    svg.innerHTML = links
      .map((n) => {
        const el = document.getElementById(n.id);
        if (!el) return "";
        const r = el.getBoundingClientRect();
        const x1 = n.side === "left" ? r.right - sr.left : r.left - sr.left;
        const y1 = r.top - sr.top + r.height / 2;
        const x2 = n.side === "left" ? cx - 78 : cx + 78;
        const mx = (x1 + x2) / 2;
        const my = (y1 + cy) / 2;
        const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${mx.toFixed(1)} ${y1.toFixed(1)}, ${mx.toFixed(1)} ${cy.toFixed(1)}, ${x2.toFixed(1)} ${cy.toFixed(1)}`;
        const showTag = sr.width >= 980 && n.side === "left";
        const tagW = Math.max(84, n.tag.length * 6.4 + 14);
        const tagHtml = showTag
          ? `<g transform="translate(${(mx - tagW / 2).toFixed(1)}, ${(my - 9).toFixed(1)})">
               <rect width="${tagW.toFixed(0)}" height="18" rx="9" fill="var(--chart-label-bg)" stroke="${n.color}" stroke-opacity="0.65" stroke-width="1"/>
               <text x="${(tagW / 2).toFixed(1)}" y="12.5" text-anchor="middle" fill="var(--text-primary)" font-size="9.5" font-family="var(--font-mono)">${esc(n.tag)}</text>
             </g>`
          : "";
        return `<path d="${d}" fill="none" stroke="${n.color}" stroke-width="2.1" stroke-opacity="0.78" class="hero-flow-beam"/>${tagHtml}`;
      })
      .join("");
  }

  let cockpitCoupleMode = "wind";
  let cockpitRightTab = "scatter";

  function hasVariance(rows, key) {
    const vals = (rows || []).map((r) => (r[key] == null ? NaN : Number(r[key]))).filter(Number.isFinite);
    if (vals.length < 3) return false;
    return Math.max(...vals) - Math.min(...vals) > 1e-4;
  }

  /**
   * SCADA 风格「南极气象-功率耦合全息指挥首页」(/home & /)
   */
  async function renderCockpitHome(ctx) {
    const { api, state, navigate, refresh } = ctx;
    const pts = state.points || [];
    const [data, nwpWindRes, nwpSolarRes] = await Promise.all([
      api.get(`/api/daily-dashboard?point_id=${encodeURIComponent(state.selectedPoint)}&day=${encodeURIComponent(sysDayMode)}`),
      api.get("/api/nwp-compare?point_id=P008&horizon=day_ahead&metric=wind_speed_mps").catch(() => ({ series: [] })),
      api.get("/api/nwp-compare?point_id=P008&horizon=day_ahead&metric=solar_radiation_wm2").catch(() => ({ series: [] })),
    ]);
    const rawRows = data.series || [];
    const nwpWindList = nwpWindRes.series || [];
    const nwpSolarList = nwpSolarRes.series || [];
    // 叠加多源 NWP 融合风速/辐照作为极地气象驱动参考
    const rows = rawRows.map((r, i) => ({
      ...r,
      nwp_wind_fused: nwpWindList[i]?.nwp_fused ?? null,
      nwp_solar_fused: nwpSolarList[i]?.nwp_fused ?? null,
    }));
    const snap = data.realtime_snapshot || {};
    const stats = data.stats || [];
    const pr = data.pass_rates || {};
    const ds = data.data_sources || {};
    const wcTemp = calcWindChill(snap.temperature_c, snap.wind_speed_mps);
    const dayLabel = sysDayMode === "tomorrow" ? `次日 ${data.date_str}` : `当日 ${data.date_str}`;
    syncSidebarHealth(snap, pr, wcTemp);

    const byKey = Object.fromEntries(stats.map((s) => [s.key, s]));
    // 优先使用具备真实波动的实测气象/NWP融合序列，避免稳态预测常数导致直线与 r=0
    const windDriveKey = hasVariance(rows, "wind_speed_actual") ? "wind_speed_actual"
      : hasVariance(rows, "wind_speed_mps") ? "wind_speed_mps" : "nwp_wind_fused";
    const windRespKey = windDriveKey === "wind_speed_actual" && hasVariance(rows, "wind_actual") ? "wind_actual" : "wind_power_kw";
    const solarDriveKey = hasVariance(rows, "solar_radiation_actual") ? "solar_radiation_actual"
      : hasVariance(rows, "solar_radiation_wm2") ? "solar_radiation_wm2" : "nwp_solar_fused";
    const solarRespKey = solarDriveKey === "solar_radiation_actual" && hasVariance(rows, "pv_actual") ? "pv_actual" : "pv_power_kw";
    const tempDriveKey = hasVariance(rows, "temperature_actual") ? "temperature_actual" : "temperature_c";
    const tempRespKey = hasVariance(rows, "load_kw") ? "load_kw" : "load_actual";

    const rWind = calcPearson(rows, windDriveKey, windRespKey);
    const rSolar = calcPearson(rows, solarDriveKey, solarRespKey);
    const rTemp = calcPearson(rows, tempDriveKey, tempRespKey);

    const overallPass = Math.max(0, Math.min(100, Number(pr.overall ?? 0)));
    const penPct = Math.max(0, Math.min(100, Number(snap.penetration_pct ?? 0)));
    const circumOuter = 2 * Math.PI * 52;
    const circumInner = 2 * Math.PI * 41;
    const polarRegime =
      Number(snap.wind_speed_mps || 0) >= 12 ? "强风主导 · 风电满发窗口" :
      Number(snap.solar_radiation_wm2 || 0) >= 260 ? "极昼高辐照 · 光伏主力" :
      (wcTemp != null && wcTemp <= -20) ? "极寒强风寒 · 采暖负荷抬升" : "多源融合稳态预测";

    const stWind = byKey.wind_speed_mps || {};
    const stSolar = byKey.solar_radiation_wm2 || {};
    const stTemp = byKey.temperature_c || {};
    const stWindP = byKey.wind_power_kw || {};
    const stPvP = byKey.pv_power_kw || {};
    const stLoad = byKey.load_kw || {};
    const nwpSolarVals = rows.map((r) => Number(r.nwp_solar_fused)).filter(Number.isFinite);
    const nwpSolarPeak = nwpSolarVals.length ? Math.max(...nwpSolarVals) : null;
    const nwpSolarAvg = nwpSolarVals.length ? nwpSolarVals.reduce((a, b) => a + b, 0) / nwpSolarVals.length : null;
    const spark = (k, col) => {
      const vals = rows.map((r) => r[k]).filter((v) => v != null && Number.isFinite(Number(v)));
      return C().sparklineSvg(vals.slice(0, 64), col);
    };

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="cockpit-home-wrap">
        <div class="hero-kpi-strip">
          <div class="hero-kpi-cell"><span>调度日</span><strong style="color:var(--accent)">${esc(dayLabel)}</strong></div>
          <div class="hero-kpi-cell"><span>新能源</span><strong style="color:var(--ok)">${num(snap.renewable_power_kw, 1)}</strong><small>kW</small></div>
          <div class="hero-kpi-cell"><span>负荷</span><strong>${num(snap.load_kw, 1)}</strong><small>kW</small></div>
          <div class="hero-kpi-cell"><span>渗透</span><strong style="color:var(--accent)">${num(penPct, 1)}</strong><small>%</small></div>
          <div class="hero-kpi-cell"><span>风速/风寒</span><strong>${num(snap.wind_speed_mps, 1)}m/s · ${wcTemp != null ? num(wcTemp, 1) : "—"}°C</strong></div>
          <div class="hero-kpi-cell"><span>NWP</span><strong style="color:var(--ok)">${ds.nwp_enabled ?? 5}/${ds.nwp_total ?? 5}</strong></div>
          <div class="hero-kpi-cell">
            <select id="cockpitPtSel" class="ctrl" style="width:166px;height:24px" aria-label="预测站点">
              ${pts.map((pt) => `<option value="${esc(pt.id)}" ${pt.id === state.selectedPoint ? "selected" : ""}>${esc(pt.id)} · ${esc(pt.name)}</option>`).join("")}
            </select>
            <div class="seg-group" id="cockpitDaySeg">
              <button type="button" class="seg-btn ${sysDayMode === "today" ? "active" : ""}" data-cday="today">当日</button>
              <button type="button" class="seg-btn ${sysDayMode === "tomorrow" ? "active" : ""}" data-cday="tomorrow">次日</button>
            </div>
            <button type="button" class="btn" data-nav="/data-sources/nwp" style="height:24px">✎ 调曲线</button>
            <button type="button" class="btn btn-primary" id="cockpitRunBtn" style="height:24px">▶ 预测</button>
          </div>
        </div>

        <!-- 中段：南极秦岭站实景透视 + 气象-功率三翼物理耦合主舞台 -->
        <div class="hero-stage" id="heroStage">
          <svg class="hero-flow-svg" id="heroFlowSvg" aria-hidden="true"></svg>

          <!-- 左翼：南极气象驱动源（带 24h Sparkline 走势与极值） -->
          <div class="hero-wing">
            <div class="wing-head">
              <span>南极气象驱动源</span>
              <button type="button" class="btn-link" data-nav="/data-sources/nwp">NWP 融合 ${ds.nwp_enabled ?? 5}/${ds.nwp_total ?? 5} →</button>
            </div>
            <button type="button" class="couple-card ${cockpitCoupleMode === "wind" ? "is-focus" : ""}" id="hNodeWind" data-cmode="wind">
              <div class="cc-top">
                <span class="cc-name">极地风速</span>
                <strong class="cc-val" style="color:var(--chart-c1)">${num(snap.wind_speed_mps, 1)} <small>m/s</small></strong>
              </div>
              <div class="cc-mid">${spark(windDriveKey, "var(--chart-c1)")}</div>
              <div class="cc-meta"><span>峰 ${num(stWind.max, 1)} · 均 ${num(stWind.avg, 1)}</span><span>合格 ${num(stWind.metrics?.pass_rate, 0)}%</span></div>
            </button>
            <button type="button" class="couple-card ${cockpitCoupleMode === "solar" ? "is-focus" : ""}" id="hNodeSolar" data-cmode="solar">
              <div class="cc-top">
                <span class="cc-name">太阳辐射</span>
                <strong class="cc-val" style="color:var(--chart-c2)">${num(snap.solar_radiation_wm2, 0)} <small>W/m²</small></strong>
              </div>
              <div class="cc-mid">${spark(solarDriveKey, "var(--chart-c2)")}</div>
              <div class="cc-meta"><span>${solarDriveKey === "nwp_solar_fused" && nwpSolarPeak != null ? `NWP峰 ${num(nwpSolarPeak, 0)} · 均 ${num(nwpSolarAvg, 0)}` : `峰 ${num(stSolar.max, 0)} · 均 ${num(stSolar.avg, 0)}`}</span><span>合格 ${num(stSolar.metrics?.pass_rate, 0)}%</span></div>
            </button>
            <button type="button" class="couple-card ${cockpitCoupleMode === "temp" ? "is-focus" : ""}" id="hNodeTemp" data-cmode="temp">
              <div class="cc-top">
                <span class="cc-name">气温 / 风寒</span>
                <strong class="cc-val" style="color:var(--chart-c4)">${num(snap.temperature_c, 1)} <small>°C</small></strong>
              </div>
              <div class="cc-mid">${spark(tempDriveKey, "var(--chart-c4)")}</div>
              <div class="cc-meta"><span>风寒 ${wcTemp != null ? num(wcTemp, 1) : "—"}°C · 谷 ${num(stTemp.min, 1)}°C</span><span>合格 ${num(stTemp.metrics?.pass_rate, 0)}%</span></div>
            </button>
          </div>

          <!-- 中枢：透视南极秦岭站实景 + 气象-功率耦合状态带 + 精致双环全息 HUD -->
          <div class="hero-center-col">
            <div class="polar-regime-bar">
              <span class="pill accent">${esc(polarRegime)}</span>
              <span class="pill ok">气象 ${num(pr.weather, 1)}%</span>
              <span class="pill ok">绿电 ${num(pr.renewable, 1)}%</span>
              <span class="pill ok">负荷 ${num(pr.load, 1)}%</span>
            </div>
            <div class="hero-center-hud" id="heroCenterHud">
              <div class="hud-frame" data-nav="/system" title="点击进入当日/次日全景预测大屏">
                <svg class="renew-ring" viewBox="0 0 130 130" aria-hidden="true">
                  <circle class="hud-radar" cx="65" cy="65" r="60" fill="none" stroke-width="1.2" stroke-dasharray="9 6 2 6"/>
                  <circle class="hud-track" cx="65" cy="65" r="52" fill="none" stroke-width="6"/>
                  <circle class="hud-arc" cx="65" cy="65" r="52" fill="none" stroke-width="6" stroke-linecap="round"
                          stroke-dasharray="${circumOuter.toFixed(1)}" stroke-dashoffset="${(circumOuter * (1 - overallPass / 100)).toFixed(1)}" transform="rotate(-90 65 65)"/>
                  <circle class="hud-track" cx="65" cy="65" r="41" fill="none" stroke-width="4" opacity="0.65"/>
                  <circle cx="65" cy="65" r="41" fill="none" stroke="var(--accent)" stroke-width="4" stroke-linecap="round"
                          stroke-dasharray="${circumInner.toFixed(1)}" stroke-dashoffset="${(circumInner * (1 - penPct / 100)).toFixed(1)}" transform="rotate(-90 65 65)"/>
                </svg>
                <div class="hud-readout">
                  <span class="hud-lbl">综合合格率</span>
                  <div class="hud-pct"><strong>${num(overallPass, 1)}</strong><span>%</span></div>
                  <small class="num" style="color:var(--accent);font-size:10.5px">渗透 ${num(penPct, 1)}%</small>
                </div>
              </div>
            </div>
            <div class="center-quick-nav">
              <button type="button" class="btn" data-nav="/system">全景总大屏</button>
              <button type="button" class="btn" data-nav="/realtime-monitor/overview">四线监视</button>
              <button type="button" class="btn" data-nav="/stats/overview">日/月/年统计</button>
              <button type="button" class="btn" data-nav="/evaluation/overview">多模加权评价</button>
            </div>
          </div>

          <!-- 右翼：新能源与极寒负荷功率响应（带 24h Sparkline、日电量与误差） -->
          <div class="hero-wing">
            <div class="wing-head">
              <span>源荷功率预测响应</span>
              <button type="button" class="btn-link" data-nav="/data-sources/history">历史去污编辑 →</button>
            </div>
            <button type="button" class="couple-card ${cockpitCoupleMode === "wind" ? "is-focus" : ""}" id="hNodeRen" data-cmode="wind">
              <div class="cc-top">
                <span class="cc-name">风电出力</span>
                <strong class="cc-val" style="color:var(--ok)">${num(stWindP.realtime, 1)} <small>kW</small></strong>
              </div>
              <div class="cc-mid">${spark(windRespKey, "var(--ok)")}</div>
              <div class="cc-meta"><span>峰 ${num(stWindP.max, 1)} kW · ${num(stWindP.energy_kwh, 0)} kWh</span><span>MAE ${num(stWindP.metrics?.mae, 2)}</span></div>
            </button>
            <button type="button" class="couple-card ${cockpitCoupleMode === "solar" ? "is-focus" : ""}" id="hNodePv" data-cmode="solar">
              <div class="cc-top">
                <span class="cc-name">光伏出力</span>
                <strong class="cc-val" style="color:var(--chart-c2)">${num(stPvP.realtime, 1)} <small>kW</small></strong>
              </div>
              <div class="cc-mid">${spark(solarRespKey, "var(--chart-c2)")}</div>
              <div class="cc-meta"><span>峰 ${num(stPvP.max, 1)} kW · ${num(stPvP.energy_kwh, 0)} kWh</span><span>MAE ${num(stPvP.metrics?.mae, 2)}</span></div>
            </button>
            <button type="button" class="couple-card ${cockpitCoupleMode === "temp" ? "is-focus" : ""}" id="hNodeLoad" data-cmode="temp">
              <div class="cc-top">
                <span class="cc-name">极寒负荷</span>
                <strong class="cc-val" style="color:var(--warn)">${num(stLoad.realtime, 1)} <small>kW</small></strong>
              </div>
              <div class="cc-mid">${spark("load_kw", "var(--warn)")}</div>
              <div class="cc-meta"><span>峰 ${num(stLoad.max, 1)} kW · ${num(stLoad.energy_kwh, 0)} kWh</span><span>合格 ${num(stLoad.metrics?.pass_rate, 0)}%</span></div>
            </button>
          </div>
        </div>

        <!-- 底部双联高密度耦合数据舱（彻底消除空洞，直观展现南极气象↔功率耦合） -->
        <div class="hero-bottom-panels">
          <section class="panel hero-glass-panel">
            <div class="panel-head">
              <h2 id="cockpitCoupleTitle">风速 ↔ 风电 同轴耦合走势</h2>
              <div class="panel-head-actions" style="flex-wrap:nowrap">
                <div class="seg-group" id="cockpitCoupleSeg">
                  <button type="button" class="seg-btn ${cockpitCoupleMode === "wind" ? "active" : ""}" data-cc="wind">风速↔风电</button>
                  <button type="button" class="seg-btn ${cockpitCoupleMode === "solar" ? "active" : ""}" data-cc="solar">辐照↔光伏</button>
                  <button type="button" class="seg-btn ${cockpitCoupleMode === "temp" ? "active" : ""}" data-cc="temp">气温↔负荷</button>
                  <button type="button" class="seg-btn ${cockpitCoupleMode === "power" ? "active" : ""}" data-cc="power">源荷全览</button>
                </div>
              </div>
            </div>
            <div class="chart-wrap">
              <div class="chart-legend" style="margin-bottom:2px">
                <div class="chart-legend-items" id="cockpitCoupleLegend"></div>
                <span class="chart-readout" id="cockpitCoupleReadout">—</span>
              </div>
              <svg class="chart-svg" id="cockpitCoupleChart"></svg>
            </div>
          </section>

          <section class="panel hero-glass-panel">
            <div class="panel-head">
              <h2 id="cockpitRightTitle">气象-功率物理耦合特征</h2>
              <div class="panel-head-actions" style="flex-wrap:nowrap">
                <div class="seg-group" id="cockpitRightSeg">
                  <button type="button" class="seg-btn ${cockpitRightTab === "scatter" ? "active" : ""}" data-crt="scatter">耦合散点</button>
                  <button type="button" class="seg-btn ${cockpitRightTab === "stats" ? "active" : ""}" data-crt="stats">全要素统计</button>
                </div>
                <button type="button" class="btn-link" data-nav="/system">总大屏 →</button>
              </div>
            </div>
            <div id="cockpitScatterPane" class="chart-wrap" ${cockpitRightTab !== "scatter" ? "hidden" : ""}>
              <svg class="chart-svg" id="cockpitCouplingScatter"></svg>
            </div>
            <div id="cockpitStatsPane" class="table-wrap" ${cockpitRightTab !== "stats" ? "hidden" : ""}>
              <table class="data-table">
                <thead><tr><th>要素</th><th class="num">实时</th><th class="num">峰值</th><th class="num">均值</th><th class="num">MAE</th><th class="num">合格率</th></tr></thead>
                <tbody>
                  ${stats.map((s) => `<tr>
                    <td><b>${esc(s.label)}</b></td>
                    <td class="num" style="color:var(--ok)"><b>${num(s.realtime, s.unit === "W/m²" ? 0 : 1)}</b></td>
                    <td class="num">${num(s.max, s.unit === "W/m²" ? 0 : 1)}</td>
                    <td class="num">${num(s.avg, s.unit === "W/m²" ? 0 : 1)}</td>
                    <td class="num">${num(s.metrics?.mae, 2)}</td>
                    <td class="num"><b>${num(s.metrics?.pass_rate, 1)}%</b></td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    function renderCoupleCharts() {
      const p = C().palette();
      const map = {
        wind: {
          title: "风速 ↔ 风电 同轴耦合走势",
          scatterTitle: "风速-风电物理功率特性",
          xKey: windDriveKey, xLabel: windDriveKey === "wind_speed_actual" ? "实测风速" : "风速", xUnit: "m/s", xZeroBase: false,
          yKey: windRespKey, yLabel: windRespKey === "wind_actual" ? "风电实测" : "风电预测", yUnit: "kW", color: p.c1,
          series: [
            { key: windDriveKey, label: windDriveKey === "wind_speed_actual" ? "实测风速" : "NWP风速", unit: "m/s", color: p.c1, width: 2.1, dashed: true },
            { key: "wind_actual", label: "风电实测", unit: "kW", color: p.ok, width: 2.2, area: true },
            { key: "wind_power_kw", label: "风电预测", unit: "kW", color: p.warn, width: 1.8 },
          ],
        },
        solar: {
          title: "太阳辐射 ↔ 光伏 同轴耦合走势",
          scatterTitle: "辐照-光伏光电响应特性",
          xKey: solarDriveKey, xLabel: solarDriveKey === "nwp_solar_fused" ? "NWP辐射" : "辐射", xUnit: "W/m²", xZeroBase: true,
          yKey: solarRespKey, yLabel: "光伏", yUnit: "kW", color: p.c2,
          series: [
            { key: solarDriveKey, label: solarDriveKey === "nwp_solar_fused" ? "NWP辐射" : "辐射实测", unit: "W/m²", color: p.c2, width: 2.1, dashed: true },
            { key: "pv_power_kw", label: "光伏预测", unit: "kW", color: p.c1, width: 2.2, area: true },
            { key: "pv_actual", label: "光伏实测", unit: "kW", color: p.ok, width: 1.8 },
          ],
        },
        temp: {
          title: "极地气温 ↔ 采暖负荷 耦合走势",
          scatterTitle: "气温-负荷极寒采暖特性",
          xKey: tempDriveKey, xLabel: tempDriveKey === "temperature_actual" ? "实测气温" : "气温", xUnit: "°C", xZeroBase: false,
          yKey: tempRespKey, yLabel: "负荷", yUnit: "kW", color: p.c4,
          series: [
            { key: tempDriveKey, label: tempDriveKey === "temperature_actual" ? "实测气温" : "预测气温", unit: "°C", color: p.c4, width: 2.1, dashed: true },
            { key: "load_kw", label: "负荷预测", unit: "kW", color: p.warn, width: 2.2, area: true },
            { key: "load_actual", label: "负荷实测", unit: "kW", color: p.ok, width: 1.8 },
          ],
        },
        power: {
          title: "新能源 · 负荷 预测与实时全景",
          scatterTitle: "风速-新能源总出力耦合",
          xKey: windDriveKey, xLabel: "风速", xUnit: "m/s", xZeroBase: false,
          yKey: "renewable_actual", yLabel: "新能源", yUnit: "kW", color: p.ok,
          series: [
            { key: "renewable_power_kw", label: "新能源预测", unit: "kW", color: p.ok, width: 2.2, area: true },
            { key: "renewable_actual", label: "新能源实测", unit: "kW", color: p.c1, width: 1.9 },
            { key: "load_kw", label: "负荷预测", unit: "kW", color: p.warn, width: 2.1, dashed: true },
            { key: "load_actual", label: "负荷实测", unit: "kW", color: p.c4, width: 1.7 },
          ],
        },
      };
      const cfg = map[cockpitCoupleMode] || map.wind;
      const tEl = document.getElementById("cockpitCoupleTitle");
      if (tEl) tEl.textContent = cfg.title;
      const rtEl = document.getElementById("cockpitRightTitle");
      if (rtEl) rtEl.textContent = cockpitRightTab === "scatter" ? cfg.scatterTitle : "当日全要素预测与误差统计";
      const legEl = document.getElementById("cockpitCoupleLegend");
      if (legEl) {
        legEl.innerHTML = cfg.series
          .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${s.label}</span>`)
          .join("");
      }
      C().renderLineChart(document.getElementById("cockpitCoupleChart"), rows, cfg.series, {
        width: 780,
        height: 182,
        normalize: cockpitCoupleMode !== "power",
        readoutEl: document.getElementById("cockpitCoupleReadout"),
      });
      if (cockpitRightTab === "scatter") {
        C().renderCouplingScatter(document.getElementById("cockpitCouplingScatter"), rows, {
          width: 480,
          height: 196,
          xKey: cfg.xKey,
          xLabel: cfg.xLabel,
          xUnit: cfg.xUnit,
          xZeroBase: cfg.xZeroBase,
          yKey: cfg.yKey,
          yLabel: cfg.yLabel,
          yUnit: cfg.yUnit,
          color: cfg.color,
        });
      }
      stage.querySelectorAll("[data-cmode]").forEach((card) => {
        card.classList.toggle("is-focus", card.dataset.cmode === cockpitCoupleMode);
      });
    }

    renderCoupleCharts();
    requestAnimationFrame(() => drawCockpitFlows(rWind, rSolar, rTemp));
    window.addEventListener("resize", () => drawCockpitFlows(rWind, rSolar, rTemp), { once: true });

    stage.querySelectorAll("[data-nav]").forEach((el) => {
      el.addEventListener("click", () => navigate(el.dataset.nav));
    });
    stage.querySelectorAll("[data-cmode]").forEach((card) => {
      card.addEventListener("click", () => {
        cockpitCoupleMode = card.dataset.cmode;
        stage.querySelectorAll("#cockpitCoupleSeg [data-cc]").forEach((b) => b.classList.toggle("active", b.dataset.cc === cockpitCoupleMode));
        renderCoupleCharts();
      });
    });
    stage.querySelectorAll("#cockpitCoupleSeg [data-cc]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cockpitCoupleMode = btn.dataset.cc;
        stage.querySelectorAll("#cockpitCoupleSeg [data-cc]").forEach((b) => b.classList.toggle("active", b === btn));
        renderCoupleCharts();
      });
    });
    stage.querySelectorAll("#cockpitRightSeg [data-crt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cockpitRightTab = btn.dataset.crt;
        stage.querySelectorAll("#cockpitRightSeg [data-crt]").forEach((b) => b.classList.toggle("active", b === btn));
        document.getElementById("cockpitScatterPane").hidden = cockpitRightTab !== "scatter";
        document.getElementById("cockpitStatsPane").hidden = cockpitRightTab !== "stats";
        renderCoupleCharts();
      });
    });
    document.getElementById("cockpitPtSel")?.addEventListener("change", (e) => {
      state.selectedPoint = e.target.value;
      renderCockpitHome(ctx);
    });
    stage.querySelectorAll("#cockpitDaySeg [data-cday]").forEach((btn) => {
      btn.addEventListener("click", () => {
        sysDayMode = btn.dataset.cday;
        renderCockpitHome(ctx);
      });
    });
    document.getElementById("cockpitRunBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", { point_ids: [state.selectedPoint], horizon: "day_ahead", kind: "combined", trigger: "manual" });
        ctx.toast("已触发日前全链预测并刷新全息首页", "ok");
        await refresh();
      } catch (err) {
        ctx.toast(err.message, "error");
      } finally {
        e.currentTarget.disabled = false;
      }
    });
  }

  const helpers = {
    renderKpiStrip,
    fmtTs,
    statusPill,
    calcWindChill,
    calcPearson,
    hasVariance,
    polarRegimeLabel,
    polarPipeHtml,
    syncSidebarHealth,
  };
  window.ForecastUIHelpers = helpers;
  window.ForecastHomeView = { renderCockpitHome, renderSystemOverview };
  window.ForecastDashboardViews = { renderCockpitHome, renderSystemOverview, ...helpers };
})();
