/* 跨三域合一「全景大屏」主页面 (/screen)
 * 100% 直读物理三库 (weather.db / renewgen.db / load.db)，零虚假数据、高密度 SCADA 四象限一屏全景。
 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const U = () => window.ForecastUIHelpers;
  const I = () => window.ForecastI18n;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  const num = (v, d = 1) => C().fmtNum(v, d);

  const screenState = {
    dayMode: "today",
    targetDate: "",
    mainTab: "balance",    // "balance" | "split" | "reserve" | "weather_overlay"
    wxTab: "wind_speed_mps", // "wind_speed_mps" | "temperature_c" | "solar_radiation_wm2" | "points"
    opsTab: "runs",        // "runs" | "dbs"
    showBand: true,
    autoRefresh: false,
    timer: null,
  };

  function todayIsoLocal() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function shiftIsoDay(iso, delta) {
    const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const dt = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
    dt.setDate(dt.getDate() + delta);
    const pad = (n) => String(n).padStart(2, "0");
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }

  /**
   * 渲染南极考察站跨三域「全景大屏」主页面 (/screen)
   */
  async function renderGrandScreen(ctx) {
    const { api, state, navigate } = ctx;
    if (screenState.timer) {
      clearInterval(screenState.timer);
      screenState.timer = null;
    }

    const allPts = state.points || [];
    const anchorPt =
      allPts.find((p) => p.id === "P001") ||
      allPts.find((p) => p.domain === "mixed") ||
      allPts.find((p) => p.domain === "renewable") ||
      allPts[0];
    const anchorId = anchorPt?.id || "P001";

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="cockpit-screen-grid" id="grandScreenRoot">
        <!-- 左上：全站源荷全景主图 -->
        <section class="panel screen-main-panel">
          <div class="panel-head">
            <div style="display:inline-flex;align-items:center;gap:5px;min-width:0;overflow:hidden">
              <h2 id="scrMainTitle" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">全站源荷</h2>
              <span class="pill" id="scrSeasonPill" style="flex-shrink:0"></span>
              <span class="pill accent" id="scrDatePill" style="flex-shrink:0">—</span>
            </div>
            <div class="panel-head-actions" style="flex-wrap:nowrap;gap:4px;flex-shrink:0">
              <button type="button" class="chip-btn ${screenState.showBand ? "active" : ""}" id="scrBandBtn" style="white-space:nowrap;flex-shrink:0" title="显隐新能源 P10–P90 概率置信带">P10-90</button>
              <div class="seg-group" id="scrMainTabSeg" style="flex-shrink:0">
                <button type="button" class="seg-btn ${screenState.mainTab === "balance" ? "active" : ""}" data-sm="balance">源荷</button>
                <button type="button" class="seg-btn ${screenState.mainTab === "split" ? "active" : ""}" data-sm="split">风光</button>
                <button type="button" class="seg-btn ${screenState.mainTab === "reserve" ? "active" : ""}" data-sm="reserve">备用</button>
                <button type="button" class="seg-btn ${screenState.mainTab === "weather_overlay" ? "active" : ""}" data-sm="weather_overlay">气象</button>
              </div>
              <button type="button" class="btn-link" id="scrGoMonitorBtn" style="white-space:nowrap;flex-shrink:0">监视 →</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="scrMainLegend"></div>
              <span class="chart-readout" id="scrMainReadout">—</span>
            </div>
            <svg class="chart-svg" id="scrMainSvg"></svg>
          </div>
        </section>

        <!-- 右上：三域合格率仪表盘 + 全要素统计总表 -->
        <section class="panel screen-health-panel">
          <div class="panel-head">
            <h2>三域精度总览</h2>
            <span class="pill ok" id="scrOverallPassPill">综合 —</span>
          </div>
          <div class="visual-row-3 screen-gauge-row">
            <div class="sub-card-box screen-clickable" data-drill-dom="weather" title="进入气象预测总览">
              <h3><span>气象</span><span class="pill">weather.db</span></h3>
              <svg class="chart-svg" id="scrGaugeWx"></svg>
            </div>
            <div class="sub-card-box screen-clickable" data-drill-dom="renewable" title="进入新能源预测总览">
              <h3><span>新能源</span><span class="pill ok">renewgen.db</span></h3>
              <svg class="chart-svg" id="scrGaugeRen"></svg>
            </div>
            <div class="sub-card-box screen-clickable" data-drill-dom="load" title="进入负荷预测总览">
              <h3><span>负荷</span><span class="pill warn">load.db</span></h3>
              <svg class="chart-svg" id="scrGaugeLoad"></svg>
            </div>
          </div>
          <div class="table-wrap" style="margin-top:6px;flex:1 1 0">
            <table class="data-table">
              <thead>
                <tr>
                  <th>全站要素</th>
                  <th class="num">实时</th>
                  <th class="num">峰值</th>
                  <th class="num">均值</th>
                  <th class="num">MAE</th>
                  <th class="num">合格率</th>
                </tr>
              </thead>
              <tbody id="scrStatsTbody"></tbody>
            </table>
          </div>
        </section>

        <!-- 左下：极地气象驱动曲线 / 全网预测点矩阵 -->
        <section class="panel screen-wx-panel">
          <div class="panel-head">
            <h2 id="scrWxTitle">极地气象驱动</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="scrWxTabSeg">
                <button type="button" class="seg-btn ${screenState.wxTab === "wind_speed_mps" ? "active" : ""}" data-sw="wind_speed_mps">风速</button>
                <button type="button" class="seg-btn ${screenState.wxTab === "temperature_c" ? "active" : ""}" data-sw="temperature_c">气温</button>
                <button type="button" class="seg-btn ${screenState.wxTab === "solar_radiation_wm2" ? "active" : ""}" data-sw="solar_radiation_wm2">辐射</button>
                <button type="button" class="seg-btn ${screenState.wxTab === "points" ? "active" : ""}" data-sw="points">点位矩阵 (${allPts.length})</button>
              </div>
            </div>
          </div>
          <div class="chart-wrap" id="scrWxChartWrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="scrWxLegend"></div>
              <span class="chart-readout" id="scrWxReadout">—</span>
            </div>
            <svg class="chart-svg" id="scrWxSvg"></svg>
          </div>
          <div class="table-wrap" id="scrPtsTableWrap" hidden style="flex:1 1 0">
            <table class="data-table">
              <thead>
                <tr>
                  <th>编号</th>
                  <th>预测点位</th>
                  <th>业务域</th>
                  <th class="num">装机 / 负荷</th>
                  <th>SAMP 关联</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody id="scrPtsTbody"></tbody>
            </table>
          </div>
        </section>

        <!-- 右下：三库分仓监控 + 近期预测运行流水 -->
        <section class="panel screen-ops-panel">
          <div class="panel-head">
            <h2>三库数据仓与调度流水</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="scrOpsTabSeg">
                <button type="button" class="seg-btn ${screenState.opsTab === "runs" ? "active" : ""}" data-so="runs">运行流水</button>
                <button type="button" class="seg-btn ${screenState.opsTab === "dbs" ? "active" : ""}" data-so="dbs">三库库容</button>
              </div>
              <button type="button" class="btn-link" id="scrGoLogsBtn">日志 →</button>
            </div>
          </div>
          <div class="screen-db-strip" id="scrDbStrip"></div>
          <div class="table-wrap" id="scrRunsTableWrap" style="flex:1 1 0">
            <table class="data-table">
              <thead>
                <tr>
                  <th>预测点</th>
                  <th>类型</th>
                  <th>周期</th>
                  <th class="num">入库行</th>
                  <th>状态</th>
                  <th class="num">时间</th>
                </tr>
              </thead>
              <tbody id="scrRunsTbody"></tbody>
            </table>
          </div>
          <div class="chart-wrap" id="scrDbsChartWrap" hidden>
            <svg class="chart-svg" id="scrDbsSvg"></svg>
          </div>
        </section>
      </div>
    `;

    let curDash = null;
    let curHealth = null;
    let curRuns = [];
    let latestDbDate = "";
    let loadSeq = 0;

    // 顶部上下文条原地挂载控制区（零闪烁复用）
    const ctxControls = document.getElementById("contextControls");
    if (ctxControls) {
      ctxControls.dataset.homeDomain = "";
      ctxControls.innerHTML = `
        <button type="button" class="btn" id="scrJumpDbBtn" hidden title="跳转至数据库最新有实测记录的日期"></button>
        <div class="time-stepper" aria-label="大屏日期切换">
          <button type="button" class="btn time-step-btn" id="scrDatePrev" title="前一天">◀</button>
          <input type="date" id="scrDateInput" class="ctrl time-step-input" value="${esc(screenState.targetDate || todayIsoLocal())}" aria-label="大屏查询日期">
          <button type="button" class="btn time-step-btn" id="scrDateNext" title="后一天">▶</button>
        </div>
        <div class="seg-group" id="scrDaySeg">
          <button type="button" class="seg-btn ${!screenState.targetDate && screenState.dayMode === "today" ? "active" : ""}" data-sday="today">当日</button>
          <button type="button" class="seg-btn ${!screenState.targetDate && screenState.dayMode === "tomorrow" ? "active" : ""}" data-sday="tomorrow">次日</button>
        </div>
        <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--text-secondary);cursor:pointer;white-space:nowrap">
          <input type="checkbox" id="scrAutoChk" ${screenState.autoRefresh ? "checked" : ""}> 15s
        </label>
      `;
    }

    function syncTopControls() {
      const dateStr = curDash?.date_str || screenState.targetDate || todayIsoLocal();
      const inp = document.getElementById("scrDateInput");
      if (inp && inp.value !== dateStr) inp.value = dateStr;
      const seasonPill = document.getElementById("scrSeasonPill");
      if (seasonPill) {
        const ph = curDash?.polar_season_phase || "transition";
        const lbl = ph === "polar_day" ? t("season.polar_day") : ph === "polar_night" ? t("season.polar_night") : t("season.transition");
        seasonPill.className = `pill ${ph === "polar_day" ? "warn" : ph === "polar_night" ? "accent" : ""}`.trim();
        seasonPill.textContent = lbl;
      }
      const pill = document.getElementById("scrDatePill");
      if (pill) {
        pill.textContent = screenState.targetDate
          ? screenState.targetDate
          : screenState.dayMode === "tomorrow"
          ? `次日 ${dateStr}`
          : `当日 ${dateStr}`;
      }
      const jumpBtn = document.getElementById("scrJumpDbBtn");
      if (jumpBtn) {
        if (curDash && !curDash.has_data && latestDbDate) {
          jumpBtn.textContent = `库内最新 ${latestDbDate}`;
          jumpBtn.hidden = false;
        } else {
          jumpBtn.hidden = true;
        }
      }
      document.querySelectorAll("#scrDaySeg [data-sday]").forEach((b) => {
        b.classList.toggle("active", !screenState.targetDate && screenState.dayMode === b.dataset.sday);
      });
    }

    function drawMainChart() {
      const p = C().palette();
      const rows = (curDash?.series || []).map((r) => {
        const ren = r.renewable_power_kw;
        const ld = r.load_kw;
        return {
          ...r,
          net_load_kw: ren != null && ld != null ? Number((Number(ld) - Number(ren)).toFixed(2)) : null,
        };
      });
      const leg = document.getElementById("scrMainLegend");
      const rdo = document.getElementById("scrMainReadout");
      const titleEl = document.getElementById("scrMainTitle");
      let specs = [];
      let opts = { width: 880, height: 270, smooth: true, xAxisMode: "day", readoutEl: rdo };

      const hasRenBand = Boolean(screenState.showBand && rows.some((r) => r.renewable_power_kw_p10 != null && r.renewable_power_kw_p90 != null));
      let activeBand = null;

      if (screenState.mainTab === "balance") {
        if (titleEl) titleEl.textContent = "全站源荷";
        specs = [
          { key: "renewable_power_kw", label: "新能预", unit: "kW", color: p.ok, width: 2.3, area: true },
          { key: "renewable_actual", label: "新能实", unit: "kW", color: p.c1, width: 2.0 },
          { key: "load_kw", label: "负荷预", unit: "kW", color: p.warn, width: 2.2 },
          { key: "load_actual", label: "负荷实", unit: "kW", color: p.c4, width: 1.7, dashed: true },
          { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c5, width: 1.5, dashed: true },
        ];
        if (hasRenBand) activeBand = { lowerKey: "renewable_power_kw_p10", upperKey: "renewable_power_kw_p90", color: p.ok, label: "新能 P10–P90", unit: "kW" };
      } else if (screenState.mainTab === "split") {
        if (titleEl) titleEl.textContent = "风光分解";
        specs = [
          { key: "wind_power_kw", label: "风电预测", unit: "kW", color: p.c1, width: 2.2, area: true },
          { key: "wind_actual", label: "风电实测", unit: "kW", color: p.ok, width: 1.9 },
          { key: "pv_power_kw", label: "光伏预测", unit: "kW", color: p.c2, width: 2.2 },
          { key: "pv_actual", label: "光伏实测", unit: "kW", color: p.c5, width: 1.7, dashed: true },
        ];
      } else if (screenState.mainTab === "reserve") {
        if (titleEl) titleEl.textContent = "储能备用";
        specs = [
          { key: "storage_reserve_kw", label: "储能建议备用", unit: "kW", color: p.accent, width: 2.5, area: true },
          { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.warn, width: 1.9 },
          { key: "renewable_power_kw", label: "新能源预测", unit: "kW", color: p.ok, width: 1.7, dashed: true },
        ];
        if (hasRenBand) activeBand = { lowerKey: "renewable_power_kw_p10", upperKey: "renewable_power_kw_p90", color: p.ok, label: "新能 P10–P90", unit: "kW" };
      } else {
        if (titleEl) titleEl.textContent = "源荷气象";
        specs = [
          { key: "renewable_power_kw", label: "新能源预测", unit: "kW", color: p.ok, width: 2.3, area: true, axis: "left" },
          { key: "load_kw", label: "系统负荷", unit: "kW", color: p.warn, width: 2.1, axis: "left" },
          { key: "wind_speed_mps", label: "极地风速", unit: "m/s", color: p.c1, width: 1.9, dashed: true, axis: "right" },
        ];
        opts = { ...opts, dualAxis: true, rightTightY: false };
      }

      if (activeBand) opts = { ...opts, band: activeBand };

      if (leg) {
        leg.innerHTML =
          specs
            .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`)
            .join("") +
          (activeBand ? `<span class="chart-legend-item"><i class="legend-swatch" style="background:${activeBand.color};opacity:0.28"></i>P10–P90</span>` : "");
      }
      C().renderLineChart(document.getElementById("scrMainSvg"), rows, specs, opts);
    }

    function drawWxOrPoints() {
      const p = C().palette();
      const chartWrap = document.getElementById("scrWxChartWrap");
      const ptsWrap = document.getElementById("scrPtsTableWrap");
      const titleEl = document.getElementById("scrWxTitle");
      if (screenState.wxTab === "points") {
        if (titleEl) titleEl.textContent = `全网三域预测点矩阵 (${allPts.length})`;
        if (chartWrap) chartWrap.hidden = true;
        if (ptsWrap) ptsWrap.hidden = false;
        const tbody = document.getElementById("scrPtsTbody");
        if (tbody) {
          const domBadge = (d) =>
            d === "weather" ? `<span class="pill accent">气象</span>` : d === "load" ? `<span class="pill warn">负荷</span>` : `<span class="pill ok">${d === "mixed" ? "综合" : "新能源"}</span>`;
          tbody.innerHTML = allPts
            .map((pt) => {
              const capTxt =
                pt.domain === "weather"
                  ? `${Math.abs(Number(pt.lat || 0)).toFixed(2)}°S`
                  : pt.domain === "load"
                  ? `${num(pt.load_capacity_kw, 0)} kW`
                  : `风${num(pt.wind, 0)}/光${num(pt.pv, 0)} kW`;
              const targetDom = pt.domain === "weather" ? "weather" : pt.domain === "load" ? "load" : "renewable";
              return `<tr class="screen-clickable" data-pt-jump="${esc(pt.id)}" data-pt-dom="${esc(targetDom)}">
                <td class="mono"><b>${esc(pt.id)}</b></td>
                <td>${esc(pt.name)}</td>
                <td>${domBadge(pt.domain)}</td>
                <td class="num mono">${esc(capTxt)}</td>
                <td class="mono">${esc(pt.samp_point_id || "—")}</td>
                <td><span class="pill ${pt.enabled !== false ? "ok" : "danger"}">${pt.enabled !== false ? "启用" : "停用"}</span></td>
              </tr>`;
            })
            .join("") || `<tr><td colspan="6" class="empty-cell">暂无点位</td></tr>`;
          tbody.querySelectorAll("[data-pt-jump]").forEach((tr) => {
            tr.addEventListener("click", () => {
              const dom = tr.dataset.ptDom;
              const pid = tr.dataset.ptJump;
              state.activeDomain = dom;
              state.selectedPoint = pid;
              state.selectedPointByDomain[dom] = pid;
              navigate("/realtime-monitor");
            });
          });
        }
        return;
      }

      if (chartWrap) chartWrap.hidden = false;
      if (ptsWrap) ptsWrap.hidden = true;
      const wxMetaMap = {
        wind_speed_mps: { title: "极地风速预测 vs 实测 (m/s)", pred: "wind_speed_mps", act: "wind_speed_actual", unit: "m/s", color: p.c1, tight: false },
        temperature_c: { title: "极地气温预测 vs 实测 (°C)", pred: "temperature_c", act: "temperature_actual", unit: "°C", color: p.accent, tight: true },
        solar_radiation_wm2: { title: "太阳辐射预测 vs 实测 (W/m²)", pred: "solar_radiation_wm2", act: "solar_actual", unit: "W/m²", color: p.c2, tight: false },
      };
      const cfg = wxMetaMap[screenState.wxTab] || wxMetaMap.wind_speed_mps;
      if (titleEl) titleEl.textContent = cfg.title;
      const specs = [
        { key: cfg.pred, label: "预测", unit: cfg.unit, color: cfg.color, width: 2.1, area: true },
        { key: cfg.act, label: "实测", unit: cfg.unit, color: p.ok, width: 2.0 },
      ];
      const leg = document.getElementById("scrWxLegend");
      if (leg) {
        leg.innerHTML = specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch" style="background:${s.color}"></i>${esc(s.label)}</span>`).join("");
      }
      C().renderLineChart(document.getElementById("scrWxSvg"), curDash?.series || [], specs, {
        width: 880,
        height: 195,
        smooth: true,
        tightY: cfg.tight,
        xAxisMode: "day",
        readoutEl: document.getElementById("scrWxReadout"),
      });
    }

    function drawOpsOrDbs() {
      const tables = curHealth?.tables || {};
      const fmtCnt = (n) => (Number(n || 0) >= 1000 ? `${(Number(n) / 1000).toFixed(1)}k` : String(Number(n || 0)));
      const wxObs = tables.weather_observations ?? 0;
      const wxFc = (tables.weather_forecasts ?? 0) + (tables.nwp_forecasts ?? 0);
      const rnObs = tables.renewgen_measurements ?? 0;
      const rnFc = tables.renewgen_forecasts ?? 0;
      const ldObs = tables.load_measurements ?? 0;
      const ldFc = tables.load_forecasts ?? 0;
      const strip = document.getElementById("scrDbStrip");
      if (strip) {
        strip.innerHTML = `
          <span class="screen-db-chip" title="weather.db · 实测 ${wxObs} 行 · 预报 ${wxFc} 行"><i class="dom-dot weather"></i><b>weather</b><em>${fmtCnt(wxObs)}/${fmtCnt(wxFc)}</em></span>
          <span class="screen-db-chip" title="renewgen.db · 实测 ${rnObs} 行 · 预报 ${rnFc} 行"><i class="dom-dot renewable"></i><b>renewgen</b><em>${fmtCnt(rnObs)}/${fmtCnt(rnFc)}</em></span>
          <span class="screen-db-chip" title="load.db · 实测 ${ldObs} 行 · 预报 ${ldFc} 行"><i class="dom-dot load"></i><b>load</b><em>${fmtCnt(ldObs)}/${fmtCnt(ldFc)}</em></span>
        `;
      }

      const runsWrap = document.getElementById("scrRunsTableWrap");
      const dbsWrap = document.getElementById("scrDbsChartWrap");
      if (screenState.opsTab === "dbs") {
        if (runsWrap) runsWrap.hidden = true;
        if (dbsWrap) dbsWrap.hidden = false;
        C().renderCompareBars(
          document.getElementById("scrDbsSvg"),
          [
            { label: "新能源预测", value: tables.renewgen_forecasts ?? 0, highlight: true },
            { label: "负荷预测", value: tables.load_forecasts ?? 0, highlight: true },
            { label: "气象预测", value: tables.weather_forecasts ?? 0, highlight: true },
            { label: "NWP 多源", value: tables.nwp_forecasts ?? 0 },
            { label: "微气象实测", value: tables.weather_observations ?? 0 },
            { label: "新能源实测", value: tables.renewgen_measurements ?? 0 },
            { label: "负荷实测", value: tables.load_measurements ?? 0 },
          ],
          { width: 460, height: 185, digits: 0, unit: "行" }
        );
        return;
      }

      if (runsWrap) runsWrap.hidden = false;
      if (dbsWrap) dbsWrap.hidden = true;
      const tbody = document.getElementById("scrRunsTbody");
      if (tbody) {
        const kindLbl = (k) => (k === "weather" ? "气象" : k === "energy" ? "源荷" : "综合");
        const horShort = (h) => (h === "week_ahead" ? "周前 7d" : h === "day_ahead" ? "日前 24h" : h === "ultrashort" ? "日内 4h" : h === "hour_ahead" ? "日内 1h" : h || "—");
        tbody.innerHTML =
          (curRuns || [])
            .slice(0, 12)
            .map((r) => `<tr title="${esc(r.point_id)} · ${esc(state.pointName(r.point_id))} · ${esc(t(`horizon.${r.horizon}`))}">
              <td style="max-width:128px;overflow:hidden;text-overflow:ellipsis"><b>${esc(r.point_id)}</b> <small style="color:var(--text-secondary)">${esc(state.pointName(r.point_id))}</small></td>
              <td>${esc(kindLbl(r.forecast_kind))}</td>
              <td>${esc(horShort(r.horizon))}</td>
              <td class="num mono">${r.rows_written ?? 0}</td>
              <td>${U().statusPill(r.status)}</td>
              <td class="num mono">${U().fmtTs(r.finished_at || r.started_at)}</td>
            </tr>`)
            .join("") || `<tr><td colspan="6" class="empty-cell">暂无运行记录</td></tr>`;
      }
    }

    function renderAllPanels() {
      const dash = curDash || {};
      const snap = dash.realtime_snapshot || {};
      const pr = dash.pass_rates || {};
      const stats = dash.stats || [];
      const p = C().palette();

      const totalWind = allPts.reduce((s, x) => s + (x.domain === "renewable" || x.domain === "mixed" ? Number(x.wind || 0) : 0), 0);
      const totalPv = allPts.reduce((s, x) => s + (x.domain === "renewable" || x.domain === "mixed" ? Number(x.pv || 0) : 0), 0);
      const enabledCnt = allPts.filter((x) => x.enabled !== false).length;
      const renNow = snap.renewable_power_kw ?? (snap.pv_power_kw != null || snap.wind_power_kw != null ? Number(snap.pv_power_kw || 0) + Number(snap.wind_power_kw || 0) : null);

      const resSum = dash.reserve_summary || {};
      U().renderKpiStrip([
        { label: "三库", value: curHealth?.status === "ok" ? "3/3" : "—", tone: "ok" },
        { label: "点位", value: `${enabledCnt}/${allPts.length}`, tone: "accent" },
        { label: "源/荷实时", value: `${num(renNow, 1)}/${num(snap.load_kw, 1)}`, unit: "kW", tone: "ok" },
        { label: t("metric.storageReserve"), value: resSum.peak_storage_reserve_kw != null ? num(resSum.peak_storage_reserve_kw, 1) : "—", unit: "kW", tone: "accent" },
        { label: "风速/气温", value: `${num(snap.wind_speed_mps, 1)}m/s · ${num(snap.temperature_c, 1)}°C` },
        { label: "综合合格率", value: pr.overall != null ? `${num(pr.overall, 1)}%` : "—", tone: "ok" },
      ]);

      syncTopControls();

      const ovPill = document.getElementById("scrOverallPassPill");
      if (ovPill) ovPill.textContent = pr.overall != null ? `综合 ${num(pr.overall, 1)}%` : "综合 —";

      C().renderGauge(document.getElementById("scrGaugeWx"), pr.weather ?? null, { unit: "%", label: "气象", color: p.c1 });
      C().renderGauge(document.getElementById("scrGaugeRen"), pr.renewable ?? null, { unit: "%", label: "新能源", color: p.ok });
      C().renderGauge(document.getElementById("scrGaugeLoad"), pr.load ?? null, { unit: "%", label: "负荷", color: p.warn });

      const stBody = document.getElementById("scrStatsTbody");
      if (stBody) {
        const domOfKey = (k) =>
          ["wind_speed_mps", "temperature_c", "solar_radiation_wm2"].includes(k) ? "weather" : k === "load_kw" ? "load" : "renewable";
        stBody.innerHTML = stats
          .map((s) => {
            const m = s.metrics || {};
            const hasPr = m.pass_rate != null && Number.isFinite(Number(m.pass_rate));
            const prVal = hasPr ? Math.max(0, Math.min(100, Number(m.pass_rate))) : 0;
            const dig = s.unit === "W/m²" ? 0 : 1;
            return `<tr class="screen-clickable" data-drill-dom="${domOfKey(s.key)}" title="点击下钻至对应域总览">
              <td><b>${esc(s.label)}</b> <small style="color:var(--text-tertiary)">${esc(s.unit)}</small></td>
              <td class="num" style="color:var(--ok)"><b>${num(s.realtime, dig)}</b></td>
              <td class="num">${num(s.max, dig)}</td>
              <td class="num">${num(s.avg, dig)}</td>
              <td class="num">${num(m.mae, 2)}</td>
              <td class="num">${hasPr ? `<span class="pill ${prVal >= 85 ? "ok" : "warn"}">${num(prVal, 1)}%</span>` : "—"}</td>
            </tr>`;
          })
          .join("") || `<tr><td colspan="6" class="empty-cell">暂无统计</td></tr>`;
        stBody.querySelectorAll("[data-drill-dom]").forEach((tr) => {
          tr.addEventListener("click", () => {
            const dom = tr.dataset.drillDom;
            if (window.ForecastApp?.switchDomain && state.activeDomain !== dom) {
              state.activeDomain = dom;
              state.ensureDomainPoint();
            }
            navigate("/home");
          });
        });
      }

      drawMainChart();
      drawWxOrPoints();
      drawOpsOrDbs();
    }

    async function refreshScreenData() {
      const mySeq = ++loadSeq;
      const dateQs = screenState.targetDate ? `&date=${encodeURIComponent(screenState.targetDate)}` : "";
      const [dashRes, healthRes, runsRes] = await Promise.all([
        api.get(`/api/daily-dashboard?point_id=${encodeURIComponent(anchorId)}&day=${encodeURIComponent(screenState.dayMode)}${dateQs}`),
        api.get("/api/health").catch(() => ({ status: "ok", tables: {} })),
        api.get("/api/runs?limit=16").catch(() => ({ runs: [] })),
      ]);
      if ((ctx.isStale && ctx.isStale()) || mySeq !== loadSeq) return;

      curDash = dashRes;
      curHealth = healthRes;
      curRuns = runsRes.runs || [];
      latestDbDate = dashRes.available_date_range?.obs_max_date || dashRes.available_date_range?.max_date || "";
      renderAllPanels();
    }

    // 绑定所有局部无闪烁交互事件
    document.getElementById("scrJumpDbBtn")?.addEventListener("click", () => {
      if (!latestDbDate) return;
      screenState.targetDate = latestDbDate;
      refreshScreenData();
    });
    document.getElementById("scrDatePrev")?.addEventListener("click", () => {
      const base = screenState.targetDate || curDash?.date_str || todayIsoLocal();
      screenState.targetDate = shiftIsoDay(base, -1);
      refreshScreenData();
    });
    document.getElementById("scrDateNext")?.addEventListener("click", () => {
      const base = screenState.targetDate || curDash?.date_str || todayIsoLocal();
      screenState.targetDate = shiftIsoDay(base, 1);
      refreshScreenData();
    });
    document.getElementById("scrDateInput")?.addEventListener("change", (e) => {
      if (e.target.value) {
        screenState.targetDate = e.target.value;
        refreshScreenData();
      }
    });
    document.querySelectorAll("#scrDaySeg [data-sday]").forEach((btn) => {
      btn.addEventListener("click", () => {
        screenState.targetDate = "";
        screenState.dayMode = btn.dataset.sday;
        refreshScreenData();
      });
    });
    document.getElementById("scrAutoChk")?.addEventListener("change", (e) => {
      screenState.autoRefresh = e.target.checked;
      if (screenState.timer) { clearInterval(screenState.timer); screenState.timer = null; }
      if (screenState.autoRefresh) {
        screenState.timer = setInterval(() => {
          if (state.currentRoute?.id === "screen" && !document.hidden) refreshScreenData();
        }, 15000);
      }
    });
    if (screenState.autoRefresh) {
      screenState.timer = setInterval(() => {
        if (state.currentRoute?.id === "screen" && !document.hidden) refreshScreenData();
      }, 15000);
    }
    ctx.onCleanup?.(() => {
      if (screenState.timer) {
        clearInterval(screenState.timer);
        screenState.timer = null;
      }
    });

    document.getElementById("scrBandBtn")?.addEventListener("click", (e) => {
      screenState.showBand = !screenState.showBand;
      e.currentTarget.classList.toggle("active", screenState.showBand);
      drawMainChart();
    });
    stage.querySelectorAll("#scrMainTabSeg [data-sm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (screenState.mainTab === btn.dataset.sm) return;
        screenState.mainTab = btn.dataset.sm;
        stage.querySelectorAll("#scrMainTabSeg [data-sm]").forEach((b) => b.classList.toggle("active", b === btn));
        drawMainChart();
      });
    });
    stage.querySelectorAll("#scrWxTabSeg [data-sw]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (screenState.wxTab === btn.dataset.sw) return;
        screenState.wxTab = btn.dataset.sw;
        stage.querySelectorAll("#scrWxTabSeg [data-sw]").forEach((b) => b.classList.toggle("active", b === btn));
        drawWxOrPoints();
      });
    });
    stage.querySelectorAll("#scrOpsTabSeg [data-so]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (screenState.opsTab === btn.dataset.so) return;
        screenState.opsTab = btn.dataset.so;
        stage.querySelectorAll("#scrOpsTabSeg [data-so]").forEach((b) => b.classList.toggle("active", b === btn));
        drawOpsOrDbs();
      });
    });
    stage.querySelectorAll(".screen-gauge-row [data-drill-dom]").forEach((card) => {
      card.addEventListener("click", () => {
        const dom = card.dataset.drillDom;
        state.activeDomain = dom;
        state.ensureDomainPoint();
        navigate("/home");
      });
    });
    document.getElementById("scrGoMonitorBtn")?.addEventListener("click", () => navigate("/realtime-monitor"));
    document.getElementById("scrGoLogsBtn")?.addEventListener("click", () => navigate("/logs"));

    await refreshScreenData();
  }

  window.ForecastScreenView = { renderGrandScreen };
})();
