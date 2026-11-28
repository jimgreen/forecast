/* 数据源管理模块 (/data-sources) —— 严格按当前业务域硬隔离
 * - 气象预测域 (weather.db)：多源 NWP 与 本地微气象实测（零风光/零负荷）
 * - 新能源预测域 (renewgen.db)：新能源历史实测与限电数据（仅光伏/风电）
 * - 负荷预测域 (load.db)：负荷历史实测数据（仅负荷）
 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const U = () => window.ForecastUIHelpers;
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  const num = (v, d = 1) => C().fmtNum(v, d);

  const dsState = {
    weatherTab: "nwp", // "nwp" | "micro"
    nwpSource: "openmeteo-icon",
    nwpMetric: "wind_speed_mps",
    microMetric: "wind_speed_mps",
    renEditKey: "wind_power_kw",
    horizon: "day_ahead",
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
   * 公共输入曲线连续拖拽编辑器 + 双向联动无框数据表（供 NWP / 微气象 / 历史实测复用）
   */
  function mountCurveEditor({ container, rows, valueKey, color, onSave, toast, height = 220 }) {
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
            <button type="button" class="btn" data-ce-act="undo" disabled>撤销</button>
            <button type="button" class="btn" data-ce-act="reset">还原</button>
          </div>
          <div class="curve-editor-bar-group">
            <span class="pill" data-ce-dirty>未改动</span>
            <button type="button" class="btn btn-primary" data-ce-save>保存入库</button>
          </div>
        </div>
        <div class="curve-editor-body">
          <div class="curve-editor-canvas">
            <div class="chart-legend" style="margin-bottom:2px">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:${color}"></i>${esc(meta.label)} (${esc(meta.unit)})</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-axis)"></i>原值基线</span>
              </div>
              <span class="chart-readout" data-ce-readout>按住曲线拖动调整</span>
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
                      <td class="num" data-ce-delta="${i}" style="color:var(--text-tertiary)">0</td>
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
      if (undoStack.length > 24) undoStack.shift();
      if (undoBtn) undoBtn.disabled = undoStack.length === 0;
    };

    const syncTableAndDirty = (indices = null) => {
      const list = indices || draft.map((_, i) => i);
      for (const i of list) {
        const cur = Number(draft[i][valueKey] ?? 0);
        const diff = cur - baseline[i];
        const inp = inputs[i];
        if (inp && document.activeElement !== inp) inp.value = cur.toFixed(meta.digits);
        const tr = inp?.closest("tr");
        const changed = Math.abs(diff) > Math.pow(10, -(meta.digits + 1));
        if (tr) tr.classList.toggle("is-dirty-row", changed);
        const dCell = deltas[i];
        if (dCell) {
          dCell.textContent = changed ? `${diff >= 0 ? "+" : ""}${diff.toFixed(meta.digits)}` : "0";
          dCell.style.color = changed ? "var(--warn)" : "var(--text-tertiary)";
        }
      }
      const changedCount = draft.filter((r, i) => Math.abs(Number(r[valueKey] ?? 0) - baseline[i]) > Math.pow(10, -(meta.digits + 1))).length;
      if (dirtyEl) {
        dirtyEl.textContent = changedCount > 0 ? `已改 ${changedCount} 点` : "未改动";
        dirtyEl.className = changedCount > 0 ? "pill warn" : "pill";
      }
    };

    const chartCtrl = C().renderEditableSeriesChart(svgEl, draft, {
      valueKey,
      baseline,
      unit: meta.unit,
      digits: meta.digits,
      minLimit: meta.min,
      maxLimit: meta.max,
      color,
      height,
      brushMode,
      readoutEl,
      onChange: (touched) => syncTableAndDirty(touched),
      onCommit: () => pushUndo(),
    });

    container.querySelectorAll("[data-ce-brush] [data-bm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        brushMode = btn.dataset.bm;
        container.querySelectorAll("[data-ce-brush] [data-bm]").forEach((b) => b.classList.toggle("active", b === btn));
        chartCtrl?.setBrushMode(brushMode);
      });
    });

    inputs.forEach((inp) => {
      const i = Number(inp.dataset.ceIdx);
      inp.addEventListener("change", () => {
        const raw = Number(inp.value);
        if (!Number.isFinite(raw)) {
          inp.classList.add("is-invalid");
          return;
        }
        inp.classList.remove("is-invalid");
        pushUndo();
        draft[i][valueKey] = clampVal(raw);
        syncTableAndDirty([i]);
        chartCtrl?.refresh();
      });
    });

    const applyBatch = (fn) => {
      pushUndo();
      fn();
      syncTableAndDirty();
      chartCtrl?.refresh();
    };
    container.querySelector('[data-ce-act="scaleDown"]')?.addEventListener("click", () => {
      applyBatch(() => draft.forEach((r) => { r[valueKey] = clampVal(Number(r[valueKey] ?? 0) * 0.9); }));
    });
    container.querySelector('[data-ce-act="scaleUp"]')?.addEventListener("click", () => {
      applyBatch(() => draft.forEach((r) => { r[valueKey] = clampVal(Number(r[valueKey] ?? 0) * 1.1); }));
    });
    container.querySelector('[data-ce-act="undo"]')?.addEventListener("click", () => {
      if (!undoStack.length) return;
      const snap = undoStack.pop();
      snap.forEach((v, i) => { draft[i][valueKey] = v; });
      if (undoBtn) undoBtn.disabled = undoStack.length === 0;
      syncTableAndDirty();
      chartCtrl?.refresh();
    });
    container.querySelector('[data-ce-act="reset"]')?.addEventListener("click", () => {
      applyBatch(() => baseline.forEach((v, i) => { draft[i][valueKey] = v; }));
    });

    saveBtn?.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        await onSave(draft);
        draft.forEach((r, i) => { baseline[i] = Number(r[valueKey] ?? 0); });
        undoStack.length = 0;
        if (undoBtn) undoBtn.disabled = true;
        syncTableAndDirty();
        chartCtrl?.refresh();
      } catch (err) {
        toast?.(err.message || "保存失败", "error");
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  /* ==================== 1. 气象预测数据源（多源 NWP + 本地微气象，零功率） ==================== */
  async function renderWeatherDataSources(ctx) {
    const { api, state, toast } = ctx;
    const wxPts = state.pointsForDomain("weather");
    const pointId = wxPts.some((p) => p.id === state.selectedPoint) ? state.selectedPoint : (wxPts[0]?.id || "P008");
    state.selectedPoint = pointId;

    const stage = document.getElementById("viewStage");
    if (dsState.weatherTab === "nwp") {
      const [cmp, cfgRes] = await Promise.all([
        api.get(`/api/nwp-compare?point_id=${encodeURIComponent(pointId)}&horizon=${encodeURIComponent(dsState.horizon)}&metric=${encodeURIComponent(dsState.nwpMetric)}`),
        api.get("/api/nwp-sources"),
      ]);
      const sources = cfgRes.sources || [];
      if (sources.length && !sources.some((s) => s.source_id === dsState.nwpSource)) {
        dsState.nwpSource = sources[0].source_id;
      }
      const rows = (cmp.series || []).slice(0, 96).map((r) => ({
        timestamp: r.timestamp,
        [dsState.nwpMetric]: Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0),
        wind_speed_mps: dsState.nwpMetric === "wind_speed_mps" ? Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0) : null,
        temperature_c: dsState.nwpMetric === "temperature_c" ? Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0) : null,
        solar_radiation_wm2: dsState.nwpMetric === "solar_radiation_wm2" ? Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0) : null,
      }));

      U().renderKpiStrip([
        { label: "数据域", value: "气象 · weather.db", tone: "accent" },
        { label: "气象点位", value: `${pointId} · ${state.pointName(pointId)}` },
        { label: "启用的 NWP 源", value: `${sources.filter((s) => s.enabled).length}/${sources.length}`, tone: "ok" },
        { label: "多源融合 MAE", value: num(cmp.metrics?.nwp_fused?.mae, 2), unit: cmp.unit || "" },
      ]);

      stage.innerHTML = `
        <div class="stack-top-bottom">
          <section class="panel compact-form-panel">
            <div class="panel-head" style="margin:0">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <div class="seg-group" id="wxDsTabSeg">
                  <button type="button" class="seg-btn active" data-wtab="nwp">多源 NWP 预报</button>
                  <button type="button" class="seg-btn" data-wtab="micro">本地微气象实测</button>
                </div>
                <select id="wxDsPtSel" class="ctrl" style="width:180px">
                  ${wxPts.map((p) => `<option value="${esc(p.id)}" ${p.id === pointId ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
                </select>
                <select id="wxNwpSrcSel" class="ctrl" style="width:165px">
                  ${sources.map((s) => `<option value="${esc(s.source_id)}" ${s.source_id === dsState.nwpSource ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
                </select>
                <div class="seg-group" id="wxNwpMetricSeg">
                  <button type="button" class="seg-btn ${dsState.nwpMetric === "wind_speed_mps" ? "active" : ""}" data-wm="wind_speed_mps">风速</button>
                  <button type="button" class="seg-btn ${dsState.nwpMetric === "temperature_c" ? "active" : ""}" data-wm="temperature_c">气温</button>
                  <button type="button" class="seg-btn ${dsState.nwpMetric === "solar_radiation_wm2" ? "active" : ""}" data-wm="solar_radiation_wm2">辐射</button>
                </div>
              </div>
              <button type="button" class="btn btn-primary" id="wxNwpFetchBtn">⚡ 拉取多源 NWP</button>
            </div>
          </section>
          <section class="panel" style="flex:1 1 0;min-height:0">
            <div class="panel-head"><h2>NWP 输入曲线编辑 (${esc(dsState.nwpSource)})</h2><span class="pill accent">weather.db · nwp_forecasts</span></div>
            <div id="wxNwpEditorHost" style="display:flex;flex:1 1 0;min-height:0"></div>
          </section>
        </div>
      `;

      mountCurveEditor({
        container: document.getElementById("wxNwpEditorHost"),
        rows,
        valueKey: dsState.nwpMetric,
        color: C().palette().c1,
        toast,
        onSave: async (edited) => {
          const issuedAt = new Date().toISOString();
          const payloadRows = edited.map((r) => ({
            source_id: dsState.nwpSource,
            point_id: pointId,
            issued_at_utc: issuedAt,
            target_time_utc: r.timestamp,
            horizon: dsState.horizon,
            [dsState.nwpMetric]: Number(r[dsState.nwpMetric]),
            quality_score: 0.96,
          }));
          await api.post("/api/nwp-forecasts", { rows: payloadRows });
          toast(`已保存 ${payloadRows.length} 条 NWP 数据至 weather.db`, "ok");
        },
      });

      document.getElementById("wxNwpSrcSel")?.addEventListener("change", (e) => {
        dsState.nwpSource = e.target.value;
        renderWeatherDataSources(ctx);
      });
      stage.querySelectorAll("#wxNwpMetricSeg [data-wm]").forEach((btn) => {
        btn.addEventListener("click", () => {
          dsState.nwpMetric = btn.dataset.wm;
          renderWeatherDataSources(ctx);
        });
      });
      document.getElementById("wxNwpFetchBtn")?.addEventListener("click", async (e) => {
        e.currentTarget.disabled = true;
        try {
          await api.post("/api/nwp-fetch", { point_id: pointId, horizon: dsState.horizon });
          toast("已拉取最新多源 NWP 并入库 weather.db", "ok");
          renderWeatherDataSources(ctx);
        } catch (err) {
          toast(err.message, "error");
        } finally {
          e.currentTarget.disabled = false;
        }
      });
    } else {
      const mw = await api.get(`/api/micro-weather?point_id=${encodeURIComponent(pointId)}&horizon=${encodeURIComponent(dsState.horizon)}&metric=${encodeURIComponent(dsState.microMetric)}`);
      const obsList = mw.observations || [];
      const cmpList = mw.compare_series || [];
      const rows = obsList.length
        ? obsList.slice(-96).map((r) => ({
            timestamp: r.timestamp_utc || r.timestamp,
            [dsState.microMetric]: Number(r[dsState.microMetric] ?? 0),
          }))
        : cmpList.slice(0, 96).map((r) => ({
            timestamp: r.timestamp,
            [dsState.microMetric]: Number(r.actual ?? r.local_model ?? 0),
          }));

      U().renderKpiStrip([
        { label: "数据域", value: "气象 · weather.db", tone: "accent" },
        { label: "观测站", value: `${pointId} · ${state.pointName(pointId)}` },
        { label: "本地实测记录", value: String(mw.summary?.sample_count ?? rows.length), tone: "ok" },
        { label: "实测修正 MAE", value: num(mw.compare_metrics?.local_model?.mae, 2), unit: mw.unit || "" },
      ]);

      stage.innerHTML = `
        <div class="stack-top-bottom">
          <section class="panel compact-form-panel">
            <div class="panel-head" style="margin:0">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <div class="seg-group" id="wxDsTabSeg">
                  <button type="button" class="seg-btn" data-wtab="nwp">多源 NWP 预报</button>
                  <button type="button" class="seg-btn active" data-wtab="micro">本地微气象实测</button>
                </div>
                <select id="wxDsPtSel" class="ctrl" style="width:180px">
                  ${wxPts.map((p) => `<option value="${esc(p.id)}" ${p.id === pointId ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
                </select>
                <div class="seg-group" id="wxMicroMetricSeg">
                  <button type="button" class="seg-btn ${dsState.microMetric === "wind_speed_mps" ? "active" : ""}" data-mm="wind_speed_mps">风速</button>
                  <button type="button" class="seg-btn ${dsState.microMetric === "temperature_c" ? "active" : ""}" data-mm="temperature_c">气温</button>
                  <button type="button" class="seg-btn ${dsState.microMetric === "solar_radiation_wm2" ? "active" : ""}" data-mm="solar_radiation_wm2">辐射</button>
                </div>
              </div>
              <span class="pill ok">weather.db · weather_observations</span>
            </div>
          </section>
          <section class="panel" style="flex:1 1 0;min-height:0">
            <div class="panel-head"><h2>本地微气象实测数据编辑</h2></div>
            <div id="wxMicroEditorHost" style="display:flex;flex:1 1 0;min-height:0"></div>
          </section>
        </div>
      `;

      mountCurveEditor({
        container: document.getElementById("wxMicroEditorHost"),
        rows,
        valueKey: dsState.microMetric,
        color: C().palette().ok,
        toast,
        onSave: async (edited) => {
          const payloadRows = edited.map((r) => ({
            point_id: pointId,
            timestamp_utc: r.timestamp,
            [dsState.microMetric]: Number(r[dsState.microMetric]),
            source: "manual_curve_edit",
            is_realtime: 1,
          }));
          await api.post("/api/weather-observations", { rows: payloadRows });
          toast(`已保存 ${payloadRows.length} 条微气象实测至 weather.db`, "ok");
        },
      });

      stage.querySelectorAll("#wxMicroMetricSeg [data-mm]").forEach((btn) => {
        btn.addEventListener("click", () => {
          dsState.microMetric = btn.dataset.mm;
          renderWeatherDataSources(ctx);
        });
      });
    }

    stage.querySelectorAll("#wxDsTabSeg [data-wtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        dsState.weatherTab = btn.dataset.wtab;
        renderWeatherDataSources(ctx);
      });
    });
    document.getElementById("wxDsPtSel")?.addEventListener("change", (e) => {
      state.selectedPoint = e.target.value;
      state.selectedPointByDomain.weather = e.target.value;
      renderWeatherDataSources(ctx);
    });
  }

  /* ==================== 2. 新能源 / 负荷 历史实测数据源（严格隔离各自域） ==================== */
  async function renderPowerHistoryDataSources(ctx) {
    const { api, state, domain, domainMeta, toast } = ctx;
    const pts = state.pointsForDomain(domain);
    const pointId = pts.some((p) => p.id === state.selectedPoint) ? state.selectedPoint : (pts[0]?.id || "P001");
    state.selectedPoint = pointId;

    const editKey = domain === "load" ? "load_kw" : dsState.renEditKey;
    const metricQuery = domain === "load" ? "load_kw" : (editKey === "pv_power_kw" ? "pv_power_kw" : "wind_power_kw");
    const hc = await api.get(`/api/history-center?point_id=${encodeURIComponent(pointId)}&horizon=${encodeURIComponent(dsState.horizon)}&metric=${encodeURIComponent(metricQuery)}`);
    const histList = hc.history_rows || [];
    const cmpList = hc.compare_series || [];
    const rows = histList.length
      ? histList.slice(-96).map((r) => ({
          timestamp: r.timestamp_utc || r.timestamp,
          [editKey]: Number(r[editKey] ?? r.clean_val ?? r.raw_val ?? 0),
        }))
      : cmpList.slice(0, 96).map((r) => ({
          timestamp: r.timestamp,
          [editKey]: Number(r.actual ?? r.cleaned_pred ?? 0),
        }));

    U().renderKpiStrip([
      { label: "数据域", value: `${domainMeta.shortLabel} · ${domainMeta.dbName}`, tone: "accent" },
      { label: "数据点位", value: `${pointId} · ${state.pointName(pointId)}` },
      { label: "样本点数", value: String(rows.length), tone: "ok" },
      { label: "数据源表", value: domain === "load" ? "load_measurements" : "renewgen_measurements" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head" style="margin:0">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="ctx-domain-pill ${esc(domain)}">${esc(domainMeta.label)}历史实测</span>
              <select id="pwrDsPtSel" class="ctrl" style="width:200px">
                ${pts.map((p) => `<option value="${esc(p.id)}" ${p.id === pointId ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
              </select>
              ${domain === "renewable" ? `
                <div class="seg-group" id="renEditKeySeg">
                  <button type="button" class="seg-btn ${editKey === "wind_power_kw" ? "active" : ""}" data-rk="wind_power_kw">风电实测</button>
                  <button type="button" class="seg-btn ${editKey === "pv_power_kw" ? "active" : ""}" data-rk="pv_power_kw">光伏实测</button>
                </div>
              ` : ""}
            </div>
            <span class="pill ok">${esc(domainMeta.dbName)}</span>
          </div>
        </section>
        <section class="panel" style="flex:1 1 0;min-height:0">
          <div class="panel-head"><h2>${esc(METRIC_BOUNDS[editKey]?.label || "历史实测")}曲线编辑与入库</h2></div>
          <div id="pwrHistEditorHost" style="display:flex;flex:1 1 0;min-height:0"></div>
        </section>
      </div>
    `;

    mountCurveEditor({
      container: document.getElementById("pwrHistEditorHost"),
      rows,
      valueKey: editKey,
      color: domain === "load" ? C().palette().warn : C().palette().ok,
      toast,
      onSave: async (edited) => {
        const payloadRows = edited.map((r) => ({
          point_id: pointId,
          timestamp_utc: r.timestamp,
          [editKey]: Number(r[editKey]),
          source: "manual_curve_edit",
          is_realtime: 1,
        }));
        await api.post("/api/energy-measurements", { rows: payloadRows });
        toast(`已保存 ${payloadRows.length} 条${domainMeta.shortLabel}实测至 ${domainMeta.dbName}`, "ok");
      },
    });

    document.getElementById("pwrDsPtSel")?.addEventListener("change", (e) => {
      state.selectedPoint = e.target.value;
      state.selectedPointByDomain[domain] = e.target.value;
      renderPowerHistoryDataSources(ctx);
    });
    stage.querySelectorAll("#renEditKeySeg [data-rk]").forEach((btn) => {
      btn.addEventListener("click", () => {
        dsState.renEditKey = btn.dataset.rk;
        renderPowerHistoryDataSources(ctx);
      });
    });
  }

  async function renderDomainDataSources(ctx) {
    if (ctx.domain === "weather") {
      await renderWeatherDataSources(ctx);
    } else {
      await renderPowerHistoryDataSources(ctx);
    }
  }

  window.ForecastDataSourcesViews = {
    renderDomainDataSources,
    mountCurveEditor,
  };
})();
