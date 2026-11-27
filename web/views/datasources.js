/* 数据源定义一级目录：三中心合并总大屏 + 3 大配置中心各自专属大屏与配置操作台
 * 1. 多源数值天气预报中心（/data-sources/nwp/overview + /data-sources/nwp）
 * 2. 本地微气象配置中心（/data-sources/micro/overview + /data-sources/micro）
 * 3. 历史数据配置中心（/data-sources/history/overview + /data-sources/history）
 */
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

  const dsState = {
    nwpMetric: "wind_speed_mps",
    nwpVisible: {
      actual: true,
      local_forecast: true,
      nwp_fused: true,
      "openmeteo-icon": true,
      "visual-crossing": true,
      "solcast-solar": true,
      "meteoblue-nems": true,
    },
    microMetric: "wind_speed_mps",
    mwStation: "P008",
    histMetric: "renewable_power_kw",
    histEditKey: "pv_power_kw",
    hcPoint: "P001",
    nwpEditSource: "openmeteo-icon",
    nwpEditMetric: "wind_speed_mps",
    nwpBottomTab: "editor",
  };

  const METRIC_BOUNDS = {
    wind_speed_mps: { label: "风速", unit: "m/s", digits: 2, min: 0, max: 45, step: 0.1 },
    temperature_c: { label: "气温", unit: "°C", digits: 1, min: -75, max: 25, step: 0.2 },
    solar_radiation_wm2: { label: "太阳辐射", unit: "W/m²", digits: 0, min: 0, max: 1400, step: 5 },
    pv_power_kw: { label: "光伏出力", unit: "kW", digits: 1, min: 0, max: 600, step: 1 },
    wind_power_kw: { label: "风电出力", unit: "kW", digits: 1, min: 0, max: 600, step: 1 },
    load_kw: { label: "系统负荷", unit: "kW", digits: 1, min: 0, max: 600, step: 1 },
  };

  /**
   * 公共输入曲线连续拖拽编辑器 + 双向联动无框数据表（供多源 NWP / 微气象 / 历史功率三中心复用）
   */
  function mountCurveEditor({ container, rows, valueKey, color, onSave, toast, height = 195 }) {
    if (!container) return;
    const meta = METRIC_BOUNDS[valueKey] || { label: valueKey, unit: "", digits: 2, min: 0, max: 1000, step: 0.5 };
    const draft = (rows || []).map((r) => ({ ...r }));
    const baseline = draft.map((r) => (r[valueKey] == null ? 0 : Number(r[valueKey])));
    const undoStack = [];
    let brushMode = "precise";

    if (!draft.length) {
      container.innerHTML = `<div style="display:grid;place-items:center;flex:1;color:var(--text-secondary)">—</div>`;
      return;
    }

    const fmtT = (r) => esc(String(r.timestamp || r.timestamp_utc || "").slice(5, 16).replace("T", " "));
    const factor = Math.pow(10, meta.digits);
    const clampVal = (v) => Math.round(Math.max(meta.min, Math.min(meta.max, Number(v) || 0)) * factor) / factor;

    container.innerHTML = `
      <div class="curve-editor-shell">
        <div class="curve-editor-bar">
          <div class="curve-editor-bar-group">
            <div class="seg-group" data-ce-brush>
              <button type="button" class="seg-btn active" data-bm="precise">精确连笔</button>
              <button type="button" class="seg-btn" data-bm="smooth">平滑笔刷</button>
            </div>
            <button type="button" class="btn" data-ce-act="scaleDown">-10%</button>
            <button type="button" class="btn" data-ce-act="scaleUp">+10%</button>
            <button type="button" class="btn" data-ce-act="smoothAll">平滑</button>
            <button type="button" class="btn" data-ce-act="undo" disabled>撤销</button>
            <button type="button" class="btn" data-ce-act="reset">还原</button>
          </div>
          <div class="curve-editor-bar-group">
            <span class="pill" data-ce-dirty>未改动</span>
            <button type="button" class="btn btn-primary" data-ce-save>保存曲线与数据</button>
          </div>
        </div>
        <div class="curve-editor-body">
          <div class="curve-editor-canvas">
            <div class="chart-legend" style="margin-bottom:2px">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:${color}"></i>${esc(meta.label)} (${esc(meta.unit)})</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-axis)"></i>原值基线</span>
              </div>
              <span class="chart-readout" data-ce-readout>按住曲线连续拖动调整</span>
            </div>
            <svg class="chart-svg" data-ce-svg></svg>
          </div>
          <div class="curve-editor-table">
            <div class="table-wrap" style="border:0">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>时刻</th>
                    <th class="num" style="width:92px">${esc(meta.label)} (${esc(meta.unit)})</th>
                    <th class="num" style="width:68px">Δ偏差</th>
                  </tr>
                </thead>
                <tbody data-ce-tbody>
                  ${draft
                    .map((r, i) => `<tr>
                      <td class="num">${fmtT(r)}</td>
                      <td class="cell-inline-host">
                        <input type="number" class="cell-inline-control num" data-ce-idx="${i}" step="any" min="${meta.min}" max="${meta.max}" value="${Number(r[valueKey] ?? 0).toFixed(meta.digits)}">
                      </td>
                      <td class="num curve-delta-zero" data-ce-delta="${i}">0</td>
                    </tr>`)
                    .join("")}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    `;

    const svgEl = container.querySelector("[data-ce-svg]");
    const readoutEl = container.querySelector("[data-ce-readout]");
    const dirtyEl = container.querySelector("[data-ce-dirty]");
    const undoBtn = container.querySelector('[data-ce-act="undo"]');
    const saveBtn = container.querySelector("[data-ce-save]");
    const inputs = [...container.querySelectorAll("[data-ce-idx]")];
    const deltas = [...container.querySelectorAll("[data-ce-delta]")];

    const pushUndo = () => {
      undoStack.push(draft.map((r) => Number(r[valueKey] ?? 0)));
      if (undoStack.length > 30) undoStack.shift();
      if (undoBtn) undoBtn.disabled = false;
    };

    const syncRowUI = (indices) => {
      const list = indices || draft.map((_, i) => i);
      for (const i of list) {
        const val = Number(draft[i][valueKey] ?? 0);
        if (inputs[i] && document.activeElement !== inputs[i]) {
          inputs[i].value = val.toFixed(meta.digits);
        }
        const diff = val - baseline[i];
        if (deltas[i]) {
          if (Math.abs(diff) > Math.pow(10, -(meta.digits + 1))) {
            deltas[i].textContent = `${diff >= 0 ? "+" : ""}${diff.toFixed(meta.digits)}`;
            deltas[i].className = `num ${diff >= 0 ? "curve-delta-pos" : "curve-delta-neg"}`;
          } else {
            deltas[i].textContent = "0";
            deltas[i].className = "num curve-delta-zero";
          }
        }
      }
      let changedCount = 0;
      for (let i = 0; i < draft.length; i++) {
        if (Math.abs(Number(draft[i][valueKey] ?? 0) - baseline[i]) > Math.pow(10, -(meta.digits + 1))) changedCount++;
      }
      if (dirtyEl) {
        dirtyEl.textContent = changedCount > 0 ? `已改 ${changedCount} 点` : "未改动";
        dirtyEl.className = `pill ${changedCount > 0 ? "warn" : ""}`;
      }
    };

    let preDragSnapshot = null;
    svgEl.addEventListener("pointerdown", () => {
      preDragSnapshot = draft.map((r) => Number(r[valueKey] ?? 0));
    }, true);

    const chartCtl = C().renderEditableSeriesChart(svgEl, draft, {
      valueKey,
      label: meta.label,
      unit: meta.unit,
      digits: meta.digits,
      minVal: meta.min,
      maxVal: meta.max,
      color,
      baselineValues: baseline,
      brushMode,
      width: 680,
      height,
      readoutEl,
      onChange: (touched) => syncRowUI(touched),
      onCommit: () => {
        if (preDragSnapshot) {
          undoStack.push(preDragSnapshot);
          if (undoStack.length > 30) undoStack.shift();
          if (undoBtn) undoBtn.disabled = false;
          preDragSnapshot = null;
        }
        syncRowUI();
      },
    });

    // 表格输入双向联动曲线
    inputs.forEach((inp) => {
      inp.addEventListener("change", () => {
        const i = Number(inp.dataset.ceIdx);
        pushUndo();
        draft[i][valueKey] = clampVal(inp.value);
        inp.value = draft[i][valueKey].toFixed(meta.digits);
        chartCtl?.refresh();
        syncRowUI([i]);
      });
    });

    // 笔刷模式切换
    container.querySelectorAll("[data-ce-brush] [data-bm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        brushMode = btn.dataset.bm;
        container.querySelectorAll("[data-ce-brush] [data-bm]").forEach((b) => b.classList.toggle("active", b === btn));
        chartCtl?.setBrushMode(brushMode);
      });
    });

    // 批量调节、撤销与还原
    container.querySelectorAll("[data-ce-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.ceAct;
        if (act === "undo") {
          const prev = undoStack.pop();
          if (!prev) return;
          prev.forEach((v, i) => { draft[i][valueKey] = v; });
          if (undoBtn) undoBtn.disabled = undoStack.length === 0;
          chartCtl?.refresh();
          syncRowUI();
          return;
        }
        pushUndo();
        if (act === "scaleDown" || act === "scaleUp") {
          const mul = act === "scaleUp" ? 1.1 : 0.9;
          draft.forEach((r) => { r[valueKey] = clampVal(Number(r[valueKey] ?? 0) * mul); });
        } else if (act === "smoothAll") {
          const cur = draft.map((r) => Number(r[valueKey] ?? 0));
          for (let i = 1; i < cur.length - 1; i++) {
            draft[i][valueKey] = clampVal(cur[i - 1] * 0.25 + cur[i] * 0.5 + cur[i + 1] * 0.25);
          }
        } else if (act === "reset") {
          baseline.forEach((v, i) => { draft[i][valueKey] = v; });
        }
        chartCtl?.refresh();
        syncRowUI();
      });
    });

    // 保存到后端 SQLite
    saveBtn?.addEventListener("click", async () => {
      const changedRows = draft.filter((r, i) => Math.abs(Number(r[valueKey] ?? 0) - baseline[i]) > Math.pow(10, -(meta.digits + 1)));
      const targetRows = changedRows.length ? changedRows : draft;
      saveBtn.disabled = true;
      try {
        await onSave(targetRows, draft);
        draft.forEach((r, i) => { baseline[i] = Number(r[valueKey] ?? 0); });
        syncRowUI();
      } catch (err) {
        toast?.(err.message || "保存失败", "error");
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  /* ==================== 1. 三中心合并总大屏 (/data-sources/overview) ==================== */
  async function renderOverviewScreen(ctx) {
    const { state, api, navigate } = ctx;
    const h = state.activeHorizon || "day_ahead";
    const [nwpRes, nwpCmp, mw, hc, healthRes] = await Promise.all([
      api.get("/api/nwp-sources"),
      api.get(`/api/nwp-compare?point_id=P008&horizon=${encodeURIComponent(h)}&metric=wind_speed_mps`),
      api.get(`/api/micro-weather?point_id=P008&horizon=${encodeURIComponent(h)}&metric=wind_speed_mps`),
      api.get(`/api/history-center?point_id=P001&horizon=${encodeURIComponent(h)}&metric=renewable_power_kw`),
      api.get("/api/health"),
    ]);

    const nwps = nwpRes.sources || [];
    const tables = healthRes.tables || {};
    const nwpOnRate = nwps.length ? (nwps.filter((n) => n.enabled).length / nwps.length) * 100 : 100;
    const mwQual = Number(mw.summary?.quality_pct ?? 100);
    const hcPure = hc.summary?.raw_samples ? ((hc.summary.cleaned_samples || 0) / hc.summary.raw_samples) * 100 : 100;
    const nwpFused = (nwpCmp.rankings || []).find((r) => r.id === "nwp_fused") || {};
    const mLocal = mw.compare_metrics?.local_model || {};
    const mClean = hc.compare_metrics?.cleaned_model || {};
    const mRaw = hc.compare_metrics?.raw_model || {};

    U().renderKpiStrip([
      { label: "启用 NWP 源", value: `${nwps.filter((n) => n.enabled).length}/${nwps.length}`, tone: "ok" },
      { label: "NWP 缓存点数", value: String(tables.nwp_forecasts ?? 0), tone: "accent" },
      { label: "本地微气象站", value: `${(mw.stations || []).length} 站 · ${num(mwQual, 1)}%`, tone: "ok" },
      { label: "历史样本去污", value: `${hc.summary?.cleaned_samples ?? 0}/${hc.summary?.raw_samples ?? 0}`, tone: "accent" },
      { label: "本地修正合格率", value: `${num(mLocal.pass_rate, 1)}%`, tone: "ok" },
      { label: "去污合格率", value: `${num(mClean.pass_rate, 1)}%`, tone: "ok" },
    ]);

    const centers = [
      {
        title: "多源数值天气",
        tag: "4+1 NWP",
        screen: "/data-sources/nwp/overview",
        work: "/data-sources/nwp",
        m1l: "启用信源", m1v: `${nwps.filter((n) => n.enabled).length}/${nwps.length}`,
        m2l: "融合合格率", m2v: `${num(nwpFused.metrics?.pass_rate, 1)}%`,
        m3l: "融合 MAE", m3v: `${num(nwpFused.metrics?.mae, 3)} m/s`,
        m4l: "缓存点数", m4v: String(tables.nwp_forecasts || 0),
        spark: (nwpCmp.series || []).slice(0, 32).map((r) => r.nwp_fused),
        color: "var(--chart-c1)",
      },
      {
        title: "本地微气象",
        tag: "MOS 纠偏",
        screen: "/data-sources/micro/overview",
        work: "/data-sources/micro",
        m1l: "观测站数", m1v: `${(mw.stations || []).length} 站`,
        m2l: "数据质量", m2v: `${num(mwQual, 1)}%`,
        m3l: "本地修正 MAE", m3v: `${num(mLocal.mae, 3)} m/s`,
        m4l: "下游驱动点", m4v: `${(mw.downstream_points || []).length} 点`,
        spark: (mw.observations || []).slice(-32).map((r) => r.wind_speed_mps),
        color: "var(--chart-c3)",
      },
      {
        title: "历史数据中心",
        tag: "上包络去污",
        screen: "/data-sources/history/overview",
        work: "/data-sources/history",
        m1l: "纯净样本", m1v: `${hc.summary?.cleaned_samples ?? 0}`,
        m2l: "去污合格率", m2v: `${num(mClean.pass_rate, 1)}%`,
        m3l: "去污 RMSE", m3v: `${num(mClean.rmse, 2)} kW`,
        m4l: "疑似限电剔除", m4v: `${hc.summary?.suspected_curtail_samples ?? 0} 点`,
        spark: (hc.history_rows || []).slice(-32).map((r) => r.renewable_power_kw),
        color: "var(--chart-c2)",
      },
    ];

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: `多源公开 NWP (${nwps.filter((n) => n.enabled).length}/${nwps.length})`, path: "/data-sources/nwp/overview", active: true },
          { label: `本地微气象 MOS (${(mw.stations || []).length}站)`, path: "/data-sources/micro/overview" },
          { label: `历史功率去污 (${num(hcPure, 0)}%)`, path: "/data-sources/history/overview" },
          { label: "能-气耦合建模", path: "/points/overview" },
        ],
        [
          { label: "74°56'S 南极数据中枢", tone: "accent", live: true },
          { label: `修正合格 ${num(mLocal.pass_rate, 1)}%`, tone: "ok" },
          { label: `去污合格 ${num(mClean.pass_rate, 1)}%`, tone: "ok" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>三大数据源融合态势</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <button type="button" class="btn" data-go="/data-sources/nwp/overview">多源NWP →</button>
              <button type="button" class="btn" data-go="/data-sources/micro/overview">微气象 →</button>
              <button type="button" class="btn btn-primary" data-go="/data-sources/history/overview">历史数据 →</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>本地微气象实测</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>本地修正气象预测</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c2)"></i>多源公开 NWP 融合</span>
              </div>
              <span class="chart-readout" id="dsOvMainReadout">—</span>
            </div>
            <svg class="chart-svg" id="dsOvMainChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三大数据源健康度与入库规模</h2>
            <span class="pill ok">全链自动融合</span>
          </div>
          <div class="visual-row-3" style="flex:0 0 112px">
            <div class="sub-card-box"><h3>多源 NWP 在线</h3><svg class="chart-svg" id="dsOvG1"></svg></div>
            <div class="sub-card-box"><h3>微气象质量</h3><svg class="chart-svg" id="dsOvG2"></svg></div>
            <div class="sub-card-box"><h3>历史数据纯净</h3><svg class="chart-svg" id="dsOvG3"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>三大数据源中心样本规模对比</h3>
            <svg class="chart-svg" id="dsOvBars"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三大配置中心专属大屏下钻矩阵</h2>
            <span class="pill accent">点击进入独立大屏或配置台</span>
          </div>
          <div class="module-cards-3">
            ${centers
              .map(
                (c) => `<article class="drill-card" data-go="${esc(c.screen)}">
                  <div class="drill-card-head"><strong>${esc(c.title)}</strong><span class="pill accent">${esc(c.tag)}</span></div>
                  <div class="drill-metrics">
                    <div class="drill-metric"><span>${c.m1l}</span><b>${esc(c.m1v)}</b></div>
                    <div class="drill-metric"><span>${c.m2l}</span><b>${esc(c.m2v)}</b></div>
                    <div class="drill-metric"><span>${c.m3l}</span><b>${esc(c.m3v)}</b></div>
                    <div class="drill-metric"><span>${c.m4l}</span><b>${esc(c.m4v)}</b></div>
                  </div>
                  ${C().sparklineSvg(c.spark, c.color)}
                  <div class="drill-card-foot">
                    <button type="button" class="btn-link" data-go-stop="${esc(c.work)}">配置操作台</button>
                    <span style="color:var(--accent)">独立大屏 →</span>
                  </div>
                </article>`
              )
              .join("")}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三大配置中心实时精度与质量总表</h2>
            <span class="pill">周前 / 日前 / 日内驱动源</span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>配置中心</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">R²</th><th class="num">合格率</th><th>入口</th></tr></thead>
              <tbody>
                <tr>
                  <td><b>多源数值天气预报中心</b></td>
                  <td class="num">${num(nwpFused.metrics?.mae, 3)}</td>
                  <td class="num">${num(nwpFused.metrics?.rmse, 3)}</td>
                  <td class="num">${num(nwpFused.metrics?.r2, 3)}</td>
                  <td class="num"><b>${num(nwpFused.metrics?.pass_rate, 1)}%</b></td>
                  <td><button type="button" class="btn-link" data-go="/data-sources/nwp/overview">大屏</button></td>
                </tr>
                <tr class="selected">
                  <td><b>本地微气象配置中心</b></td>
                  <td class="num"><b>${num(mLocal.mae, 3)}</b></td>
                  <td class="num"><b>${num(mLocal.rmse, 3)}</b></td>
                  <td class="num">${num(mLocal.r2, 3)}</td>
                  <td class="num"><b>${num(mLocal.pass_rate, 1)}%</b></td>
                  <td><button type="button" class="btn-link" data-go="/data-sources/micro/overview">大屏</button></td>
                </tr>
                <tr>
                  <td><b>历史数据配置中心 (去污)</b></td>
                  <td class="num">${num(mClean.mae, 3)}</td>
                  <td class="num">${num(mClean.rmse, 3)}</td>
                  <td class="num">${num(mClean.r2, 3)}</td>
                  <td class="num"><b>${num(mClean.pass_rate, 1)}%</b></td>
                  <td><button type="button" class="btn-link" data-go="/data-sources/history/overview">大屏</button></td>
                </tr>
                <tr>
                  <td>历史原始基线 (对照)</td>
                  <td class="num">${num(mRaw.mae, 3)}</td>
                  <td class="num">${num(mRaw.rmse, 3)}</td>
                  <td class="num">${num(mRaw.r2, 3)}</td>
                  <td class="num">${num(mRaw.pass_rate, 1)}%</td>
                  <td><button type="button" class="btn-link" data-go="/data-sources/history">配置</button></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderLineChart(document.getElementById("dsOvMainChart"), nwpCmp.series || [], [
      { key: "actual", label: "本地实测", unit: "m/s", color: p.ok, width: 2.5, area: true },
      { key: "local_forecast", label: "本地修正", unit: "m/s", color: p.c1, width: 2.0 },
      { key: "nwp_fused", label: "多源NWP", unit: "m/s", color: p.c2, width: 1.7, dashed: true },
    ], { width: 900, height: 245, readoutEl: document.getElementById("dsOvMainReadout") });
    C().renderGauge(document.getElementById("dsOvG1"), nwpOnRate, { unit: "%", label: "信源启用", color: p.c1 });
    C().renderGauge(document.getElementById("dsOvG2"), mwQual, { unit: "%", label: "观测质量", color: p.ok });
    C().renderGauge(document.getElementById("dsOvG3"), hcPure, { unit: "%", label: "纯净样本", color: p.c2 });
    C().renderCompareBars(document.getElementById("dsOvBars"), [
      { label: "多源 NWP 缓存", value: tables.nwp_forecasts || 0, highlight: true },
      { label: "微气象观测", value: tables.weather_observations || 0 },
      { label: "历史功率实测", value: hc.summary?.raw_samples || 0 },
      { label: "气象预测结果", value: tables.weather_forecasts || 0 },
    ], { width: 460, height: 125, digits: 0, unit: "条" });

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    stage.querySelectorAll("[data-go-stop]").forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); navigate(b.dataset.goStop); }));
  }

  /* ==================== 2A. 多源数值天气中心 · 专属大屏 (/data-sources/nwp/overview) ==================== */
  async function renderNwpScreen(ctx) {
    const { state, api, navigate } = ctx;
    const h = state.activeHorizon || "day_ahead";
    const pid = ["P008", "P009", "P001"].includes(state.selectedPoint) ? state.selectedPoint : "P008";
    const data = await api.get(`/api/nwp-compare?point_id=${encodeURIComponent(pid)}&horizon=${encodeURIComponent(h)}&metric=${encodeURIComponent(dsState.nwpMetric)}`);
    const rows = data.series || [];
    const rankings = data.rankings || [];
    const unit = data.unit || "";
    const fusedRank = rankings.find((r) => r.id === "nwp_fused") || {};
    const localRank = rankings.find((r) => r.id === "local_forecast") || {};
    const latest = rows[rows.length - 1] || {};

    U().renderKpiStrip([
      { label: "多源天气站点", value: `${data.effective_weather_point_id} · ${state.pointName(data.effective_weather_point_id)}`, tone: "accent" },
      { label: "实时天气实测", value: num(latest.actual, 2), unit, tone: "ok" },
      { label: "Open-Meteo", value: num(latest["openmeteo-icon"], 2), unit },
      { label: "Solcast", value: num(latest["solcast-solar"], 2), unit },
      { label: "Meteoblue", value: num(latest["meteoblue-nems"], 2), unit },
      { label: "多源融合 MAE", value: num(fusedRank.metrics?.mae, 3), unit, tone: "ok" },
      { label: "本地修正合格率", value: `${num(localRank.metrics?.pass_rate, 1)}%`, tone: "ok" },
    ]);

    const ALL_SPECS = [
      { key: "actual", label: "实时天气", colorKey: "ok", width: 2.6, area: true },
      { key: "local_forecast", label: "本地修正", colorKey: "c1", width: 2.1 },
      { key: "nwp_fused", label: "多源融合", colorKey: "c3", width: 1.9 },
      { key: "openmeteo-icon", label: "Open-Meteo", colorKey: "c2", width: 1.4, dashed: true },
      { key: "visual-crossing", label: "VisualC", colorKey: "c5", width: 1.4, dashed: true },
      { key: "solcast-solar", label: "Solcast", colorKey: "c4", width: 1.4, dashed: true },
      { key: "meteoblue-nems", label: "Meteoblue", colorKey: "c6", width: 1.4, dashed: true },
    ];

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: "Open-Meteo · VisualC · Solcast · Meteoblue", active: true, path: "/data-sources/nwp" },
          { label: "多源加权融合", path: "/data-sources/nwp" },
          { label: "本地 MOS 纠偏", path: "/data-sources/micro/overview" },
          { label: "驱动风电/光伏预测", path: "/home" },
        ],
        [
          { label: `极地站点 ${data.effective_weather_point_id}`, tone: "accent", live: true },
          { label: `融合 MAE ${num(fusedRank.metrics?.mae, 3)} ${unit}`, tone: "ok" },
          { label: `合格率 ${num(localRank.metrics?.pass_rate, 1)}%`, tone: "ok" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>7 线多源天气对比 (${esc(unit)})</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="dsNwpMetSeg">
                ${[["wind_speed_mps", "风速"], ["temperature_c", "气温"], ["solar_radiation_wm2", "辐射"]].map(([k, l]) => `<button type="button" class="seg-btn ${dsState.nwpMetric === k ? "active" : ""}" data-dnm="${k}">${l}</button>`).join("")}
              </div>
              <button type="button" class="btn" id="dsNwpFetchBtn">⚡ 拉取</button>
              <button type="button" class="btn" id="dsNwpExportBtn">导出</button>
              <button type="button" class="btn btn-primary" data-go="/data-sources/nwp">配置台 →</button>
            </div>
          </div>
          <div class="preset-chips" id="dsNwpLineChips" style="margin-bottom:4px">
            ${ALL_SPECS.map((s) => `<button type="button" class="chip-btn ${dsState.nwpVisible[s.key] ? "active" : ""}" data-nline="${esc(s.key)}">${esc(s.label)}</button>`).join("")}
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="dsNwpLegend"></div>
              <span class="chart-readout" id="dsNwpReadout">—</span>
            </div>
            <svg class="chart-svg" id="dsNwpChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>多源融合合格率 & 各信源 MAE 排行</h2>
            <span class="pill ok">单位 ${esc(unit)}</span>
          </div>
          <div class="visual-row-2" style="flex:0 0 112px">
            <div class="sub-card-box"><h3>本地修正合格率</h3><svg class="chart-svg" id="dsNwpG1"></svg></div>
            <div class="sub-card-box"><h3>多源 NWP 合格率</h3><svg class="chart-svg" id="dsNwpG2"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>公开 NWP vs 多源融合 vs 本地修正 MAE 对比</h3>
            <svg class="chart-svg" id="dsNwpBars"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>多源数值天气精度全维矩阵</h2>
            <button type="button" class="btn-link" data-go="/data-sources/nwp">权重与 API Key →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>气象信源 / 模型</th><th class="num">权重</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">BIAS</th><th class="num">R²</th><th class="num">合格率</th></tr></thead>
              <tbody>
                ${rankings.map((r) => {
                  const m = r.metrics || {};
                  return `<tr class="${r.kind !== "nwp" ? "selected" : ""}">
                    <td><b>${esc(r.name)}</b></td>
                    <td class="num">${r.kind === "nwp" ? num(r.weight, 2) : "—"}</td>
                    <td class="num"><b>${num(m.mae, 3)}</b></td>
                    <td class="num">${num(m.rmse, 3)}</td>
                    <td class="num">${num(m.bias, 3)}</td>
                    <td class="num">${num(m.r2, 3)}</td>
                    <td class="num"><b>${num(m.pass_rate, 1)}%</b></td>
                  </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>逐时段多源数值天气对照 (${esc(unit)})</h2>
            <span class="pill">${rows.length} 个 15min 时刻</span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>时刻</th><th class="num">实时</th><th class="num">融合</th><th class="num">Open-Meteo</th><th class="num">VisualC</th><th class="num">Solcast</th><th class="num">Meteoblue</th></tr></thead>
              <tbody>
                ${rows.slice(0, 16).map((r) => `<tr>
                  <td class="num">${esc(String(r.timestamp || "").slice(5, 16).replace("T", " "))}</td>
                  <td class="num"><b>${num(r.actual, 2)}</b></td>
                  <td class="num" style="color:var(--ok)">${num(r.nwp_fused, 2)}</td>
                  <td class="num">${num(r["openmeteo-icon"], 2)}</td>
                  <td class="num">${num(r["visual-crossing"], 2)}</td>
                  <td class="num">${num(r["solcast-solar"], 2)}</td>
                  <td class="num">${num(r["meteoblue-nems"], 2)}</td>
                </tr>`).join("")}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    function drawNwpChart() {
      const p = C().palette();
      const specs = ALL_SPECS.filter((s) => dsState.nwpVisible[s.key]).map((s) => ({
        key: s.key, label: s.label, unit, color: p[s.colorKey] || p.c1, width: s.width, dashed: s.dashed, area: s.area,
      }));
      document.getElementById("dsNwpLegend").innerHTML = specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${s.label}</span>`).join("");
      C().renderLineChart(document.getElementById("dsNwpChart"), rows, specs, { width: 900, height: 225, tightY: dsState.nwpMetric === "temperature_c", readoutEl: document.getElementById("dsNwpReadout") });
    }
    const p = C().palette();
    drawNwpChart();
    C().renderGauge(document.getElementById("dsNwpG1"), localRank.metrics?.pass_rate ?? 0, { unit: "%", label: "本地修正", color: p.ok });
    C().renderGauge(document.getElementById("dsNwpG2"), fusedRank.metrics?.pass_rate ?? 0, { unit: "%", label: "多源融合", color: p.c1 });
    const shortNwpLbl = (r) => {
      const m = { "openmeteo-icon": "Open-Meteo", "visual-crossing": "VisualCrossing", "solcast-solar": "Solcast", "meteoblue-nems": "Meteoblue", "noaa-gfs": "NOAA GFS", nwp_fused: "多源 NWP 融合", local_forecast: "本地修正预测" };
      return m[r.id] || String(r.name || r.id).split(" (")[0].slice(0, 12);
    };
    C().renderCompareBars(document.getElementById("dsNwpBars"), rankings.map((r) => ({ label: shortNwpLbl(r), value: Number(r.metrics?.mae || 0), highlight: r.kind !== "nwp" })), { width: 460, height: 135, digits: 3, unit });

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    stage.querySelectorAll("#dsNwpMetSeg [data-dnm]").forEach((b) => b.addEventListener("click", () => { dsState.nwpMetric = b.dataset.dnm; renderNwpScreen(ctx); }));
    stage.querySelectorAll("#dsNwpLineChips [data-nline]").forEach((b) => b.addEventListener("click", () => {
      const k = b.dataset.nline;
      dsState.nwpVisible[k] = !dsState.nwpVisible[k];
      if (!Object.values(dsState.nwpVisible).some(Boolean)) dsState.nwpVisible[k] = true;
      b.classList.toggle("active", dsState.nwpVisible[k]);
      drawNwpChart();
    }));
    document.getElementById("dsNwpFetchBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        const res = await api.post("/api/nwp-fetch", { point_id: data.effective_weather_point_id, horizon: h, mode: "forecast" });
        const cnt = (res.live_sources || []).length;
        ctx.toast(cnt > 0 ? `已拉取 ${cnt} 个在线气象信源` : "离线/待填 Key：已刷新多源缓存", cnt > 0 ? "ok" : "info");
        await renderNwpScreen(ctx);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    document.getElementById("dsNwpExportBtn")?.addEventListener("click", () => {
      Q().downloadCSV(rows, ["timestamp", "actual", "local_forecast", "nwp_fused", "openmeteo-icon", "visual-crossing", "solcast-solar", "meteoblue-nems"], `nwp-compare-${data.effective_weather_point_id}-${dsState.nwpMetric}`);
    });
  }

  /* ==================== 2B. 多源数值天气中心 · 配置操作台 (/data-sources/nwp) ==================== */
  async function renderNwpWork(ctx) {
    const { api, state, navigate } = ctx;
    const [nwpRes, healthRes] = await Promise.all([api.get("/api/nwp-sources"), api.get("/api/health")]);
    const nwps = nwpRes.sources || [];
    const tables = healthRes.tables || {};
    const weatherPts = (state.points || []).filter((p) => p.domain === "weather" || p.domain === "mixed");
    const defaultWeatherPid = weatherPts.find((p) => p.id === "P008")?.id || weatherPts[0]?.id || "P008";

    U().renderKpiStrip([
      { label: "公开气象信源", value: `${nwps.filter((n) => n.enabled).length}/${nwps.length}`, tone: "ok" },
      { label: "NWP 缓存总点数", value: String(tables.nwp_forecasts ?? 0), tone: "accent" },
      { label: "已配 Key 信源", value: String(nwps.filter((n) => !n.requires_key || n.has_api_key).length), tone: "ok" },
      { label: "当前同步尺度", value: t(`horizon.${state.activeHorizon || "day_ahead"}`) },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel" style="padding:5px 9px">
          <div class="panel-head" style="margin:0;flex-wrap:wrap;gap:6px">
            <div style="display:flex;align-items:center;gap:6px">
              <strong style="font-size:13px">多源数值天气信源配置（唯一归口）</strong>
              <select id="nwpFetchPtSel" class="ctrl" aria-label="同步目标气象点">
                ${weatherPts.map((p) => `<option value="${esc(p.id)}" ${p.id === defaultWeatherPid ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
              </select>
            </div>
            <div class="panel-head-actions">
              <button type="button" class="btn" id="fetchNwpHistBtn">同步历史 NWP</button>
              <button type="button" class="btn" id="fetchNwpFcBtn">⚡ 拉取多源预报</button>
              <button type="button" class="btn btn-primary" id="saveNwpMatrixBtn">保存信源配置与密钥</button>
            </div>
          </div>
        </section>

        <section class="panel" style="flex:1.25 1 0">
          <div class="panel-head">
            <h2>公开气象信源矩阵（Open-Meteo · Visual Crossing · Solcast · Meteoblue · NOAA GFS）</h2>
            <button type="button" class="btn-link" id="goNwpCompareBtn">查看 7 线精度对比大屏 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>数值天气信源</th>
                  <th>数据平台 / 能力</th>
                  <th style="width:92px" class="num">刷新周期</th>
                  <th style="width:82px" class="num">融合权重</th>
                  <th style="width:175px">API Key（可选覆盖）</th>
                  <th class="num">已缓存点数</th>
                  <th style="width:92px">启用状态</th>
                  <th>单源同步</th>
                </tr>
              </thead>
              <tbody>
                ${nwps
                  .map((n) => {
                    const wVal = n.weight != null ? Number(n.weight) : 0.2;
                    const keyBadge = !n.requires_key
                      ? `<span class="pill ok">免 Key 直连</span>`
                      : n.has_api_key
                        ? `<span class="pill ok">已配置</span>`
                        : `<span class="pill warn">待填 Key</span>`;
                    return `<tr>
                      <td><b>${esc(n.name)}</b></td>
                      <td>${esc(n.provider)} · <span style="color:var(--accent)">历史+预测</span></td>
                      <td class="cell-inline-host">
                        <select class="cell-inline-control num" data-nwp-ref="${esc(n.source_id)}">
                          ${[15, 30, 60, 180].map((v) => `<option value="${v}" ${Number(n.refresh_minutes) === v ? "selected" : ""}>${v}m</option>`).join("")}
                        </select>
                      </td>
                      <td class="cell-inline-host">
                        <input type="number" step="0.05" min="0" max="1" class="cell-inline-control num" data-nwp-w="${esc(n.source_id)}" value="${wVal.toFixed(2)}">
                      </td>
                      <td class="cell-inline-host">
                        ${n.requires_key
                          ? `<input type="password" autocomplete="off" class="cell-inline-control" data-nwp-key="${esc(n.source_id)}" placeholder="${n.has_api_key ? "•••••••• (留空保持)" : "输入 API Key"}">`
                          : `<div style="padding:0 8px">${keyBadge}</div>`}
                      </td>
                      <td class="num">${n.cached_rows ?? 0} ${n.requires_key ? keyBadge : ""}</td>
                      <td class="cell-inline-host">
                        <select class="cell-inline-control" data-nwp-en="${esc(n.source_id)}">
                          <option value="1" ${n.enabled ? "selected" : ""}>启用</option>
                          <option value="0" ${!n.enabled ? "selected" : ""}>停用</option>
                        </select>
                      </td>
                      <td><button type="button" class="btn-link" data-fetch-one="${esc(n.source_id)}">立即拉取</button></td>
                    </tr>`;
                  })
                  .join("")}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel" style="flex:1.15 1 0">
          <div class="panel-head">
            <h2>NWP 输入曲线连续拖拽编辑与缓存分布</h2>
            <div class="panel-head-actions">
              <div class="seg-group" id="nwpBottomTabSeg">
                <button type="button" class="seg-btn ${dsState.nwpBottomTab === "editor" ? "active" : ""}" data-nbt="editor">曲线拖拽编辑</button>
                <button type="button" class="seg-btn ${dsState.nwpBottomTab === "cache" ? "active" : ""}" data-nbt="cache">缓存分布</button>
              </div>
              <select id="nwpEditSrcSel" class="ctrl" style="width:142px" aria-label="编辑信源" ${dsState.nwpBottomTab !== "editor" ? "hidden" : ""}>
                ${nwps.map((n) => `<option value="${esc(n.source_id)}" ${n.source_id === dsState.nwpEditSource ? "selected" : ""}>${esc(n.name.split(" (")[0])}</option>`).join("")}
              </select>
              <div class="seg-group" id="nwpEditMetSeg" ${dsState.nwpBottomTab !== "editor" ? "hidden" : ""}>
                ${[["wind_speed_mps", "风速"], ["temperature_c", "气温"], ["solar_radiation_wm2", "辐射"]].map(([k, l]) => `<button type="button" class="seg-btn ${dsState.nwpEditMetric === k ? "active" : ""}" data-nem="${k}">${l}</button>`).join("")}
              </div>
            </div>
          </div>
          <div id="nwpCurveEditorHost" style="flex:1 1 0;min-height:0;display:flex;flex-direction:column" ${dsState.nwpBottomTab !== "editor" ? "hidden" : ""}></div>
          <svg class="chart-svg" id="nwpWorkCacheBars" ${dsState.nwpBottomTab === "editor" ? "hidden" : ""}></svg>
        </section>
      </div>
    `;

    const p = C().palette();
    if (dsState.nwpBottomTab === "cache") {
      C().renderCompareBars(
        document.getElementById("nwpWorkCacheBars"),
        nwps.map((n) => ({ label: n.name.split(" (")[0].slice(0, 14), value: Number(n.cached_rows || 0), highlight: Boolean(n.enabled) })),
        { width: 880, height: 150, digits: 0, unit: "条" }
      );
    } else {
      const editPid = document.getElementById("nwpFetchPtSel")?.value || defaultWeatherPid;
      const editH = state.activeHorizon || "day_ahead";
      const fcRes = await api.get(`/api/nwp-forecasts?point_id=${encodeURIComponent(editPid)}&horizon=${encodeURIComponent(editH)}&limit=2000`);
      const byTarget = new Map();
      (fcRes.forecasts || [])
        .filter((r) => r.source_id === dsState.nwpEditSource)
        .sort((a, b) => String(a.issued_at_utc || "").localeCompare(String(b.issued_at_utc || "")))
        .forEach((r) => byTarget.set(r.target_time_utc, r));
      const editRows = [...byTarget.values()]
        .sort((a, b) => String(a.target_time_utc).localeCompare(String(b.target_time_utc)))
        .slice(0, 96)
        .map((r) => ({ ...r, timestamp: r.target_time_utc }));

      mountCurveEditor({
        container: document.getElementById("nwpCurveEditorHost"),
        rows: editRows,
        valueKey: dsState.nwpEditMetric,
        color: dsState.nwpEditMetric === "temperature_c" ? p.c4 : dsState.nwpEditMetric === "solar_radiation_wm2" ? p.c2 : p.c1,
        height: 175,
        toast: ctx.toast,
        onSave: async (changed) => {
          const issuedAt = new Date().toISOString();
          const payload = changed.map((r) => ({
            source_id: dsState.nwpEditSource,
            point_id: editPid,
            issued_at_utc: issuedAt,
            target_time_utc: r.target_time_utc || r.timestamp,
            horizon: editH,
            wind_speed_mps: Number(r.wind_speed_mps ?? 0),
            temperature_c: Number(r.temperature_c ?? 0),
            solar_radiation_wm2: Number(r.solar_radiation_wm2 ?? 0),
            quality_score: 0.99,
          }));
          const res = await api.post("/api/nwp-forecasts", { rows: payload });
          ctx.toast(`已保存 ${dsState.nwpEditSource} 的 ${res.rows_written} 条 NWP 输入曲线修订`, "ok");
          await renderNwpWork(ctx);
        },
      });
    }

    stage.querySelectorAll("#nwpBottomTabSeg [data-nbt]").forEach((btn) => {
      btn.addEventListener("click", () => { dsState.nwpBottomTab = btn.dataset.nbt; renderNwpWork(ctx); });
    });
    document.getElementById("nwpEditSrcSel")?.addEventListener("change", (e) => { dsState.nwpEditSource = e.target.value; renderNwpWork(ctx); });
    stage.querySelectorAll("#nwpEditMetSeg [data-nem]").forEach((btn) => {
      btn.addEventListener("click", () => { dsState.nwpEditMetric = btn.dataset.nem; renderNwpWork(ctx); });
    });
    document.getElementById("nwpFetchPtSel")?.addEventListener("change", () => renderNwpWork(ctx));

    document.getElementById("goNwpCompareBtn")?.addEventListener("click", () => {
      state.selectedPoint = document.getElementById("nwpFetchPtSel")?.value || defaultWeatherPid;
      navigate("/data-sources/nwp/overview");
    });

    async function triggerNwpFetch(mode, sourceIds = null) {
      const pid = document.getElementById("nwpFetchPtSel")?.value || defaultWeatherPid;
      const res = await api.post("/api/nwp-fetch", { point_id: pid, horizon: state.activeHorizon || "day_ahead", mode, source_ids: sourceIds });
      const liveCnt = (res.live_sources || []).length;
      ctx.toast(liveCnt > 0 ? `已在线同步 ${liveCnt} 个信源（写入 ${res.rows_written} 条）` : "离线/待填 Key：已刷新本地多源缓存", liveCnt > 0 ? "ok" : "info");
      await renderNwpWork(ctx);
    }

    document.getElementById("fetchNwpFcBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try { await triggerNwpFetch("forecast"); } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    document.getElementById("fetchNwpHistBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try { await triggerNwpFetch("historical"); } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    stage.querySelectorAll("[data-fetch-one]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try { await triggerNwpFetch("forecast", [btn.dataset.fetchOne]); } catch (err) { ctx.toast(err.message, "error"); }
        finally { btn.disabled = false; }
      });
    });
    document.getElementById("saveNwpMatrixBtn")?.addEventListener("click", async () => {
      const nwpWeights = {};
      const nwpApiKeys = {};
      for (const n of nwps) {
        const refEl = document.querySelector(`[data-nwp-ref="${n.source_id}"]`);
        const wEl = document.querySelector(`[data-nwp-w="${n.source_id}"]`);
        const enEl = document.querySelector(`[data-nwp-en="${n.source_id}"]`);
        const keyEl = document.querySelector(`[data-nwp-key="${n.source_id}"]`);
        nwpWeights[n.source_id] = Math.max(0, Number(wEl?.value || 0.2));
        if (keyEl && keyEl.value.trim()) nwpApiKeys[n.source_id] = keyEl.value.trim();
        await api.post("/api/nwp-sources", { ...n, refresh_minutes: Number(refEl?.value || n.refresh_minutes || 60), enabled: enEl?.value === "1" });
      }
      await api.post("/api/settings", { nwpWeights, nwpApiKeys });
      ctx.toast("已保存多源数值天气预报配置、融合权重与 API Key", "ok");
      await renderNwpWork(ctx);
    });
  }

  /* ==================== 3A. 本地微气象中心 · 专属大屏 (/data-sources/micro/overview) ==================== */
  async function renderMicroScreen(ctx) {
    const { state, api, navigate } = ctx;
    const h = state.activeHorizon || "day_ahead";
    const pid = state.selectedPoint === "P009" ? "P009" : "P008";
    const mw = await api.get(`/api/micro-weather?point_id=${encodeURIComponent(pid)}&horizon=${encodeURIComponent(h)}&metric=${encodeURIComponent(dsState.microMetric)}`);
    const sum = mw.summary || {};
    const latest = sum.latest || {};
    const mLocal = mw.compare_metrics?.local_model || {};
    const mNwp = mw.compare_metrics?.nwp_fused || {};
    const gain = mw.compare_metrics?.rmse_gain_pct;
    const unit = mw.unit || "";

    U().renderKpiStrip([
      { label: "微气象监测站", value: `${mw.point_id} · ${mw.point_name}`, tone: "accent" },
      { label: "实测风速", value: num(latest.wind_speed_mps, 1), unit: "m/s", tone: "ok" },
      { label: "实测气温", value: num(latest.temperature_c, 1), unit: "°C" },
      { label: "太阳辐射", value: num(latest.solar_radiation_wm2, 0), unit: "W/m²" },
      { label: "在线质量", value: `${num(sum.quality_pct, 1)}%`, tone: "ok" },
      { label: "下游驱动点", value: `${(mw.downstream_points || []).length} 个`, tone: "accent" },
      { label: "纠偏 RMSE 改善", value: gain != null ? `${gain >= 0 ? "+" : ""}${num(gain, 1)}%` : "—", tone: "ok" },
    ]);

    const wcMic = U().calcWindChill(latest.temperature_c, latest.wind_speed_mps);
    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: `秦岭站 AWS (${mw.point_id})`, active: true, path: "/data-sources/micro" },
          { label: "极地防冻质控", path: "/data-sources/micro" },
          { label: "MOS 滚动纠偏", path: "/data-sources/nwp/overview" },
          { label: `驱动 ${(mw.downstream_points || []).length} 个能源点`, path: "/points/overview" },
        ],
        [
          { label: `风速 ${num(latest.wind_speed_mps, 1)} m/s · 风寒 ${wcMic != null ? num(wcMic, 1) : "—"}°C`, tone: wcMic != null && wcMic <= -20 ? "warn" : "accent", live: true },
          { label: `传感质量 ${num(sum.quality_pct, 1)}%`, tone: "ok" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>本地微气象纠偏对比 (${esc(unit)})</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="dsMicMetSeg">
                ${[["wind_speed_mps", "风速"], ["temperature_c", "气温"], ["solar_radiation_wm2", "辐射"]].map(([k, l]) => `<button type="button" class="seg-btn ${dsState.microMetric === k ? "active" : ""}" data-dmm="${k}">${l}</button>`).join("")}
              </div>
              <button type="button" class="btn btn-primary" data-go="/data-sources/micro">模型定义台 →</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>本地微气象实测</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>本地修正预测</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c2)"></i>多源公开 NWP</span>
              </div>
              <span class="chart-readout" id="dsMicCmpReadout">—</span>
            </div>
            <svg class="chart-svg" id="dsMicCmpChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>传感质量 & 本地修正合格率</h2>
            <span class="pill ok">MOS 滚动纠偏</span>
          </div>
          <div class="visual-row-2" style="flex:0 0 112px">
            <div class="sub-card-box"><h3>传感器有效质量</h3><svg class="chart-svg" id="dsMicG1"></svg></div>
            <div class="sub-card-box"><h3>本地修正合格率</h3><svg class="chart-svg" id="dsMicG2"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>纠偏前后误差对比 (${esc(unit)})</h3>
            <svg class="chart-svg" id="dsMicBars"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>本地微气象三要素观测趋势</h2>
            <span class="pill accent">${(mw.observations || []).length} 个 15min 样本</span>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>风速</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c4)"></i>气温</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c2)"></i>太阳辐射</span>
              </div>
              <span class="chart-readout" id="dsMicObsReadout">—</span>
            </div>
            <svg class="chart-svg" id="dsMicObsChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>纠偏精度对比 & 下游驱动点位</h2>
            <button type="button" class="btn-link" data-go="/data-sources/micro">定义三尺度模型 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>方案</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">BIAS</th><th class="num">R²</th><th class="num">合格率</th></tr></thead>
              <tbody>
                <tr class="selected"><td><b>★ 本地微气象修正</b></td><td class="num"><b>${num(mLocal.mae, 3)}</b></td><td class="num"><b>${num(mLocal.rmse, 3)}</b></td><td class="num">${num(mLocal.bias, 3)}</td><td class="num">${num(mLocal.r2, 3)}</td><td class="num"><b>${num(mLocal.pass_rate, 1)}%</b></td></tr>
                <tr><td>公开多源 NWP 融合</td><td class="num">${num(mNwp.mae, 3)}</td><td class="num">${num(mNwp.rmse, 3)}</td><td class="num">${num(mNwp.bias, 3)}</td><td class="num">${num(mNwp.r2, 3)}</td><td class="num">${num(mNwp.pass_rate, 1)}%</td></tr>
              </tbody>
            </table>
          </div>
          <div style="margin-top:6px;display:flex;gap:5px;flex-wrap:wrap">
            ${(mw.downstream_points || []).map((d) => `<span class="pill ok">${esc(d.id)} ${esc(d.name)}</span>`).join("")}
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderLineChart(document.getElementById("dsMicCmpChart"), mw.compare_series || [], [
      { key: "actual", label: "本地实测", unit, color: p.ok, width: 2.6, area: true },
      { key: "local_model", label: "本地修正", unit, color: p.c1, width: 2.1 },
      { key: "nwp_fused", label: "多源NWP", unit, color: p.c2, width: 1.6, dashed: true },
    ], { width: 900, height: 245, tightY: dsState.microMetric === "temperature_c", readoutEl: document.getElementById("dsMicCmpReadout") });
    C().renderLineChart(document.getElementById("dsMicObsChart"), mw.observations || [], [
      { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1, width: 2.0 },
      { key: "temperature_c", label: "气温", unit: "°C", color: p.c4, width: 1.9 },
      { key: "solar_radiation_wm2", label: "辐射", unit: "W/m²", color: p.c2, width: 1.8, area: true },
    ], { width: 720, height: 190, normalize: true, readoutEl: document.getElementById("dsMicObsReadout") });
    C().renderGauge(document.getElementById("dsMicG1"), sum.quality_pct ?? 100, { unit: "%", label: "数据质量", color: p.ok });
    C().renderGauge(document.getElementById("dsMicG2"), mLocal.pass_rate ?? 0, { unit: "%", label: "修正合格率", color: p.c1 });
    C().renderCompareBars(document.getElementById("dsMicBars"), [
      { label: "本地修正 MAE", value: Number(mLocal.mae || 0), highlight: true },
      { label: "公开 NWP MAE", value: Number(mNwp.mae || 0) },
      { label: "本地修正 RMSE", value: Number(mLocal.rmse || 0), highlight: true },
      { label: "公开 NWP RMSE", value: Number(mNwp.rmse || 0) },
    ], { width: 460, height: 130, digits: 3, unit });

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    stage.querySelectorAll("#dsMicMetSeg [data-dmm]").forEach((b) => b.addEventListener("click", () => { dsState.microMetric = b.dataset.dmm; renderMicroScreen(ctx); }));
  }

  /* ==================== 3B. 本地微气象中心 · 配置操作台 (/data-sources/micro) ==================== */
  async function renderMicroWork(ctx) {
    const { api, state, navigate } = ctx;
    const horizon = state.activeHorizon || "day_ahead";
    const mw = await api.get(`/api/micro-weather?point_id=${encodeURIComponent(dsState.mwStation)}&horizon=${encodeURIComponent(horizon)}&metric=${encodeURIComponent(dsState.microMetric)}`);
    const cfg = mw.config || {};
    const sum = mw.summary || {};
    const latest = sum.latest || {};
    const obsRows = mw.observations || [];
    const cmpRows = mw.compare_series || [];
    const mLocal = mw.compare_metrics?.local_model || {};
    const mNwp = mw.compare_metrics?.nwp_fused || {};
    const gain = mw.compare_metrics?.rmse_gain_pct;
    const unit = mw.unit || "";
    const stations = mw.stations || [];
    const downstream = mw.downstream_points || [];

    U().renderKpiStrip([
      { label: "本地微气象站", value: `${mw.point_id} · ${mw.point_name}`, tone: "accent" },
      { label: "实测风速", value: num(latest.wind_speed_mps, 1), unit: "m/s", tone: "ok" },
      { label: "实测气温", value: num(latest.temperature_c, 1), unit: "°C" },
      { label: "太阳辐射", value: num(latest.solar_radiation_wm2, 0), unit: "W/m²" },
      { label: "样本 / 质量", value: `${sum.sample_count ?? 0} · ${num(sum.quality_pct, 1)}%`, tone: "ok" },
      { label: "纠偏 RMSE 改善", value: gain != null ? `${gain >= 0 ? "+" : ""}${num(gain, 1)}%` : "—", tone: gain != null && gain >= 0 ? "ok" : "warn" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel" style="padding:5px 9px">
          <div class="panel-head" style="margin:0;flex-wrap:wrap;gap:6px">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <select id="mwStationSel" class="ctrl" aria-label="本地微气象站点">
                ${stations.map((s) => `<option value="${esc(s.id)}" ${s.id === mw.point_id ? "selected" : ""}>${esc(s.id)} · ${esc(s.name)}</option>`).join("")}
              </select>
              <div class="seg-group" id="mwMetricSeg">
                ${[["wind_speed_mps", "风速 m/s"], ["temperature_c", "气温 °C"], ["solar_radiation_wm2", "辐射 W/m²"]].map(([k, lbl]) => `<button type="button" class="seg-btn ${dsState.microMetric === k ? "active" : ""}" data-mwm="${k}">${lbl}</button>`).join("")}
              </div>
            </div>
            <div class="panel-head-actions">
              <button type="button" class="btn" id="mwIngestBtn">＋ 补录实测</button>
              <button type="button" class="btn" id="mwExportObsBtn">${esc(t("action.exportCsv"))}</button>
              <button type="button" class="btn btn-primary" id="mwGoNwpBtn">7线全源对比 →</button>
            </div>
          </div>
        </section>

        <div class="dash-grid-sys">
          <section class="panel">
            <div class="panel-head">
              <h2>本地微气象模型定义 <span class="pill accent">${esc(mw.point_id)}</span></h2>
              <div class="panel-head-actions">
                <button type="button" class="btn" id="mwSaveCfgBtn">保存定义</button>
                <button type="button" class="btn btn-primary" id="mwSaveTrainBtn">⚡ 保存并重训</button>
              </div>
            </div>
            <div class="compact-form-grid">
              <label class="field"><span>周前气象模型 (7d)</span>
                <select id="mwStratWeek" class="ctrl">${STRATEGIES.map((s) => `<option value="${s.id}" ${(cfg.week_ahead_strategy || "hybrid_ridge") === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
              </label>
              <label class="field"><span>日前短期模型 (24h)</span>
                <select id="mwStratDay" class="ctrl">${STRATEGIES.map((s) => `<option value="${s.id}" ${(cfg.day_ahead_strategy || "nonlinear_boost") === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
              </label>
              <label class="field"><span>日内超短期模型 (4h/1h)</span>
                <select id="mwStratIntra" class="ctrl">${STRATEGIES.map((s) => `<option value="${s.id}" ${(cfg.intraday_strategy || "hybrid_ridge") === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
              </label>
              <label class="field"><span>偏差校正滚动窗口</span>
                <select id="mwBiasWin" class="ctrl">${[48, 96, 192, 672].map((v) => `<option value="${v}" ${Number(cfg.bias_window || 96) === v ? "selected" : ""}>${v} 点 (${v / 4}h)</option>`).join("")}</select>
              </label>
              <label class="field"><span>NWP+本地融合算法</span>
                <select id="mwFusionMethod" class="ctrl">
                  <option value="rolling_bias_correction" ${(cfg.fusion_method || "rolling_bias_correction") === "rolling_bias_correction" ? "selected" : ""}>滚动偏差校正 (MOS)</option>
                  <option value="ewma_blend" ${cfg.fusion_method === "ewma_blend" ? "selected" : ""}>指数加权惯性融合</option>
                  <option value="local_priority" ${cfg.fusion_method === "local_priority" ? "selected" : ""}>本地微气象优先</option>
                </select>
              </label>
              <label class="field"><span>极地传感器质控规则</span>
                <select id="mwQcPolicy" class="ctrl">
                  <option value="polar_physical_bounds" ${(cfg.qc_policy || "polar_physical_bounds") === "polar_physical_bounds" ? "selected" : ""}>极地物理界限校验</option>
                  <option value="strict_spike_filter" ${cfg.qc_policy === "strict_spike_filter" ? "selected" : ""}>强风尖峰去噪</option>
                  <option value="raw_passthrough" ${cfg.qc_policy === "raw_passthrough" ? "selected" : ""}>原始直通</option>
                </select>
              </label>
            </div>
            <div style="margin-top:6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span style="font-size:11px;color:var(--text-secondary)">下游驱动点:</span>
              ${downstream.length ? downstream.map((d) => `<span class="pill ok">${esc(d.id)} ${esc(d.name)}</span>`).join("") : `<span class="pill">暂无</span>`}
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>本地实测 vs 修正模型 vs 公开 NWP (${esc(unit)})</h2>
              <span class="pill ${gain != null && gain >= 0 ? "ok" : "accent"}">RMSE ${gain != null ? `${gain >= 0 ? "+" : ""}${num(gain, 1)}%` : "—"}</span>
            </div>
            <div class="chart-wrap">
              <div class="chart-legend">
                <div class="chart-legend-items">
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>本地实测</span>
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>本地修正</span>
                  <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c2)"></i>公开 NWP</span>
                </div>
                <span class="chart-readout" id="mwCmpReadout">—</span>
              </div>
              <svg class="chart-svg" id="mwCmpChart"></svg>
            </div>
          </section>

          <section class="panel" style="grid-column:span 2">
            <div class="panel-head">
              <h2>本地微气象输入曲线连续拖拽编辑 & 实测对照</h2>
              <div class="panel-head-actions">
                <div class="seg-group" id="mwBottomSeg">
                  <button type="button" class="seg-btn active" data-mwb="edit">曲线拖拽编辑 (${obsRows.length})</button>
                  <button type="button" class="seg-btn" data-mwb="obs">三要素总览</button>
                  <button type="button" class="seg-btn" data-mwb="cmp">纠偏误差表</button>
                </div>
              </div>
            </div>
            <div id="mwBottomEditPane" style="flex:1 1 0;min-height:0;display:flex;flex-direction:column"></div>
            <div id="mwBottomObsPane" class="chart-wrap" hidden>
              <div class="chart-legend">
                <div class="chart-legend-items">
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>风速</span>
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c4)"></i>气温</span>
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c2)"></i>辐射</span>
                </div>
                <span class="chart-readout" id="mwObsReadout">—</span>
              </div>
              <svg class="chart-svg" id="mwObsChart"></svg>
            </div>
            <div id="mwBottomCmpPane" class="table-wrap" hidden>
              <table class="data-table">
                <thead><tr><th>对比对象</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">BIAS</th><th class="num">R²</th><th class="num">合格率%</th></tr></thead>
                <tbody>
                  <tr class="selected">
                    <td><b>★ 本地微气象修正预测</b></td>
                    <td class="num"><b>${num(mLocal.mae, 3)}</b></td>
                    <td class="num"><b>${num(mLocal.rmse, 3)}</b></td>
                    <td class="num">${num(mLocal.bias, 3)}</td>
                    <td class="num">${num(mLocal.r2, 3)}</td>
                    <td class="num"><b>${num(mLocal.pass_rate, 1)}%</b></td>
                  </tr>
                  <tr>
                    <td>多源公开 NWP 融合</td>
                    <td class="num">${num(mNwp.mae, 3)}</td>
                    <td class="num">${num(mNwp.rmse, 3)}</td>
                    <td class="num">${num(mNwp.bias, 3)}</td>
                    <td class="num">${num(mNwp.r2, 3)}</td>
                    <td class="num">${num(mNwp.pass_rate, 1)}%</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    const p = C().palette();
    C().renderLineChart(document.getElementById("mwCmpChart"), cmpRows, [
      { key: "actual", label: "本地实测", unit, color: p.ok, width: 2.5, area: true },
      { key: "local_model", label: "本地修正", unit, color: p.c1, width: 2.0 },
      { key: "nwp_fused", label: "多源NWP", unit, color: p.c2, width: 1.6, dashed: true },
    ], { width: 720, height: 215, tightY: dsState.microMetric === "temperature_c", readoutEl: document.getElementById("mwCmpReadout") });

    C().renderLineChart(document.getElementById("mwObsChart"), obsRows, [
      { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1, width: 2.0 },
      { key: "temperature_c", label: "气温", unit: "°C", color: p.c4, width: 1.9 },
      { key: "solar_radiation_wm2", label: "辐射", unit: "W/m²", color: p.c2, width: 1.8, area: true },
    ], { width: 920, height: 180, normalize: true, readoutEl: document.getElementById("mwObsReadout") });

    mountCurveEditor({
      container: document.getElementById("mwBottomEditPane"),
      rows: obsRows.slice(-64),
      valueKey: dsState.microMetric,
      color: dsState.microMetric === "temperature_c" ? p.c4 : dsState.microMetric === "solar_radiation_wm2" ? p.c2 : p.c1,
      height: 170,
      toast: ctx.toast,
      onSave: async (changed) => {
        const payload = changed.map((r) => ({
          point_id: mw.point_id,
          timestamp_utc: r.timestamp_utc || r.timestamp,
          wind_speed_mps: Number(r.wind_speed_mps ?? 0),
          temperature_c: Number(r.temperature_c ?? 0),
          solar_radiation_wm2: Number(r.solar_radiation_wm2 ?? 0),
          source: r.source || "local",
          quality_code: r.quality_code || "valid",
        }));
        const res = await api.post("/api/weather-observations", { rows: payload });
        ctx.toast(`已保存 ${mw.point_id} 本地微气象 ${res.rows_written} 条输入数据修改`, "ok");
        await renderMicroWork(ctx);
      },
    });

    document.getElementById("mwStationSel")?.addEventListener("change", (e) => { dsState.mwStation = e.target.value; renderMicroWork(ctx); });
    stage.querySelectorAll("#mwMetricSeg [data-mwm]").forEach((btn) => btn.addEventListener("click", () => { dsState.microMetric = btn.dataset.mwm; renderMicroWork(ctx); }));
    stage.querySelectorAll("#mwBottomSeg [data-mwb]").forEach((btn) => btn.addEventListener("click", () => {
      stage.querySelectorAll("#mwBottomSeg [data-mwb]").forEach((b) => b.classList.toggle("active", b === btn));
      const mode = btn.dataset.mwb;
      document.getElementById("mwBottomEditPane").hidden = mode !== "edit";
      document.getElementById("mwBottomObsPane").hidden = mode !== "obs";
      document.getElementById("mwBottomCmpPane").hidden = mode !== "cmp";
    }));
    document.getElementById("mwGoNwpBtn")?.addEventListener("click", () => { state.selectedPoint = mw.point_id; navigate("/data-sources/nwp/overview"); });
    document.getElementById("mwExportObsBtn")?.addEventListener("click", () => {
      Q().downloadCSV(obsRows, ["timestamp", "wind_speed_mps", "temperature_c", "solar_radiation_wm2", "source", "quality_code"], `micro-weather-${mw.point_id}`);
    });

    async function saveMicroConfig(retrain) {
      await api.post("/api/micro-weather/config", {
        point_id: mw.point_id,
        week_ahead_strategy: document.getElementById("mwStratWeek").value,
        day_ahead_strategy: document.getElementById("mwStratDay").value,
        intraday_strategy: document.getElementById("mwStratIntra").value,
        bias_window: Number(document.getElementById("mwBiasWin").value),
        fusion_method: document.getElementById("mwFusionMethod").value,
        qc_policy: document.getElementById("mwQcPolicy").value,
        retrain,
        horizon,
      });
      ctx.toast(retrain ? `已保存 ${mw.point_id} 微气象模型并完成重训` : `已保存 ${mw.point_id} 微气象模型定义`, "ok");
      await renderMicroWork(ctx);
    }
    document.getElementById("mwSaveCfgBtn")?.addEventListener("click", () => saveMicroConfig(false).catch((e) => ctx.toast(e.message, "error")));
    document.getElementById("mwSaveTrainBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try { await saveMicroConfig(true); } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    document.getElementById("mwIngestBtn")?.addEventListener("click", () => {
      const nowIso = new Date().toISOString().slice(0, 16);
      const backdrop = document.getElementById("modalBackdrop");
      document.getElementById("modalTitle").textContent = `补录本地微气象实测 · ${mw.point_id}`;
      document.getElementById("modalBody").innerHTML = `
        <div class="form-grid-2">
          <label class="field"><span>观测时间 (UTC)</span><input id="inMwTs" type="datetime-local" class="ctrl" value="${nowIso}"></label>
          <label class="field"><span>风速 (m/s)</span><input id="inMwWind" type="number" step="0.1" min="0" class="ctrl" value="${Number(latest.wind_speed_mps ?? 6.5).toFixed(1)}"></label>
          <label class="field"><span>气温 (°C)</span><input id="inMwTemp" type="number" step="0.1" class="ctrl" value="${Number(latest.temperature_c ?? -12.5).toFixed(1)}"></label>
          <label class="field"><span>太阳辐射 (W/m²)</span><input id="inMwSolar" type="number" step="1" min="0" class="ctrl" value="${Number(latest.solar_radiation_wm2 ?? 220).toFixed(0)}"></label>
        </div>`;
      document.getElementById("modalFoot").innerHTML = `<button type="button" class="btn" id="inMwCancel">取消</button><button type="button" class="btn btn-primary" id="inMwOk">写入观测</button>`;
      backdrop.hidden = false;
      document.getElementById("inMwCancel").onclick = () => { backdrop.hidden = true; };
      document.getElementById("inMwOk").onclick = async () => {
        try {
          const ts = new Date(document.getElementById("inMwTs").value + "Z").toISOString();
          await api.post("/api/weather-observations", {
            point_id: mw.point_id, timestamp_utc: ts,
            wind_speed_mps: Number(document.getElementById("inMwWind").value),
            temperature_c: Number(document.getElementById("inMwTemp").value),
            solar_radiation_wm2: Number(document.getElementById("inMwSolar").value),
            source: "manual_polar_aws", quality_code: "valid",
          });
          backdrop.hidden = true;
          ctx.toast(`已写入 ${mw.point_id} 本地微气象实测数据`, "ok");
          await renderMicroWork(ctx);
        } catch (err) { ctx.toast(err.message, "error"); }
      };
    });
  }

  /* ==================== 4A. 历史数据中心 · 专属大屏 (/data-sources/history/overview) ==================== */
  async function renderHistoryScreen(ctx) {
    const { state, api, navigate } = ctx;
    const h = state.activeHorizon || "day_ahead";
    const pid = (state.points.find((x) => x.id === state.selectedPoint && x.domain !== "weather")?.id) || "P001";
    const hc = await api.get(`/api/history-center?point_id=${encodeURIComponent(pid)}&horizon=${encodeURIComponent(h)}&metric=${encodeURIComponent(dsState.histMetric)}`);
    const sum = hc.summary || {};
    const mClean = hc.compare_metrics?.cleaned_model || {};
    const mRaw = hc.compare_metrics?.raw_model || {};
    const gain = hc.compare_metrics?.rmse_gain_pct;
    const pureRate = sum.raw_samples ? ((sum.cleaned_samples || 0) / sum.raw_samples) * 100 : 100;

    U().renderKpiStrip([
      { label: "历史数据主点", value: `${hc.point_id} · ${hc.point_name}`, tone: "accent" },
      { label: "原始样本", value: String(sum.raw_samples ?? 0) },
      { label: "去污纯净样本", value: String(sum.cleaned_samples ?? 0), tone: "ok" },
      { label: "疑似限电剔除", value: String(sum.suspected_curtail_samples ?? 0), tone: sum.suspected_curtail_samples > 0 ? "warn" : "" },
      { label: "去污预测 MAE", value: num(mClean.mae, 2), unit: "kW", tone: "ok" },
      { label: "去污 RMSE 改善", value: gain != null ? `${gain >= 0 ? "+" : ""}${num(gain, 1)}%` : "—", tone: "ok" },
      { label: "去污合格率", value: `${num(mClean.pass_rate, 1)}%`, tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      ${U().polarPipeHtml(
        [
          { label: `原始实测 ${sum.raw_samples ?? 0} 点`, path: "/data-sources/history" },
          { label: `未知限电上包络去污 (剔除 ${sum.suspected_curtail_samples ?? 0})`, active: true, path: "/data-sources/history" },
          { label: `纯净样本 ${sum.cleaned_samples ?? 0} 点`, path: "/training/overview" },
          { label: "能-气联合建模", path: "/home" },
        ],
        [
          { label: `纯净率 ${num(pureRate, 1)}%`, tone: "ok", live: true },
          { label: `去污合格 ${num(mClean.pass_rate, 1)}%`, tone: "accent" },
        ]
      )}
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>历史实测 vs 去污预测 vs 原始基线 (kW)</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="dsHistMetSeg">
                ${[["renewable_power_kw", "新能源"], ["pv_power_kw", "光伏"], ["wind_power_kw", "风电"], ["load_kw", "负荷"]].map(([k, l]) => `<button type="button" class="seg-btn ${dsState.histMetric === k ? "active" : ""}" data-dhm="${k}">${l}</button>`).join("")}
              </div>
              <button type="button" class="btn btn-primary" data-go="/data-sources/history">清洗配置台 →</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>历史实测值</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>去污清洗预测</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c2)"></i>未去污原始基线</span>
              </div>
              <span class="chart-readout" id="dsHistCmpReadout">—</span>
            </div>
            <svg class="chart-svg" id="dsHistCmpChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>数据纯净度 & 未知限电去污增益</h2>
            <span class="pill ok">无监督上包络去污</span>
          </div>
          <div class="visual-row-2" style="flex:0 0 112px">
            <div class="sub-card-box"><h3>样本纯净保留率</h3><svg class="chart-svg" id="dsHistG1"></svg></div>
            <div class="sub-card-box"><h3>去污预测合格率</h3><svg class="chart-svg" id="dsHistG2"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>去污前后 MAE / RMSE 对比 (kW)</h3>
            <svg class="chart-svg" id="dsHistBars"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2 id="dsHistTrendTitle">历史功率与负荷实测曲线（最近 96 点）</h2>
            <div class="panel-head-actions" style="flex-wrap:nowrap">
              <div class="seg-group" id="dsHistSubSeg">
                <button type="button" class="seg-btn active" data-hsub="trend">功率曲线</button>
                <button type="button" class="seg-btn" data-hsub="couple">风速-风电耦合</button>
              </div>
              <span class="pill">${esc(hc.data_source)}</span>
            </div>
          </div>
          <div id="dsHistTrendPane" class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>光伏</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c3)"></i>风电</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c2)"></i>负荷</span>
              </div>
              <span class="chart-readout" id="dsHistTrendReadout">—</span>
            </div>
            <svg class="chart-svg" id="dsHistTrendChart"></svg>
          </div>
          <div id="dsHistCouplePane" class="chart-wrap" hidden>
            <svg class="chart-svg" id="dsHistCoupleScatter"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>去污前后精度对比总表</h2>
            <button type="button" class="btn-link" data-go="/data-sources/history">调整阈值与重训 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>方案</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">BIAS</th><th class="num">R²</th><th class="num">合格率</th></tr></thead>
              <tbody>
                <tr class="selected"><td><b>★ 未知限电去污后模型</b></td><td class="num"><b>${num(mClean.mae, 3)}</b></td><td class="num"><b>${num(mClean.rmse, 3)}</b></td><td class="num">${num(mClean.bias, 3)}</td><td class="num">${num(mClean.r2, 3)}</td><td class="num"><b>${num(mClean.pass_rate, 1)}%</b></td></tr>
                <tr><td>未去污原始基线模型</td><td class="num">${num(mRaw.mae, 3)}</td><td class="num">${num(mRaw.rmse, 3)}</td><td class="num">${num(mRaw.bias, 3)}</td><td class="num">${num(mRaw.r2, 3)}</td><td class="num">${num(mRaw.pass_rate, 1)}%</td></tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderLineChart(document.getElementById("dsHistCmpChart"), hc.compare_series || [], [
      { key: "actual", label: "历史实测", unit: "kW", color: p.ok, width: 2.6, area: true },
      { key: "cleaned_pred", label: "去污预测", unit: "kW", color: p.c1, width: 2.1 },
      { key: "raw_pred", label: "原始基线", unit: "kW", color: p.c2, width: 1.6, dashed: true },
    ], { width: 900, height: 245, readoutEl: document.getElementById("dsHistCmpReadout") });
    C().renderLineChart(document.getElementById("dsHistTrendChart"), hc.history_rows || [], [
      { key: "pv_power_kw", label: "光伏", unit: "kW", color: p.c1, width: 2.0, area: true },
      { key: "wind_power_kw", label: "风电", unit: "kW", color: p.c3, width: 2.0 },
      { key: "load_kw", label: "负荷", unit: "kW", color: p.c2, width: 2.0 },
    ], { width: 720, height: 190, readoutEl: document.getElementById("dsHistTrendReadout") });
    C().renderGauge(document.getElementById("dsHistG1"), pureRate, { unit: "%", label: "样本纯净", color: p.ok });
    C().renderGauge(document.getElementById("dsHistG2"), mClean.pass_rate ?? 0, { unit: "%", label: "预测合格", color: p.c1 });
    C().renderCompareBars(document.getElementById("dsHistBars"), [
      { label: "去污后 MAE", value: Number(mClean.mae || 0), highlight: true },
      { label: "原始基线 MAE", value: Number(mRaw.mae || 0) },
      { label: "去污后 RMSE", value: Number(mClean.rmse || 0), highlight: true },
      { label: "原始基线 RMSE", value: Number(mRaw.rmse || 0) },
    ], { width: 460, height: 130, digits: 2, unit: "kW" });

    C().renderCouplingScatter(document.getElementById("dsHistCoupleScatter"), hc.history_rows || [], {
      width: 680, height: 195, xKey: "wind_speed_mps", xLabel: "极地风速", xUnit: "m/s", xZeroBase: false,
      yKey: "wind_power_kw", yLabel: "风电实测", yUnit: "kW", color: p.c3,
    });
    stage.querySelectorAll("#dsHistSubSeg [data-hsub]").forEach((btn) => btn.addEventListener("click", () => {
      stage.querySelectorAll("#dsHistSubSeg [data-hsub]").forEach((b) => b.classList.toggle("active", b === btn));
      const mode = btn.dataset.hsub;
      document.getElementById("dsHistTrendPane").hidden = mode !== "trend";
      document.getElementById("dsHistCouplePane").hidden = mode !== "couple";
      document.getElementById("dsHistTrendTitle").textContent = mode === "couple" ? "极地风速 ↔ 风电实测物理功率散点" : "历史功率与负荷实测曲线（最近 96 点）";
    }));
    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.nav)));
    stage.querySelectorAll("#dsHistMetSeg [data-dhm]").forEach((b) => b.addEventListener("click", () => { dsState.histMetric = b.dataset.dhm; renderHistoryScreen(ctx); }));
  }

  /* ==================== 4B. 历史数据中心 · 配置操作台 (/data-sources/history) ==================== */
  async function renderHistoryWork(ctx) {
    const { api, state, navigate } = ctx;
    const horizon = state.activeHorizon || "day_ahead";
    const hc = await api.get(`/api/history-center?point_id=${encodeURIComponent(dsState.hcPoint)}&horizon=${encodeURIComponent(horizon)}&metric=${encodeURIComponent(dsState.histMetric)}`);
    const cfg = hc.config || {};
    const sum = hc.summary || {};
    const histRows = hc.history_rows || [];
    const cmpRows = hc.compare_series || [];
    const mClean = hc.compare_metrics?.cleaned_model || {};
    const mRaw = hc.compare_metrics?.raw_model || {};
    const gain = hc.compare_metrics?.rmse_gain_pct;
    const pts = hc.points || [];
    const latest = histRows[histRows.length - 1] || {};

    U().renderKpiStrip([
      { label: "历史数据点位", value: `${hc.point_id} · ${hc.point_name}`, tone: "accent" },
      { label: "原始样本", value: String(sum.raw_samples ?? 0) },
      { label: "去污保留样本", value: String(sum.cleaned_samples ?? 0), tone: "ok" },
      { label: "疑似限电剔除", value: String(sum.suspected_curtail_samples ?? 0), tone: sum.suspected_curtail_samples > 0 ? "warn" : "" },
      { label: "去污 RMSE 改善", value: gain != null ? `${gain >= 0 ? "+" : ""}${num(gain, 1)}%` : "—", tone: gain != null && gain >= 0 ? "ok" : "warn" },
      { label: "数据来源", value: hc.data_source || "—" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel" style="padding:5px 9px">
          <div class="panel-head" style="margin:0;flex-wrap:wrap;gap:6px">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <select id="hcPointSel" class="ctrl" aria-label="历史数据点位">
                ${pts.map((p) => `<option value="${esc(p.id)}" ${p.id === hc.point_id ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
              </select>
              <div class="seg-group" id="hcMetricSeg">
                ${[["renewable_power_kw", "新能源总出力"], ["pv_power_kw", "光伏"], ["wind_power_kw", "风电"], ["load_kw", "负荷"]].map(([k, lbl]) => `<button type="button" class="seg-btn ${dsState.histMetric === k ? "active" : ""}" data-hcm="${k}">${lbl}</button>`).join("")}
              </div>
            </div>
            <div class="panel-head-actions">
              <button type="button" class="btn" id="hcIngestBtn">＋ 补录历史实测</button>
              <button type="button" class="btn" id="hcExportBtn">${esc(t("action.exportCsv"))}</button>
              <button type="button" class="btn btn-primary" id="hcGoMonitorBtn">四线实时监视 →</button>
            </div>
          </div>
        </section>

        <div class="dash-grid-sys">
          <section class="panel">
            <div class="panel-head">
              <h2>历史数据清洗与模型定义 <span class="pill accent">${esc(hc.point_id)}</span></h2>
              <div class="panel-head-actions">
                <button type="button" class="btn" id="hcSaveCfgBtn">保存定义</button>
                <button type="button" class="btn btn-primary" id="hcSaveTrainBtn">⚡ 保存并去污重训</button>
              </div>
            </div>
            <div class="compact-form-grid">
              <label class="field"><span>未知限电去污策略</span>
                <select id="hcCurtailPol" class="ctrl">
                  <option value="upper_envelope_filter" ${(cfg.curtailment_policy || "upper_envelope_filter") === "upper_envelope_filter" ? "selected" : ""}>无监督物理上包络去污</option>
                  <option value="none" ${cfg.curtailment_policy === "none" ? "selected" : ""}>关闭去污（保留原值）</option>
                </select>
              </label>
              <label class="field"><span>上包络分位阈值</span>
                <select id="hcEnvQ" class="ctrl">${[0.75, 0.80, 0.85, 0.90].map((v) => `<option value="${v}" ${Number(cfg.envelope_quantile || 0.85) === v ? "selected" : ""}>P${Math.round(v * 100)}</option>`).join("")}</select>
              </label>
              <label class="field"><span>疑似限电剔除阈值</span>
                <select id="hcDropR" class="ctrl">${[0.35, 0.45, 0.55, 0.65].map((v) => `<option value="${v}" ${Number(cfg.drop_ratio || 0.45) === v ? "selected" : ""}>&lt; ${Math.round(v * 100)}% 上包络</option>`).join("")}</select>
              </label>
              <label class="field"><span>历史训练回溯窗口</span>
                <select id="hcLookback" class="ctrl">${[[672, "7 天 (672点)"], [1344, "14 天 (1344点)"], [2880, "30 天 (2880点)"]].map(([v, l]) => `<option value="${v}" ${Number(cfg.lookback_steps || 672) === v ? "selected" : ""}>${l}</option>`).join("")}</select>
              </label>
              <label class="field"><span>缺失值插补策略</span>
                <select id="hcFill" class="ctrl">
                  <option value="time_interpolate" ${(cfg.missing_fill || "time_interpolate") === "time_interpolate" ? "selected" : ""}>时间线性插值</option>
                  <option value="similar_day" ${cfg.missing_fill === "similar_day" ? "selected" : ""}>历史相似日填补</option>
                  <option value="forward_fill" ${cfg.missing_fill === "forward_fill" ? "selected" : ""}>前向保持填充</option>
                </select>
              </label>
              <label class="field"><span>主预测模型策略</span>
                <select id="hcStratDay" class="ctrl">${STRATEGIES.map((s) => `<option value="${s.id}" ${(cfg.day_ahead_strategy || "nonlinear_boost") === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
              </label>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>历史实测 vs 去污预测 vs 原始基线 (kW)</h2>
              <span class="pill ${gain != null && gain >= 0 ? "ok" : "accent"}">RMSE ${gain != null ? `${gain >= 0 ? "+" : ""}${num(gain, 1)}%` : "—"}</span>
            </div>
            <div class="chart-wrap">
              <div class="chart-legend">
                <div class="chart-legend-items">
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>历史实测</span>
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>去污预测</span>
                  <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c2)"></i>原始基线</span>
                </div>
                <span class="chart-readout" id="hcCmpReadout">—</span>
              </div>
              <svg class="chart-svg" id="hcCmpChart"></svg>
            </div>
          </section>

          <section class="panel" style="grid-column:span 2">
            <div class="panel-head">
              <h2>历史功率与负荷输入曲线连续拖拽编辑 & 去污对比</h2>
              <div class="panel-head-actions">
                <div class="seg-group" id="hcEditKeySeg">
                  ${[["pv_power_kw", "光伏 kW"], ["wind_power_kw", "风电 kW"], ["load_kw", "负荷 kW"]].map(([k, l]) => `<button type="button" class="seg-btn ${dsState.histEditKey === k ? "active" : ""}" data-hek="${k}">${l}</button>`).join("")}
                </div>
                <div class="seg-group" id="hcBottomSeg">
                  <button type="button" class="seg-btn active" data-hcb="edit">曲线拖拽编辑 (${histRows.length})</button>
                  <button type="button" class="seg-btn" data-hcb="trend">三线总览</button>
                  <button type="button" class="seg-btn" data-hcb="cmp">去污误差表</button>
                </div>
              </div>
            </div>
            <div id="hcBottomEditPane" style="flex:1 1 0;min-height:0;display:flex;flex-direction:column"></div>
            <div id="hcBottomTrendPane" class="chart-wrap" hidden>
              <div class="chart-legend">
                <div class="chart-legend-items">
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>光伏</span>
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c3)"></i>风电</span>
                  <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c2)"></i>负荷</span>
                </div>
                <span class="chart-readout" id="hcHistReadout">—</span>
              </div>
              <svg class="chart-svg" id="hcHistChart"></svg>
            </div>
            <div id="hcBottomCmpPane" class="table-wrap" hidden>
              <table class="data-table">
                <thead><tr><th>对比方案</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">BIAS</th><th class="num">R²</th><th class="num">合格率%</th></tr></thead>
                <tbody>
                  <tr class="selected">
                    <td><b>★ 未知限电去污后模型</b></td>
                    <td class="num"><b>${num(mClean.mae, 3)}</b></td>
                    <td class="num"><b>${num(mClean.rmse, 3)}</b></td>
                    <td class="num">${num(mClean.bias, 3)}</td>
                    <td class="num">${num(mClean.r2, 3)}</td>
                    <td class="num"><b>${num(mClean.pass_rate, 1)}%</b></td>
                  </tr>
                  <tr>
                    <td>原始未去污基线模型</td>
                    <td class="num">${num(mRaw.mae, 3)}</td>
                    <td class="num">${num(mRaw.rmse, 3)}</td>
                    <td class="num">${num(mRaw.bias, 3)}</td>
                    <td class="num">${num(mRaw.r2, 3)}</td>
                    <td class="num">${num(mRaw.pass_rate, 1)}%</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    const p = C().palette();
    C().renderLineChart(document.getElementById("hcCmpChart"), cmpRows, [
      { key: "actual", label: "历史实测", unit: "kW", color: p.ok, width: 2.5, area: true },
      { key: "cleaned_pred", label: "去污预测", unit: "kW", color: p.c1, width: 2.0 },
      { key: "raw_pred", label: "原始基线", unit: "kW", color: p.c2, width: 1.6, dashed: true },
    ], { width: 720, height: 215, readoutEl: document.getElementById("hcCmpReadout") });

    C().renderLineChart(document.getElementById("hcHistChart"), histRows, [
      { key: "pv_power_kw", label: "光伏", unit: "kW", color: p.c1, width: 2.0, area: true },
      { key: "wind_power_kw", label: "风电", unit: "kW", color: p.c3, width: 2.0 },
      { key: "load_kw", label: "负荷", unit: "kW", color: p.c2, width: 2.0 },
    ], { width: 920, height: 180, readoutEl: document.getElementById("hcHistReadout") });

    mountCurveEditor({
      container: document.getElementById("hcBottomEditPane"),
      rows: histRows.slice(-64),
      valueKey: dsState.histEditKey,
      color: dsState.histEditKey === "wind_power_kw" ? p.c3 : dsState.histEditKey === "load_kw" ? p.c2 : p.c1,
      height: 170,
      toast: ctx.toast,
      onSave: async (changed) => {
        const payload = changed.map((r) => ({
          point_id: hc.point_id,
          timestamp_utc: r.timestamp_utc || r.timestamp,
          pv_power_kw: Number(r.pv_power_kw ?? 0),
          wind_power_kw: Number(r.wind_power_kw ?? 0),
          load_kw: Number(r.load_kw ?? 0),
          source: r.source || "local",
        }));
        const res = await api.post("/api/energy-measurements", { rows: payload });
        ctx.toast(`已保存 ${hc.point_id} 历史实测 ${res.rows_written} 条曲线修订`, "ok");
        await renderHistoryWork(ctx);
      },
    });

    document.getElementById("hcPointSel")?.addEventListener("change", (e) => { dsState.hcPoint = e.target.value; renderHistoryWork(ctx); });
    stage.querySelectorAll("#hcMetricSeg [data-hcm]").forEach((btn) => btn.addEventListener("click", () => {
      dsState.histMetric = btn.dataset.hcm;
      if (["pv_power_kw", "wind_power_kw", "load_kw"].includes(btn.dataset.hcm)) dsState.histEditKey = btn.dataset.hcm;
      renderHistoryWork(ctx);
    }));
    stage.querySelectorAll("#hcEditKeySeg [data-hek]").forEach((btn) => btn.addEventListener("click", () => {
      dsState.histEditKey = btn.dataset.hek;
      renderHistoryWork(ctx);
    }));
    stage.querySelectorAll("#hcBottomSeg [data-hcb]").forEach((btn) => btn.addEventListener("click", () => {
      stage.querySelectorAll("#hcBottomSeg [data-hcb]").forEach((b) => b.classList.toggle("active", b === btn));
      const mode = btn.dataset.hcb;
      document.getElementById("hcBottomEditPane").hidden = mode !== "edit";
      document.getElementById("hcBottomTrendPane").hidden = mode !== "trend";
      document.getElementById("hcBottomCmpPane").hidden = mode !== "cmp";
    }));
    document.getElementById("hcGoMonitorBtn")?.addEventListener("click", () => { state.selectedPoint = hc.point_id; navigate("/realtime-monitor"); });
    document.getElementById("hcExportBtn")?.addEventListener("click", () => {
      Q().downloadCSV(histRows, ["timestamp", "pv_power_kw", "wind_power_kw", "renewable_power_kw", "load_kw", "wind_speed_mps", "temperature_c", "source"], `history-data-${hc.point_id}`);
    });

    async function saveHistoryCfg(retrain) {
      await api.post("/api/history-center/config", {
        point_id: hc.point_id,
        curtailment_policy: document.getElementById("hcCurtailPol").value,
        envelope_quantile: Number(document.getElementById("hcEnvQ").value),
        drop_ratio: Number(document.getElementById("hcDropR").value),
        lookback_steps: Number(document.getElementById("hcLookback").value),
        missing_fill: document.getElementById("hcFill").value,
        day_ahead_strategy: document.getElementById("hcStratDay").value,
        retrain,
        horizon,
      });
      ctx.toast(retrain ? `已保存 ${hc.point_id} 历史数据策略并完成去污重训` : `已保存 ${hc.point_id} 历史数据模型定义`, "ok");
      await renderHistoryWork(ctx);
    }
    document.getElementById("hcSaveCfgBtn")?.addEventListener("click", () => saveHistoryCfg(false).catch((e) => ctx.toast(e.message, "error")));
    document.getElementById("hcSaveTrainBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try { await saveHistoryCfg(true); } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    document.getElementById("hcIngestBtn")?.addEventListener("click", () => {
      const nowIso = new Date().toISOString().slice(0, 16);
      const backdrop = document.getElementById("modalBackdrop");
      document.getElementById("modalTitle").textContent = `补录历史功率与负荷实测 · ${hc.point_id}`;
      document.getElementById("modalBody").innerHTML = `
        <div class="form-grid-2">
          <label class="field"><span>观测时间 (UTC)</span><input id="inHcTs" type="datetime-local" class="ctrl" value="${nowIso}"></label>
          <label class="field"><span>光伏出力 (kW)</span><input id="inHcPv" type="number" step="0.5" min="0" class="ctrl" value="${Number(latest.pv_power_kw ?? 12).toFixed(1)}"></label>
          <label class="field"><span>风电出力 (kW)</span><input id="inHcWind" type="number" step="0.5" min="0" class="ctrl" value="${Number(latest.wind_power_kw ?? 28).toFixed(1)}"></label>
          <label class="field"><span>系统负荷 (kW)</span><input id="inHcLoad" type="number" step="0.5" min="0" class="ctrl" value="${Number(latest.load_kw ?? 65).toFixed(1)}"></label>
        </div>`;
      document.getElementById("modalFoot").innerHTML = `<button type="button" class="btn" id="inHcCancel">取消</button><button type="button" class="btn btn-primary" id="inHcOk">写入历史实测</button>`;
      backdrop.hidden = false;
      document.getElementById("inHcCancel").onclick = () => { backdrop.hidden = true; };
      document.getElementById("inHcOk").onclick = async () => {
        try {
          const ts = new Date(document.getElementById("inHcTs").value + "Z").toISOString();
          await api.post("/api/energy-measurements", {
            point_id: hc.point_id, timestamp_utc: ts,
            pv_power_kw: Number(document.getElementById("inHcPv").value),
            wind_power_kw: Number(document.getElementById("inHcWind").value),
            load_kw: Number(document.getElementById("inHcLoad").value),
            source: "manual_scada",
          });
          backdrop.hidden = true;
          ctx.toast(`已写入 ${hc.point_id} 历史实测数据`, "ok");
          await renderHistoryWork(ctx);
        } catch (err) { ctx.toast(err.message, "error"); }
      };
    });
  }

  window.ForecastDataSourcesViews = {
    renderOverviewScreen,
    renderNwpScreen,
    renderNwpWork,
    renderMicroScreen,
    renderMicroWork,
    renderHistoryScreen,
    renderHistoryWork,
  };
})();
