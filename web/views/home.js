/* 三域独立「预测总览」(/home) 与轻量公共 UI 助手
 * 严格遵循三域解耦原则：
 * - 气象预测 (weather.db)：仅展示风速/气温/太阳辐射，绝不出现风光或负荷功率
 * - 新能源预测 (renewgen.db)：仅展示新能源/风电/光伏出力，气象仅作为输入条件标注
 * - 负荷预测 (load.db)：仅展示系统/节点负荷，气象仅作为输入条件标注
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
    if (tempC === null || tempC === undefined || tempC === "" || windMps === null || windMps === undefined || windMps === "") return null;
    const tc = Number(tempC);
    const ws = Number(windMps);
    if (!Number.isFinite(tc) || !Number.isFinite(ws)) return null;
    const vKmh = Math.max(0, ws) * 3.6;
    if (tc > 10 || vKmh < 4.8) return tc;
    return 13.12 + 0.6215 * tc - 11.37 * Math.pow(vKmh, 0.16) + 0.3965 * tc * Math.pow(vKmh, 0.16);
  }

  function syncSidebarHealth(domain, primaryText, passRate) {
    const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    if (primaryText != null) set("shPrimaryVal", primaryText);
    set("shPass", passRate == null ? "—" : `${num(passRate, 1)}%`);
  }

  const homeState = {
    dayMode: "today",
    targetDate: "",
    weatherTab: "wind_speed_mps",
    renewableTab: "renewable_power_kw",
  };

  function renderStatsTableRows(list) {
    return list
      .map((s) => {
        const m = s.metrics || {};
        const hasPr = m.pass_rate != null && Number.isFinite(Number(m.pass_rate));
        const prVal = hasPr ? Math.max(0, Math.min(100, Number(m.pass_rate))) : 0;
        const dig = s.unit === "W/m²" ? 0 : 1;
        return `<tr>
          <td><b>${esc(s.label)}</b> <small style="color:var(--text-tertiary)">${esc(s.unit)}</small></td>
          <td class="num" style="color:var(--ok)"><b>${num(s.realtime, dig)}</b></td>
          <td class="num">${num(s.max, dig)}</td>
          <td class="num">${num(s.avg, dig)}</td>
          <td class="num">${num(m.mae, 2)}</td>
          <td class="num">
            ${hasPr
              ? `<div class="inline-pass-bar">
                  <span class="ipb-track"><i style="width:${prVal.toFixed(0)}%;background:${prVal >= 85 ? "var(--ok)" : "var(--warn)"}"></i></span>
                  <b>${num(prVal, 1)}%</b>
                </div>`
              : "—"}
          </td>
        </tr>`;
      })
      .join("");
  }

  /**
   * 渲染当前业务域的专属「预测总览」页（单页单一主题，按钮极简，零跨域混杂）
   */
  async function renderDomainHome(ctx) {
    const { api, state, domain, domainMeta } = ctx;
    const pts = state.pointsForDomain(domain);
    const activePt = pts.find((p) => p.id === state.selectedPoint) || pts[0];
    const pointId = activePt?.id || (domain === "weather" ? "P008" : "P001");
    state.selectedPoint = pointId;

    const dateQs = homeState.targetDate ? `&date=${encodeURIComponent(homeState.targetDate)}` : "";
    const data = await api.get(`/api/daily-dashboard?point_id=${encodeURIComponent(pointId)}&day=${encodeURIComponent(homeState.dayMode)}${dateQs}`);
    if (ctx.isStale && ctx.isStale()) return;

    const rows = data.series || [];
    const snap = data.realtime_snapshot || {};
    const allStats = data.stats || [];
    const byKey = Object.fromEntries(allStats.map((s) => [s.key, s]));
    const pr = data.pass_rates || {};
    const dayLabel = homeState.targetDate
      ? homeState.targetDate
      : homeState.dayMode === "tomorrow"
      ? `次日 ${data.date_str}`
      : `当日 ${data.date_str}`;
    const latestDbDate = data.available_date_range?.obs_max_date || data.available_date_range?.max_date || "";
    const jumpBtnHtml = !data.has_data && latestDbDate
      ? `<button type="button" class="btn" id="homeJumpDbBtn" data-db-date="${esc(latestDbDate)}" title="当前日期在数据库中暂无记录，点击查看库内最新真实日期">库内最新 ${esc(latestDbDate)}</button>`
      : "";

    const stage = document.getElementById("viewStage");
    const p = C().palette();

    // 顶部上下文控件原地复用，切换点位/当日/次日/库内最新时不销毁顶栏导致失焦闪烁
    const ctxControls = document.getElementById("contextControls");
    if (ctxControls) {
      const needMount = ctxControls.dataset.homeDomain !== domain || !ctxControls.querySelector("#homePtSel");
      if (needMount) {
        ctxControls.dataset.homeDomain = domain;
        ctxControls.innerHTML = `
          <button type="button" class="btn" id="homeJumpDbBtn" hidden title="当前日期在数据库中暂无记录，点击查看库内最新真实日期"></button>
          <span class="pill accent" id="homeDayPill"></span>
          ${domain !== "weather" ? `<span class="pill" id="homeWxChip" style="margin-right:2px"></span>` : ""}
          <select id="homePtSel" class="ctrl" style="width:196px" aria-label="预测点位">
            ${pts.map((pt) => `<option value="${esc(pt.id)}" ${pt.id === pointId ? "selected" : ""}>${esc(pt.id)} · ${esc(pt.name)}</option>`).join("")}
          </select>
          <div class="seg-group" id="homeDaySeg">
            <button type="button" class="seg-btn" data-hday="today">当日</button>
            <button type="button" class="seg-btn" data-hday="tomorrow">次日</button>
          </div>
        `;
        document.getElementById("homeJumpDbBtn")?.addEventListener("click", (e) => {
          homeState.targetDate = e.currentTarget.dataset.dbDate || "";
          renderDomainHome(ctx);
        });
        document.getElementById("homePtSel")?.addEventListener("change", (e) => {
          state.selectedPoint = e.target.value;
          state.selectedPointByDomain[domain] = e.target.value;
          renderDomainHome(ctx);
        });
        ctxControls.querySelectorAll("#homeDaySeg [data-hday]").forEach((btn) => {
          btn.addEventListener("click", () => {
            homeState.targetDate = "";
            homeState.dayMode = btn.dataset.hday;
            renderDomainHome(ctx);
          });
        });
      }
      const jumpBtn = document.getElementById("homeJumpDbBtn");
      if (jumpBtn) {
        if (!data.has_data && latestDbDate) {
          jumpBtn.dataset.dbDate = latestDbDate;
          jumpBtn.textContent = `库内最新 ${latestDbDate}`;
          jumpBtn.hidden = false;
        } else {
          jumpBtn.hidden = true;
        }
      }
      const dayPill = document.getElementById("homeDayPill");
      if (dayPill) dayPill.textContent = dayLabel;
      const wxChip = document.getElementById("homeWxChip");
      if (wxChip) wxChip.textContent = `气象输入 ${activePt?.weather_point_id || data.weather_point_id || "P008"}`;
      const ptSel = document.getElementById("homePtSel");
      if (ptSel && ptSel.value !== pointId) ptSel.value = pointId;
      ctxControls.querySelectorAll("#homeDaySeg [data-hday]").forEach((btn) => {
        btn.classList.toggle("active", !homeState.targetDate && homeState.dayMode === btn.dataset.hday);
      });
    }
    const topBarHtml = "";

    if (domain === "weather") {
      // ==================== 1. 气象预测总览（零功率、纯气象） ====================
      const stWind = byKey.wind_speed_mps || {};
      const stTemp = byKey.temperature_c || {};
      const stSolar = byKey.solar_radiation_wm2 || {};
      const wcTemp = calcWindChill(snap.temperature_c, snap.wind_speed_mps);
      const wxPass = pr.weather ?? null;
      const wxStats = [stWind, stTemp, stSolar].filter((x) => x.key);
      syncSidebarHealth("weather", snap.wind_speed_mps == null ? "—" : `${num(snap.wind_speed_mps, 1)} m/s`, wxPass);

      stage.innerHTML = `
        <div class="domain-home-wrap">
          ${topBarHtml}
          <div class="domain-summary-row">
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">极地风速</span><strong class="dmc-val" style="color:var(--chart-c1)">${num(snap.wind_speed_mps, 1)}<small>m/s</small></strong></div>
              <div class="dmc-sub"><span>峰 ${num(stWind.max, 1)} · 均 ${num(stWind.avg, 1)}</span><span>MAE ${num(stWind.metrics?.mae, 2)}</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">极地气温</span><strong class="dmc-val" style="color:var(--accent)">${num(snap.temperature_c, 1)}<small>°C</small></strong></div>
              <div class="dmc-sub"><span>风寒 ${wcTemp != null ? num(wcTemp, 1) : "—"}°C · 谷 ${num(stTemp.min, 1)}°C</span><span>MAE ${num(stTemp.metrics?.mae, 2)}</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">太阳辐射</span><strong class="dmc-val" style="color:var(--chart-c2)">${num(snap.solar_radiation_wm2, 0)}<small>W/m²</small></strong></div>
              <div class="dmc-sub"><span>峰 ${num(stSolar.max, 0)} · 均 ${num(stSolar.avg, 0)}</span><span>MAE ${num(stSolar.metrics?.mae, 1)}</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">气象综合合格率</span><strong class="dmc-val" style="color:var(--ok)">${num(wxPass, 1)}<small>%</small></strong></div>
              <div class="dmc-sub"><span>NWP 源 ${data.data_sources?.nwp_enabled ?? 5}/${data.data_sources?.nwp_total ?? 5}</span><span>15min 对齐</span></div>
            </div>
          </div>
          <div class="domain-home-body">
            <section class="panel hero-glass-panel">
              <div class="panel-head">
                <h2 id="homeMainTitle">气象预测与实测曲线</h2>
                <div class="seg-group" id="homeWxSeg">
                  <button type="button" class="seg-btn ${homeState.weatherTab === "wind_speed_mps" ? "active" : ""}" data-wx="wind_speed_mps">风速</button>
                  <button type="button" class="seg-btn ${homeState.weatherTab === "temperature_c" ? "active" : ""}" data-wx="temperature_c">气温</button>
                  <button type="button" class="seg-btn ${homeState.weatherTab === "solar_radiation_wm2" ? "active" : ""}" data-wx="solar_radiation_wm2">太阳辐射</button>
                </div>
              </div>
              <div class="chart-wrap">
                <div class="chart-legend">
                  <div class="chart-legend-items" id="homeMainLegend"></div>
                  <span class="chart-readout" id="homeMainReadout">—</span>
                </div>
                <svg class="chart-svg" id="homeMainChart"></svg>
              </div>
            </section>
            <div class="domain-home-side">
              <section class="panel hero-glass-panel" style="flex:0.85 1 0">
                <div class="panel-head"><h2>气象合格率</h2><span class="pill ok">weather.db</span></div>
                <div class="visual-row-3" style="flex:1 1 0">
                  <div class="sub-card-box"><h3>风速</h3><svg class="chart-svg" id="homeG1"></svg></div>
                  <div class="sub-card-box"><h3>气温</h3><svg class="chart-svg" id="homeG2"></svg></div>
                  <div class="sub-card-box"><h3>太阳辐射</h3><svg class="chart-svg" id="homeG3"></svg></div>
                </div>
              </section>
              <section class="panel hero-glass-panel" style="flex:1.15 1 0">
                <div class="panel-head"><h2>气象要素统计</h2></div>
                <div class="table-wrap">
                  <table class="data-table">
                    <thead><tr><th>气象要素</th><th class="num">实时</th><th class="num">峰值</th><th class="num">均值</th><th class="num">MAE</th><th class="num">合格率</th></tr></thead>
                    <tbody>${renderStatsTableRows(wxStats)}</tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        </div>
      `;

      const drawWx = () => {
        const cfgMap = {
          wind_speed_mps: {
            title: "风速预测 vs 实测 (m/s)",
            tightY: false,
            specs: [
              { key: "wind_speed_mps", label: "预测风速", unit: "m/s", color: p.c1, width: 2.2, area: true },
              { key: "wind_speed_actual", label: "实测风速", unit: "m/s", color: p.ok, width: 2.2 },
            ],
          },
          temperature_c: {
            title: "气温预测 vs 实测 (°C)",
            tightY: true,
            specs: [
              { key: "temperature_c", label: "预测气温", unit: "°C", color: p.accent, width: 2.2, area: true },
              { key: "temperature_actual", label: "实测气温", unit: "°C", color: p.ok, width: 2.2 },
            ],
          },
          solar_radiation_wm2: {
            title: "太阳辐射预测 vs 实测 (W/m²)",
            tightY: false,
            specs: [
              { key: "solar_radiation_wm2", label: "预测辐射", unit: "W/m²", color: p.c2, width: 2.2, area: true },
              { key: "solar_radiation_actual", label: "实测辐射", unit: "W/m²", color: p.ok, width: 2.2 },
            ],
          },
        };
        const cfg = cfgMap[homeState.weatherTab] || cfgMap.wind_speed_mps;
        document.getElementById("homeMainTitle").textContent = cfg.title;
        document.getElementById("homeMainLegend").innerHTML = cfg.specs
          .map((s) => `<span class="chart-legend-item"><i class="legend-swatch" style="background:${s.color}"></i>${s.label}</span>`)
          .join("");
        C().renderLineChart(document.getElementById("homeMainChart"), rows, cfg.specs, {
          width: 860, height: 320, smooth: true, tightY: cfg.tightY, xAxisMode: "day", readoutEl: document.getElementById("homeMainReadout"),
        });
      };
      drawWx();
      C().renderGauge(document.getElementById("homeG1"), stWind.metrics?.pass_rate ?? null, { unit: "%", label: "风速", color: p.c1 });
      C().renderGauge(document.getElementById("homeG2"), stTemp.metrics?.pass_rate ?? null, { unit: "%", label: "气温", color: p.accent });
      C().renderGauge(document.getElementById("homeG3"), stSolar.metrics?.pass_rate ?? null, { unit: "%", label: "辐射", color: p.c2 });
      stage.querySelectorAll("#homeWxSeg [data-wx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          homeState.weatherTab = btn.dataset.wx;
          stage.querySelectorAll("#homeWxSeg [data-wx]").forEach((b) => b.classList.toggle("active", b === btn));
          drawWx();
        });
      });
    } else if (domain === "renewable") {
      // ==================== 2. 新能源预测总览（零负荷、气象仅作输入） ====================
      const stRen = byKey.renewable_power_kw || {};
      const stWindP = byKey.wind_power_kw || {};
      const stPvP = byKey.pv_power_kw || {};
      const renPass = pr.renewable ?? null;
      const renStats = [stRen, stWindP, stPvP].filter((x) => x.key);
      syncSidebarHealth("renewable", snap.renewable_power_kw == null ? "—" : `${num(snap.renewable_power_kw, 1)} kW`, renPass);

      stage.innerHTML = `
        <div class="domain-home-wrap">
          ${topBarHtml}
          <div class="domain-summary-row">
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">新能源总出力</span><strong class="dmc-val" style="color:var(--ok)">${num(snap.renewable_power_kw, 1)}<small>kW</small></strong></div>
              <div class="dmc-sub"><span>峰 ${num(stRen.max, 1)} kW · 均 ${num(stRen.avg, 1)} kW</span><span>${num(stRen.energy_kwh, 0)} kWh</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">风电出力</span><strong class="dmc-val" style="color:var(--chart-c1)">${num(stWindP.realtime, 1)}<small>kW</small></strong></div>
              <div class="dmc-sub"><span>峰 ${num(stWindP.max, 1)} kW · ${num(stWindP.energy_kwh, 0)} kWh</span><span>装机 ${num(activePt?.wind, 0)} kW</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">光伏出力</span><strong class="dmc-val" style="color:var(--chart-c2)">${num(stPvP.realtime, 1)}<small>kW</small></strong></div>
              <div class="dmc-sub"><span>峰 ${num(stPvP.max, 1)} kW · ${num(stPvP.energy_kwh, 0)} kWh</span><span>装机 ${num(activePt?.pv, 0)} kW</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">新能源预测合格率</span><strong class="dmc-val" style="color:var(--accent)">${num(renPass, 1)}<small>%</small></strong></div>
              <div class="dmc-sub"><span>MAE ${num(stRen.metrics?.mae, 2)} kW</span><span>RMSE ${num(stRen.metrics?.rmse, 2)} kW</span></div>
            </div>
          </div>
          <div class="domain-home-body">
            <section class="panel hero-glass-panel">
              <div class="panel-head">
                <h2 id="homeMainTitle">新能源出力预测与实测</h2>
                <div class="seg-group" id="homeRenSeg">
                  <button type="button" class="seg-btn ${homeState.renewableTab === "renewable_power_kw" ? "active" : ""}" data-ren="renewable_power_kw">总出力</button>
                  <button type="button" class="seg-btn ${homeState.renewableTab === "wind_power_kw" ? "active" : ""}" data-ren="wind_power_kw">风电</button>
                  <button type="button" class="seg-btn ${homeState.renewableTab === "pv_power_kw" ? "active" : ""}" data-ren="pv_power_kw">光伏</button>
                </div>
              </div>
              <div class="chart-wrap">
                <div class="chart-legend">
                  <div class="chart-legend-items" id="homeMainLegend"></div>
                  <span class="chart-readout" id="homeMainReadout">—</span>
                </div>
                <svg class="chart-svg" id="homeMainChart"></svg>
              </div>
            </section>
            <div class="domain-home-side">
              <section class="panel hero-glass-panel" style="flex:0.85 1 0">
                <div class="panel-head"><h2>新能源合格率与构成</h2><span class="pill ok">renewgen.db</span></div>
                <div class="visual-row-2" style="flex:1 1 0">
                  <div class="sub-card-box"><h3>新能源合格率</h3><svg class="chart-svg" id="homeG1"></svg></div>
                  <div class="sub-card-box"><h3>日发电构成 (kWh)</h3><svg class="chart-svg" id="homeDonut"></svg></div>
                </div>
              </section>
              <section class="panel hero-glass-panel" style="flex:1.15 1 0">
                <div class="panel-head"><h2>新能源预测统计</h2></div>
                <div class="table-wrap">
                  <table class="data-table">
                    <thead><tr><th>出力项</th><th class="num">实时</th><th class="num">峰值</th><th class="num">均值</th><th class="num">MAE</th><th class="num">合格率</th></tr></thead>
                    <tbody>${renderStatsTableRows(renStats)}</tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        </div>
      `;

      const drawRen = () => {
        const cfgMap = {
          renewable_power_kw: {
            title: "新能源总出力预测 vs 实测 (kW)",
            specs: [
              { key: "renewable_power_kw", label: "新能源预测", unit: "kW", color: p.ok, width: 2.3, area: true },
              { key: "renewable_actual", label: "新能源实测", unit: "kW", color: p.c1, width: 2.2 },
              { key: "wind_power_kw", label: "风电预测", unit: "kW", color: p.accent, width: 1.5, dashed: true },
              { key: "pv_power_kw", label: "光伏预测", unit: "kW", color: p.c2, width: 1.5, dashed: true },
            ],
          },
          wind_power_kw: {
            title: "风电出力预测 vs 实测 (kW)",
            specs: [
              { key: "wind_power_kw", label: "风电预测", unit: "kW", color: p.c1, width: 2.3, area: true },
              { key: "wind_actual", label: "风电实测", unit: "kW", color: p.ok, width: 2.2 },
            ],
          },
          pv_power_kw: {
            title: "光伏出力预测 vs 实测 (kW)",
            specs: [
              { key: "pv_power_kw", label: "光伏预测", unit: "kW", color: p.c2, width: 2.3, area: true },
              { key: "pv_actual", label: "光伏实测", unit: "kW", color: p.ok, width: 2.2 },
            ],
          },
        };
        const cfg = cfgMap[homeState.renewableTab] || cfgMap.renewable_power_kw;
        document.getElementById("homeMainTitle").textContent = cfg.title;
        document.getElementById("homeMainLegend").innerHTML = cfg.specs
          .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${s.label}</span>`)
          .join("");
        C().renderLineChart(document.getElementById("homeMainChart"), rows, cfg.specs, {
          width: 860, height: 320, smooth: true, xAxisMode: "day", readoutEl: document.getElementById("homeMainReadout"),
        });
      };
      drawRen();
      C().renderGauge(document.getElementById("homeG1"), renPass, { unit: "%", label: "新能源", color: p.ok });
      C().renderCompareBars(
        document.getElementById("homeDonut"),
        [
          { label: "风电", value: Number(stWindP.energy_kwh || 0), highlight: true },
          { label: "光伏", value: Number(stPvP.energy_kwh || 0) },
        ],
        { width: 320, height: 120, digits: 0, unit: "kWh" }
      );
      stage.querySelectorAll("#homeRenSeg [data-ren]").forEach((btn) => {
        btn.addEventListener("click", () => {
          homeState.renewableTab = btn.dataset.ren;
          stage.querySelectorAll("#homeRenSeg [data-ren]").forEach((b) => b.classList.toggle("active", b === btn));
          drawRen();
        });
      });
    } else {
      // ==================== 3. 负荷预测总览（零风光、气象仅作输入） ====================
      const stLoad = byKey.load_kw || {};
      const loadPass = pr.load ?? null;
      const lm = stLoad.metrics || {};
      syncSidebarHealth("load", snap.load_kw == null ? "—" : `${num(snap.load_kw, 1)} kW`, loadPass);

      stage.innerHTML = `
        <div class="domain-home-wrap">
          ${topBarHtml}
          <div class="domain-summary-row">
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">实时负荷</span><strong class="dmc-val" style="color:var(--warn)">${num(snap.load_kw, 1)}<small>kW</small></strong></div>
              <div class="dmc-sub"><span>额定 ${num(activePt?.load_capacity_kw, 0)} kW</span><span>15min 滚动</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">预测峰值 / 谷值</span><strong class="dmc-val">${num(stLoad.max, 1)} / ${num(stLoad.min, 1)}<small>kW</small></strong></div>
              <div class="dmc-sub"><span>均值 ${num(stLoad.avg, 1)} kW</span><span>峰谷差 ${num((stLoad.max || 0) - (stLoad.min || 0), 1)} kW</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">预测日用电量</span><strong class="dmc-val" style="color:var(--chart-c1)">${num(stLoad.energy_kwh, 0)}<small>kWh</small></strong></div>
              <div class="dmc-sub"><span>MAE ${num(lm.mae, 2)} kW</span><span>RMSE ${num(lm.rmse, 2)} kW</span></div>
            </div>
            <div class="domain-metric-card">
              <div class="dmc-top"><span class="dmc-label">负荷预测合格率</span><strong class="dmc-val" style="color:var(--ok)">${num(loadPass, 1)}<small>%</small></strong></div>
              <div class="dmc-sub"><span>R² ${num(lm.r2, 3)}</span><span>nMAE ${num(lm.nmae, 1)}%</span></div>
            </div>
          </div>
          <div class="domain-home-body">
            <section class="panel hero-glass-panel">
              <div class="panel-head">
                <h2>负荷预测 vs 实时负荷 (kW)</h2>
                <span class="pill warn">load.db</span>
              </div>
              <div class="chart-wrap">
                <div class="chart-legend">
                  <div class="chart-legend-items" id="homeMainLegend">
                    <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--warn)"></i>负荷预测</span>
                    <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>负荷实测</span>
                  </div>
                  <span class="chart-readout" id="homeMainReadout">—</span>
                </div>
                <svg class="chart-svg" id="homeMainChart"></svg>
              </div>
            </section>
            <div class="domain-home-side">
              <section class="panel hero-glass-panel" style="flex:0.85 1 0">
                <div class="panel-head"><h2>负荷预测精度</h2></div>
                <div class="visual-row-2" style="flex:1 1 0">
                  <div class="sub-card-box"><h3>负荷合格率</h3><svg class="chart-svg" id="homeG1"></svg></div>
                  <div class="sub-card-box"><h3>日峰/均/谷 (kW)</h3><svg class="chart-svg" id="homeLoadBars"></svg></div>
                </div>
              </section>
              <section class="panel hero-glass-panel" style="flex:1.15 1 0">
                <div class="panel-head"><h2>负荷指标统计</h2></div>
                <div class="table-wrap">
                  <table class="data-table">
                    <thead><tr><th>指标</th><th class="num">实时</th><th class="num">峰值</th><th class="num">均值</th><th class="num">MAE</th><th class="num">合格率</th></tr></thead>
                    <tbody>${renderStatsTableRows(stLoad.key ? [stLoad] : [])}</tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        </div>
      `;

      C().renderLineChart(
        document.getElementById("homeMainChart"),
        rows,
        [
          { key: "load_kw", label: "负荷预测", unit: "kW", color: p.warn, width: 2.3, area: true },
          { key: "load_actual", label: "负荷实测", unit: "kW", color: p.ok, width: 2.2 },
        ],
        { width: 860, height: 320, smooth: true, xAxisMode: "day", readoutEl: document.getElementById("homeMainReadout") }
      );
      C().renderGauge(document.getElementById("homeG1"), loadPass, { unit: "%", label: "负荷", color: p.ok });
      C().renderCompareBars(
        document.getElementById("homeLoadBars"),
        [
          { label: "峰值负荷", value: Number(stLoad.max || 0), highlight: true },
          { label: "平均负荷", value: Number(stLoad.avg || 0) },
          { label: "谷值负荷", value: Number(stLoad.min || 0) },
        ],
        { width: 320, height: 120, digits: 1, unit: "kW" }
      );
    }
  }

  const helpers = {
    renderKpiStrip,
    fmtTs,
    statusPill,
    calcWindChill,
    syncSidebarHealth,
    polarPipeHtml: () => "",
  };
  window.ForecastUIHelpers = helpers;
  window.ForecastHomeView = { renderDomainHome, renderCockpitHome: renderDomainHome, renderSystemOverview: renderDomainHome };
  window.ForecastDashboardViews = { renderDomainHome, ...helpers };
})();
