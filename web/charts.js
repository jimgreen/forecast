/* 主题感知交互式工程 SVG 图表引擎
 * 支持 5 类可视化：多曲线折线/对比图、多模型加权集成对比图、正负误差柱状图、预测-实测散点图、横向指标条形图。
 * 严禁硬编码固定底色或白边描字，所有色板动态读取当前 CSS Design Tokens。
 */
(() => {
  "use strict";

  const NS = "http://www.w3.org/2000/svg";

  function palette() {
    // 直接返回 CSS 变量引用，确保切换 14 套深/浅主题时所有 SVG 图形、网格、文字 0ms 自动响应零穿帮
    return {
      c1: "var(--chart-c1)",
      c2: "var(--chart-c2)",
      c3: "var(--chart-c3)",
      c4: "var(--chart-c4)",
      c5: "var(--chart-c5)",
      c6: "var(--chart-c6)",
      grid: "var(--chart-grid)",
      axis: "var(--chart-axis)",
      crosshair: "var(--chart-crosshair)",
      labelBg: "var(--chart-label-bg)",
      labelBorder: "var(--chart-label-border)",
      text: "var(--text-primary)",
      ok: "var(--ok)",
      warn: "var(--warn)",
      danger: "var(--danger)",
      accent: "var(--accent)",
    };
  }

  function el(parent, tag, attrs = {}, text) {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text !== undefined) node.textContent = String(text);
    parent.append(node);
    return node;
  }

  function fmtNum(v, digits = 1) {
    return v == null || !Number.isFinite(Number(v))
      ? "—"
      : Number(v).toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function fmtShortTime(ts) {
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return String(ts || "");
    return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  }

  /**
   * 渲染多曲线交互折线图（带十字准星、键盘 ←/→ 逐点读数、主题自适应、可选面积柔填充及虚线）
   */
  function renderLineChart(svg, rows, specs, options = {}) {
    if (!svg) return;
    const p = palette();
    const width = options.width || 920;
    const height = options.height || 260;
    const pad = { l: 56, r: 18, t: 24, b: 28 };
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.onpointermove = svg.onclick = svg.onkeydown = null;

    const readoutEl = options.readoutEl || svg.parentElement?.querySelector(".chart-readout");
    if (!rows || !rows.length || !specs || !specs.length) {
      el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, options.emptyText || "—");
      if (readoutEl) readoutEl.textContent = "—";
      return;
    }

    const units = new Set(specs.map((s) => s.unit || ""));
    const normalized = options.normalize ?? units.size > 1;
    const times = rows.map((r, i) => {
      const t = Date.parse(r.timestamp || r.timestamp_utc);
      return Number.isFinite(t) ? t : i * 900000;
    });
    const t0 = times[0];
    const tSpan = (times[times.length - 1] - t0) || 1;
    const xAt = (i) => pad.l + ((width - pad.l - pad.r) * (times[i] - t0)) / tSpan;

    let minY = 0;
    let maxY = 100;
    let unitLabel = normalized ? "0–100% (归一化)" : (specs[0]?.unit || "");
    if (!normalized) {
      const vals = rows.flatMap((r) => specs.map((s) => Number(r[s.key]))).filter(Number.isFinite);
      minY = vals.length ? Math.min(...vals) : 0;
      maxY = vals.length ? Math.max(...vals) : 1;
      if (minY > 0 && !options.tightY) minY = 0;
      if (Math.abs(maxY - minY) < 1e-6) { minY -= 1; maxY += 1; }
      else {
        const margin = (maxY - minY) * 0.08;
        maxY += margin;
        if (minY < 0) minY -= margin;
      }
    }

    // 单位角标
    el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 11 }, unitLabel);

    // 水平网格与 Y 轴刻度
    const plotH = height - pad.t - pad.b;
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (plotH * i) / 4;
      const v = maxY - ((maxY - minY) * i) / 4;
      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
      el(svg, "text", { x: pad.l - 7, y: y + 4, fill: p.axis, "font-size": 10.5, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, normalized ? 0 : 1));
    }

    // X 轴时间刻度
    const tickIdx = [...new Set([0, Math.floor((rows.length - 1) / 3), Math.floor(((rows.length - 1) * 2) / 3), rows.length - 1])];
    tickIdx.forEach((idx) => {
      const anchor = idx === 0 ? "start" : idx === rows.length - 1 ? "end" : "middle";
      el(svg, "text", { x: xAt(idx), y: height - 8, fill: p.axis, "font-size": 10.5, "text-anchor": anchor, "font-family": "var(--font-mono)" }, fmtShortTime(rows[idx].timestamp || rows[idx].timestamp_utc));
    });

    const colors = [p.c1, p.c2, p.c3, p.c4, p.c5, p.c6];
    const seriesY = [];

    specs.forEach((spec, idx) => {
      const color = spec.color || colors[idx % colors.length];
      const vals = rows.map((r) => (r[spec.key] == null || r[spec.key] === "" ? null : Number(r[spec.key])));
      const finite = vals.filter((v) => v !== null && Number.isFinite(v));
      if (!finite.length) return;
      const low = normalized ? Math.min(...finite) : minY;
      const high = normalized ? Math.max(...finite) : maxY;
      const span = high - low || 1;
      const yOf = (v) => pad.t + plotH * (1 - (v - low) / span);
      seriesY.push({ spec, color, vals, yOf });

      let d = "";
      vals.forEach((v, i) => {
        if (v === null || !Number.isFinite(v)) return;
        const cmd = i > 0 && vals[i - 1] !== null && Number.isFinite(vals[i - 1]) ? "L" : "M";
        d += `${cmd} ${xAt(i).toFixed(2)} ${yOf(v).toFixed(2)} `;
      });

      // 单曲线或显式指定 area 时绘制克制的 10% 透明渐隐面积
      if ((specs.length === 1 || spec.area) && d) {
        const gradId = `area-${Math.random().toString(36).slice(2, 8)}`;
        const defs = el(svg, "defs");
        const grad = el(defs, "linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
        el(grad, "stop", { offset: "0%", "stop-color": color, "stop-opacity": "0.18" });
        el(grad, "stop", { offset: "100%", "stop-color": color, "stop-opacity": "0.0" });
        const firstIdx = vals.findIndex((v) => v !== null && Number.isFinite(v));
        let lastIdx = vals.length - 1;
        while (lastIdx >= 0 && (vals[lastIdx] === null || !Number.isFinite(vals[lastIdx]))) lastIdx--;
        if (firstIdx >= 0 && lastIdx >= firstIdx) {
          const areaD = `${d} L ${xAt(lastIdx).toFixed(2)} ${(height - pad.b).toFixed(2)} L ${xAt(firstIdx).toFixed(2)} ${(height - pad.b).toFixed(2)} Z`;
          el(svg, "path", { d: areaD, fill: `url(#${gradId})`, stroke: "none" });
        }
      }

      const pathAttrs = {
        d,
        fill: "none",
        stroke: color,
        "stroke-width": spec.width || 2,
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
        class: "chart-anim-line",
      };
      if (spec.dashed) pathAttrs["stroke-dasharray"] = "5 4";
      const lineNode = el(svg, "path", pathAttrs);
      if (!spec.dashed && typeof lineNode.getTotalLength === "function") {
        try {
          const totalLen = lineNode.getTotalLength();
          if (Number.isFinite(totalLen) && totalLen > 1 && totalLen < 12000) {
            lineNode.style.strokeDasharray = `${totalLen.toFixed(1)}`;
            lineNode.style.strokeDashoffset = `${totalLen.toFixed(1)}`;
            requestAnimationFrame(() => {
              lineNode.style.transition = "stroke-dashoffset 520ms cubic-bezier(0.22, 1, 0.36, 1)";
              lineNode.style.strokeDashoffset = "0";
            });
          }
        } catch (_) { /* 兼容非渲染上下文 */ }
      }

      if (finite.length === 1) {
        const onlyIdx = vals.findIndex((v) => v !== null && Number.isFinite(v));
        el(svg, "circle", { cx: xAt(onlyIdx), cy: yOf(vals[onlyIdx]), r: 4, fill: color });
      }
    });

    // 十字准星、激活点高亮与跟随式悬浮信息卡（自动避让左右边界）
    const marker = el(svg, "line", { x1: xAt(0), x2: xAt(0), y1: pad.t, y2: height - pad.b, stroke: p.crosshair, "stroke-dasharray": "3 3", "stroke-width": 1.2 });
    const dots = seriesY.map((s) => el(svg, "circle", { cx: xAt(0), cy: pad.t, r: 3.8, fill: s.color, stroke: p.labelBg, "stroke-width": 1.6, opacity: 0 }));
    const tipGroup = el(svg, "g", { opacity: 0, "pointer-events": "none" });
    const tipRect = el(tipGroup, "rect", { x: 0, y: 0, width: 170, height: 48, rx: 6, fill: p.labelBg, stroke: p.labelBorder, "stroke-width": 1, "fill-opacity": 0.94 });
    const tipTitle = el(tipGroup, "text", { x: 8, y: 15, fill: p.axis, "font-size": 10, "font-family": "var(--font-mono)" }, "");
    const tipRows = seriesY.map((s, idx) => {
      const y = 30 + idx * 15;
      const dot = el(tipGroup, "circle", { cx: 11, cy: y - 3.5, r: 3, fill: s.color });
      const txt = el(tipGroup, "text", { x: 19, y, fill: p.text, "font-size": 10.5, "font-family": "var(--font-mono)" }, "");
      return { dot, txt };
    });

    let active = 0;
    const updateActive = (i, showTip = false) => {
      active = Math.max(0, Math.min(rows.length - 1, i));
      const cx = xAt(active);
      marker.setAttribute("x1", cx);
      marker.setAttribute("x2", cx);
      let firstVisibleY = pad.t + 12;
      let hasY = false;
      seriesY.forEach((s, idx) => {
        const v = s.vals[active];
        if (v !== null && Number.isFinite(v)) {
          const cy = s.yOf(v);
          dots[idx].setAttribute("cx", cx);
          dots[idx].setAttribute("cy", cy);
          dots[idx].setAttribute("opacity", "1");
          if (!hasY) { firstVisibleY = cy; hasY = true; }
        } else {
          dots[idx].setAttribute("opacity", "0");
        }
        const raw = rows[active][s.spec.key];
        tipRows[idx].txt.textContent = `${s.spec.label}: ${fmtNum(raw, s.spec.digits ?? 2)}${s.spec.unit ? " " + s.spec.unit : ""}`;
      });
      const tsStr = fmtShortTime(rows[active].timestamp || rows[active].timestamp_utc);
      if (showTip && seriesY.length) {
        tipTitle.textContent = tsStr;
        const maxChars = Math.max(tsStr.length, ...tipRows.map((r) => r.txt.textContent.length));
        const boxW = Math.min(250, Math.max(138, maxChars * 6.8 + 26));
        const boxH = 22 + seriesY.length * 15;
        tipRect.setAttribute("width", boxW.toFixed(0));
        tipRect.setAttribute("height", boxH.toFixed(0));
        const tx = cx + boxW + 14 > width - pad.r ? Math.max(pad.l + 4, cx - boxW - 10) : cx + 10;
        const ty = Math.max(pad.t + 2, Math.min(height - pad.b - boxH - 2, firstVisibleY - boxH / 2));
        tipGroup.setAttribute("transform", `translate(${tx.toFixed(1)}, ${ty.toFixed(1)})`);
        tipGroup.setAttribute("opacity", "1");
      } else {
        tipGroup.setAttribute("opacity", "0");
      }
      if (readoutEl) {
        const parts = specs.map((s) => `${s.label} ${fmtNum(rows[active][s.key], s.digits ?? 2)}${s.unit ? " " + s.unit : ""}`);
        readoutEl.textContent = `${tsStr} · ${parts.join(" ｜ ")}`;
      }
    };

    svg.setAttribute("tabindex", "0");
    svg.onpointermove = svg.onclick = (e) => {
      const pt = svg.createSVGPoint();
      pt.x = e.clientX;
      pt.y = e.clientY;
      const ctm = svg.getScreenCTM();
      if (!ctm) return;
      const cursorX = pt.matrixTransform(ctm.inverse()).x;
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < rows.length; i++) {
        const dist = Math.abs(xAt(i) - cursorX);
        if (dist < bestDist) { bestDist = dist; best = i; }
      }
      updateActive(best, true);
    };
    svg.onpointerleave = () => { tipGroup.setAttribute("opacity", "0"); };
    svg.onkeydown = (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        updateActive(active + (e.key === "ArrowLeft" ? -1 : 1), true);
      }
    };
    updateActive(0, false);
  }

  /**
   * 渲染预测 vs 实测散点图（含 y=x 理想参考线，直观检验模型拟合度与未知限电削顶偏差）
   */
  function renderScatterChart(svg, points, options = {}) {
    if (!svg) return;
    const p = palette();
    const width = options.width || 440;
    const height = options.height || 230;
    const pad = { l: 48, r: 16, t: 22, b: 30 };
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    if (!points || !points.length) {
      el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, "—");
      return;
    }
    const vals = points.flatMap((pt) => [pt.actual, pt.predicted]).filter(Number.isFinite);
    let minV = Math.min(...vals);
    let maxV = Math.max(...vals);
    if (minV > 0) minV = 0;
    if (maxV === minV) maxV += 1;
    const xOf = (v) => pad.l + ((width - pad.l - pad.r) * (v - minV)) / (maxV - minV);
    const yOf = (v) => pad.t + ((height - pad.t - pad.b) * (1 - (v - minV) / (maxV - minV)));

    for (let i = 0; i <= 4; i++) {
      const v = minV + ((maxV - minV) * i) / 4;
      const y = yOf(v);
      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
      el(svg, "text", { x: pad.l - 6, y: y + 4, fill: p.axis, "font-size": 10, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, 1));
    }
    // y = x 理想对角线
    el(svg, "line", { x1: xOf(minV), y1: yOf(minV), x2: xOf(maxV), y2: yOf(maxV), stroke: p.warn, "stroke-dasharray": "4 4", "stroke-width": 1.4 });
    el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 10.5 }, options.title || "预测 vs 实测 (y=x)");

    points.forEach((pt) => {
      if (!Number.isFinite(pt.actual) || !Number.isFinite(pt.predicted)) return;
      el(svg, "circle", { cx: xOf(pt.actual), cy: yOf(pt.predicted), r: 3.1, fill: p.c1, "fill-opacity": 0.72 });
    });
  }

  /**
   * 渲染正负残差柱状图（偏差分布可视化）
   */
  function renderResidualBarChart(svg, points, options = {}) {
    if (!svg) return;
    const p = palette();
    const width = options.width || 440;
    const height = options.height || 230;
    const pad = { l: 48, r: 14, t: 22, b: 26 };
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    if (!points || !points.length) {
      el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, "—");
      return;
    }
    const errs = points.map((pt) => Number(pt.error || 0));
    const maxAbs = Math.max(...errs.map(Math.abs), 1);
    const midY = pad.t + (height - pad.t - pad.b) / 2;
    const halfH = (height - pad.t - pad.b) / 2;
    const step = (width - pad.l - pad.r) / Math.max(points.length, 1);
    const barW = Math.max(2, step * 0.68);

    el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: midY, y2: midY, stroke: p.axis, "stroke-width": 1 });
    el(svg, "text", { x: pad.l - 6, y: pad.t + 6, fill: p.axis, "font-size": 10, "text-anchor": "end", "font-family": "var(--font-mono)" }, `+${fmtNum(maxAbs, 1)}`);
    el(svg, "text", { x: pad.l - 6, y: height - pad.b, fill: p.axis, "font-size": 10, "text-anchor": "end", "font-family": "var(--font-mono)" }, `-${fmtNum(maxAbs, 1)}`);
    el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 10.5 }, options.title || "残差分布 (预测 - 实测)");

    errs.forEach((err, idx) => {
      const h = (Math.abs(err) / maxAbs) * (halfH - 4);
      const x = pad.l + idx * step + (step - barW) / 2;
      const y = err >= 0 ? midY - h : midY;
      el(svg, "rect", { x, y, width: barW, height: Math.max(1, h), fill: err >= 0 ? p.warn : p.c1, rx: 1 });
    });
  }

  /**
   * 渲染多模型指标横向条形对比图
   */
  function renderCompareBars(svg, items, options = {}) {
    if (!svg) return;
    const p = palette();
    const width = options.width || 440;
    const height = options.height || 180;
    const pad = { l: 120, r: 58, t: 16, b: 14 };
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    if (!items || !items.length) {
      el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, "—");
      return;
    }
    const maxV = Math.max(...items.map((it) => Number(it.value || 0)), 1e-6);
    const rowH = (height - pad.t - pad.b) / items.length;
    const colors = [p.c1, p.c2, p.c3, p.c5, p.accent];

    items.forEach((it, idx) => {
      const y = pad.t + idx * rowH + rowH * 0.22;
      const bh = Math.max(10, rowH * 0.56);
      const w = ((width - pad.l - pad.r) * Math.max(0, Number(it.value || 0))) / maxV;
      el(svg, "text", { x: pad.l - 8, y: y + bh * 0.72, fill: it.highlight ? p.accent : p.text, "font-size": 11, "font-weight": it.highlight ? 700 : 500, "text-anchor": "end" }, it.label);
      el(svg, "rect", { x: pad.l, y, width: Math.max(2, w), height: bh, rx: 3, fill: it.highlight ? p.ok : colors[idx % colors.length], "fill-opacity": it.highlight ? 0.92 : 0.75 });
      el(svg, "text", { x: pad.l + w + 6, y: y + bh * 0.72, fill: p.text, "font-size": 11, "font-family": "var(--font-mono)" }, `${fmtNum(it.value, options.digits ?? 2)}${options.unit ? " " + options.unit : ""}`);
    });
  }

  /**
   * 渲染动态半圆弧形仪表盘（用于新能源渗透率、负荷率、模型合格率、风速监测）
   */
  function renderGauge(svg, value, options = {}) {
    if (!svg) return;
    const p = palette();
    const width = options.width || 180;
    const height = options.height || 112;
    const max = options.max || 100;
    const numVal = Number.isFinite(Number(value)) ? Math.max(0, Math.min(max, Number(value))) : 0;
    const ratio = numVal / max;
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const cx = width / 2;
    const cy = height - 18;
    const r = Math.min(width * 0.40, height - 30);
    const arcLen = Math.PI * r;
    const d = `M ${(cx - r).toFixed(1)} ${cy} A ${r} ${r} 0 0 1 ${(cx + r).toFixed(1)} ${cy}`;
    const color = options.color || (ratio >= 0.85 ? p.ok : ratio >= 0.5 ? p.c1 : p.warn);

    el(svg, "path", { d, fill: "none", stroke: p.grid, "stroke-width": 10, "stroke-linecap": "round" });
    const arcNode = el(svg, "path", {
      d,
      fill: "none",
      stroke: color,
      "stroke-width": 10,
      "stroke-linecap": "round",
      "stroke-dasharray": `0 ${arcLen.toFixed(1)}`,
      class: "chart-anim-gauge",
    });
    requestAnimationFrame(() => {
      arcNode.setAttribute("stroke-dasharray", `${(arcLen * ratio).toFixed(1)} ${arcLen.toFixed(1)}`);
    });
    el(svg, "text", { x: cx, y: cy - 16, fill: p.text, "font-size": 20, "font-weight": 700, "text-anchor": "middle", "font-family": "var(--font-mono)" },
      value == null ? "—" : `${fmtNum(numVal, options.digits ?? 1)}${options.unit || "%"}`);
    if (options.label) {
      el(svg, "text", { x: cx, y: cy + 6, fill: p.axis, "font-size": 10.5, "text-anchor": "middle" }, options.label);
    }
  }

  /**
   * 渲染环形构成图（用于风/光/荷占比或全网/组合/单机占比）
   */
  function renderDonut(svg, segments, options = {}) {
    if (!svg) return;
    const p = palette();
    const width = options.width || 240;
    const height = options.height || 136;
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    const total = (segments || []).reduce((s, it) => s + Math.max(0, Number(it.value || 0)), 0);
    const cx = 66;
    const cy = height / 2;
    const r = Math.min(46, height / 2 - 14);
    const circ = 2 * Math.PI * r;
    const colors = [p.c1, p.c2, p.c3, p.c5, p.c4];

    el(svg, "circle", { cx, cy, r, fill: "none", stroke: p.grid, "stroke-width": 14 });
    let offset = 0;
    (segments || []).forEach((seg, idx) => {
      const val = Math.max(0, Number(seg.value || 0));
      const len = total > 0 ? (val / total) * circ : 0;
      const color = seg.color || colors[idx % colors.length];
      if (len > 0.5) {
        el(svg, "circle", {
          cx, cy, r, fill: "none", stroke: color, "stroke-width": 14,
          "stroke-dasharray": `${len.toFixed(1)} ${(circ - len).toFixed(1)}`,
          "stroke-dashoffset": (-offset).toFixed(1),
          transform: `rotate(-90 ${cx} ${cy})`,
          class: "chart-anim-gauge",
        });
      }
      offset += len;
      const ly = 24 + idx * 24;
      el(svg, "rect", { x: 132, y: ly - 8, width: 9, height: 9, rx: 2, fill: color });
      el(svg, "text", { x: 146, y: ly, fill: p.axis, "font-size": 10.5 }, seg.label);
      el(svg, "text", { x: width - 6, y: ly, fill: p.text, "font-size": 10.5, "text-anchor": "end", "font-family": "var(--font-mono)" },
        `${fmtNum(val, options.digits ?? 0)}${seg.unit ? " " + seg.unit : ""}`);
    });
    el(svg, "text", { x: cx, y: cy - 2, fill: p.text, "font-size": 13, "font-weight": 700, "text-anchor": "middle", "font-family": "var(--font-mono)" },
      total > 0 ? fmtNum(total, options.digits ?? 0) : "—");
    el(svg, "text", { x: cx, y: cy + 12, fill: p.axis, "font-size": 9.5, "text-anchor": "middle" }, options.centerLabel || "kW");
  }

  /**
   * 渲染分组/堆叠垂直柱状图（用于逐日汇总、多周期对比、多地点气象对比）
   */
  function renderColumnChart(svg, categories, seriesList, options = {}) {
    if (!svg) return;
    const p = palette();
    const width = options.width || 480;
    const height = options.height || 180;
    const pad = { l: 46, r: 12, t: 22, b: 26 };
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    if (!categories || !categories.length || !seriesList || !seriesList.length) {
      el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, "—");
      return;
    }
    const colors = [p.c1, p.c2, p.c3, p.c5, p.c4];
    const stacked = Boolean(options.stacked);
    let maxV = 1;
    if (stacked) {
      for (let i = 0; i < categories.length; i++) {
        const sum = seriesList.reduce((acc, s) => acc + Math.max(0, Number(s.values[i] || 0)), 0);
        if (sum > maxV) maxV = sum;
      }
    } else {
      for (const s of seriesList) {
        for (const v of s.values) {
          if (Number.isFinite(Number(v)) && Number(v) > maxV) maxV = Number(v);
        }
      }
    }
    maxV *= 1.1;
    const plotH = height - pad.t - pad.b;
    const plotW = width - pad.l - pad.r;
    const yOf = (v) => pad.t + plotH * (1 - Math.max(0, v) / maxV);

    if (options.unit) el(svg, "text", { x: pad.l, y: 13, fill: p.axis, "font-size": 10.5 }, options.unit);
    for (let i = 0; i <= 3; i++) {
      const y = pad.t + (plotH * i) / 3;
      const v = maxV * (1 - i / 3);
      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
      el(svg, "text", { x: pad.l - 6, y: y + 3.5, fill: p.axis, "font-size": 10, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, 0));
    }

    const groupW = plotW / categories.length;
    categories.forEach((cat, ci) => {
      const gx = pad.l + ci * groupW;
      el(svg, "text", { x: gx + groupW / 2, y: height - 8, fill: p.axis, "font-size": 10, "text-anchor": "middle" }, String(cat).slice(0, 10));
      if (stacked) {
        const bw = Math.min(28, Math.max(6, groupW * 0.54));
        const bx = gx + (groupW - bw) / 2;
        let acc = 0;
        seriesList.forEach((s, si) => {
          const val = Math.max(0, Number(s.values[ci] || 0));
          const yTop = yOf(acc + val);
          const yBot = yOf(acc);
          acc += val;
          el(svg, "rect", {
            x: bx, y: yTop, width: bw, height: Math.max(1, yBot - yTop), rx: 2,
            fill: s.color || colors[si % colors.length], class: "chart-anim-bar",
          });
        });
      } else {
        const n = seriesList.length;
        const innerW = groupW * 0.72;
        const bw = Math.min(20, Math.max(4, innerW / n - 2));
        const startX = gx + (groupW - bw * n - (n - 1) * 2) / 2;
        seriesList.forEach((s, si) => {
          const val = Math.max(0, Number(s.values[ci] || 0));
          const yTop = yOf(val);
          el(svg, "rect", {
            x: startX + si * (bw + 2), y: yTop, width: bw, height: Math.max(1, height - pad.b - yTop), rx: 2,
            fill: s.color || colors[si % colors.length], class: "chart-anim-bar",
          });
        });
      }
    });
  }

  /**
   * 渲染迷你卡片内嵌走势曲线（Sparkline）
   */
  function sparklineSvg(values, colorVar = "var(--chart-c1)") {
    const nums = (values || []).map(Number).filter(Number.isFinite);
    if (nums.length < 2) return `<svg class="mini-spark" viewBox="0 0 120 28"></svg>`;
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const span = max - min || 1;
    const pts = nums.map((v, i) => `${((i / (nums.length - 1)) * 120).toFixed(1)},${(25 - ((v - min) / span) * 21).toFixed(1)}`).join(" ");
    return `<svg class="mini-spark" viewBox="0 0 120 28" preserveAspectRatio="none"><polyline fill="none" stroke="${colorVar}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/></svg>`;
  }

  window.ForecastCharts = {
    palette,
    renderLineChart,
    renderScatterChart,
    renderResidualBarChart,
    renderCompareBars,
    renderGauge,
    renderDonut,
    renderColumnChart,
    sparklineSvg,
    fmtNum,
    fmtShortTime,
  };
})();
