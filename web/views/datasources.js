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
    nwpViewMode: "race", // "race" (多源赛马) | "edit" (单源编辑)
    nwpSource: "openmeteo-icon",
    nwpMetric: "wind_speed_mps",
    microMetric: "wind_speed_mps",
    renHistMetric: "renewable_power_kw",
    horizon: "day_ahead",
  };

  const METRIC_BOUNDS = {
    wind_speed_mps: { label: "风速", unit: "m/s", digits: 2, min: 0, max: 45, step: 0.1 },
    temperature_c: { label: "气温", unit: "°C", digits: 1, min: -75, max: 25, step: 0.2 },
    solar_radiation_wm2: { label: "太阳辐射", unit: "W/m²", digits: 0, min: 0, max: 1400, step: 5 },
    renewable_power_kw: { label: "新能源实测", unit: "kW", digits: 1, min: 0, max: 1200, step: 1 },
    pv_power_kw: { label: "光伏出力", unit: "kW", digits: 1, min: 0, max: 600, step: 1 },
    wind_power_kw: { label: "风电出力", unit: "kW", digits: 1, min: 0, max: 600, step: 1 },
    load_kw: { label: "系统负荷", unit: "kW", digits: 1, min: 0, max: 600, step: 1 },
  };

  /**
   * 将编辑后的新能源总实测按原时刻（或点位装机）风光占比拆分回 pv_power_kw / wind_power_kw，
   * 确保 renewable_power_kw 与分项之和完全一致，兼容下游训练与统计计算。
   */
  function buildPowerSaveRow(pointId, row, domain, pointMeta = null, editKey = null) {
    if (domain === "load") {
      return {
        point_id: pointId,
        timestamp_utc: row.timestamp,
        load_kw: Number(row.load_kw ?? 0),
        source: "manual_curve_edit",
        is_realtime: 1,
      };
    }
    const origPv = Math.max(0, Number(row._orig_pv_kw ?? 0));
    const origWind = Math.max(0, Number(row._orig_wind_kw ?? 0));
    if (editKey === "pv_power_kw") {
      const pvKw = Math.round(Math.max(0, Number(row.pv_power_kw ?? 0)) * 100) / 100;
      const hasWind = Number(pointMeta?.wind ?? 0) > 0;
      const windKw = hasWind ? Math.round(origWind * 100) / 100 : 0;
      return {
        point_id: pointId,
        timestamp_utc: row.timestamp,
        pv_power_kw: pvKw,
        ...(hasWind ? { wind_power_kw: windKw } : {}),
        renewable_power_kw: Math.round((pvKw + windKw) * 100) / 100,
        source: "manual_curve_edit",
        is_realtime: 1,
      };
    }
    if (editKey === "wind_power_kw") {
      const windKw = Math.round(Math.max(0, Number(row.wind_power_kw ?? 0)) * 100) / 100;
      const hasPv = Number(pointMeta?.pv ?? 0) > 0;
      const pvKw = hasPv ? Math.round(origPv * 100) / 100 : 0;
      return {
        point_id: pointId,
        timestamp_utc: row.timestamp,
        wind_power_kw: windKw,
        ...(hasPv ? { pv_power_kw: pvKw } : {}),
        renewable_power_kw: Math.round((pvKw + windKw) * 100) / 100,
        source: "manual_curve_edit",
        is_realtime: 1,
      };
    }
    const total = Math.max(0, Number(row.renewable_power_kw ?? 0));
    const origSum = origPv + origWind;
    let pvShare = 0;
    if (origSum > 1e-6) {
      pvShare = origPv / origSum;
    } else {
      const capPv = Math.max(0, Number(pointMeta?.pv ?? 0));
      const capWind = Math.max(0, Number(pointMeta?.wind ?? 0));
      const capSum = capPv + capWind;
      pvShare = capSum > 1e-6 ? capPv / capSum : 0;
    }
    const pvKw = Math.round(total * pvShare * 100) / 100;
    const windKw = Math.round((total - pvKw) * 100) / 100;
    return {
      point_id: pointId,
      timestamp_utc: row.timestamp,
      renewable_power_kw: Math.round(total * 100) / 100,
      pv_power_kw: pvKw,
      wind_power_kw: windKw,
      source: "manual_curve_edit",
      is_realtime: 1,
    };
  }

  /**
   * 构造指定日期（本地 00:00 ~ 23:45）的 96 点 15 分钟空白录入草稿（仅前端草稿，点击保存入库才落盘）
   */
  function buildBlank96Rows(dateStr, valueKey, extra = {}) {
    const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const base = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0) : (() => {
      const now = new Date();
      return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    })();
    const rows = [];
    for (let i = 0; i < 96; i++) {
      const dt = new Date(base.getTime() + i * 15 * 60000);
      rows.push({
        timestamp: dt.toISOString(),
        [valueKey]: 0,
        ...extra,
      });
    }
    return rows;
  }

  function todayLocalDateStr() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }

  /**
   * 公共输入曲线连续拖拽编辑器 + 双向联动无框数据表（供 NWP / 微气象 / 历史实测复用）
   * 极简单行工具栏：由调用方传入左侧上下文控件，右侧固定保留改动状态与「保存入库」，最大化曲线与表格视口面积。
   */
  function mountCurveEditor({ container, rows, valueKey, color, onSave, toast, height = 240, leftControlsHtml = "", rightControlsHtml = "", title = "", badge = "", emptyInfo = "", onCreateBlank = null, isNewDraft = false }) {
    if (!container) return;
    const meta = METRIC_BOUNDS[valueKey] || { label: valueKey, unit: "", digits: 2, min: 0, max: 1000, step: 0.5 };
    const draft = (rows || []).map((r) => ({ ...r }));
    const baseline = draft.map((r) => (r[valueKey] == null ? 0 : Number(r[valueKey])));
    const leftHtml = leftControlsHtml || (title ? `<h2 class="curve-editor-title">${esc(title)}</h2>` : "");
    const rightExtra = rightControlsHtml || (badge ? `<span class="pill accent curve-bar-badge">${esc(badge)}</span>` : "");

    if (!draft.length) {
      const defDate = todayLocalDateStr();
      const blankHtml = typeof onCreateBlank === "function"
        ? `<div class="curve-empty-actions">
            <input type="date" class="ctrl time-step-input" data-ce-blank-date value="${esc(defDate)}" aria-label="录入日期">
            <button type="button" class="btn btn-primary" data-ce-blank-btn>＋ 新建 96 点录入表</button>
          </div>`
        : "";
      container.innerHTML = `<div class="curve-editor-shell">
        <div class="curve-editor-bar">
          <div class="curve-editor-bar-group curve-editor-bar-left">${leftHtml}</div>
          <div class="curve-editor-bar-group curve-editor-bar-right">${rightExtra}</div>
        </div>
        <div class="curve-empty-state">
          <span class="curve-empty-msg">${esc(emptyInfo || "数据库暂无该点位记录")}</span>
          ${blankHtml}
        </div>
      </div>`;
      if (typeof onCreateBlank === "function") {
        container.querySelector("[data-ce-blank-btn]")?.addEventListener("click", () => {
          const pickedDate = container.querySelector("[data-ce-blank-date]")?.value || defDate;
          onCreateBlank(pickedDate);
        });
      }
      return;
    }

    const factor = Math.pow(10, meta.digits);
    const clampVal = (v) => Math.round(Math.max(meta.min, Math.min(meta.max, Number(v) || 0)) * factor) / factor;

    // 将一维时间序列按「行 = 小时 (MM-DD HH:00)、列 = 分钟 (:00/:15/:30/:45)」组织为二维编辑矩阵（与曲线 X 轴保持本地时区完全一致）
    const parseHM = (r, fallbackIdx) => {
      const raw = String(r.timestamp || r.timestamp_utc || "");
      const dt = new Date(raw);
      if (!Number.isNaN(dt.getTime())) {
        const mo = String(dt.getMonth() + 1).padStart(2, "0");
        const da = String(dt.getDate()).padStart(2, "0");
        const hh = String(dt.getHours()).padStart(2, "0");
        const mm = String(dt.getMinutes()).padStart(2, "0");
        return { hourKey: `${mo}-${da} ${hh}:00`, minute: mm };
      }
      const m = raw.match(/(\d{2}-\d{2})[T\s](\d{2}):(\d{2})/);
      if (m) return { hourKey: `${m[1]} ${m[2]}:00`, minute: m[3] };
      const hh = String(Math.floor(fallbackIdx / 4) % 24).padStart(2, "0");
      const mm = String((fallbackIdx % 4) * 15).padStart(2, "0");
      return { hourKey: `${hh}:00`, minute: mm };
    };
    const minuteSet = new Set();
    const hourOrder = [];
    const hourMap = new Map();
    const idxToRowIndex = new Array(draft.length);
    draft.forEach((r, i) => {
      const { hourKey, minute } = parseHM(r, i);
      minuteSet.add(minute);
      if (!hourMap.has(hourKey)) {
        hourMap.set(hourKey, { hourKey, cells: new Map(), indices: [] });
        hourOrder.push(hourKey);
      }
      const bucket = hourMap.get(hourKey);
      bucket.cells.set(minute, i);
      bucket.indices.push(i);
      idxToRowIndex[i] = hourOrder.length - 1;
    });
    const minuteCols = [...minuteSet].sort((a, b) => Number(a) - Number(b));
    const hourRows = hourOrder.map((k) => hourMap.get(k));

    const calcRowAvg = (indices) => {
      if (!indices.length) return "—";
      const sum = indices.reduce((s, idx) => s + Number(draft[idx][valueKey] ?? 0), 0);
      return (sum / indices.length).toFixed(meta.digits);
    };

    container.innerHTML = `
      <div class="curve-editor-shell">
        <div class="curve-editor-bar">
          <div class="curve-editor-bar-group curve-editor-bar-left">${leftHtml}</div>
          <div class="curve-editor-bar-group curve-editor-bar-right">
            ${rightExtra}
            <span class="pill ${isNewDraft ? "warn" : ""}" data-ce-dirty>${isNewDraft ? "新建待入库" : "未改动"}</span>
            <button type="button" class="btn btn-primary" data-ce-save>保存入库</button>
          </div>
        </div>
        <div class="curve-editor-body" data-ce-split>
          <div class="curve-editor-canvas" data-ce-top>
            <div class="chart-legend" style="margin-bottom:2px">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:${color}"></i>${esc(meta.label)} (${esc(meta.unit)})</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-axis)"></i>原值基线</span>
              </div>
              <span class="chart-readout" data-ce-readout>拖动曲线或编辑下表</span>
            </div>
            <svg class="chart-svg" data-ce-svg></svg>
          </div>
          <button type="button" class="curve-split-resizer" data-ce-resizer role="separator" aria-orientation="horizontal" title="上下拖动调节高度（拖至顶/底可隐藏）· 双击复位">
            <span class="curve-split-grip" aria-hidden="true"></span>
          </button>
          <div class="curve-editor-table" data-ce-bottom>
            <div class="table-wrap" style="border:0">
              <table class="data-table curve-matrix-table">
                <thead>
                  <tr>
                    <th class="matrix-hour-col">小时 \\ 分钟 (${esc(meta.unit || meta.label)})</th>
                    ${minuteCols.map((mm) => `<th class="num">:${esc(mm)}</th>`).join("")}
                    <th class="num matrix-avg-col">小时均值</th>
                  </tr>
                </thead>
                <tbody data-ce-tbody>
                  ${hourRows
                    .map((row, rIdx) => `<tr>
                      <td class="num matrix-hour-cell">${esc(row.hourKey)}</td>
                      ${minuteCols
                        .map((mm) => {
                          const i = row.cells.get(mm);
                          if (i === undefined) return `<td class="num empty-slot">—</td>`;
                          const valStr = Number(draft[i][valueKey] ?? 0).toFixed(meta.digits);
                          return `<td class="cell-inline-host" data-ce-cell="${i}">
                            <input type="number" class="cell-inline-control num" data-ce-idx="${i}" step="any" min="${meta.min}" max="${meta.max}" value="${valStr}">
                          </td>`;
                        })
                        .join("")}
                      <td class="num matrix-avg-cell" data-ce-havg="${rIdx}">${calcRowAvg(row.indices)}</td>
                    </tr>`)
                    .join("")}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    `;

    const splitEl = container.querySelector("[data-ce-split]");
    const topEl = container.querySelector("[data-ce-top]");
    const resizerEl = container.querySelector("[data-ce-resizer]");
    const svgEl = container.querySelector("[data-ce-svg]");
    const readoutEl = container.querySelector("[data-ce-readout]");
    const dirtyEl = container.querySelector("[data-ce-dirty]");
    const saveBtn = container.querySelector("[data-ce-save]");
    const inputsByIdx = new Map();
    const cellsByIdx = new Map();
    container.querySelectorAll("[data-ce-idx]").forEach((el) => inputsByIdx.set(Number(el.dataset.ceIdx), el));
    container.querySelectorAll("[data-ce-cell]").forEach((el) => cellsByIdx.set(Number(el.dataset.ceCell), el));
    const havgByRow = new Map();
    container.querySelectorAll("[data-ce-havg]").forEach((el) => havgByRow.set(Number(el.dataset.ceHavg), el));

    const syncTableAndDirty = (indices = null) => {
      const list = indices || draft.map((_, i) => i);
      const eps = Math.pow(10, -(meta.digits + 1));
      const touchedRows = new Set();
      for (const i of list) {
        const cur = Number(draft[i][valueKey] ?? 0);
        const diff = cur - baseline[i];
        const inp = inputsByIdx.get(i);
        if (inp && document.activeElement !== inp) inp.value = cur.toFixed(meta.digits);
        const changed = Math.abs(diff) > eps;
        const cell = cellsByIdx.get(i);
        if (cell) {
          cell.classList.toggle("is-dirty-cell", changed);
          cell.title = changed
            ? `原值 ${baseline[i].toFixed(meta.digits)} → 现值 ${cur.toFixed(meta.digits)} (Δ${diff >= 0 ? "+" : ""}${diff.toFixed(meta.digits)})`
            : "";
        }
        if (idxToRowIndex[i] !== undefined) touchedRows.add(idxToRowIndex[i]);
      }
      touchedRows.forEach((rIdx) => {
        const avgEl = havgByRow.get(rIdx);
        if (avgEl && hourRows[rIdx]) avgEl.textContent = calcRowAvg(hourRows[rIdx].indices);
      });
      const changedCount = draft.filter((r, i) => Math.abs(Number(r[valueKey] ?? 0) - baseline[i]) > eps).length;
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
      brushMode: "precise",
      readoutEl,
      onChange: (touched) => syncTableAndDirty(touched),
    });

    // 上下可拖拽分隔轨（自由调节高度，拖至顶/底吸附隐藏，双击复位）
    const RATIO_KEY = "forecast.ce.splitRatio.v1";
    const HIDE_KEY = "forecast.ce.splitHide.v1"; // "" | "top" | "bottom"
    const DEFAULT_RATIO = 55;
    let lastRatio = DEFAULT_RATIO;
    let hideMode = "";

    const applySplit = (ratio, nextHide = "") => {
      hideMode = nextHide;
      if (Number.isFinite(ratio)) lastRatio = Math.max(12, Math.min(88, ratio));
      splitEl.classList.toggle("ce-top-hidden", hideMode === "top");
      splitEl.classList.toggle("ce-bottom-hidden", hideMode === "bottom");
      splitEl.style.setProperty("--ce-top-size", `${lastRatio.toFixed(1)}%`);
      try {
        localStorage.setItem(RATIO_KEY, lastRatio.toFixed(1));
        localStorage.setItem(HIDE_KEY, hideMode);
      } catch (_) {}
      requestAnimationFrame(() => chartCtrl?.refresh());
    };

    try {
      const savedR = Number.parseFloat(localStorage.getItem(RATIO_KEY));
      const savedH = localStorage.getItem(HIDE_KEY) || "";
      applySplit(Number.isFinite(savedR) ? savedR : DEFAULT_RATIO, savedH === "top" || savedH === "bottom" ? savedH : "");
    } catch (_) {
      applySplit(DEFAULT_RATIO, "");
    }

    if (resizerEl && splitEl) {
      let startY = null;
      let startTopH = 0;
      let totalAvailH = 0;
      let moved = false;
      const HIDE_SNAP_PX = 44;

      resizerEl.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        const rect = splitEl.getBoundingClientRect();
        const resizerH = resizerEl.getBoundingClientRect().height || 10;
        totalAvailH = Math.max(120, rect.height - resizerH);
        startY = e.clientY;
        startTopH = hideMode === "top" ? 0 : hideMode === "bottom" ? totalAvailH : (topEl?.getBoundingClientRect().height ?? totalAvailH * (lastRatio / 100));
        moved = false;
        resizerEl.classList.add("is-dragging");
        document.body.classList.add("layout-resizing-row");
        resizerEl.setPointerCapture?.(e.pointerId);
        e.preventDefault();
      });

      resizerEl.addEventListener("pointermove", (e) => {
        if (startY === null) return;
        const dy = e.clientY - startY;
        if (Math.abs(dy) > 3) moved = true;
        const nextTopH = startTopH + dy;
        const nextBotH = totalAvailH - nextTopH;
        if (nextTopH <= HIDE_SNAP_PX) {
          applySplit(lastRatio, "top");
        } else if (nextBotH <= HIDE_SNAP_PX) {
          applySplit(lastRatio, "bottom");
        } else {
          const pct = (nextTopH / totalAvailH) * 100;
          applySplit(pct, "");
        }
      });

      const endDrag = () => {
        if (startY === null) return;
        startY = null;
        resizerEl.classList.remove("is-dragging");
        document.body.classList.remove("layout-resizing-row");
        if (!moved && hideMode) {
          applySplit(lastRatio, "");
        }
      };

      resizerEl.addEventListener("pointerup", endDrag);
      resizerEl.addEventListener("pointercancel", endDrag);
      resizerEl.addEventListener("dblclick", () => applySplit(DEFAULT_RATIO, ""));
    }

    inputsByIdx.forEach((inp, i) => {
      inp.addEventListener("change", () => {
        const raw = Number(inp.value);
        if (!Number.isFinite(raw)) {
          inp.classList.add("is-invalid");
          return;
        }
        inp.classList.remove("is-invalid");
        draft[i][valueKey] = clampVal(raw);
        syncTableAndDirty([i]);
        chartCtrl?.refresh();
      });
    });

    saveBtn?.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        await onSave(draft);
        draft.forEach((r, i) => { baseline[i] = Number(r[valueKey] ?? 0); });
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
        { label: "库", value: "weather.db", tone: "accent" },
        { label: "点位", value: `${pointId} · ${state.pointName(pointId)}` },
        { label: "NWP 源", value: `${sources.filter((s) => s.enabled).length}/${sources.length}`, tone: "ok" },
        { label: "融合 MAE", value: num(cmp.metrics?.nwp_fused?.mae, 2), unit: cmp.unit || "" },
      ]);

      stage.innerHTML = `
        <section class="panel embedded-data-panel" style="flex:1 1 0;min-height:0">
          <div id="wxNwpEditorHost" style="display:flex;flex:1 1 0;min-height:0;min-width:0"></div>
        </section>
      `;

      mountCurveEditor({
        container: document.getElementById("wxNwpEditorHost"),
        rows,
        valueKey: dsState.nwpMetric,
        color: C().palette().c1,
        leftControlsHtml: `
          <div class="seg-group" id="wxDsTabSeg">
            <button type="button" class="seg-btn active" data-wtab="nwp">多源 NWP 预报</button>
            <button type="button" class="seg-btn" data-wtab="micro">本地微气象实测</button>
          </div>
          <select id="wxDsPtSel" class="ctrl" style="width:170px">
            ${wxPts.map((p) => `<option value="${esc(p.id)}" ${p.id === pointId ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
          </select>
          <select id="wxNwpSrcSel" class="ctrl" style="width:150px">
            ${sources.map((s) => `<option value="${esc(s.source_id)}" ${s.source_id === dsState.nwpSource ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
          </select>
          <div class="seg-group" id="wxNwpMetricSeg">
            <button type="button" class="seg-btn ${dsState.nwpMetric === "wind_speed_mps" ? "active" : ""}" data-wm="wind_speed_mps">风速</button>
            <button type="button" class="seg-btn ${dsState.nwpMetric === "temperature_c" ? "active" : ""}" data-wm="temperature_c">气温</button>
            <button type="button" class="seg-btn ${dsState.nwpMetric === "solar_radiation_wm2" ? "active" : ""}" data-wm="solar_radiation_wm2">辐射</button>
          </div>
        `,
        rightControlsHtml: `<button type="button" class="btn" id="wxNwpFetchBtn">⚡ 拉取 NWP</button>`,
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
        const btn = e.currentTarget;
        if (btn) btn.disabled = true;
        try {
          await api.post("/api/nwp-fetch", { point_id: pointId, horizon: dsState.horizon });
          toast("已拉取最新多源 NWP 并入库 weather.db", "ok");
          renderWeatherDataSources(ctx);
        } catch (err) {
          toast(err.message, "error");
        } finally {
          if (btn) btn.disabled = false;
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
        { label: "库", value: "weather.db", tone: "accent" },
        { label: "观测站", value: `${pointId} · ${state.pointName(pointId)}` },
        { label: "实测记录", value: String(mw.summary?.sample_count ?? rows.length), tone: "ok" },
        { label: "修正 MAE", value: num(mw.compare_metrics?.local_model?.mae, 2), unit: mw.unit || "" },
      ]);

      stage.innerHTML = `
        <section class="panel embedded-data-panel" style="flex:1 1 0;min-height:0">
          <div id="wxMicroEditorHost" style="display:flex;flex:1 1 0;min-height:0;min-width:0"></div>
        </section>
      `;

      mountCurveEditor({
        container: document.getElementById("wxMicroEditorHost"),
        rows,
        valueKey: dsState.microMetric,
        color: C().palette().ok,
        leftControlsHtml: `
          <div class="seg-group" id="wxDsTabSeg">
            <button type="button" class="seg-btn" data-wtab="nwp">多源 NWP 预报</button>
            <button type="button" class="seg-btn active" data-wtab="micro">本地微气象实测</button>
          </div>
          <select id="wxDsPtSel" class="ctrl" style="width:170px">
            ${wxPts.map((p) => `<option value="${esc(p.id)}" ${p.id === pointId ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
          </select>
          <div class="seg-group" id="wxMicroMetricSeg">
            <button type="button" class="seg-btn ${dsState.microMetric === "wind_speed_mps" ? "active" : ""}" data-mm="wind_speed_mps">风速</button>
            <button type="button" class="seg-btn ${dsState.microMetric === "temperature_c" ? "active" : ""}" data-mm="temperature_c">气温</button>
            <button type="button" class="seg-btn ${dsState.microMetric === "solar_radiation_wm2" ? "active" : ""}" data-mm="solar_radiation_wm2">辐射</button>
          </div>
        `,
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
    const pointObj = pts.find((p) => p.id === state.selectedPoint) || pts[0] || null;
    const pointId = pointObj?.id || "P001";
    state.selectedPoint = pointId;

    const editKey = domain === "load" ? "load_kw" : "renewable_power_kw";
    const hc = await api.get(`/api/history-center?point_id=${encodeURIComponent(pointId)}&horizon=${encodeURIComponent(dsState.horizon)}&metric=${encodeURIComponent(editKey)}`);
    const histList = hc.history_rows || [];
    const cmpList = hc.compare_series || [];
    const rows = histList.length
      ? histList.slice(-96).map((r) => ({
          timestamp: r.timestamp_utc || r.timestamp,
          [editKey]: Number(r[editKey] ?? (domain === "renewable" ? Number(r.pv_power_kw ?? 0) + Number(r.wind_power_kw ?? 0) : r.clean_val ?? r.raw_val ?? 0)),
          _orig_pv_kw: Number(r.pv_power_kw ?? 0),
          _orig_wind_kw: Number(r.wind_power_kw ?? 0),
        }))
      : cmpList.slice(0, 96).map((r) => ({
          timestamp: r.timestamp,
          [editKey]: Number(r.actual ?? r.cleaned_pred ?? 0),
          _orig_pv_kw: 0,
          _orig_wind_kw: 0,
        }));

    U().renderKpiStrip([
      { label: "库", value: domainMeta.dbName, tone: "accent" },
      { label: "点位", value: `${pointId} · ${state.pointName(pointId)}` },
      { label: "样本点数", value: String(rows.length), tone: "ok" },
      { label: "表", value: domain === "load" ? "load_measurements" : "renewgen_measurements" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <section class="panel embedded-data-panel" style="flex:1 1 0;min-height:0">
        <div id="pwrHistEditorHost" style="display:flex;flex:1 1 0;min-height:0;min-width:0"></div>
      </section>
    `;

    mountCurveEditor({
      container: document.getElementById("pwrHistEditorHost"),
      rows,
      valueKey: editKey,
      color: domain === "load" ? C().palette().warn : C().palette().ok,
      leftControlsHtml: `
        <select id="pwrDsPtSel" class="ctrl" style="width:200px">
          ${pts.map((p) => `<option value="${esc(p.id)}" ${p.id === pointId ? "selected" : ""}>${esc(p.id)} · ${esc(p.name)}</option>`).join("")}
        </select>
      `,
      toast,
      onSave: async (edited) => {
        const payloadRows = edited.map((r) => buildPowerSaveRow(pointId, r, domain, pointObj));
        await api.post("/api/energy-measurements", { rows: payloadRows });
        toast(`已保存 ${payloadRows.length} 条${domainMeta.shortLabel}实测至 ${domainMeta.dbName}`, "ok");
      },
    });

    document.getElementById("pwrDsPtSel")?.addEventListener("change", (e) => {
      state.selectedPoint = e.target.value;
      state.selectedPointByDomain[domain] = e.target.value;
      renderPowerHistoryDataSources(ctx);
    });
  }

  /**
   * 嵌入式单点数据面板（集成在「预测点」下方工作区，直接锁定上方选中的预测点，零重复选点）：
   * - mode === "nwp"     : 仅气象预测域，多源 NWP 预报拉取 + 曲线/小时×分钟矩阵编辑
   * - mode === "history" : 气象/新能源/负荷全三域，当前预测点绑定的 SAMP 历史实测曲线/小时×分钟矩阵编辑
   */
  async function renderEmbeddedPointDataPanel({ host, ctx, point, mode = "history", subTabsHtml = "", onSwitchTab = null }) {
    if (!host) return;
    if (!point) {
      host.innerHTML = `<section class="panel" style="flex:1 1 0;min-height:0;display:grid;place-items:center;color:var(--text-secondary)">请先在左侧选择预测点</section>`;
      return;
    }
    const { api, domain, domainMeta, toast } = ctx;
    const pointId = point.id;
    const sampTag = point.samp_point_id || `samp_${domain}_${pointId.toLowerCase()}`;
    const bindTabs = () => {
      if (!onSwitchTab) return;
      host.querySelectorAll("[data-pt-subtab]").forEach((btn) => {
        btn.addEventListener("click", () => onSwitchTab(btn.dataset.ptSubtab));
      });
    };

    if (domain === "weather" && mode === "nwp") {
      const [cmp, cfgRes] = await Promise.all([
        api.get(`/api/nwp-compare?point_id=${encodeURIComponent(pointId)}&horizon=${encodeURIComponent(dsState.horizon)}&metric=${encodeURIComponent(dsState.nwpMetric)}`),
        api.get("/api/nwp-sources"),
      ]);
      if (ctx.isStale?.()) return;
      const sources = cfgRes.sources || [];
      if (sources.length && !sources.some((s) => s.source_id === dsState.nwpSource)) {
        dsState.nwpSource = sources[0].source_id;
      }
      const viewMode = dsState.nwpViewMode || "race";
      const metricWeights = cmp.metric_weights || {};
      const metricUnit = cmp.unit || (METRIC_BOUNDS[dsState.nwpMetric]?.unit || "");
      const modeSegHtml = `
        <div class="seg-group" id="embNwpModeSeg">
          <button type="button" class="seg-btn ${viewMode === "race" ? "active" : ""}" data-nmode="race">赛马</button>
          <button type="button" class="seg-btn ${viewMode === "edit" ? "active" : ""}" data-nmode="edit">编辑</button>
        </div>
      `;
      const metricSegHtml = `
        <div class="seg-group" id="embNwpMetricSeg">
          <button type="button" class="seg-btn ${dsState.nwpMetric === "wind_speed_mps" ? "active" : ""}" data-em="wind_speed_mps">风速</button>
          <button type="button" class="seg-btn ${dsState.nwpMetric === "temperature_c" ? "active" : ""}" data-em="temperature_c">气温</button>
          <button type="button" class="seg-btn ${dsState.nwpMetric === "solar_radiation_wm2" ? "active" : ""}" data-em="solar_radiation_wm2">辐射</button>
        </div>
      `;

      const horizonSelHtml = `
        <select id="embNwpHorSel" class="ctrl" style="width:94px" aria-label="预测周期">
          <option value="week_ahead" ${dsState.horizon === "week_ahead" ? "selected" : ""}>周前 7d</option>
          <option value="day_ahead" ${dsState.horizon === "day_ahead" ? "selected" : ""}>日前 24h</option>
          <option value="ultrashort" ${dsState.horizon === "ultrashort" ? "selected" : ""}>日内 4h</option>
        </select>
      `;

      const bindNwpCommonEvents = () => {
        host.querySelectorAll("#embNwpModeSeg [data-nmode]").forEach((btn) => {
          btn.addEventListener("click", () => {
            if (dsState.nwpViewMode === btn.dataset.nmode) return;
            dsState.nwpViewMode = btn.dataset.nmode;
            renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
          });
        });
        host.querySelector("#embNwpHorSel")?.addEventListener("change", (e) => {
          dsState.horizon = e.target.value;
          renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
        });
        host.querySelectorAll("#embNwpMetricSeg [data-em]").forEach((btn) => {
          btn.addEventListener("click", () => {
            dsState.nwpMetric = btn.dataset.em;
            renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
          });
        });
        host.querySelector("#embNwpFetchBtn")?.addEventListener("click", async (e) => {
          const btn = e.currentTarget;
          if (btn) btn.disabled = true;
          try {
            await api.post("/api/nwp-fetch", { point_id: pointId, horizon: dsState.horizon });
            toast("已拉取最新多源 NWP 并入库 weather.db", "ok");
            renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
          } catch (err) {
            toast(err.message, "error");
          } finally {
            if (btn) btn.disabled = false;
          }
        });
        host.querySelector("#embNwpAutoWBtn")?.addEventListener("click", async (e) => {
          const btn = e.currentTarget;
          if (btn) btn.disabled = true;
          try {
            const res = await api.post("/api/nwp-weights/auto", { point_id: pointId, horizon: dsState.horizon, save: true });
            const modes = res.modes_by_metric || {};
            const usedObs = Object.values(modes).some((m) => m === "observed_inv_rmse2");
            toast(usedObs ? "已按历史实测 1/RMSE² 完成三要素自动定权" : "尚无实测重叠，已按多源等权融合生效", "ok");
            renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
          } catch (err) {
            toast(err.message, "error");
          } finally {
            if (btn) btn.disabled = false;
          }
        });
      };

      /* ---------- A. 多源赛马与按要素自动定权视图 ---------- */
      if (viewMode === "race") {
        const rankings = cmp.rankings || [];
        const nwpRanks = rankings.filter((r) => r.kind === "nwp").sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0));
        const fusedRank = rankings.find((r) => r.kind === "fused") || null;
        const series = (cmp.series || []).slice(0, 96);
        const pal = C().palette();
        const srcColors = [pal.c1, pal.c2, pal.c4, pal.c5, pal.c6];

        const rankRowsHtml = [
          ...nwpRanks.map((r, idx) => {
            const m = r.metrics || {};
            const wPct = `${Math.round(Number(r.weight || 0) * 100)}%`;
            return `<tr class="${idx === 0 && Number(r.weight || 0) > 0 ? "selected" : ""}">
              <td><b>${esc(r.name)}</b></td>
              <td class="num"><span class="pill ${idx === 0 ? "accent" : ""}">${wPct}</span></td>
              <td class="num">${r.sample_count ?? 0}</td>
              <td class="num">${m.mae != null ? num(m.mae, 2) : "—"}</td>
              <td class="num">${m.rmse != null ? num(m.rmse, 2) : "—"}</td>
              <td class="num">${m.bias != null ? num(m.bias, 2) : "—"}</td>
              <td class="num">${m.pass_rate != null ? `${num(m.pass_rate, 1)}%` : "—"}</td>
              <td><span class="pill ${r.enabled ? "ok" : ""}">${r.enabled ? "启用" : "停用"}</span></td>
            </tr>`;
          }),
          ...(fusedRank
            ? [
                (() => {
                  const fm = fusedRank.metrics || {};
                  return `<tr class="selected">
                    <td><b>★ ${esc(fusedRank.name)}</b></td>
                    <td class="num"><b>100%</b></td>
                    <td class="num">${fusedRank.sample_count ?? 0}</td>
                    <td class="num"><b>${fm.mae != null ? num(fm.mae, 2) : "—"}</b></td>
                    <td class="num"><b>${fm.rmse != null ? num(fm.rmse, 2) : "—"}</b></td>
                    <td class="num">${fm.bias != null ? num(fm.bias, 2) : "—"}</td>
                    <td class="num"><b>${fm.pass_rate != null ? `${num(fm.pass_rate, 1)}%` : "—"}</b></td>
                    <td><span class="pill ok">生效</span></td>
                  </tr>`;
                })(),
              ]
            : []),
        ].join("");

        host.innerHTML = `
          <section class="panel embedded-data-panel">
            <div class="curve-editor-shell">
              <div class="curve-editor-bar">
                <div class="curve-editor-bar-group curve-editor-bar-left">
                  ${subTabsHtml}
                  ${modeSegHtml}
                  ${horizonSelHtml}
                  ${metricSegHtml}
                </div>
                <div class="curve-editor-bar-group curve-editor-bar-right">
                  <button type="button" class="btn" id="embNwpFetchBtn">⚡ 拉取 NWP</button>
                  <button type="button" class="btn btn-primary" id="embNwpAutoWBtn">★ 自动定权</button>
                </div>
              </div>
              <div class="curve-editor-body">
                <div class="curve-editor-canvas" style="flex:0.82 1 0;min-height:142px">
                  <div class="chart-legend" style="margin-bottom:2px">
                    <div class="chart-legend-items" id="embNwpRaceLegend"></div>
                    <span class="chart-readout" id="embNwpRaceReadout">—</span>
                  </div>
                  <svg class="chart-svg" id="embNwpRaceSvg"></svg>
                </div>
                <div class="curve-editor-table" style="flex:1.38 1 0;min-height:232px">
                  <div class="table-wrap" style="border:0">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>气象信源</th>
                          <th class="num">权重</th>
                          <th class="num">样本</th>
                          <th class="num">MAE (${esc(metricUnit)})</th>
                          <th class="num">RMSE</th>
                          <th class="num">BIAS</th>
                          <th class="num">合格率</th>
                          <th>状态</th>
                        </tr>
                      </thead>
                      <tbody>${rankRowsHtml || `<tr><td colspan="8" class="empty-cell">暂无多源 NWP 对比数据</td></tr>`}</tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          </section>
        `;

        const specs = [
          ...nwpRanks
            .filter((r) => series.some((row) => row[r.id] != null))
            .map((r, i) => ({
              key: r.id,
              label: r.name,
              unit: metricUnit,
              color: srcColors[i % srcColors.length],
              dashed: true,
              width: 1.4,
            })),
          { key: "nwp_fused", label: "★ 多源加权融合", unit: metricUnit, color: pal.accent, width: 2.5, area: true },
          ...(series.some((row) => row.actual != null)
            ? [{ key: "actual", label: "本地实测", unit: metricUnit, color: pal.ok, width: 2.2 }]
            : []),
        ];
        const legEl = host.querySelector("#embNwpRaceLegend");
        if (legEl) {
          legEl.innerHTML = specs
            .map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`)
            .join("");
        }
        C().renderLineChart(host.querySelector("#embNwpRaceSvg"), series, specs, {
          width: 860,
          height: 210,
          tightY: dsState.nwpMetric === "temperature_c",
          readoutEl: host.querySelector("#embNwpRaceReadout"),
        });

        bindTabs();
        bindNwpCommonEvents();
        return;
      }

      /* ---------- B. 单源 NWP 曲线与小时×分钟矩阵编辑视图 ---------- */
      const rows = (cmp.series || []).slice(0, 96).map((r) => ({
        timestamp: r.timestamp,
        [dsState.nwpMetric]: Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0),
        wind_speed_mps: dsState.nwpMetric === "wind_speed_mps" ? Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0) : null,
        temperature_c: dsState.nwpMetric === "temperature_c" ? Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0) : null,
        solar_radiation_wm2: dsState.nwpMetric === "solar_radiation_wm2" ? Number(r[dsState.nwpSource] ?? r.nwp_fused ?? 0) : null,
      }));

      host.innerHTML = `
        <section class="panel embedded-data-panel">
          <div id="embCurveEditorHost" style="display:flex;flex:1 1 0;min-height:0;min-width:0"></div>
        </section>
      `;

      const mountNwpEditor = (targetRows, isNewDraft = false) => {
        mountCurveEditor({
          container: host.querySelector("#embCurveEditorHost"),
          rows: targetRows,
          valueKey: dsState.nwpMetric,
          color: C().palette().c1,
          emptyInfo: `weather.db · nwp_forecasts 暂无 ${pointId} 预报记录`,
          isNewDraft,
          onCreateBlank: (dateStr) => {
            mountNwpEditor(buildBlank96Rows(dateStr, dsState.nwpMetric), true);
            bindTabs();
            bindNwpBarEvents();
          },
          leftControlsHtml: `
            ${subTabsHtml}
            ${modeSegHtml}
            <select id="embNwpSrcSel" class="ctrl" style="width:128px;white-space:nowrap" aria-label="选择气象信源">
              ${sources.map((s) => {
                const w = metricWeights[s.source_id] ?? s.weight ?? 0;
                return `<option value="${esc(s.source_id)}" ${s.source_id === dsState.nwpSource ? "selected" : ""}>${esc(s.name)} ${Math.round(Number(w) * 100)}%</option>`;
              }).join("")}
            </select>
            ${metricSegHtml}
          `,
          rightControlsHtml: `<button type="button" class="btn" id="embNwpFetchBtn" title="拉取最新多源 NWP" aria-label="拉取最新多源 NWP">⚡</button>`,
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
            if (isNewDraft) renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
          },
        });
      };
      const bindNwpBarEvents = () => {
        bindNwpCommonEvents();
        host.querySelector("#embNwpSrcSel")?.addEventListener("change", (e) => {
          dsState.nwpSource = e.target.value;
          renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
        });
      };
      mountNwpEditor(rows, false);
      bindTabs();
      bindNwpBarEvents();
      return;
    }

    // 历史实测（SAMP 绑定数据源）：气象 / 新能源 / 负荷全三域统一入口
    if (domain === "weather") {
      const mw = await api.get(`/api/micro-weather?point_id=${encodeURIComponent(pointId)}&horizon=${encodeURIComponent(dsState.horizon)}&metric=${encodeURIComponent(dsState.microMetric)}`);
      if (ctx.isStale?.()) return;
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

      host.innerHTML = `
        <section class="panel embedded-data-panel">
          <div id="embCurveEditorHost" style="display:flex;flex:1 1 0;min-height:0;min-width:0"></div>
        </section>
      `;

      const bindMicroBarEvents = () => {
        host.querySelectorAll("#embMicroMetricSeg [data-emm]").forEach((btn) => {
          btn.addEventListener("click", () => {
            dsState.microMetric = btn.dataset.emm;
            renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
          });
        });
      };
      const mountMicroEditor = (targetRows, isNewDraft = false) => {
        mountCurveEditor({
          container: host.querySelector("#embCurveEditorHost"),
          rows: targetRows,
          valueKey: dsState.microMetric,
          color: C().palette().ok,
          emptyInfo: `weather.db · weather_observations 暂无 ${pointId} 历史实测`,
          isNewDraft,
          onCreateBlank: (dateStr) => {
            mountMicroEditor(buildBlank96Rows(dateStr, dsState.microMetric), true);
            bindTabs();
            bindMicroBarEvents();
          },
          leftControlsHtml: `
            ${subTabsHtml}
            <div class="seg-group" id="embMicroMetricSeg">
              <button type="button" class="seg-btn ${dsState.microMetric === "wind_speed_mps" ? "active" : ""}" data-emm="wind_speed_mps">风速</button>
              <button type="button" class="seg-btn ${dsState.microMetric === "temperature_c" ? "active" : ""}" data-emm="temperature_c">气温</button>
              <button type="button" class="seg-btn ${dsState.microMetric === "solar_radiation_wm2" ? "active" : ""}" data-emm="solar_radiation_wm2">辐射</button>
            </div>
          `,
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
            toast(`已保存 ${payloadRows.length} 条气象实测至 weather.db`, "ok");
            if (isNewDraft) renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
          },
        });
      };
      mountMicroEditor(rows, false);
      bindTabs();
      bindMicroBarEvents();
      return;
    }

    // 新能源 / 负荷 历史实测（SAMP）：按点位装机支持新能源分项（总出力 / 光伏 / 风电）编辑，纯单机型直编对应目标列
    const renHasPv = Number(point?.pv || 0) > 0;
    const renHasWind = Number(point?.wind || 0) > 0;
    const renMetricOpts =
      domain === "renewable"
        ? renHasPv && renHasWind
          ? [
              { id: "renewable_power_kw", label: "总出力" },
              { id: "wind_power_kw", label: "风电" },
              { id: "pv_power_kw", label: "光伏" },
            ]
          : renHasWind
          ? [{ id: "wind_power_kw", label: "风电" }]
          : renHasPv
          ? [{ id: "pv_power_kw", label: "光伏" }]
          : [{ id: "renewable_power_kw", label: "总出力" }]
        : [];
    if (domain === "renewable" && !renMetricOpts.some((m) => m.id === dsState.renHistMetric)) {
      dsState.renHistMetric = renMetricOpts[0]?.id || "renewable_power_kw";
    }
    const editKey = domain === "load" ? "load_kw" : dsState.renHistMetric;
    const hc = await api.get(`/api/history-center?point_id=${encodeURIComponent(pointId)}&horizon=${encodeURIComponent(dsState.horizon)}&metric=${encodeURIComponent(editKey)}`);
    if (ctx.isStale?.()) return;
    const histList = hc.history_rows || [];
    const cmpList = hc.compare_series || [];
    const rows = histList.length
      ? histList.slice(-96).map((r) => {
          const pvVal = Number(r.pv_power_kw ?? 0);
          const windVal = Number(r.wind_power_kw ?? 0);
          const val =
            editKey === "pv_power_kw"
              ? pvVal
              : editKey === "wind_power_kw"
              ? windVal
              : editKey === "renewable_power_kw"
              ? Number(r.renewable_power_kw ?? pvVal + windVal)
              : Number(r.load_kw ?? r.clean_val ?? r.raw_val ?? 0);
          return {
            timestamp: r.timestamp_utc || r.timestamp,
            [editKey]: val,
            _orig_pv_kw: pvVal,
            _orig_wind_kw: windVal,
          };
        })
      : cmpList.slice(0, 96).map((r) => ({
          timestamp: r.timestamp,
          [editKey]: Number(r.actual ?? r.cleaned_pred ?? 0),
          _orig_pv_kw: 0,
          _orig_wind_kw: 0,
        }));

    host.innerHTML = `
      <section class="panel embedded-data-panel">
        <div id="embCurveEditorHost" style="display:flex;flex:1 1 0;min-height:0;min-width:0"></div>
      </section>
    `;

    const renMetricSegHtml =
      domain === "renewable" && renMetricOpts.length > 1
        ? `<div class="seg-group" id="embRenMetricSeg">${renMetricOpts
            .map((m) => `<button type="button" class="seg-btn ${m.id === editKey ? "active" : ""}" data-rm="${m.id}">${esc(m.label)}</button>`)
            .join("")}</div>`
        : "";
    const bindRenMetricEvents = () => {
      host.querySelectorAll("#embRenMetricSeg [data-rm]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (dsState.renHistMetric === btn.dataset.rm) return;
          dsState.renHistMetric = btn.dataset.rm;
          renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
        });
      });
    };

    const tblName = domain === "load" ? "load_measurements" : "renewgen_measurements";
    const mountPowerEditor = (targetRows, isNewDraft = false) => {
      mountCurveEditor({
        container: host.querySelector("#embCurveEditorHost"),
        rows: targetRows,
        valueKey: editKey,
        color: domain === "load" ? C().palette().warn : editKey === "pv_power_kw" ? C().palette().c2 : C().palette().ok,
        emptyInfo: `${domainMeta.dbName} · ${tblName} 暂无 ${pointId} 历史实测`,
        isNewDraft,
        onCreateBlank: (dateStr) => {
          mountPowerEditor(buildBlank96Rows(dateStr, editKey, { _orig_pv_kw: 0, _orig_wind_kw: 0 }), true);
          bindTabs();
          bindRenMetricEvents();
        },
        leftControlsHtml: `${subTabsHtml}${renMetricSegHtml}`,
        toast,
        onSave: async (edited) => {
          const payloadRows = edited.map((r) => buildPowerSaveRow(pointId, r, domain, point, editKey));
          await api.post("/api/energy-measurements", { rows: payloadRows });
          toast(`已保存 ${payloadRows.length} 条${domainMeta.shortLabel}实测至 ${domainMeta.dbName}`, "ok");
          if (isNewDraft) renderEmbeddedPointDataPanel({ host, ctx, point, mode, subTabsHtml, onSwitchTab });
        },
      });
    };
    mountPowerEditor(rows, false);
    bindTabs();
    bindRenMetricEvents();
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
    renderEmbeddedPointDataPanel,
    mountCurveEditor,
  };
})();
