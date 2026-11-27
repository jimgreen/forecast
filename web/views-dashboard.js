/* 三级大屏主页面渲染器：系统级大屏(1) + 周期模块级大屏(3) + 业务子模块级大屏(9)
 * 视觉定位：南极极夜极光冰晶柔雾科幻风格，丰富可视化（交互曲线、弧形仪表盘、环形构成图、堆叠/分组柱状图、迷你趋势图），零废话。
 */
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

  function alertChips(alerts) {
    if (!alerts || !alerts.length) return `<span class="pill ok">极地运行平稳</span>`;
    return alerts
      .map((a) => `<span class="alert-chip ${a.level === "info" ? "info" : ""}">${esc(t(`alert.${a.code}`))} ${num(a.value, 1)}${esc(a.unit || "")}</span>`)
      .join("");
  }

  function dailyAggFromSeries(rows) {
    const map = new Map();
    for (const r of rows || []) {
      const day = String(r.timestamp || "").slice(5, 10) || "—";
      if (!map.has(day)) map.set(day, { pv: 0, wind: 0, load: 0, wspd: [], temp: [] });
      const b = map.get(day);
      b.pv += Number(r.pv_power_kw || 0) * 0.25;
      b.wind += Number(r.wind_power_kw || 0) * 0.25;
      b.load += Number(r.load_kw || 0) * 0.25;
      if (r.wind_speed_mps != null) b.wspd.push(Number(r.wind_speed_mps));
      if (r.temperature_c != null) b.temp.push(Number(r.temperature_c));
    }
    const entries = [...map.entries()].slice(0, 7);
    return {
      days: entries.map(([d]) => d),
      pvKwh: entries.map(([, v]) => Math.round(v.pv)),
      windKwh: entries.map(([, v]) => Math.round(v.wind)),
      loadKwh: entries.map(([, v]) => Math.round(v.load)),
      avgWind: entries.map(([, v]) => (v.wspd.length ? v.wspd.reduce((a, b) => a + b, 0) / v.wspd.length : 0)),
    };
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

  let sysChartMode = "power";

  /* ==================== 1. 系统级大屏主页面 ==================== */
  async function renderSystemOverview(ctx) {
    const { api, state, navigate, refresh } = ctx;
    const activeH = state.activeHorizon || "day_ahead";
    const scope = activeH === "week_ahead" ? "week_ahead" : activeH === "day_ahead" ? "day_ahead" : "intraday";
    const data = await api.get(`/api/overview?scope=${encodeURIComponent(scope)}&domain=${encodeURIComponent(state.activeDomain || "all")}&point_id=${encodeURIComponent(state.selectedPoint)}&sub_horizon=${encodeURIComponent(state.intradaySubHorizon)}`);
    const sum = data.focus_summary || {};
    const first = sum.first || {};
    const counts = data.counts || {};
    const rows = data.series || [];
    const wcTemp = calcWindChill(first.temperature_c, first.wind_speed_mps);

    renderKpiStrip([
      { label: t("kpi.points"), value: `${counts.points_enabled ?? 0}/${counts.points_total ?? 0}`, tone: "accent" },
      { label: t("kpi.renewable"), value: num(first.renewable_power_kw, 1), unit: "kW", tone: "ok" },
      { label: t("kpi.load"), value: num(first.load_kw, 1), unit: "kW" },
      { label: t("kpi.netLoad"), value: num(first.net_load_kw, 1), unit: "kW", tone: Number(first.net_load_kw) < 0 ? "warn" : "" },
      { label: t("kpi.penetration"), value: num(first.renewable_penetration_pct, 1), unit: "%", tone: "accent" },
      { label: t("kpi.windSpeed"), value: num(first.wind_speed_mps, 1), unit: "m/s" },
      { label: "极地风寒", value: wcTemp != null ? num(wcTemp, 1) : "—", unit: "°C", tone: wcTemp != null && wcTemp <= -20 ? "warn" : "accent" },
    ]);

    const modList = [
      { key: "week_ahead", slug: "week-ahead", title: t("mod.week_ahead"), tag: t("mod.week_ahead.tag"), color: "var(--chart-c1)" },
      { key: "day_ahead", slug: "day-ahead", title: t("mod.day_ahead"), tag: t("mod.day_ahead.tag"), color: "var(--chart-c3)" },
      { key: "intraday", slug: "intraday", title: t("mod.intraday"), tag: t("mod.intraday.tag"), color: "var(--chart-c2)" },
    ];

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2 id="sysMainTitle">调度预测主曲线 <span class="pill accent">15m</span></h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="sysChartModeSeg">
                <button type="button" class="seg-btn ${sysChartMode === "power" ? "active" : ""}" data-scm="power">源荷净负荷</button>
                <button type="button" class="seg-btn ${sysChartMode === "weather" ? "active" : ""}" data-scm="weather">极地气象</button>
                <button type="button" class="seg-btn ${sysChartMode === "pen" ? "active" : ""}" data-scm="pen">渗透率</button>
              </div>
              <a class="btn" href="/api/dispatch-input?horizon=${encodeURIComponent(activeH)}&point_id=${encodeURIComponent(state.selectedPoint)}&format=csv">导出输入</a>
              <button type="button" class="btn btn-primary" id="sysQuickRunBtn">▶ 一键预测</button>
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
            <h2>极地能源结构与渗透态势</h2>
            <div class="panel-head-actions">
              <span class="pill">${esc(state.pointName(state.selectedPoint))}</span>
            </div>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box">
              <h3><span>新能源渗透率</span><span class="num">${num(sum.avg_penetration_pct, 1)}%</span></h3>
              <svg class="chart-svg" id="sysPenGauge"></svg>
            </div>
            <div class="sub-card-box">
              <h3><span>出力构成 (峰值)</span><span class="num">kW</span></h3>
              <svg class="chart-svg" id="sysMixDonut"></svg>
            </div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1.1 1 0">
            <h3><span>周前 / 日前 / 日内 预测能量对比 (kWh)</span><span class="num">调度输入就绪</span></h3>
            <svg class="chart-svg" id="sysHorizonCols"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三大调度预测周期矩阵</h2>
            <div class="panel-head-actions">
              <span class="pill ok">气象 → 新能源 / 负荷 联动输入</span>
            </div>
          </div>
          <div class="module-cards-3">
            ${modList
              .map((m) => {
                const md = data.modules?.[m.key] || {};
                const ms = md.summary || {};
                const ev = md.latest_evaluation || {};
                const targetH = m.key === "intraday" ? "ultrashort" : m.key;
                return `<article class="drill-card" data-drill-horizon="${targetH}">
                  <div class="drill-card-head">
                    <strong>${esc(m.title)}</strong>
                    <span class="pill accent">${esc(m.tag)}</span>
                  </div>
                  <div class="drill-metrics">
                    <div class="drill-metric"><span>新能源峰值</span><b>${num(ms.peak_renewable_kw, 1)} kW</b></div>
                    <div class="drill-metric"><span>负荷峰值</span><b>${num(ms.peak_load_kw, 1)} kW</b></div>
                    <div class="drill-metric"><span>最大风速</span><b>${num(ms.max_wind_speed_mps, 1)} m/s</b></div>
                    <div class="drill-metric"><span>平均渗透率</span><b>${num(ms.avg_penetration_pct, 1)} %</b></div>
                  </div>
                  ${C().sparklineSvg(rows.slice(0, 32).map((r) => r.renewable_power_kw), m.color)}
                  <div class="drill-card-foot">
                    <span>MAE ${ev.mae != null ? num(ev.mae, 2) : "—"} · ${md.run_id ? esc(md.run_id.slice(-8)) : "—"}</span>
                    <span style="color:var(--accent)">四线监视 →</span>
                  </div>
                </article>`;
              })
              .join("")}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>近期调度预测任务流</h2>
            <div class="panel-head-actions">
              <button type="button" class="btn-link" data-nav="/logs">运行日志 →</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>预测点</th><th>周期</th><th>状态</th><th class="num">点数</th><th>操作</th></tr></thead>
              <tbody>
                ${(data.recent_runs || [])
                  .slice(0, 10)
                  .map(
                    (r) => `<tr>
                      <td title="${esc(r.run_id)}">${esc(state.pointName(r.point_id))}</td>
                      <td>${esc(r.horizon === "week_ahead" ? "周前 7d" : r.horizon === "day_ahead" ? "日前 24h" : r.horizon === "ultrashort" ? "日内 4h" : "小时前 1h")}</td>
                      <td>${statusPill(r.status)}</td>
                      <td class="num">${r.rows_written ?? 0}</td>
                      <td><button type="button" class="btn-link" data-inspect-run="${esc(r.run_id)}" data-run-horizon="${esc(r.horizon)}" data-run-kind="${esc(r.forecast_kind)}">${esc(t("action.viewResult"))}</button></td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="5" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    function drawSysMainChart() {
      let specs;
      let normalize = false;
      if (sysChartMode === "weather") {
        specs = [
          { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1, width: 2.2 },
          { key: "temperature_c", label: "气温", unit: "°C", color: p.c4, width: 2.0 },
          { key: "solar_radiation_wm2", label: "太阳辐射", unit: "W/m²", color: p.c2, width: 1.9, area: true },
        ];
        normalize = true;
      } else if (sysChartMode === "pen") {
        specs = [
          { key: "renewable_penetration_pct", label: "新能源渗透率", unit: "%", color: p.ok, width: 2.4, area: true },
        ];
      } else {
        specs = [
          { key: "pv_power_kw", label: "光伏", unit: "kW", color: p.c1, area: true },
          { key: "wind_power_kw", label: "风电", unit: "kW", color: p.c3 },
          { key: "load_kw", label: "负荷", unit: "kW", color: p.c2 },
          { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c5, dashed: true },
        ];
      }
      const legendEl = document.getElementById("sysMainLegend");
      if (legendEl) {
        legendEl.innerHTML = specs
          .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)} (${esc(s.unit)})</span>`)
          .join("");
      }
      C().renderLineChart(document.getElementById("sysMainChart"), rows, specs, {
        width: 920,
        height: 255,
        normalize,
        readoutEl: document.getElementById("sysMainReadout"),
      });
    }
    drawSysMainChart();
    document.querySelectorAll("#sysChartModeSeg [data-scm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        sysChartMode = btn.dataset.scm;
        document.querySelectorAll("#sysChartModeSeg [data-scm]").forEach((b) => b.classList.toggle("active", b === btn));
        drawSysMainChart();
      });
    });

    C().renderGauge(document.getElementById("sysPenGauge"), sum.avg_penetration_pct ?? first.renewable_penetration_pct ?? 0, {
      unit: "%", label: "平均渗透率", color: p.ok,
    });

    C().renderDonut(document.getElementById("sysMixDonut"), [
      { label: "光伏峰值", value: sum.peak_pv_kw || 0, unit: "kW", color: p.c1 },
      { label: "风电峰值", value: sum.peak_wind_kw || 0, unit: "kW", color: p.c3 },
      { label: "净负荷峰", value: Math.max(0, sum.peak_net_load_kw || 0), unit: "kW", color: p.c2 },
    ], { centerLabel: "kW" });

    C().renderColumnChart(
      document.getElementById("sysHorizonCols"),
      [t("mod.week_ahead"), t("mod.day_ahead"), t("mod.intraday")],
      [
        {
          label: "新能源",
          color: p.c1,
          values: modList.map((m) => data.modules?.[m.key]?.summary?.renewable_kwh || 0),
        },
        {
          label: "总负荷",
          color: p.c2,
          values: modList.map((m) => data.modules?.[m.key]?.summary?.load_kwh || 0),
        },
      ],
      { width: 480, height: 145, unit: "kWh" }
    );

    stage.querySelectorAll("[data-drill-horizon]").forEach((el) => el.addEventListener("click", () => {
      state.activeHorizon = el.dataset.drillHorizon;
      navigate("/realtime-monitor");
    }));
    stage.querySelectorAll("[data-nav]").forEach((el) => el.addEventListener("click", () => navigate(el.dataset.nav)));
    stage.querySelectorAll("[data-inspect-run]").forEach((btn) => {
      btn.addEventListener("click", () => {
        navigate("/realtime-monitor");
      });
    });

    document.getElementById("sysQuickRunBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", { point_ids: [state.selectedPoint], horizon: "day_ahead", kind: "combined", trigger: "manual" });
        ctx.toast("全链日前调度预测完成", "ok");
        await refresh();
      } catch (err) {
        ctx.toast(err.message, "error");
      } finally {
        e.currentTarget.disabled = false;
      }
    });
  }

  /* ==================== 2. 预测周期模块大屏主页面（周前 / 日前 / 日内） ==================== */
  async function renderModuleOverview(ctx) {
    const { route, api, state, navigate, refresh } = ctx;
    const modKey = route.module;
    const modSlug = route.moduleSlug;
    const subH = modKey === "intraday" ? state.intradaySubHorizon : modKey;
    const data = await api.get(`/api/overview?scope=${encodeURIComponent(modKey)}&domain=all&point_id=${encodeURIComponent(state.selectedPoint)}&sub_horizon=${encodeURIComponent(state.intradaySubHorizon)}`);
    const sum = data.focus_summary || {};
    const first = sum.first || {};
    const rows = data.series || [];
    const daily = dailyAggFromSeries(rows);

    renderKpiStrip([
      { label: t("mod." + modKey), value: t(`horizon.${subH}`), tone: "accent" },
      { label: t("kpi.windSpeed"), value: num(first.wind_speed_mps, 1), unit: "m/s" },
      { label: t("kpi.temp"), value: num(first.temperature_c, 1), unit: "°C" },
      { label: t("kpi.renewable"), value: num(sum.peak_renewable_kw, 1), unit: "kW", tone: "ok" },
      { label: t("kpi.peakLoad"), value: num(sum.peak_load_kw, 1), unit: "kW" },
      { label: t("kpi.penetration"), value: num(sum.avg_penetration_pct, 1), unit: "%", tone: "accent" },
      { label: t("kpi.renewableKwh"), value: num(sum.renewable_kwh, 0), unit: "kWh" },
      { label: t("kpi.loadKwh"), value: num(sum.load_kwh, 0), unit: "kWh" },
    ]);

    const subCards = [
      {
        id: "weather",
        title: t("sub.weather"),
        badge: "NWP + 本地微气象",
        color: "var(--chart-c1)",
        m1: ["最大风速", `${num(sum.max_wind_speed_mps, 1)} m/s`],
        m2: ["最低气温", `${num(sum.min_temp_c, 1)} °C`],
        m3: ["峰值辐射", `${num(sum.max_solar_wm2, 0)} W/m²`],
        m4: ["气象站点", `${state.points.filter((p) => p.domain === "weather").length} 处`],
        spark: rows.slice(0, 32).map((r) => r.wind_speed_mps),
      },
      {
        id: "renewable",
        title: t("sub.renewable"),
        badge: "全网 / 组合 / 单机",
        color: "var(--chart-c3)",
        m1: ["光伏峰值", `${num(sum.peak_pv_kw, 1)} kW`],
        m2: ["风电峰值", `${num(sum.peak_wind_kw, 1)} kW`],
        m3: ["预计电量", `${num(sum.renewable_kwh, 0)} kWh`],
        m4: ["弃电状态", data.curtailment?.known ? t("status.confirmed") : t("status.unknown")],
        spark: rows.slice(0, 32).map((r) => r.renewable_power_kw),
      },
      {
        id: "load",
        title: t("sub.load"),
        badge: "全网 / 组合 / 单机",
        color: "var(--chart-c2)",
        m1: ["峰值负荷", `${num(sum.peak_load_kw, 1)} kW`],
        m2: ["谷值负荷", `${num(sum.min_load_kw, 1)} kW`],
        m3: ["预计用电", `${num(sum.load_kwh, 0)} kWh`],
        m4: ["净负荷峰", `${num(sum.peak_net_load_kw, 1)} kW`],
        spark: rows.slice(0, 32).map((r) => r.load_kw),
      },
    ];

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-mod">
        <section class="panel">
          <div class="panel-head">
            <h2>${esc(t("mod." + modKey))} · 源-荷-气象全景曲线 <span class="pill accent">${esc(t("horizon." + subH))}</span></h2>
            <div class="panel-head-actions">
              <div class="alert-strip">${alertChips(sum.alerts)}</div>
              <a class="btn" href="/api/dispatch-input?horizon=${encodeURIComponent(subH)}&point_id=${encodeURIComponent(state.selectedPoint)}&format=csv">${esc(t("action.exportDispatch"))}</a>
              <button type="button" class="btn btn-primary" id="modQuickRunBtn">▶ ${esc(t("action.runNow"))}</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>新能源合计 (kW)</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c2)"></i>负荷 (kW)</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c5)"></i>净负荷 (kW)</span>
              </div>
              <span class="chart-readout" id="modMainReadout">—</span>
            </div>
            <svg class="chart-svg" id="modMainChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>${modKey === "week_ahead" ? "7 日分日风光电量堆叠图 (kWh)" : "气象要素同步趋势"}</h2>
            <span class="pill">${esc(data.focus_run_id || "—")}</span>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                ${modKey === "week_ahead"
                  ? `<span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>光伏 (kWh)</span><span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c3)"></i>风电 (kWh)</span>`
                  : `<span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>风速 (m/s)</span><span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c5)"></i>气温 (°C)</span><span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c2)"></i>辐射 (W/m²)</span>`}
              </div>
              <span class="chart-readout" id="modSideReadout">—</span>
            </div>
            <svg class="chart-svg" id="modSideChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三大业务子模块大屏入口</h2>
            <span class="pill ok">单点独立训练 · 多模型加权集成</span>
          </div>
          <div class="module-cards-3">
            ${subCards
              .map(
                (sc) => `<article class="drill-card" data-drill="/${modSlug}/${sc.id}/overview">
                  <div class="drill-card-head">
                    <strong>${esc(sc.title)}</strong>
                    <span class="pill">${esc(sc.badge)}</span>
                  </div>
                  <div class="drill-metrics">
                    <div class="drill-metric"><span>${sc.m1[0]}</span><b>${sc.m1[1]}</b></div>
                    <div class="drill-metric"><span>${sc.m2[0]}</span><b>${sc.m2[1]}</b></div>
                    <div class="drill-metric"><span>${sc.m3[0]}</span><b>${sc.m3[1]}</b></div>
                    <div class="drill-metric"><span>${sc.m4[0]}</span><b>${sc.m4[1]}</b></div>
                  </div>
                  ${C().sparklineSvg(sc.spark, sc.color)}
                  <div class="drill-card-foot">
                    <span>定义 · 启动 · 查询 · 评价 · 配置</span>
                    <span style="color:var(--accent)">${esc(t("action.drill"))}</span>
                  </div>
                </article>`
              )
              .join("")}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>本周期运行与评价动态</h2>
            <button type="button" class="btn-link" data-nav="/${modSlug}/renewable/eval">精度评价 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>运行编号</th><th>预测点</th><th>类型</th><th>状态</th><th class="num">写入</th><th>时间</th></tr></thead>
              <tbody>
                ${(data.recent_runs || [])
                  .slice(0, 8)
                  .map(
                    (r) => `<tr>
                      <td class="num">${esc(r.run_id)}</td>
                      <td>${esc(state.pointName(r.point_id))}</td>
                      <td>${esc(r.forecast_kind)}</td>
                      <td>${statusPill(r.status)}</td>
                      <td class="num">${r.rows_written ?? 0}</td>
                      <td class="num">${fmtTs(r.started_at)}</td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="6" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderLineChart(
      document.getElementById("modMainChart"),
      rows,
      [
        { key: "renewable_power_kw", label: "新能源", unit: "kW", color: p.c1, area: true },
        { key: "load_kw", label: "负荷", unit: "kW", color: p.c2 },
        { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c5, dashed: true },
      ],
      { width: 900, height: 255, readoutEl: document.getElementById("modMainReadout") }
    );

    if (modKey === "week_ahead") {
      C().renderColumnChart(
        document.getElementById("modSideChart"),
        daily.days,
        [
          { label: "光伏", values: daily.pvKwh, color: p.c1 },
          { label: "风电", values: daily.windKwh, color: p.c3 },
        ],
        { width: 480, height: 240, stacked: true, unit: "kWh" }
      );
      document.getElementById("modSideReadout").textContent = `7 日新能源合计 ${num(sum.renewable_kwh, 0)} kWh`;
    } else {
      C().renderLineChart(
        document.getElementById("modSideChart"),
        rows,
        [
          { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1 },
          { key: "temperature_c", label: "气温", unit: "°C", color: p.c5 },
          { key: "solar_radiation_wm2", label: "辐射", unit: "W/m²", color: p.c2 },
        ],
        { width: 520, height: 240, normalize: true, readoutEl: document.getElementById("modSideReadout") }
      );
    }

    stage.querySelectorAll("[data-drill]").forEach((el) => el.addEventListener("click", () => navigate(el.dataset.drill)));
    stage.querySelectorAll("[data-nav]").forEach((el) => el.addEventListener("click", () => navigate(el.dataset.nav)));
    document.getElementById("modQuickRunBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", { point_ids: [state.selectedPoint], horizon: subH, kind: "combined", trigger: "manual" });
        ctx.toast(`${t("mod." + modKey)}预测完成`, "ok");
        await refresh();
      } catch (err) {
        ctx.toast(err.message, "error");
      } finally {
        e.currentTarget.disabled = false;
      }
    });
  }

  /* ==================== 3. 业务子模块级大屏主页面（9 个：3周期 × 气象/新能源/负荷） ==================== */
  async function renderSubmoduleOverview(ctx) {
    const { route, api, state, navigate, refresh } = ctx;
    const modKey = route.module;
    const modSlug = route.moduleSlug;
    const subKey = route.submodule;
    const subH = modKey === "intraday" ? state.intradaySubHorizon : modKey;

    const domainPoints = state.pointsForDomain(subKey);
    const activePoint = domainPoints.some((p) => p.id === state.selectedPoint) ? state.selectedPoint : (domainPoints[0]?.id || state.selectedPoint);
    state.selectedPoint = activePoint;

    const data = await api.get(`/api/overview?scope=${encodeURIComponent(modKey)}&domain=${encodeURIComponent(subKey)}&point_id=${encodeURIComponent(activePoint)}&sub_horizon=${encodeURIComponent(state.intradaySubHorizon)}`);
    const sum = data.focus_summary || {};
    const first = sum.first || {};
    const rows = data.series || [];
    const evals = data.recent_evaluations || [];
    const latestEval = evals.find((e) => e.status === "success") || evals[0];
    const p = C().palette();

    if (subKey === "weather") {
      renderKpiStrip([
        { label: t("kpi.windSpeed"), value: num(first.wind_speed_mps, 2), unit: "m/s", tone: "accent" },
        { label: t("kpi.temp"), value: num(first.temperature_c, 1), unit: "°C" },
        { label: t("kpi.solar"), value: num(first.solar_radiation_wm2, 0), unit: "W/m²", tone: "warn" },
        { label: "最大风速", value: num(sum.max_wind_speed_mps, 1), unit: "m/s" },
        { label: "最低气温", value: num(sum.min_temp_c, 1), unit: "°C" },
        { label: "气象地点", value: String(domainPoints.length), tone: "ok" },
        { label: "NWP 源", value: String((data.nwp_sources || []).filter((s) => s.enabled).length) },
        { label: t("kpi.mae"), value: latestEval?.mae != null ? num(latestEval.mae, 3) : "—" },
      ]);
    } else if (subKey === "renewable") {
      renderKpiStrip([
        { label: t("kpi.pv"), value: num(first.pv_power_kw, 1), unit: "kW", tone: "accent" },
        { label: t("kpi.wind"), value: num(first.wind_power_kw, 1), unit: "kW", tone: "ok" },
        { label: t("kpi.renewable"), value: num(first.renewable_power_kw, 1), unit: "kW" },
        { label: t("kpi.penetration"), value: num(sum.avg_penetration_pct, 1), unit: "%", tone: "accent" },
        { label: t("kpi.renewableKwh"), value: num(sum.renewable_kwh, 0), unit: "kWh" },
        { label: t("kpi.curtailment"), value: data.curtailment?.known ? t("status.confirmed") : t("status.unknown"), tone: data.curtailment?.known ? "warn" : "" },
        { label: "去污策略", value: "上包络过滤", tone: "ok" },
        { label: t("kpi.mae"), value: latestEval?.mae != null ? num(latestEval.mae, 2) : "—" },
      ]);
    } else {
      const loadFactor = sum.peak_load_kw ? (rows.reduce((s, r) => s + Number(r.load_kw || 0), 0) / Math.max(rows.length, 1) / sum.peak_load_kw) * 100 : null;
      renderKpiStrip([
        { label: t("kpi.load"), value: num(first.load_kw, 1), unit: "kW", tone: "accent" },
        { label: t("kpi.peakLoad"), value: num(sum.peak_load_kw, 1), unit: "kW", tone: "warn" },
        { label: t("kpi.valleyLoad"), value: num(sum.min_load_kw, 1), unit: "kW" },
        { label: "峰谷差", value: sum.peak_load_kw != null && sum.min_load_kw != null ? num(sum.peak_load_kw - sum.min_load_kw, 1) : "—", unit: "kW" },
        { label: "负荷率", value: num(loadFactor, 1), unit: "%", tone: "ok" },
        { label: t("kpi.netLoad"), value: num(first.net_load_kw, 1), unit: "kW" },
        { label: t("kpi.loadKwh"), value: num(sum.load_kwh, 0), unit: "kWh" },
        { label: t("kpi.mae"), value: latestEval?.mae != null ? num(latestEval.mae, 2) : "—" },
      ]);
    }

    const ptMeta = state.points.find((x) => x.id === activePoint) || {};
    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sub">
        <section class="panel">
          <div class="panel-head">
            <h2>${esc(t("mod." + modKey))} · ${esc(t("sub." + subKey))}主曲线 <span class="pill accent">${esc(ptMeta.name || activePoint)}</span></h2>
            <div class="panel-head-actions">
              ${ptMeta.weather_point_id ? `<span class="pill ok">气象输入: ${esc(ptMeta.weather_point_id)}</span>` : ""}
              <button type="button" class="btn" id="subToQueryBtn">${esc(t("page.query"))} →</button>
              <button type="button" class="btn btn-primary" id="subQuickRunBtn">▶ ${esc(t("action.runNow"))}</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="subMainLegend"></div>
              <span class="chart-readout" id="subMainReadout">—</span>
            </div>
            <svg class="chart-svg" id="subMainChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>${subKey === "weather" ? "极地风速与气象质量仪表" : subKey === "renewable" ? "渗透率与风光构成" : "负荷率与全网/组合/单机占比"}</h2>
            <span class="pill">${esc(t(`scope.${ptMeta.scope_level || "grid"}`))}</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box">
              <h3 id="subGaugeTitle">核心指标</h3>
              <svg class="chart-svg" id="subGaugeSvg"></svg>
            </div>
            <div class="sub-card-box">
              <h3 id="subDonutTitle">结构占比</h3>
              <svg class="chart-svg" id="subDonutSvg"></svg>
            </div>
          </div>
          <div class="kv-list" style="margin-top:6px">
            <div class="kv-item"><span>运行编号</span><strong class="num">${esc(data.focus_run_id || "—")}</strong></div>
            <div class="kv-item"><span>预测粒度</span><strong>${esc(t(`scope.${ptMeta.scope_level || "grid"}`))}</strong></div>
            <div class="kv-item"><span>模型策略</span><strong>${esc(ptMeta.model || "Ridge 15分钟基线")}</strong></div>
            <div class="kv-item"><span>数据源 / 输入</span><strong>${esc(ptMeta.source || "—")}</strong></div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>${subKey === "weather" ? "多地点气象站横向对比" : "全网 / 组合 / 单机独立预测点矩阵"}</h2>
            <button type="button" class="btn-link" data-nav="/${modSlug}/${subKey}/points">${esc(t("page.points"))} →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>点位</th><th>粒度</th><th>绑定气象点</th><th class="num">装机/额定 (kW)</th><th class="num">运行次</th><th class="num">最新 MAE</th><th>状态</th>
                </tr>
              </thead>
              <tbody>
                ${domainPoints
                  .map(
                    (pt) => `<tr class="${pt.id === activePoint ? "selected" : ""}" data-pick-point="${esc(pt.id)}" style="cursor:pointer">
                      <td><b>${esc(pt.name)}</b> <small style="color:var(--text-secondary)">${esc(pt.id)}</small></td>
                      <td><span class="pill">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
                      <td class="num">${esc(pt.weather_point_id || "—")}</td>
                      <td class="num">${num(subKey === "load" ? pt.load_capacity_kw : (Number(pt.pv || 0) + Number(pt.wind || 0)), 0)}</td>
                      <td class="num">${pt.run_count ?? 0}</td>
                      <td class="num">${pt.latest_mae != null ? num(pt.latest_mae, 2) : "—"}</td>
                      <td><span class="pill ${pt.enabled ? "ok" : "danger"}">${esc(t(pt.enabled ? "status.enabled" : "status.disabled"))}</span></td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="7" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>${subKey === "weather" ? "逐日风速柱状对比" : subKey === "renewable" ? "逐日风光电量堆叠" : "净负荷波动棒图"}</h2>
            <button type="button" class="btn-link" data-nav="/${modSlug}/${subKey}/eval">多模型对比与加权 →</button>
          </div>
          <svg class="chart-svg" id="subBottomBarChart"></svg>
        </section>
      </div>
    `;

    // 渲染主曲线
    let specs;
    if (subKey === "weather") {
      specs = [
        { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1 },
        { key: "temperature_c", label: "气温", unit: "°C", color: p.c5 },
        { key: "solar_radiation_wm2", label: "辐射", unit: "W/m²", color: p.c2 },
      ];
    } else if (subKey === "renewable") {
      specs = [
        { key: "pv_power_kw", label: "光伏", unit: "kW", color: p.c1, area: true },
        { key: "wind_power_kw", label: "风电", unit: "kW", color: p.c3 },
        { key: "renewable_power_kw", label: "新能源合计", unit: "kW", color: p.c2, dashed: true },
      ];
    } else {
      specs = [
        { key: "load_kw", label: "预测负荷", unit: "kW", color: p.c2, area: true },
        { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c1, dashed: true },
      ];
    }
    document.getElementById("subMainLegend").innerHTML = specs
      .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${s.label} (${s.unit})</span>`)
      .join("");
    C().renderLineChart(document.getElementById("subMainChart"), rows, specs, {
      width: 900,
      height: 255,
      normalize: subKey === "weather",
      readoutEl: document.getElementById("subMainReadout"),
    });

    // 右上仪表与环形图
    if (subKey === "weather") {
      document.getElementById("subGaugeTitle").textContent = "峰值风速监测";
      document.getElementById("subDonutTitle").textContent = "气象数据源";
      C().renderGauge(document.getElementById("subGaugeSvg"), sum.max_wind_speed_mps ?? 0, { max: 25, unit: " m/s", label: "25 m/s 量程", color: p.c1 });
      C().renderDonut(document.getElementById("subDonutSvg"), [
        { label: "NWP 源", value: (data.nwp_sources || []).length || 2, unit: "个", color: p.c1 },
        { label: "气象站点", value: domainPoints.length || 1, unit: "个", color: p.c3 },
      ], { centerLabel: "源" });
    } else if (subKey === "renewable") {
      document.getElementById("subGaugeTitle").textContent = "新能源渗透率";
      document.getElementById("subDonutTitle").textContent = "风光峰值占比";
      C().renderGauge(document.getElementById("subGaugeSvg"), sum.avg_penetration_pct ?? 0, { unit: "%", label: "平均渗透率", color: p.ok });
      C().renderDonut(document.getElementById("subDonutSvg"), [
        { label: "光伏", value: sum.peak_pv_kw || 0, unit: "kW", color: p.c1 },
        { label: "风电", value: sum.peak_wind_kw || 0, unit: "kW", color: p.c3 },
      ], { centerLabel: "kW" });
    } else {
      const lf = sum.peak_load_kw ? (rows.reduce((s, r) => s + Number(r.load_kw || 0), 0) / Math.max(rows.length, 1) / sum.peak_load_kw) * 100 : 0;
      document.getElementById("subGaugeTitle").textContent = "平均负荷率";
      document.getElementById("subDonutTitle").textContent = "负荷粒度分布";
      C().renderGauge(document.getElementById("subGaugeSvg"), lf, { unit: "%", label: "均/峰比", color: p.c2 });
      const byScope = ["grid", "group", "unit"].map((sc) => ({
        label: t(`scope.${sc}`),
        value: domainPoints.filter((pt) => pt.scope_level === sc).reduce((s, pt) => s + Number(pt.load_capacity_kw || 50), 0),
        unit: "kW",
      }));
      C().renderDonut(document.getElementById("subDonutSvg"), byScope, { centerLabel: "kW" });
    }

    // 右下柱状图 / 棒图
    const daily = dailyAggFromSeries(rows);
    if (subKey === "weather") {
      C().renderColumnChart(document.getElementById("subBottomBarChart"), daily.days.length ? daily.days : ["当前"], [{ label: "均风速", values: daily.avgWind.length ? daily.avgWind : [first.wind_speed_mps || 0], color: p.c1 }], { width: 460, height: 170, unit: "m/s" });
    } else if (subKey === "renewable") {
      C().renderColumnChart(document.getElementById("subBottomBarChart"), daily.days.length ? daily.days : ["当前"], [
        { label: "光伏", values: daily.pvKwh, color: p.c1 },
        { label: "风电", values: daily.windKwh, color: p.c3 },
      ], { width: 460, height: 170, stacked: true, unit: "kWh" });
    } else {
      C().renderResidualBarChart(
        document.getElementById("subBottomBarChart"),
        rows.slice(0, 48).map((r) => ({ error: Number(r.net_load_kw ?? r.load_kw ?? 0) })),
        { width: 460, height: 170, title: "净负荷 (负荷 - 新能源, kW)" }
      );
    }

    stage.querySelectorAll("[data-nav]").forEach((el) => el.addEventListener("click", () => navigate(el.dataset.nav)));
    stage.querySelectorAll("[data-pick-point]").forEach((tr) => {
      tr.addEventListener("click", () => {
        state.selectedPoint = tr.dataset.pickPoint;
        refresh();
      });
    });
    document.getElementById("subToQueryBtn")?.addEventListener("click", () => navigate(`/${modSlug}/${subKey}/query`));
    document.getElementById("subQuickRunBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", {
          point_ids: [activePoint],
          horizon: subH,
          kind: subKey === "weather" ? "weather" : "energy",
          trigger: "manual",
        });
        ctx.toast(`${ptMeta.name || activePoint} 预测已完成`, "ok");
        await refresh();
      } catch (err) {
        ctx.toast(err.message, "error");
      } finally {
        e.currentTarget.disabled = false;
      }
    });
  }

  window.ForecastDashboardViews = {
    renderSystemOverview,
    renderModuleOverview,
    renderSubmoduleOverview,
    renderKpiStrip,
    statusPill,
    fmtTs,
  };
})();
